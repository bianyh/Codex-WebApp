#!/usr/bin/env bash
# Opt-in outbound connection, separate from the local daemon and active Codex turns.
set -euo pipefail
id=${1:-}
[[ $id =~ ^[a-z][a-z0-9-]{0,19}$ ]] || { echo 'Usage: connect.sh DEVICE-ID [HOST REVERSE-PORT [WEB-PORT [SSH-PORT]]]' >&2; exit 1; }
umask 077
mkdir -p "$HOME/.ssh" "$HOME/.config/systemd/user"
key="$HOME/.ssh/codex-hub-$id"
if [[ ! -f $key ]]; then ssh-keygen -q -t ed25519 -N '' -C "codex-hub-$id" -f "$key"; fi
if [[ $# == 1 ]]; then cat "$key.pub"; exit; fi
host=$2; remote=$3; web=${4:-8787}; sshport=${5:-22}
[[ $host =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || exit 2
for port in "$remote" "$web" "$sshport"; do
  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((port < 65536)) || exit 2
done
lookup=$host
if [[ "$sshport" != 22 ]]; then lookup="[$host]:$sshport"; fi
ssh-keygen -F "$lookup" >/dev/null || { echo 'Verify and add the hub SSH host key to known_hosts first.' >&2; exit 1; }
curl --noproxy '*' -fsS --max-time 5 "http://127.0.0.1:$web/api/healthz" >/dev/null
unit=codex-hub-$id.service
systemctl --user is-active "$unit" && { echo 'Already connected'; exit 1; }
cat >"$HOME/.config/systemd/user/$unit" <<UNIT
[Unit]
Description=Codex Console outbound connection ($id)
After=network-online.target codex-console.service
StartLimitIntervalSec=0
[Service]
ExecStart=/usr/bin/ssh -F /dev/null -NT -o BatchMode=yes -o IdentityAgent=none -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i %h/.ssh/codex-hub-$id -R 127.0.0.1:$remote:127.0.0.1:$web -p $sshport hub-$id@$host
Restart=always
RestartSec=5
NoNewPrivileges=true
[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now "$unit"
sleep 2
systemctl --user is-active "$unit"

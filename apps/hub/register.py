"""Run once as root on the Linux hub. Input on stdin is a public key only."""
import base64
import grp
import json
import os
from pathlib import Path
import pwd
import re
import socket
import subprocess
import sys

def main():
    if os.getuid() != 0 or len(sys.argv) != 3:
        sys.exit("Usage as root: python3 register.py DEVICE-ID DISPLAY-NAME < device.pub")
    device, name = sys.argv[1:]
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,19}", device) or not name.strip() or len(name) > 80:
        sys.exit("Invalid device identifier or display name")
    fields = sys.stdin.readline(4096).split()
    if len(fields) < 2 or fields[0] != "ssh-ed25519" or len(base64.b64decode(fields[1], validate=True)) != 51:
        sys.exit("Expected an Ed25519 public key")
    folder = Path(os.getenv("HUB_DEVICES", "/etc/codex-hub/devices"))
    target = folder / (device + ".json")
    if target.exists():
        sys.exit("Device already registered")
    ports = {json.loads(p.read_text())["port"] for p in folder.glob("*.json")}
    with socket.socket() as sock:
        while True:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
            if port not in ports:
                break
            sys.exit("Reserved port, retry")
    user = "hub-" + device
    subprocess.run(["useradd", "--system", "--user-group", "--create-home", "--home-dir",
                    "/var/lib/"+user, "--shell", "/usr/sbin/nologin", user], check=True)
    account = pwd.getpwnam(user)
    ssh = Path(account.pw_dir) / ".ssh"
    ssh.mkdir(mode=0o700)
    auth = ssh / "authorized_keys"
    with auth.open("x") as f:
        f.write(f'restrict,port-forwarding,permitopen="127.0.0.1:{port}",permitlisten="127.0.0.1:{port}",command="/usr/sbin/nologin" ssh-ed25519 {fields[1]}\n')
    auth.chmod(0o600)
    for path in (ssh, auth):
        os.chown(path, account.pw_uid, account.pw_gid)
    with target.open("x") as f:
        json.dump(dict(id=device, name=name, port=port, uid=account.pw_uid), f)
    os.chown(target,0,grp.getgrnam("codex-hub").gr_gid)
    target.chmod(0o640)
    subprocess.run(["systemctl","reload","codex-hub.service"],check=True)
    print("SSH user:",user,"Reverse port:",port)

if __name__ == "__main__":
    main()

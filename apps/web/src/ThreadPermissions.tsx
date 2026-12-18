import { useEffect, useRef, useState } from "react";
import { ChevronRight, LoaderCircle, ShieldCheck, X } from "lucide-react";
import {
  approvalPolicies, permissionsFromRuntime, sandboxModes, type ApprovalPolicy,
  type PermissionUpdate, type SandboxMode,
} from "../../daemon/src/permissions";
import type { RuntimeSettings, Thread } from "./types";

const sandboxLabels: Record<SandboxMode, string> = {
  "read-only": "只读", "workspace-write": "工作区可写", "danger-full-access": "完全访问",
};
const approvalLabels: Record<ApprovalPolicy, string> = {
  "on-request": "按需审批", untrusted: "不可信命令审批", never: "不审批",
};

export function PermissionFields({ value, onChange, initial }: {
  value: PermissionUpdate;
  onChange: (value: PermissionUpdate) => void;
  initial?: PermissionUpdate;
}) {
  return <>
    <label><span>沙箱</span>
      <select aria-label="沙箱" value={value.sandbox ?? ""} onChange={(event) =>
        onChange({ ...value, sandbox: sandboxModes.find((mode) => mode === event.target.value) })}>
        {initial && !initial.sandbox && <option value="">保持原设置</option>}
        {sandboxModes.map((mode) => <option key={mode} value={mode}>{sandboxLabels[mode]}</option>)}
      </select>
    </label>
    <label><span>审批策略</span>
      <select aria-label="审批策略" value={value.approvalPolicy ?? ""} onChange={(event) =>
        onChange({ ...value, approvalPolicy: approvalPolicies.find((policy) => policy === event.target.value) })}>
        {initial && !initial.approvalPolicy && <option value="">保持原设置</option>}
        {approvalPolicies.map((policy) => <option key={policy} value={policy}>{approvalLabels[policy]}</option>)}
      </select>
    </label>
  </>;
}

export function permissionSummary(settings?: RuntimeSettings) {
  const { sandbox, approvalPolicy } = permissionsFromRuntime(settings);
  return [sandbox && sandboxLabels[sandbox], approvalPolicy && approvalLabels[approvalPolicy]].filter(Boolean).join(" · ");
}

export function PermissionsButton({ settings, disabled, onClick }: {
  settings?: RuntimeSettings;
  disabled?: boolean;
  onClick: () => void;
}) {
  const summary = permissionSummary(settings);
  return <button className="thread-permissions-button" type="button" aria-label="会话权限" onClick={onClick} disabled={disabled}>
    <ShieldCheck size={15} />会话权限<small>{summary || "查看与修改"}</small><ChevronRight size={14} />
  </button>;
}

export function ThreadPermissionsDialog({ thread, blocked, queued, onSave, onClose }: {
  thread: Thread;
  blocked?: string;
  queued: number;
  onSave: (update: PermissionUpdate) => Promise<void>;
  onClose: () => void;
}) {
  const initial = permissionsFromRuntime(thread.runtimeSettings);
  const [edits, setEdits] = useState<PermissionUpdate>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const selected = { ...initial, ...edits };
  const changes = (value: PermissionUpdate): PermissionUpdate => ({
    ...(value.sandbox && value.sandbox !== initial.sandbox ? { sandbox: value.sandbox } : {}),
    ...(value.approvalPolicy && value.approvalPolicy !== initial.approvalPolicy ? { approvalPolicy: value.approvalPolicy } : {}),
  });
  const update = changes(selected);
  const canSave = Boolean(update.sandbox || update.approvalPolicy) && !busy && !blocked;
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !pending.current) onClose(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);

  const save = async () => {
    if (pending.current || !canSave) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await onSave(update);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "权限修改失败");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="permissions-title">
    <section className="branch-dialog permissions-dialog">
      <header>
        <h3 id="permissions-title"><ShieldCheck size={18} />会话权限</h3>
        <button type="button" className="icon-button" autoFocus disabled={busy} onClick={onClose} aria-label="关闭会话权限"><X size={18} /></button>
      </header>
      <p className="permissions-title" title={thread.title}>{thread.title}</p>
      <fieldset disabled={busy || Boolean(blocked)}>
        <PermissionFields initial={initial} value={selected} onChange={(value) => { setEdits(changes(value)); setError(""); }} />
      </fieldset>
      <p className="muted">仅对本会话后续轮次生效，不会中断当前任务。{queued > 0 && `已排队的 ${queued} 条指令也将使用新权限。`}</p>
      {selected.sandbox === "danger-full-access" && <p className="permission-warning">完全访问允许 Codex 读写系统用户有权访问的文件，并可访问网络。</p>}
      {selected.approvalPolicy === "never" && <p className="permission-warning">不审批时，Codex 不会请求额外授权，超出沙箱的操作可能失败。</p>}
      {(blocked || error) && <p role="alert" className="file-error">{blocked || error}</p>}
      <footer>
        <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="primary-button" disabled={!canSave} onClick={() => void save()}>
          {busy && <LoaderCircle size={15} className="spin" />}{busy ? "正在保存…" : "保存权限"}
        </button>
      </footer>
    </section>
  </div>;
}

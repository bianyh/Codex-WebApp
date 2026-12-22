import { AccessNotice, EffortField, preferredAccount, type ThreadDefaults } from "./ThreadDefaults";
import { useState } from "react";
import { Code2, Folder, X } from "lucide-react";
import type { PermissionUpdate } from "../../daemon/src/permissions";
import { PermissionFields } from "./ThreadPermissions";
import { DirectoryPicker } from "./WorkspaceFiles";
import type { ModelOption } from "./types";

import type { CodexProfile } from "../../daemon/src/types";
import { OfficialAccount, type ProfileControls } from "./OfficialAccount";

export function NewThreadDialog({
  defaults,
  initialPath,
  models,
  defaultModel,
  profiles,
  onClose,
  onCreate,
}: {
  defaults: ThreadDefaults;
  initialPath?: string;
  models: ModelOption[];
  defaultModel?: string;
  profiles: ProfileControls;
  onClose: () => void;
  onCreate: (input: {
    profile: CodexProfile;
    effort?: string;
    cwd: string;
    model?: string;
    sandbox?: string;
    approvalPolicy?: string;
  }) => Promise<void>;
}) {
  const [cwd, setCwd] = useState(initialPath ?? "");
  const [manualProfile, setProfile] = useState<CodexProfile>();
  const profile = manualProfile ?? preferredAccount(defaults.account, profiles.status);
  const [manualModel, setModel] = useState<string>();
  const model = manualModel ?? (profile === "api" ? defaultModel ?? "" : "");
  const [permissions, setPermissions] = useState<PermissionUpdate>({ sandbox: defaults.sandbox, approvalPolicy: defaults.approvalPolicy });
  const [effort, setEffort] = useState(defaults.effort);
  const officialSignedIn = preferredAccount("auto", profiles.status) === "official";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const create = async () => {
    if (!cwd || busy) return;
    setBusy(true);
    setError("");
    try {
      await onCreate({
        cwd,
        model: model || undefined,
        ...permissions,
        effort: effort || undefined,
        profile,
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法创建线程");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="modal-overlay" role="dialog" aria-modal="true">
      <section className="new-thread-dialog">
        <header>
          <div>
            <span className="eyebrow">NEW THREAD</span>
            <h2>
              <Code2 size={18} />
              在项目中开启会话
            </h2>
          </div>
          <button className="icon-button" onClick={onClose}>
            <X size={19} />
          </button>
        </header>
        <div className="new-thread-body">
          <div className="new-thread-profile">
            <label>Codex 账号
              <select value={profile} disabled={busy} onChange={(event) => {
                const next = event.target.value as CodexProfile;
                setProfile(next);
                setModel(undefined);
                setError("");
              }}>
                <option value="api">API 账号</option>
                <option value="official">官方账号</option>
              </select>
            </label>
            {profile === "official" && <OfficialAccount profiles={profiles} />}
          </div>
          <label className="field-label">
            <Folder size={14} />
            工作区目录
          </label>
          <DirectoryPicker initialPath={initialPath} onSelect={setCwd} />
          <div className="thread-settings-grid">
            <label>
              <span>模型（可选）</span>
              <select
                value={model}
                onChange={(event) => { setProfile(profile); setModel(event.target.value); }}
              >
                <option value="">Codex 默认模型</option>
                {models.filter((entry) => (entry.profile ?? "api") === profile).map((entry) => (
                  <option key={entry.id} value={entry.model}>{entry.displayName}</option>
                ))}
              </select>
            </label>
            <EffortField value={effort} change={setEffort} />
            <PermissionFields value={permissions} onChange={setPermissions} />
          </div>
          <AccessNotice value={permissions} />
          {error && <div className="file-error">{error}</div>}
        </div>
        <footer>
          <button className="secondary-button" onClick={onClose}>
            取消
          </button>
          <button
            className="primary-button"
            disabled={!cwd.trim() || busy || (profile === "official" && !officialSignedIn)}
            onClick={() => void create()}
          >
            {busy ? "正在创建…" : "创建线程"}
          </button>
        </footer>
      </section>
    </div>
  );
}

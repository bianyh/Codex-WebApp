import { useState } from "react";
import { Code2, Folder, X } from "lucide-react";
import type { PermissionUpdate } from "../../daemon/src/permissions";
import { PermissionFields } from "./ThreadPermissions";
import { DirectoryPicker } from "./WorkspaceFiles";
import type { ModelOption } from "./types";

import type { CodexProfile } from "../../daemon/src/types";
import { OfficialAccount, type ProfileControls } from "./OfficialAccount";

export function NewThreadDialog({
  initialPath,
  models,
  defaultModel,
  profiles,
  onClose,
  onCreate,
}: {
  initialPath?: string;
  models: ModelOption[];
  defaultModel?: string;
  profiles: ProfileControls;
  onClose: () => void;
  onCreate: (input: {
    profile: CodexProfile;
    cwd: string;
    model?: string;
    sandbox?: string;
    approvalPolicy?: string;
  }) => Promise<void>;
}) {
  const [cwd, setCwd] = useState(initialPath ?? "");
  const [model, setModel] = useState(defaultModel ?? "");
  const [permissions, setPermissions] = useState<PermissionUpdate>({ sandbox: "workspace-write", approvalPolicy: "on-request" });
  const [profile, setProfile] = useState<CodexProfile>("api");
  const officialSignedIn = profiles.status?.official.signedIn === true;
  const antigravity = profiles.status?.antigravity;
  const antigravitySignedIn = antigravity?.signedIn === true;
  const dsh = profiles.status?.dsh;
  const dshSignedIn = dsh?.signedIn === true;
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
                setModel(next === "api" ? defaultModel ?? "" : "");
                setError("");
              }}>
                <option value="api">API 账号</option>
                <option value="official">官方账号</option>
                {antigravity?.configured && <option value="antigravity">Gemini (反重力)</option>}
                {dsh?.configured && <option value="dsh">DeepSeek (DSH)</option>}
              </select>
            </label>
            {profile === "official" && <OfficialAccount profiles={profiles} />}
            {profile === "antigravity" && !antigravitySignedIn && (
              <div className="official-login-card" aria-label="Antigravity 状态">
                <div><strong>Gemini (反重力 / agy)</strong></div>
                <small>
                  {!antigravity
                    ? "正在检查本机 agy CLI 状态…"
                    : !antigravity.configured
                      ? "未检测到本机 agy CLI。请安装 Antigravity CLI，或设置 CODEX_AGY_COMMAND 后重启服务。"
                      : "agy ACP 桥接尚未就绪，请确认已在终端运行 agy login 登录 Google 账号。"}
                </small>
              </div>
            )}
            {profile === "dsh" && !dshSignedIn && (
              <div className="official-login-card" aria-label="DSH 状态">
                <div><strong>DeepSeek Harness (DSH)</strong></div>
                <small>
                  {!dsh
                    ? "正在检查本机 dsh 状态…"
                    : !dsh.configured
                      ? "未检测到本机 DeepSeek Harness (dsh)。请安装 DSH 或设置 CODEX_DSH_COMMAND 后重启服务。"
                      : "dsh ACP 桥接尚未就绪，请确认本机 DeepSeek Harness 已登录并可正常使用。"}
                </small>
              </div>
            )}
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
                onChange={(event) => setModel(event.target.value)}
              >
                <option value="">Codex 默认模型</option>
                {models.filter((entry) => (entry.profile ?? "api") === profile).map((entry) => (
                  <option key={entry.id} value={entry.model}>{entry.displayName}</option>
                ))}
              </select>
            </label>
            <PermissionFields value={permissions} onChange={setPermissions} />
          </div>
          {error && <div className="file-error">{error}</div>}
        </div>
        <footer>
          <button className="secondary-button" onClick={onClose}>
            取消
          </button>
          <button
            className="primary-button"
            disabled={
              !cwd.trim() ||
              busy ||
              (profile === "official" && !officialSignedIn) ||
              (profile === "antigravity" && !antigravitySignedIn) ||
              (profile === "dsh" && !dshSignedIn)
            }
            onClick={() => void create()}
          >
            {busy ? "正在创建…" : "创建线程"}
          </button>
        </footer>
      </section>
    </div>
  );
}

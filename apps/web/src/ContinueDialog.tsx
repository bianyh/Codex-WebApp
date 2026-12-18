import { useEffect, useRef, useState } from "react";
import { ArrowRight, ArrowRightLeft, LoaderCircle, X } from "lucide-react";
import type { ContinuationInput } from "../../daemon/src/profileContinuation";
import type { ModelOption, Thread } from "./types";
import { permissionSummary } from "./ThreadPermissions";
import { OfficialAccount, type ProfileControls } from "./OfficialAccount";

const ranges = [30, 10, 1] as const;

export function ContinueDialog({ thread, profiles, models, blocked, onContinue, onClose }: {
  thread: Thread;
  profiles: ProfileControls;
  models: ModelOption[];
  blocked?: string;
  onContinue: (input: ContinuationInput) => Promise<void>;
  onClose: () => void;
}) {
  const profile = thread.profile === "official" ? "api" : "official";
  const target = profile === "official" ? "官方账号" : "API 账号";
  const [recentTurns, setRecentTurns] = useState<ContinuationInput["recentTurns"]>();
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const canContinue = !blocked && (profile === "api" || profiles.status?.official.signedIn);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !pending.current) onClose(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);
  const submit = async () => {
    if (!canContinue || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await onContinue({ profile, model: model || undefined, recentTurns });
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "切换账号失败");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="continue-title">
    <section className="branch-dialog continue-dialog">
      <header>
        <h3 id="continue-title"><ArrowRightLeft size={17} />切换账号续聊</h3>
        <button className="icon-button" autoFocus disabled={busy} onClick={onClose} aria-label="关闭切换账号"><X size={18} /></button>
      </header>
      <div className="continue-route">
        <span className={`profile-pill ${thread.profile ?? "api"}`}>{profile === "api" ? "官方账号" : "API 账号"}</span>
        <ArrowRight size={16} />
        <span className={`profile-pill ${profile}`}>{target}</span>
      </div>
      <p>沿用原会话权限 · {permissionSummary(thread.runtimeSettings) || "切换时核对沙箱和审批策略"}</p>
      <p className="muted">将用新的 ID 在同一工作目录续聊，原对话保留。仅带入提问和最终回复的文字，历史附件、执行过程和目标留在原会话。</p>
      {profile === "official" && !profiles.status?.official.signedIn && <OfficialAccount profiles={profiles} />}
      <fieldset disabled={busy}>
        <label>带入的问答
          <select value={recentTurns ?? ""} onChange={(event) => setRecentTurns(ranges.find((count) => count === Number(event.target.value)))}>
            <option value="">全部问答</option>
            {ranges.map((n) => <option value={n} key={n}>最近 {n} 轮</option>)}
          </select>
        </label>
        <label>目标模型
          <select value={model} onChange={(event) => setModel(event.target.value)}>
            <option value="">使用目标账号的默认模型</option>
            {models.map((entry) => <option key={entry.model} value={entry.model}>{entry.displayName}</option>)}
          </select>
        </label>
      </fieldset>
      <p className="muted">切换不会自动提问。下次发送时，所选问答会作为上下文交给{target}的模型，请检查其中是否有密码或密钥。</p>
      {(blocked || error) && <p className="file-error" role="alert">{blocked || error}</p>}
      <footer>
        <button className="secondary-button" disabled={busy} onClick={onClose}>取消</button>
        <button className="primary-button" disabled={busy || !canContinue} onClick={() => void submit()}>
          {busy && <LoaderCircle size={15} className="spin" />}{busy ? "正在创建会话…" : `使用${profile === "api" ? " API 账号" : "官方账号"}继续`}
        </button>
      </footer>
    </section>
  </div>;
}

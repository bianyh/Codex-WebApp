import { Check, ListEnd, Pause, Play, RotateCw, SkipForward, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { TurnControl } from "../../daemon/src/turnControl";
import type { LiveSettings } from "../../daemon/src/executionSettings";
import type { ModelOption, RuntimeSettings, Snapshot } from "./types";
import { effectiveSettings } from "./turnSettings";

function Countdown({ at }: { at: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{Math.max(0, Math.ceil((at - now) / 1000))} 秒后重试</>;
}

export function taskHeld(state?: TurnControl): state is TurnControl & { phase: Exclude<TurnControl["phase"], "running" | "idle"> } {
  return !!state && state.phase !== "running" && state.phase !== "idle";
}

function fastTier(model?: ModelOption) {
  return model?.serviceTiers?.find(tier => tier.id === "priority" || tier.id === "fast")?.id as "priority" | "fast" | undefined;
}

function LiveSettingsPanel({ current, models, apply }: {
  current: RuntimeSettings; models: ModelOption[]; apply?: (changes: LiveSettings) => Promise<void>;
}) {
  const [changes, setChanges] = useState<LiveSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [applied, setApplied] = useState(false);
  const model = models.find(m => m.model === current.model);
  const selected = models.find(m => m.model === (changes?.model ?? current.model));
  const effort = current.effort ?? model?.defaultReasoningEffort;
  const tier = current.serviceTier;
  const fast = tier === "priority" || tier === "fast";
  const editedTier = changes?.serviceTier ?? tier;
  const editedFast = editedTier === "priority" || editedTier === "fast";
  const submit = async () => {
    if (!changes || busy || !apply) return;
    setBusy(true); setError("");
    try { await apply(changes); setApplied(true); setChanges(null); }
    catch (e) { setError(e instanceof Error ? e.message : "修改失败"); }
    finally { setBusy(false); }
  };
  return <div className="task-card">
    <header><strong>{apply ? "本轮设置" : "会话设置"}</strong>
      {apply && !changes && <button onClick={() => { setChanges({}); setApplied(false); setError(""); }}>
        <SlidersHorizontal size={14}/>调整</button>}
    </header>
    <dl className="task-values">
      <div><dt>模型</dt><dd>{current.model ?? "未报告"}</dd></div>
      <div><dt>思考程度</dt><dd>{effort ?? "模型默认"}{!current.effort && effort ? "（默认）" : ""}</dd></div>
      <div><dt>Fast</dt><dd className={fast ? "task-enabled" : ""}>{fast ? "已开启" : !tier ? "未报告" : tier === "default" ? "已关闭" : "已关闭 · " + tier}</dd></div>
    </dl>
    {apply && changes && <div className="task-edit">
      <label>模型<select aria-label="本轮模型" disabled={busy} value={changes.model ?? current.model ?? ""} onChange={e => {
        const target = models.find(m => m.model === e.target.value);
        if (!target) return setChanges({});
        const next: LiveSettings = { ...changes, model: target.model };
        const desired = changes.effort ?? effort;
        if (desired && !target.supportedReasoningEfforts?.some(item => item.reasoningEffort === desired))
          next.effort = target.defaultReasoningEffort;
        if (editedFast) next.serviceTier = fastTier(target) ?? "default";
        setChanges(next);
      }}>
        {!model && <option value={current.model ?? ""}>{current.model ?? "沿用当前模型"}</option>}
        {models.map(m => <option key={m.id} value={m.model}>{m.model}</option>)}
      </select></label>
      <label>思考程度<select aria-label="本轮思考程度" disabled={busy || !selected?.supportedReasoningEfforts?.length}
        value={changes.effort ?? effort ?? ""} onChange={e => setChanges({ ...changes, effort: e.target.value })}>
        {!selected?.supportedReasoningEfforts?.some(item => item.reasoningEffort === effort) &&
          <option value={effort ?? ""} disabled>{effort ?? "模型默认"}</option>}
        {selected?.supportedReasoningEfforts?.map(item => <option key={item.reasoningEffort} value={item.reasoningEffort}>{item.reasoningEffort}</option>)}
      </select></label>
      <label>Fast<select aria-label="本轮 Fast" disabled={busy || (!fastTier(selected) && !fast)}
        value={editedFast ? "on" : editedTier === "default" ? "off" : ""}
        onChange={e => setChanges({ ...changes, serviceTier: e.target.value === "on" ? fastTier(selected) : "default" })}>
        <option disabled value="">沿用当前速度</option>
        <option value="off">关闭 · 标准</option>
        <option value="on" disabled={!fastTier(selected)}>开启 · 优先</option>
      </select></label>
      {!fastTier(selected) && <small>此模型未声明支持 Fast。</small>}
      <small>从本轮下一次模型请求起生效。正在生成的回复和子智能体保持原设置。</small>
      <div className="task-actions">
        <button disabled={busy} onClick={() => { setChanges(null); setError(""); }}>取消</button>
        <button className="task-primary" disabled={busy || !Object.keys(changes).length} onClick={() => void submit()}>
          <Check size={14}/>{busy ? "应用中…" : "应用到本轮"}</button>
      </div>
    </div>}
    {applied && <small role="status">Codex 已确认，本轮后续请求使用新设置。</small>}
    {error && <p role="alert" className="file-error">{error}</p>}
  </div>;
}

export function TaskControls({ snapshot, running, activeId, queued, models, draft, hasAttachments, onQueue, enqueue, command, reload, showQueue, onContinueStopped, resumingStopped }: {
  snapshot: Snapshot; running: boolean; activeId?: string; queued: number; models: ModelOption[];
  draft: { subscribe: (fn: () => void) => () => void; hasText: () => boolean }; hasAttachments: boolean;
  onQueue?: () => void; enqueue: (text: string) => Promise<void>;
  command: (body: object, live?: boolean) => Promise<void>;
  onContinueStopped?: () => Promise<void>; resumingStopped: boolean;
  reload: () => Promise<void>; showQueue: () => void;
}) {
  const [working, setBusy] = useState(false);
  const busy = working || resumingStopped;
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const hasDraft = useSyncExternalStore(draft.subscribe, draft.hasText);
  const state = snapshot.control;
  const paused = state?.phase === "paused";
  const retrying = state?.phase === "retrying";
  const pending = state?.phase === "pausing" || state?.phase === "stopping";
  const held = taskHeld(state);
  const managed = snapshot.thread.activitySource !== "external";
  const run = async (action: string) => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (action === "enqueue") { await enqueue(text.trim()); setText(""); }
      else if (action === "reload") await reload();
      else await command(action === "auto" ? { action, enabled: !state?.auto } :
        { action, turnId: action === "pause" ? activeId : state?.turnId });
    } catch (e) { setError(e instanceof Error ? e.message : "操作失败"); }
    finally { setBusy(false); }
  };
  return <section className="task-panel" aria-label="任务控制">
    <div className="task-card">
      <header><strong>任务状态</strong>
        <span className="task-status" role="status">
          {pending ? state.phase === "pausing" ? "正在暂停…" : "正在停止…" :
            paused ? "已暂停" : retrying ? <>网络中断 · <Countdown at={state.retryAt!}/></> :
            onContinueStopped ? "已中止" : state?.phase === "blocked" ? "队列已暂停" : state?.phase === "network" ? "网络中断" :
            !managed ? "外部窗口运行中" : snapshot.thread.status === "waiting_approval" ? "等待审批" :
            snapshot.thread.status === "waiting_input" ? "等待输入" : running ? "执行中" :
            snapshot.thread.status === "failed" ? "执行失败" : snapshot.thread.status === "interrupted" ? "已中止" : "空闲"}
        </span>
      </header>
      {managed && <>
        <button className="task-auto" disabled={busy} aria-label="网络中断自动恢复"
          aria-pressed={!!state?.auto} onClick={() => void run("auto")}>
          网络中断自动恢复<span aria-hidden="true" />
        </button>
        <div className="task-actions">
          {running && !held && activeId && <button disabled={busy} onClick={() => void run("pause")}
            title="中断当前轮次，继续时在同会话新开一轮核对进度" aria-label="暂停当前任务"><Pause size={14}/>暂停任务</button>}
          {onContinueStopped && <button disabled={busy} className="task-primary" onClick={onContinueStopped}>
            <Play size={14}/>{resumingStopped ? "正在继续…" : "继续执行"}</button>}
          {held && !pending && !running && <>
            {state.phase !== "blocked" && <button disabled={busy} className="task-primary" onClick={() => void run("continue")}
              aria-label="继续执行"><Play size={14}/>{retrying ? "立即继续" : "继续执行"}</button>}
            {queued > 0 && <button disabled={busy} onClick={() => void run("next")}
              aria-label="执行下一条指令" title="跳过未完成任务，开始执行队列"><SkipForward size={14}/>下一条</button>}
            {(state.phase !== "blocked" || !queued) && <button disabled={busy} onClick={() => void run("cancel")}
              aria-label="取消本次续接" title="取消续接，保留队列"><X size={15}/>取消续接</button>}
          </>}
        </div>
        {(paused || onContinueStopped) && <small>继续时在原会话新开一轮核对进度。之前的命令可能已终止。</small>}
      </>}
    </div>
    {managed && <LiveSettingsPanel key={activeId ?? "idle"} current={effectiveSettings(snapshot)} models={models}
      apply={running && activeId && !held && !snapshot.needsSwitchReload
        ? changes => command({ turnId: activeId, changes }, true) : undefined} />}
    {snapshot.needsSwitchReload && <div className="task-card">
      <small>这个会话在升级前已载入。任务与队列结束后可重新载入，启用实时调整。</small>
      <button disabled={busy || running || held || !!queued} onClick={() => void run("reload")}><RotateCw size={14}/>重新载入会话</button>
    </div>}
    <div className="task-card">
      <header><strong>后续指令</strong><button onClick={showQueue}>查看队列 · {queued}</button></header>
      {running || held || queued > 0 || text ? <>
        <textarea aria-label="后续指令" placeholder="当前任务完成后，接着做什么？" value={text}
          maxLength={100000} disabled={busy} rows={3} onChange={e => setText(e.target.value)} />
        <div className="task-actions">
          {onQueue && !text && (hasDraft || hasAttachments) && <button disabled={busy} onClick={onQueue} title="将主输入框中的草稿和附件加入队列">将主草稿排队</button>}
          <button className="task-primary" disabled={busy || !text.trim()} aria-label="加入后续指令" onClick={() => void run("enqueue")}>
            <ListEnd size={15}/>加入队列</button>
        </div>
        <small>按下一轮设置依次执行。需要附件时，可将主输入框的草稿和附件一起排队。</small>
      </> : <small>任务运行时可以在这里安排下一条指令。</small>}
    </div>
    {error && <p role="alert" className="file-error">{error}</p>}
  </section>;
}

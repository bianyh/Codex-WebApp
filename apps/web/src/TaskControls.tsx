import { ListEnd, Pause, Play, RefreshCw, SkipForward, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { TurnControl } from "../../daemon/src/turnControl";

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

export function TaskControls({ state, running, activeId, queued, onQueue, command, onError }: {
  state?: TurnControl; running: boolean; activeId?: string; queued: number;
  onQueue?: () => void;
  command: (body: object) => Promise<void>; onError: (error: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const paused = state?.phase === "paused";
  const retrying = state?.phase === "retrying";
  const pending = state?.phase === "pausing" || state?.phase === "stopping";
  const held = taskHeld(state);
  const run = async (action: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await command(action === "auto" ? { action, enabled: !state?.auto } :
        { action, turnId: action === "pause" ? activeId : state?.turnId });
    } catch (error) { onError(error instanceof Error ? error.message : "操作失败"); }
    finally { setBusy(false); }
  };
  return <div className={running || held ? "task-bar" : "task-inline"}>
    <button type="button" className="task-auto" disabled={busy} aria-label="网络中断自动恢复"
      title="仅在本会话网络失败后自动发起续接轮次。正常结束、手动暂停或停止后不会自动继续。"
      aria-pressed={!!state?.auto} onClick={() => void run("auto")}>
      <RefreshCw size={14}/><span>自动恢复{state?.auto ? "开" : "关"}</span>
    </button>
    {held && <span className="task-status" role="status">
      {pending ? state.phase === "pausing" ? "正在暂停…" : "正在停止…" :
        paused ? "已暂停" : retrying ? <>网络中断 · <Countdown at={state.retryAt!}/></> :
        state.phase === "blocked" ? "队列已暂停" : "网络中断"}
    </span>}
    {running && !held && <div className="task-actions">
      {activeId && <button disabled={busy} onClick={() => void run("pause")}
        title="中断当前轮次，保留进度与队列。继续时将新开一轮核对进度。"
        aria-label="暂停当前任务"><Pause size={14}/>暂停</button>}
      {onQueue && <button className="task-enqueue" onClick={onQueue}
        title="将输入框中的内容加入队尾，当前任务成功完成后依次执行" aria-label="加入后续指令">
        <ListEnd size={15}/>完成后执行</button>}
    </div>}
    {held && !pending && !running && <div className="task-actions">
      {state.phase !== "blocked" && <button disabled={busy} onClick={() => void run("continue")}
        aria-label="继续执行" title="在同一会话新开一轮，核对进度并继续上次任务"><Play size={14}/>{retrying ? "立即继续" : "继续"}</button>}
      {queued > 0 && <button disabled={busy} onClick={() => void run("next")}
        aria-label="执行下一条指令" title="跳过未完成任务，开始执行队列"><SkipForward size={14}/>下一条</button>}
      {(state.phase !== "blocked" || !queued) && <button disabled={busy} onClick={() => void run("cancel")}
        aria-label="取消本次续接" title="不再续接本次任务，保留排队指令"><X size={15}/></button>}
    </div>}
  </div>;
}

import { Bot, RefreshCw, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Subagent, SubagentPreview, TimelineItem } from "../../daemon/src/types";
import { FilePreview, type FsEntry } from "./WorkspaceFiles";

const labels = new Map(Object.entries({
  pendingInit: "初始化中", running: "运行中", completed: "已完成", interrupted: "已中断", failed: "失败",
  errored: "出错", shutdown: "已关闭", notFound: "未找到", idle: "空闲", waiting_approval: "等待审批",
  waiting_input: "等待输入", inProgress: "执行中", unknown: "状态未知",
  spawnAgent: "创建子智能体", sendInput: "追加指令", resumeAgent: "恢复子智能体", wait: "等待子智能体",
  closeAgent: "关闭子智能体", sendMessage: "发送消息", followupTask: "追加任务", interruptAgent: "中断子智能体",
  listAgents: "查询子智能体", started: "子智能体已启动", interacted: "子智能体交互",
}));
export const agentLabel = (key?: string) => key && (labels.get(key) ?? key);

type Api = <T>(url: string, init?: RequestInit) => Promise<T>;
function usePreview<T>(api: Api, url: string, refresh: number, poll: boolean) {
  const [result, setResult] = useState<{ url: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let timer: number;
    const load = async () => {
      if (!document.hidden || !poll) {
        try {
          const data = await api<T>(url, { signal: controller.signal });
          if (!controller.signal.aborted) setResult({ url, data });
        } catch {
          if (!controller.signal.aborted) setResult(old => ({ url, data: old?.url === url ? old.data : undefined, error: "读取失败，请刷新重试" }));
        }
      }
      if (poll && !controller.signal.aborted) timer = window.setTimeout(load, 5000);
    };
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [api, url, refresh, poll]);
  return result?.url === url ? result : undefined;
}

export function Subagents({ api, threadId, items, active, renderText, renderTimeline }: {
  api: Api; threadId: string; items: TimelineItem[]; active: boolean; renderText: (text: string) => ReactNode;
  renderTimeline: (view: SubagentPreview, openFile: (entry: FsEntry) => void) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [selected, select] = useState("");
  const [file, setFile] = useState<FsEntry | null>(null);
  const [refresh, reload] = useState(0);
  const base = "/api/threads/" + encodeURIComponent(threadId) + "/subagents";
  const list = usePreview<Subagent[]>(api, base, refresh, open || active);
  const agents = useMemo(() => {
    const all = new Map<string, Subagent>();
    // A completed spawn is not the completion of the agent. Track receiver state separately.
    for (const item of items) {
      for (const entry of item.agentThreads ?? []) {
        const old = all.get(entry.id);
        all.set(entry.id, { id: entry.id, name: entry.name ?? old?.name,
          task: old?.task ?? item.text, status: entry.status ?? old?.status, message: entry.message ?? old?.message,
          effort: entry.effort ?? old?.effort, model: entry.model ?? old?.model });
      }
    }
    for (const entry of Array.isArray(list?.data) ? list.data : []) {
      const old = all.get(entry.id);
      all.set(entry.id, { ...old, ...entry, task: old?.task || entry.task,
        status: entry.status === "idle" && old?.status ? old.status : entry.status });
    }
    const priority = (a: Subagent) => ["running", "pendingInit", "waiting_input", "waiting_approval"].includes(a.status ?? "") ? 0 : a.archived ? 2 : 1;
    return [...all.values()].sort((a, b) => priority(a) - priority(b));
  }, [items, list?.data]);
  useEffect(() => {
    const preview = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (!id) return;
      select(id);
      reload(n => n + 1);
      setOpen(true);
      dialog.current?.showModal();
    };
    window.addEventListener("codex-preview-subagent", preview);
    return () => window.removeEventListener("codex-preview-subagent", preview);
  }, []);
  const current = agents.find(a => a.id === selected) ?? (selected ? { id: selected } as Subagent : agents[0]);
  useEffect(() => {
    if (open && !selected && current) select(current.id);
  }, [open, selected, current]);
  const poll = open && !current?.archived && !["completed", "failed", "interrupted", "shutdown", "idle"].includes(current?.status ?? "");
  const detail = usePreview<SubagentPreview>(api, open && current ? base + "/" + encodeURIComponent(current.id) + "?timeline=1" : "", refresh, poll);
  const view = detail?.data?.id === current?.id ? detail?.data : undefined;
  const reply = view?.message || current?.message;
  const task = view?.task || current?.task;
  return <>
    <button type="button" className="agents-trigger" title="查看子智能体" aria-label="查看子智能体"
      onClick={() => { reload(n => n + 1); setOpen(true); dialog.current?.showModal(); }}>
      <Bot size={15} />子智能体{agents.length > 0 && <b>{agents.length}</b>}
    </button>
    <dialog ref={dialog} className="agents-dialog" aria-label="子智能体"
      onCancel={event => { if (file) { event.preventDefault(); setFile(null); } }}
      onClose={() => { setOpen(false); select(""); setFile(null); }}>
      {open && <>
        <header><Bot size={20}/><strong>子智能体 · {agents.length}</strong>
          <button className="icon-button" aria-label="刷新子智能体" onClick={() => reload(n => n + 1)}><RefreshCw size={16}/></button>
          <button className="icon-button" aria-label="关闭子智能体" onClick={() => dialog.current?.close()}><X size={18}/></button>
        </header>
        {list?.error && <p role="alert">列表{list.error}</p>}
        {!current && !list?.error && <p>{list ? "当前会话暂无子智能体" : "正在读取子智能体…"}</p>}
        {current && <div className="agents-layout">
          <nav aria-label="子智能体列表">{agents.map(agent =>
            <button key={agent.id} aria-pressed={agent.id === current.id} onClick={() => select(agent.id)}>
              <strong>{agent.name ?? agent.id.slice(-8)}</strong>
              <small>{agentLabel(agent.id === current.id ? view?.status ?? agent.status : agent.status) ?? "待同步"}{agent.archived && " · 已归档"}</small>
              <span>{agent.task}</span>
            </button>)}</nav>
          <section key={current.id} className="agent-preview">
            <div className="agent-heading">
              <strong>{view?.name ?? current.name ?? "子智能体"}</strong>
              <span>{agentLabel(view?.status ?? current.status) ?? "待同步"}</span>
              <small>{[view?.role ?? current.role, view?.model ?? current.model, view?.effort ?? current.effort].filter(Boolean).join(" · ")}</small>
              <small>{current.id}</small>
            </div>
            {!detail && <p>正在同步…</p>}
            {detail?.error && <p role="alert">详情{detail.error}</p>}
            {view?.items?.length ? <div className="agent-history">{renderTimeline(view, setFile)}</div> : <div className="agent-summary">
              {task && <><h4>任务</h4><div className="agent-task">{task}</div></>}
              {view?.partial && <p>部分执行明细暂不可用</p>}
              {!!view?.actions?.length && <><h4>最近动作</h4>{view.actions.map((action, i) =>
                <div key={i} className="agent-action"><code>{action.label}</code><small>{agentLabel(action.status)}</small></div>)}</>}
              {view?.progress && <><h4>进度</h4><div className="prose">{renderText(view.progress)}</div></>}
              {view?.error && <p role="alert">{view.error}</p>}
              {reply && <><h4>回复</h4><div className="prose">{renderText(reply)}</div></>}
              {view?.items && <p>暂时没有可展示的执行记录</p>}
            </div>}
          </section>
        </div>}
        {file && <FilePreview key={file.path} entry={file} onClose={() => setFile(null)} />}
      </>}
    </dialog>
  </>;
}

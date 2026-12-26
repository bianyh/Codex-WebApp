import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, LoaderCircle, Trash2 } from "lucide-react";
import type { SideHistory } from "../../daemon/src/types";
import type { Api } from "./RuntimePanels";

export function SideChat({ threadId, active, disabled, api, render }: {
  threadId: string; active: boolean; disabled: boolean; api: Api; render: (text: string) => ReactNode;
}) {
  const [history, setHistory] = useState<SideHistory>({ messages: [] });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [loading, setLoading] = useState(true);
  const list = useRef<HTMLDivElement>(null);
  const url = "/api/threads/" + encodeURIComponent(threadId) + "/side-chat";
  useEffect(() => {
    if (!active || busy) return;
    let alive = true;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const result = await api<SideHistory>(url);
        if (!alive) return;
        if (!Array.isArray(result?.messages)) throw new Error("旁问记录格式无效");
        setHistory(result);
        const draft = result.failure?.question;
        if (draft) setText(value => value || draft);
        setRefreshError("");
        if (result.pending) timer = window.setTimeout(refresh, 1600);
      } catch (e) {
        if (alive) {
          setRefreshError(e instanceof Error ? e.message : "获取旁问记录失败");
          timer = window.setTimeout(refresh, 4500);
        }
      }
      finally { if (alive) setLoading(false); }
    };
    void refresh();
    return () => { alive = false; clearTimeout(timer); };
  }, [active, api, url, busy]);
  useEffect(() => {
    if (active && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [active, history.messages.length, history.pending, history.recovering, busy]);

  const submit = async (clear = false) => {
    if (busy || history.pending || (clear ? !window.confirm("清空本会话的旁问记录？主会话不变。") : disabled || !text.trim())) return;
    setBusy(true); setError(""); setRefreshError("");
    try {
      const result = await api<SideHistory>(url, {
        method: clear ? "DELETE" : "POST", body: JSON.stringify(clear ? {} : { question: text.trim(), background: true }),
      });
      if (!Array.isArray(result?.messages)) throw new Error("旁问响应格式无效");
      setHistory(result);
      if (!clear) setText(result.failure?.question ?? "");
    } catch (e) { setError(e instanceof Error ? e.message : "旁问失败"); }
    finally { setBusy(false); }
  };
  const waiting = busy || !!history.pending;
  const notice = refreshError || error || (!waiting && history.failure?.message);
  if (!active) return null;
  return <section className="side-chat task-panel" aria-label="旁问 Codex">
    <header><strong>旁问 Codex</strong>
      <button aria-label="清空旁问记录" disabled={waiting || (!history.messages.length && !history.failure)} onClick={() => void submit(true)}>
        <Trash2 size={14}/>清空</button></header>
    <small>旁问单独记忆，使用当前账号额度。断流或超时后，会用最近的可见进展自动重试一次。</small>
    <div className="side-log" ref={list} role="log">
      {!loading && !waiting && !history.failure && !history.messages.length && <p className="empty-context">试试问「刚才为什么选择这个方案？」</p>}
      {history.messages.map(({ question, answer, at, recovered }, i) => <article key={at + "-" + i}>
        <p className="side-question">{question}</p>
        {recovered && <small>已自动重试 · 使用精简上下文</small>}
        <div className="prose">{render(answer)}</div>
      </article>)}
      {waiting && <>{(history.pending || text) && <p className="side-question">{history.pending ?? text}</p>}
        <small role="status"><LoaderCircle className="spin" size={12}/> {history.recovering
          ? (history.recovering === "timeout" ? "旁问超时" : "连接中断") + "，正用精简上下文重试…"
          : "正在处理…"}</small></>}
    </div>
    {notice && <p role="alert" className="file-error">{notice}</p>}
    <div className="side-input">
      <textarea aria-label="旁问内容" placeholder={disabled ? "请打开由 WebApp 管理的会话" : "询问当前进度或追问…"} disabled={waiting || disabled}
        rows={3} maxLength={8000} value={text} onChange={e => setText(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
        }} />
      <button className="task-primary" aria-label="发送旁问" disabled={loading || waiting || !text.trim() || disabled} onClick={() => void submit()}><ArrowUp size={16}/></button>
    </div>
  </section>;
}

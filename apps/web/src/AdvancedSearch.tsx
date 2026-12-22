import { useEffect, useRef, useState } from "react";
import { ArrowUp, Folder, Search, Sparkles, X } from "lucide-react";
import type { SearchHit, SearchInput, SearchPage } from "../../daemon/src/searchTypes";
import type { CodexProfile } from "../../daemon/src/types";
import type { Api } from "./RuntimePanels";
import type { Thread } from "./types";

type Query = Omit<SearchInput, "cursor" | "profile"> & { profile: "all" | CodexProfile };
type Pagination = { query: Query; cursors: Partial<Record<CodexProfile, string>> };
type Exchange = { prompt: string; answer: string };

function Highlight({ text, term }: { text: string; term?: string }) {
  if (!term?.trim()) return text;
  const keyword = term.trim();
  const index = text.toLowerCase().indexOf(keyword.toLowerCase());
  if (index < 0) return text;
  return <>{text.slice(0, index)}<mark>{text.slice(index, index + keyword.length)}</mark>{text.slice(index + keyword.length)}</>;
}

export function AdvancedSearch({ api, initial, archived, threads, official, planner, close, open }: {
  api: Api; initial: string; archived: boolean; threads: Thread[]; official: boolean; planner: CodexProfile;
  close: () => void; open: (hit: SearchHit, archived: boolean) => void;
}) {
  const [query, setQuery] = useState<Query>({ term: initial, folder: "", archived, profile: "all", scope: "content" });
  const [next, setNext] = useState<Pagination>();
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searched, setSearched] = useState<Query>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [prompt, setPrompt] = useState("");
  const [assistant, setAssistant] = useState(planner);
  const [chat, setChat] = useState<Exchange[]>([]);
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [close]);
  useEffect(() => () => controller.current?.abort(), []);

  async function run(mode: "search" | "more" | "assistant") {
    if (busy) return;
    if (mode !== "more" && query.since !== undefined && query.until !== undefined && query.since >= query.until) {
      setError("起始日期不能晚于截止日期");
      return;
    }
    const more = mode === "more" ? next : undefined;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(mode);
    setError("");
    try {
      let current = more?.query ?? query;
      if (mode === "assistant") {
        if (!prompt.trim()) return;
        const plan = await api<{ reply: string; term: string; folder: string }>("/api/search/assistant", {
          method: "POST", signal: abort.signal,
          body: JSON.stringify({ profile: assistant, messages: [...chat.map(x => x.prompt), prompt].slice(-5) }),
        });
        setChat(old => [...old.slice(-3), { prompt, answer: plan.reply }]);
        setPrompt("");
        current = { ...current, term: plan.term, folder: plan.folder || current.folder, scope: "content" };
        setQuery(current);
        if (!current.term && !current.folder) return;
        setBusy("search");
      }
      if (!more) { setHits([]); setNext(undefined); setSearched(current); }
      const accounts: CodexProfile[] = current.profile === "all" ? official ? ["api", "official"] : ["api"] : [current.profile];
      const cursors: Pagination["cursors"] = {};
      const errors: string[] = [];
      await Promise.all(accounts.map(async profile => {
        const cursor = more?.cursors[profile];
        if (more && !cursor) return;
        try {
          const page = await api<SearchPage>("/api/search/threads", {
            method: "POST", signal: abort.signal, body: JSON.stringify({ ...current, profile, cursor }),
          });
          if (page.nextCursor) cursors[profile] = page.nextCursor;
          setHits(old => Array.from(new Map([...old, ...page.hits].map(h => [h.id, h])).values())
            .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")));
        } catch (reason) {
          if (cursor) cursors[profile] = cursor;
          errors.push((profile === "api" ? "API · " : "官方 · ") + (reason as Error).message);
        }
      }));
      setNext(Object.keys(cursors).length ? { query: current, cursors } : undefined);
      setError(errors.join(" / "));
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(""); }
  }

  return <div className="modal-overlay" role="dialog" aria-label="高级搜索" aria-modal="true">
    <section className="new-thread-dialog advanced-search">
      <header><h2><Search size={18}/>高级搜索</h2><button className="icon-button" aria-label="关闭搜索" onClick={close}><X size={18}/></button></header>
      <div className="new-thread-body">
        <form onSubmit={e => { e.preventDefault(); void run("search"); }}>
          <fieldset disabled={!!busy}>
            <div className="search-line">
              <input autoFocus maxLength={240} value={query.term} aria-label="关键词" placeholder="搜索对话正文或标题" onChange={e => setQuery({ ...query, term: e.target.value })}/>
              <button className="primary-button">搜索</button>
            </div>
            <div className="search-line">
              <Folder size={16}/>
              <input list="recent-folders" maxLength={1024} value={query.folder} aria-label="文件夹筛选" placeholder="文件夹名称或路径片段，含子目录" onChange={e => setQuery({ ...query, folder: e.target.value })}/>
              <datalist id="recent-folders">{Array.from(new Set(threads.map(t => t.cwd).filter(Boolean))).map(dir => <option key={dir} value={dir}/>)}</datalist>
            </div>
            <div className="search-options">
              <select aria-label="搜索范围" value={query.scope} onChange={e => setQuery({ ...query, scope: e.target.value as Query["scope"] })}>
                <option value="content">对话正文</option><option value="title">仅标题</option>
              </select>
              <select aria-label="筛选账号" value={query.profile} onChange={e => setQuery({ ...query, profile: e.target.value as Query["profile"] })}>
                <option value="all">全部账号</option><option value="api">API 账号</option><option value="official">官方账号</option>
              </select>
              <select aria-label="归档状态" value={String(query.archived)} onChange={e => setQuery({ ...query, archived: e.target.value === "true" })}>
                <option value="false">最近线程</option><option value="true">已归档</option>
              </select>
            </div>
            <label className="search-line">更新于
              <input type="date" aria-label="起始日期" onChange={e => setQuery({ ...query, since: e.target.value ? new Date(e.target.value + "T00:00").getTime() : undefined })}/>
              至<input type="date" aria-label="截止日期" onChange={e => {
                const end = new Date(e.target.value + "T00:00");
                setQuery({ ...query, until: e.target.value ? end.setDate(end.getDate() + 1) : undefined });
              }}/>
            </label>
          </fieldset>
        </form>
        <details className="search-chat">
          <summary><Sparkles size={15}/> 用 Codex 帮我找</summary>
          <small>仅向所选模型发送最近 5 条搜索提示，消耗该账号额度。历史命中片段只在本机检索。</small>
          {chat.map((x, i) => <div key={i}><p>{x.prompt}</p><span>{x.answer}</span></div>)}
          <form className="search-line" onSubmit={e => { e.preventDefault(); void run("assistant"); }}>
            <select aria-label="搜索助手账号" value={assistant} disabled={!!busy} onChange={e => { setAssistant(e.target.value as CodexProfile); setChat([]); }}>
              <option value="api">API</option><option value="official">官方</option>
            </select>
            <input disabled={!!busy} maxLength={800} placeholder={chat.length ? "继续补充线索…" : "例如，之前修 PDF 翻页的对话"} aria-label="搜索提示" value={prompt} onChange={e => setPrompt(e.target.value)}/>
            <button className="primary-button" aria-label="发送搜索提示" disabled={!prompt.trim() || !!busy}><ArrowUp size={16}/></button>
          </form>
        </details>
        {error && <div className="file-error" role="alert">{error}</div>}
        <small role="status">{busy ? busy === "assistant" ? "Codex 正在整理搜索条件…" : "正在检索…" :
          searched ? hits.length ? "已找到 " + hits.length + " 个线程" : next ? "本页无匹配，仍有更多历史" : "未找到匹配线程" : "可单独按目录或日期筛选。正文包含用户消息和 Codex 回复。"}</small>
        {hits.map(hit => <button type="button" className="search-hit" key={hit.id} onClick={() => open(hit, !!searched?.archived)}>
          <strong><Highlight text={hit.title} term={searched?.term}/></strong>
          <small>{hit.profile === "official" ? "官方" : "API"} · {hit.updatedAt ? new Date(hit.updatedAt).toLocaleDateString() : ""} · {hit.cwd}</small>
          {hit.snippet && <span><Highlight text={hit.snippet} term={searched?.term}/></span>}
        </button>)}
        {next && <button className="secondary-button" disabled={!!busy} onClick={() => void run("more")}>加载更多匹配</button>}
      </div>
    </section>
  </div>;
}

import type { SearchInput, SearchHit, SearchPage } from "./searchTypes.js";
import { summaryFromRaw, type CodexProcess } from "./codex.js";
import type { ThreadSummary } from "./types.js";

function normalize(value: string) {
  return value.replaceAll("\\", "/").toLowerCase();
}

export async function searchPage(server: CodexProcess, input: SearchInput,
  remember: (thread: ThreadSummary) => void): Promise<SearchPage> {
  const { term, scope, folder, since, until, profile, archived } = input;
  const hits: SearchHit[] = [];
  let cursor = input.cursor;
  // Bound the work even for selective folder filters. The next page can be empty.
  for (let page = 0; page < 3; page++) {
    const params = { cursor, archived, searchTerm: term || undefined };
    const content = term && scope === "content";
    const result = content
      ? await server.request("thread/search", { ...params, sortKey: "updated_at", limit: 50 }, 20000) as {
        data: { thread: unknown; snippet: string }[]; nextCursor?: string | null;
      }
      : await server.listThreadPage(params);
    const rows = "threads" in result ? result.threads.map(thread => ({ thread, snippet: "" }))
      : result.data.map(row => ({ thread: summaryFromRaw(row.thread), snippet: row.snippet ?? "" }));
    for (const { thread, snippet } of rows) {
      const { id, cwd, title, updatedAt } = thread;
      if (!id || (folder && !normalize(cwd ?? "").includes(normalize(folder)))) continue;
      const at = Date.parse(updatedAt ?? "");
      if ((since !== undefined && !(at >= since)) || (until !== undefined && !(at < until))) continue;
      remember(thread);
      hits.push({ id, cwd, title: title.slice(0, 300), updatedAt, profile, snippet: snippet.slice(0, 640) });
    }
    if (!result.nextCursor || cursor === result.nextCursor) return { hits, nextCursor: null };
    cursor = result.nextCursor;
    if (hits.length) break;
  }
  return { hits, nextCursor: cursor ?? null };
}

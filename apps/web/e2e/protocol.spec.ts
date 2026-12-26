import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const thread = { id: "test-thread", title: "Protocol regression", cwd: "/tmp", status: "completed", canRetry: true };
const snapshot = { thread, items: [{ id: "user", kind: "user", text: "Original prompt" }, { id: "agent", kind: "agent", text: "Original answer", status: "final_answer" }], pendingRequests: [] };
const origin = "http://10.0.0.123:8787";

async function openConsole(page: Page, onSend: (action: Record<string, unknown>, emit: (value: unknown) => void) => void, initialSnapshot: typeof snapshot & { historyDetail?: "summary" } = snapshot) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(`${origin}/**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith("/api/")) {
      const data = pathname === "/api/auth/me" ? { authenticated: true } : pathname === "/api/threads" ? [thread] : pathname.endsWith("/goal") ? { goal: null, supported: true, canControl: true } : pathname.startsWith("/api/threads/") ? initialSnapshot : pathname === "/api/models" ? [] : pathname === "/api/fs/list" ? { path: "/tmp", root: "/tmp", parent: null, entries: [] } : [];
      await route.fulfill({ json: { ok: true, data } });
      return;
    }
    const filename = pathname === "/" ? "index.html" : pathname.slice(1);
    const buildDir = process.env.CODEX_CONSOLE_BUILD_DIR ?? process.cwd();
    const contentType = filename.endsWith(".js") ? "text/javascript" : filename.endsWith(".css") ? "text/css" : filename.endsWith(".html") ? "text/html" : "application/octet-stream";
    try { await route.fulfill({ body: await readFile(path.join(buildDir, "dist/web", filename)), contentType }); }
    catch { await route.fulfill({ status: 404 }); }
  });
  let latestSocket: { send: (message: string) => void };
  let latestSnapshot = initialSnapshot;
  const emit = (value: unknown) => {
    const event = value as { type?: string; snapshot?: typeof snapshot };
    if (event.type === "thread_snapshot" && event.snapshot) latestSnapshot = event.snapshot;
    latestSocket.send(JSON.stringify(value));
  };
  await page.routeWebSocket(`${origin.replace("http", "ws")}/ws`, (socket) => {
    latestSocket = socket;
    socket.onMessage((raw) => {
      const action = JSON.parse(String(raw));
      if (action.type === "subscribe_thread") socket.send(JSON.stringify({ type: "thread_snapshot", snapshot: latestSnapshot }));
      else onSend(action, emit);
    });
  });
  await page.goto(origin);
  await expect(page.getByRole("button", { name: "编辑并重新发送最近消息", exact: true })).toBeVisible();
  expect(await page.evaluate(() => typeof crypto.randomUUID)).toBe("undefined");
  return errors;
}

test("loads the newest process page first, including when automatic reading failed", async ({page}) => {
  const data = { ...snapshot, items: [{ ...snapshot.items[0]!, turnId: "turn", deferredProcess: true, recentProcessState: "failed" }, snapshot.items[1]!] };
  await openConsole(page, () => {}, data);
  await page.route("**/process/turn*", route => {
    const query = new URL(route.request().url()).searchParams;
    const command = query.get("direction") === "older" && !query.has("cursor") ? "newest" : "stale";
    return route.fulfill({ json: { ok: true, data: { items: [{ id: "cmd", kind: "command", command }], nextCursor: null } } });
  });
  await page.getByRole("button", { name: "重新读取最新执行过程" }).click();
  await expect(page.locator(".command-card")).toContainText("newest");
});

test("reconnect replaces a large timeline with a short summary and then the newest live tail", async ({ page }) => {
  let emit = (_event: unknown) => {};
  const history = Array.from({ length: 500 }, (_, i) => ({ id: "m" + i, kind: "agent", status: "commentary", text: "Step " + i }));
  const errors = await openConsole(page, (_action, send) => { emit = send; }, { ...snapshot, items: [...history, ...snapshot.items] });
  await resend(page);
  const active = { ...thread, status: "running", historyMode: "paginated", activeTurnId: "turn" };
  const user = { ...snapshot.items[0], turnId: "turn", deferredProcess: true };
  const update = (items: unknown[]) => emit({ type: "thread_snapshot", snapshot: { thread: active, items, pendingRequests: [] } });
  update([{ ...user, recentProcessState: "loading" }, snapshot.items[1]]);
  await expect(page.getByRole("status").filter({ hasText: "正在读取最新执行记录" })).toBeVisible();
  update([{ ...user, deferredProcessCursor: "older" }, snapshot.items[1], { id: "cmd", turnId: "turn", kind: "command", command: "latest command" }]);
  await expect(page.locator(".command-card")).toContainText("latest command");
  await expect(page.locator(".final-agent-message, .command-card").last()).toHaveClass(/command-card/);
  await expect(page.getByText("正在读取最新执行记录…")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("loads older process only when expanded, including the second page", async ({page}) => {
  const data = { ...snapshot, items: [{ ...snapshot.items[0]!, turnId: "turn", deferredProcess: true, linkedProcess: true }, snapshot.items[1]!] };
  await openConsole(page, () => {}, data);
  let calls = 0;
  await page.route("**/process/turn*", route => {
    const more = new URL(route.request().url()).searchParams.has("cursor");
    calls++;
    return route.fulfill({json:{ok:true,data:{items:[{id:String(calls),kind:"command",command:more ? "date" : "pwd"}], nextCursor:more ? null : "next"}}});
  });
  await expect(page.getByRole("button", {name:"展开执行过程"})).toBeVisible();
  expect(calls).toBe(0);
  await page.getByRole("button", {name:"展开执行过程"}).click();
  await expect(page.getByText(/来自原会话/)).toBeVisible();
  await page.getByRole("button", {name:"加载更多执行明细"}).click();
  await expect(page.locator(".command-card")).toHaveCount(2);
  await expect(page.locator(".command-card").first()).toContainText("date");
  await expect(page.locator(".command-card").last()).toContainText("pwd");
  expect(calls).toBe(2);
});

test("a summary snapshot opens the conversation and explains unavailable execution details", async ({ page }) => {
  const errors = await openConsole(page, () => {}, { ...snapshot, historyDetail: "summary" });
  await expect(page.locator(".user-message")).toContainText("Original prompt");
  await expect(page.locator(".final-agent-message")).toContainText("Original answer");
  await expect(page.getByRole("status").filter({ hasText: "部分历史执行明细暂不可用" })).toBeVisible();
  await expect(page.getByText("正在加载线程")).toHaveCount(0);
  expect(errors).toEqual([]);
});

async function resend(page: Page) {
  await page.getByRole("button", { name: "编辑并重新发送最近消息", exact: true }).click();
  await page.locator("textarea").fill("Revised prompt");
  await page.locator("textarea").press("Control+Enter");
}

test("failed resend over LAN HTTP shows an error without blanking the app", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await openConsole(page, (_action, emit) => emit({ type: "error", threadId: thread.id, error: { code: "action_failed", message: "Rollback failed" } }));
  await resend(page);
  await expect(page.locator(".timeline-error-card")).toContainText("Rollback failed");
  await expect(page.locator("textarea")).toHaveValue("Revised prompt");
  await expect(page.locator(".app-shell")).toBeVisible();
  expect(errors).toEqual([]);
});

test("legacy resend follows its replacement branch and receives the final reply", async ({ page }) => {
  const errors = await openConsole(page, (_action, emit) => {
    const replacement = { ...thread, id: "branch" };
    emit({ type: "thread_snapshot", replacesThreadId: thread.id, snapshot: { thread: replacement, items: [], pendingRequests: [] } });
    emit({ type: "thread_event", threadId: replacement.id, event: { method: "turn/started", params: { turn: { id: "new-turn" } } } });
    emit({ type: "thread_event", threadId: replacement.id, event: { method: "item/completed", params: { item: { id: "new-user", type: "userMessage", content: [{ type: "text", text: "Revised prompt" }] } } } });
    emit({ type: "thread_event", threadId: replacement.id, event: { method: "item/completed", params: { item: { id: "new-agent", type: "agentMessage", text: "Revised answer", phase: "final_answer" } } } });
    emit({ type: "thread_event", threadId: replacement.id, event: { method: "turn/completed", params: { turn: { id: "new-turn", status: "completed" } } } });
  });
  await resend(page);
  await expect(page.locator(".final-agent-message")).toContainText("Revised answer");
  await expect(page.locator(".user-message")).toContainText("Revised prompt");
  expect(errors).toEqual([]);
});

test("current plan, nested token usage and structured file changes render safely", async ({ page }) => {
  const errors = await openConsole(page, (_action, emit) => {
    const event = (method: string, params: unknown) => emit({ type: "thread_event", threadId: thread.id, event: { method, params } });
    event("turn/plan/updated", { plan: [{ step: "Inspect protocol", status: "completed" }] });
    event("thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 150, inputTokens: 100, outputTokens: 50 }, last: {} } });
    event("item/completed", { item: { type: "fileChange", id: "file", status: "completed", changes: [{ path: "/tmp/test.ts", kind: { type: "update", move_path: null }, diff: "test diff" }] } });
  });
  await resend(page);
  await page.locator(".context-desktop").getByRole("button", { name: "Plan", exact: true }).click();
  await expect(page.locator(".context-desktop .plan-step")).toContainText("Inspect protocol");
  await expect(page.locator(".context-desktop .step-check")).toHaveClass(/completed/);
  await page.locator(".context-desktop").getByRole("button", { name: "Usage", exact: true }).click();
  await expect(page.locator(".context-desktop .usage-row").filter({ hasText: "总量" })).toContainText("150");
  await page.locator(".context-desktop").getByRole("button", { name: "Files", exact: true }).click();
  await expect(page.locator(".app-shell")).toBeVisible();
  expect(errors).toEqual([]);
});

test("0.169 lifecycle timestamps survive completion and snapshot hydration", async ({ page }) => {
  let emit = (_event: unknown) => {};
  const errors = await openConsole(page, (_action, send) => { emit = send; });
  await resend(page);
  const startedAtMs = Date.UTC(2026, 10, 18, 1, 2, 3);
  const event = (method: string, params: unknown) => emit({ type: "thread_event", threadId: thread.id, event: { method, params, receivedAt: "2026-11-18T10:00:00Z" } });
  event("item/started", { startedAtMs, item: { id: "timed", type: "agentMessage", text: "", phase: "final_answer" } });
  const expected = await page.evaluate((milliseconds) => {
    const d = new Date(milliseconds); const pad = (value: number) => String(value).padStart(2, "0");
    return [d.getFullYear() % 100, d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join("-");
  }, startedAtMs);
  const message = page.locator('[data-item-id="timed"]');
  await expect(message.locator(".message-meta")).toContainText(expected);
  event("item/completed", { completedAtMs: startedAtMs + 60000, item: { id: "timed", type: "agentMessage", text: "Timed reply", phase: "final_answer" } });
  await expect(message.locator(".prose")).toContainText("Timed reply");
  await expect(message.locator(".message-meta")).toContainText(expected);
  emit({ type: "thread_snapshot", snapshot: { thread, items: [{ id: "timed", kind: "agent", status: "final_answer", text: "Hydrated reply", createdAt: new Date(startedAtMs).toISOString() }], pendingRequests: [] } });
  await expect(message.locator(".prose")).toContainText("Hydrated reply");
  await expect(message.locator(".message-meta")).toContainText(expected);
  expect(errors).toEqual([]);
});

test("loads earlier pages before the existing tail without duplicating it", async ({page}) => {
  const data = { ...snapshot, items: [{ ...snapshot.items[0]!, turnId: "turn", deferredProcess: true, deferredProcessCursor: "before+tail" }, snapshot.items[1]!] };
  await openConsole(page, () => {}, data);
  const queries: string[] = [];
  await page.route("**/process/turn*", route => {
    const query = new URL(route.request().url()).searchParams;
    queries.push(query.get("direction") + ":" + query.get("cursor"));
    const first = queries.length === 1;
    return route.fulfill({json:{ok:true,data:{items:[{id:String(queries.length),kind:"command",command:first ? "date" : "pwd"}],nextCursor:first ? "before" : null}}});
  });
  await page.getByRole("button", { name: "展开更早的执行过程" }).click();
  await page.getByRole("button", { name: "加载更多执行明细" }).click();
  await expect(page.locator(".command-card")).toHaveCount(2);
  await expect(page.locator(".command-card").first()).toContainText("pwd");
  expect(queries).toEqual(["older:before+tail","older:before"]);
});

import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const origin = "http://10.0.0.123:8787";
const thread = { id: "capabilities", title: "Capabilities", cwd: "/tmp", status: "completed", model: "test-model", canRetry: true, runtimeSettings: { sandbox: "readOnly", approvalPolicy: "on-request", model: "test-model", effort: "medium", serviceTier: "default", mode: "default" } };
const model = { id: "test", model: "test-model", displayName: "Test", isDefault: true, inputModalities: ["text"], supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }, { reasoningEffort: "high", description: "" }], serviceTiers: [{ id: "priority", name: "Fast", description: "" }] };

async function open(page: Page, children = false, address = origin) {
  const origin = address;
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  const mutations: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const actions: Record<string, unknown>[] = [];
  let send = (_event: unknown) => {};
  let queue = [{ id: "q1", text: "First queued", model: "test-model", attachments: [{ name: "note.txt", kind: "file", size: 4 }] }, { id: "q2", text: "Second queued", attachments: [] }];
  let snapshot = { thread: { ...thread }, items: [{ id: "u", kind: "user", text: "Initial prompt" }], pendingRequests: [], tokenUsage: { total: 90000, input: 80000, output: 10000, cachedInput: 70000, reasoningOutput: 2000, last: { total: 30000 }, modelContextWindow: 100000 } };
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request(); const url = new URL(request.url()); const method = request.method();
    if (url.pathname.startsWith("/api/")) {
      let data: unknown = [];
      if (method !== "GET") mutations.push({ url: url.pathname, method, body: request.postDataJSON() ?? {} });
      if (url.pathname === "/api/auth/me") data = { authenticated: true };
      else if (url.pathname === "/api/models") data = [model, { ...model, id: "other", model: "other-model", isDefault: false }];
      else if (url.pathname === "/api/threads") data = { threads: [snapshot.thread], nextCursor: url.searchParams.has("cursor") ? null : "next" };
      else if (url.pathname.endsWith("/goal")) data = { goal: null, supported: true, canControl: true };
      else if (url.pathname.endsWith("/permissions") && method === "PATCH") {
        const patch = request.postDataJSON();
        const previous = snapshot.thread.runtimeSettings;
        const sandbox = ({ "danger-full-access": "dangerFullAccess", "workspace-write": "workspaceWrite", "read-only": "readOnly" } as Record<string, string>)[patch.sandbox] ?? previous.sandbox;
        data = snapshot.thread.runtimeSettings = { ...previous, sandbox, approvalPolicy: patch.approvalPolicy ?? previous.approvalPolicy };
      }
      else if (url.pathname.endsWith("/queue")) {
        if (method === "PATCH") { const body = request.postDataJSON(); if (body.action === "edit") queue = queue.map((entry) => entry.id === body.id ? { ...entry, text: body.text } : entry); if (body.action === "delete") queue = queue.filter((entry) => entry.id !== body.id); if (body.action === "reorder") queue = body.ids.map((id: string) => queue.find((entry) => entry.id === id)!); send({ type: "turn_queue_state", threadId: thread.id, queue }); } data = queue;
      } else if (url.pathname.endsWith("/compact")) { send({ type: "thread_event", threadId: thread.id, event: { method: "thread/compacted", params: {} } }); data = null; }
      else if (url.pathname.endsWith("/name")) { snapshot.thread.title = request.postDataJSON().name; data = null; }
      else if (url.pathname.endsWith("/fork")) data = { ...snapshot, thread: { ...snapshot.thread, id: "branch" } };
      else if (url.pathname === "/api/runtime/status") data = { quotas: { available: true, ordinaryUsageAllowed: false, entries: [{ id: "codex", name: "Codex", primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 1800000000 } }] }, mcp: { available: true, entries: [{ id: "m", name: "Local MCP", status: "connected", toolCount: 3 }] }, skills: { available: true, entries: [{ id: "s", name: "Test skill", status: "enabled", path: "/tmp/SKILL.md" }] }, plugins: { available: false, error: "提供商不支持", entries: [] }, hooks: { available: true, entries: [{ id: "h", name: "sessionStart", status: "trusted" }] } };
      else if (url.pathname.endsWith("/subagents")) data = children ? [
        { id: "ada", name: "Ada", task: "Inspect tests", status: "running" },
        { id: "bob", name: "Bob", task: "Read docs", status: "idle" },
      ] : [];
      else if (url.pathname.endsWith("/subagents/ada")) data = { id: "ada", status: "running", model: "demo", progress: "Checking **tests**", actions: [{ label: "npm test" }] };
      else if (url.pathname.endsWith("/subagents/bob")) data = { id: "bob", status: "completed", message: "Docs **ready**", actions: [] };
      else if (url.pathname.startsWith("/api/threads/")) data = snapshot;
      else if (url.pathname === "/api/fs/list") data = { path: "/tmp", root: "/tmp", parent: null, entries: [] };
      await route.fulfill({ json: { ok: true, data } }); return;
    }
    const filename = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const contentType = filename.endsWith(".js") ? "text/javascript" : filename.endsWith(".css") ? "text/css" : filename.endsWith(".html") ? "text/html" : "application/octet-stream";
    try { await route.fulfill({ body: await readFile(path.join(process.env.CODEX_CONSOLE_BUILD_DIR ?? process.cwd(), "dist/web", filename)), contentType }); } catch { await route.fulfill({ status: 404 }); }
  });
  await page.routeWebSocket(`${origin.replace("http", "ws")}/ws`, (socket) => {
    send = (event) => socket.send(JSON.stringify(event));
    socket.onMessage((raw) => { const action = JSON.parse(String(raw)); actions.push(action); if (action.type === "subscribe_thread") { send({ type: "thread_snapshot", snapshot: action.threadId === "branch" ? { ...snapshot, thread: { ...snapshot.thread, id: "branch" } } : snapshot }); send({ type: "turn_queue_state", threadId: action.threadId, queue }); } });
  });
  await page.goto(origin); await expect(page.locator(".user-message")).toContainText("Initial prompt");
  const panel = page.locator(".context-panel:visible");
  const tab = async (label: string) => { if ((await page.viewportSize())!.width < 1121) await page.getByRole("button", { name: "切换上下文侧栏", exact: true }).click(); await panel.getByRole("button", { name: label, exact: true }).click(); };
  return { errors, mutations, actions, emit: (event: unknown) => send(event), panel, tab };
}

test("mouse dragging resizes and remembers both desktop sidebars", async ({ page }) => {
  await open(page);
  const left = page.getByRole("separator", { name: "调整线程侧栏宽度" });
  const right = page.getByRole("separator", { name: "调整上下文侧栏宽度" });
  const drag = async (handle: typeof left, offset: number, sidebar: string, expected: number) => {
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + offset, y, { steps: 5 });
    await expect.poll(() => page.locator(sidebar).evaluate((node) => node.getBoundingClientRect().width)).toBe(expected);
    await page.mouse.up();
  };

  await drag(left, 100, "#thread-sidebar", 392);
  await drag(right, -110, "#context-sidebar", 460);
  await page.getByRole("button", { name: "收起线程侧栏" }).click();
  await expect(left).toBeHidden();
  await page.getByRole("button", { name: "打开线程侧栏" }).click();
  await page.getByRole("button", { name: "收起上下文侧栏" }).click();
  await expect(right).toBeHidden();
  await page.getByRole("button", { name: "切换上下文侧栏" }).click();
  await page.reload();
  await expect(page.locator("#thread-sidebar")).toHaveCSS("width", "392px");
  await expect(page.locator("#context-sidebar")).toHaveCSS("width", "460px");

  await page.setViewportSize({ width: 1121, height: 900 });
  await expect(page.locator(".main-column")).toHaveCSS("width", "421px");
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(left).toBeVisible();
  await expect(right).toBeHidden();
  await expect(page.locator(".main-column")).toHaveCSS("width", "420px");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(left).toBeHidden();
  await page.getByRole("button", { name: "打开线程列表" }).click();
  await expect(page.getByRole("button", { name: "关闭侧栏" })).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator("#thread-sidebar")).toHaveCSS("width", "392px");
  await expect(page.locator("#context-sidebar")).toHaveCSS("width", "460px");
});

test("desktop sidebar separators support keyboard resizing within their bounds", async ({ page }) => {
  await open(page);
  const right = page.getByRole("separator", { name: "调整上下文侧栏宽度" });
  await right.focus();
  await right.press("ArrowLeft");
  await expect(page.locator("#context-sidebar")).toHaveCSS("width", "366px");
  await right.press("Home");
  await right.press("ArrowRight");
  await expect(page.locator("#context-sidebar")).toHaveCSS("width", "260px");
  await right.press("End");
  await right.press("ArrowLeft");
  await expect(page.locator("#context-sidebar")).toHaveCSS("width", "510px");
});

test("queue edits preserve attachments and support reorder and cancellation", async ({ page }) => {
  const { panel, tab, mutations, errors } = await open(page); await tab("队列");
  await expect(panel).toContainText("First queued"); await expect(panel).toContainText("note.txt");
  await panel.getByRole("button", { name: "编辑指令 1", exact: true }).click();
  await panel.getByRole("textbox", { name: "编辑排队指令", exact: true }).fill("Edited queued");
  await panel.getByRole("button", { name: "保存指令", exact: true }).click();
  await expect(panel).toContainText("Edited queued"); await expect(panel).toContainText("note.txt");
  await panel.getByRole("button", { name: "下移指令 1", exact: true }).click();
  await expect(panel.locator(".queue-entry").first()).toContainText("Second queued");
  await panel.getByRole("button", { name: "取消指令 1", exact: true }).click();
  await expect(panel.locator(".queue-entry")).toHaveCount(1);
  expect(mutations.map((entry) => entry.body.action)).toEqual(["edit", "reorder", "delete"]); expect(errors).toEqual([]);
});

test("native next-turn settings and runtime rerouting remain distinct", async ({ page }) => {
  const { actions, emit, errors } = await open(page);
  await page.getByRole("button", { name: "下一轮执行设置", exact: true }).click();
  await page.getByLabel("推理强度", { exact: true }).selectOption("high");
  await page.getByLabel("服务速度", { exact: true }).selectOption("priority");
  await page.getByLabel("执行模式", { exact: true }).selectOption("plan");
  await page.locator(".composer textarea").fill("Use plan mode"); await page.getByRole("button", { name: "发送", exact: true }).click();
  expect(actions.at(-1)).toMatchObject({ type: "start_turn", model: "test-model", effort: "high", serviceTier: "priority", mode: "plan" });
  emit({ type: "thread_event", threadId: thread.id, event: { method: "model/rerouted", params: { fromModel: "test-model", toModel: "actual-model", reason: "capacity" } } });
  await expect(page.locator(".thread-meta")).toContainText("actual-model");
  await expect(page.getByLabel("消息模型", { exact: true })).toHaveValue("test-model"); expect(errors).toEqual([]);
});

test("cancelling a queued instruction removes its optimistic conversation message", async ({ page }) => {
  const { actions, emit, panel, tab, errors } = await open(page);
  emit({ type: "thread_activity", activity: { threadId: thread.id, status: "running", activitySource: "external", activeTurnId: "external-turn" } });
  await page.locator(".composer textarea").fill("First queued"); await page.getByRole("button", { name: "发送", exact: true }).click();
  expect(actions.at(-1)).toMatchObject({ type: "queue_turn", text: "First queued" });
  emit({ type: "turn_queued", threadId: thread.id, queuedId: "q1", text: "First queued" });
  await expect(page.locator(".queued-message-label")).toHaveText("待执行指令");
  await tab("队列"); await panel.getByRole("button", { name: "取消指令 1", exact: true }).click();
  await expect(page.locator(".queued-message-label")).toHaveCount(0);
  await expect(page.locator(".user-message")).toHaveCount(1); expect(errors).toEqual([]);
});

test("context pressure, safe compaction and read-only statuses work on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel, tab, emit, errors, mutations } = await open(page); await tab("Usage");
  await expect(panel.locator(".usage-total")).toHaveText("30%"); await expect(panel.getByRole("button", { name: "压缩上下文", exact: true })).toBeDisabled();
  emit({ type: "turn_queue_state", threadId: thread.id, queue: [] });
  page.once("dialog", (dialog) => dialog.accept()); await panel.getByRole("button", { name: "压缩上下文", exact: true }).click();
  await expect(panel).toContainText("上下文压缩完成");
  await panel.getByRole("button", { name: "状态", exact: true }).click();
  await expect(panel).toContainText("Local MCP"); await expect(panel).toContainText("Test skill"); await expect(panel).toContainText("sessionStart"); await expect(panel).toContainText("提供商不支持"); await expect(panel).toContainText("当前不允许");
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: path.join(process.env.CODEX_CONSOLE_BUILD_DIR ?? "/tmp", "mobile-capabilities.png") });
  expect(mutations.some((entry) => entry.url.endsWith("/compact"))).toBe(true); expect(errors).toEqual([]);
});

test("rename, fork, archived list and restore are wired", async ({ page }) => {
  const { errors, mutations } = await open(page);
  await page.getByRole("button", { name: "线程操作", exact: true }).click();
  await page.getByLabel("线程名称", { exact: true }).fill("Renamed thread"); await page.getByRole("button", { name: "保存名称", exact: true }).click();
  await expect(page.locator(".topbar-title")).toContainText("Renamed thread");
  await expect(page).toHaveTitle("codex-Renamed thread");
  await page.getByRole("button", { name: "线程操作", exact: true }).click(); await page.getByRole("button", { name: "创建对话分支", exact: true }).click();
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.locator(".drawer-bottom").getByRole("button", { name: "归档", exact: true }).click(); await expect(page.locator(".drawer-section-label")).toContainText("归档线程");
  await page.locator(".thread-row").first().click(); await page.getByRole("button", { name: "线程操作", exact: true }).click(); await page.getByRole("button", { name: "恢复归档线程", exact: true }).click();
  await expect(page.locator(".drawer-section-label")).toContainText("最近线程");
  expect(mutations.map((entry) => entry.url.split("/").at(-1))).toEqual(["name", "fork", "unarchive"]); expect(errors).toEqual([]);
});

test("structured agent, search, image and tool timing cards render safely", async ({ page }) => {
  const { emit, errors } = await open(page);
  const event = (item: unknown) => emit({ type: "thread_event", threadId: thread.id, event: { method: "item/completed", params: { item } } });
  event({ id: "a", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["child"], agentsStates: { child: { status: "completed", message: "Agent done" } } });
  event({ id: "s", type: "webSearch", query: "Codex docs", results: [{ url: "https://example.com", title: "Search result" }, { url: "javascript:alert(1)", title: "unsafe" }] });
  event({ id: "i", type: "imageGeneration", result: "data:image/png;base64,YWJj", status: "completed" });
  event({ id: "c", type: "commandExecution", command: "false", exitCode: 1, durationMs: 1500 });
  await page.getByRole("button", { name: /展开执行过程/ }).click();
  await expect(page.locator(".structured-card")).toHaveCount(3);
  await page.locator(".structured-card").first().locator("summary").click(); await expect(page.getByRole("button", { name: "打开子线程：child", exact: true })).toBeVisible();
  await page.locator(".structured-card").nth(1).locator("summary").click(); await expect(page.getByRole("link", { name: "Search result", exact: true })).toBeVisible(); await expect(page.getByRole("link", { name: "unsafe", exact: true })).toHaveCount(0);
  await expect(page.locator(".tool-image")).toHaveAttribute("src", "data:image/png;base64,YWJj");
  await page.locator(".command-card summary").click(); await expect(page.locator(".tool-metadata")).toContainText("退出码 1"); expect(errors).toEqual([]);
});

test("expanding execution details stays open as a long running thread receives new actions", async ({ page }) => {
  const { emit, errors } = await open(page);
  const items = Array.from({ length: 361 }, (_, index) => ({ id: `reason-${index}`, kind: "reasoning", title: "Reasoning", text: `Step ${index}` }));
  emit({ type: "thread_snapshot", snapshot: { thread, items, pendingRequests: [] } });
  emit({ type: "thread_activity", activity: { threadId: thread.id, status: "running", activeTurnId: "turn-long", canInterrupt: true, activitySource: "console" } });

  const toggle = page.getByRole("button", { name: /展开执行过程/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(page.getByRole("button", { name: /收起执行过程/ })).toHaveAttribute("aria-expanded", "true");

  emit({ type: "thread_event", threadId: thread.id, event: { method: "item/completed", params: { item: { id: "new-action", type: "commandExecution", command: "printf done", status: "completed" } } } });
  await expect(page.getByRole("button", { name: /收起执行过程/ })).toHaveAttribute("aria-expanded", "true");
  expect(errors).toEqual([]);
});

test("manually expanded process stays visible across reload and history hydration", async ({ page }) => {
  const { emit, errors } = await open(page);
  const history = { type: "thread_snapshot", snapshot: { thread, pendingRequests: [], items: [
    { id: "u", kind: "user", text: "Initial prompt" },
    { id: "cmd", kind: "command", command: "printf done" },
    { id: "a", kind: "agent", text: "Done", status: "final_answer" },
  ] } };
  emit(history);
  await page.getByRole("button", { name: /展开执行过程/ }).click();
  await expect(page.locator(".command-card")).toBeVisible();
  await page.reload();
  await expect(page.locator(".user-message")).toContainText("Initial prompt");
  emit(history);
  await expect(page.locator(".command-card")).toBeVisible();
  await expect(page.locator(".command-card")).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("tablet dark theme context drawer keeps queue controls accessible", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  const { panel, tab, errors } = await open(page);
  await page.getByRole("button", { name: "切换到深色主题", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await tab("队列"); await expect(panel.getByRole("button", { name: "编辑指令 1", exact: true })).toBeVisible();
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
});

for (const mobile of [true, false]) test(`edit current thread permissions in place on ${mobile ? "mobile" : "desktop"}`, async ({ page }) => {
  if (mobile) await page.setViewportSize({ width: 375, height: 760 });
  const { errors, mutations, actions } = await open(page);
  const draft = page.locator(".composer textarea");
  await draft.fill("Keep this unsent");
  const trigger = page.getByRole("button", { name: "会话权限", exact: true });
  const dialog = page.getByRole("dialog", { name: "会话权限", exact: true });
  await page.getByRole("button", { name: "线程操作", exact: true }).click();
  await expect(trigger).toContainText("只读 · 按需审批");
  await trigger.click();
  await expect(dialog.getByLabel("沙箱")).toHaveValue("read-only");
  await expect(dialog.getByLabel("审批策略")).toHaveValue("on-request");
  const save = dialog.getByRole("button", { name: "保存权限" });
  await expect(save).toBeDisabled();
  await dialog.getByLabel("沙箱").selectOption("danger-full-access");
  await dialog.getByLabel("审批策略").selectOption("never");
  await expect(dialog).toContainText("可访问网络");
  await expect(dialog).toContainText("不会请求额外授权");
  await expect(dialog).toContainText("已排队的 2 条指令");
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(mutations).toEqual([{ method: "PATCH", url: "/api/threads/capabilities/permissions", body: { sandbox: "danger-full-access", approvalPolicy: "never" } }]);
  await expect(draft).toHaveValue("Keep this unsent");
  await expect(page.locator(".user-message")).toContainText("Initial prompt");
  await page.reload();
  await expect(page.locator(".user-message")).toContainText("Initial prompt");
  await page.getByRole("button", { name: "下一轮执行设置" }).click();
  await expect(trigger).toContainText("完全访问 · 不审批");
  await trigger.click();
  await dialog.getByLabel("审批策略").selectOption("untrusted");
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(mutations.at(-1)?.body).toEqual({ approvalPolicy: "untrusted" });
  expect(actions.every((action) => action.type === "subscribe_thread")).toBe(true);
  expect(errors).toEqual([]);
});

test("permission changes show conflicts and cannot modify a running external conversation", async ({ page }) => {
  const { emit } = await open(page);
  await page.route(`${origin}/api/threads/capabilities/permissions`, (route) =>
    route.fulfill({ status: 409, json: { ok: false, error: { message: "本机策略拒绝此操作" } } }));
  await page.getByRole("button", { name: "线程操作", exact: true }).click();
  await page.getByRole("button", { name: "会话权限", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "会话权限" });
  await dialog.getByLabel("沙箱").selectOption("workspace-write");
  await dialog.getByRole("button", { name: "保存权限" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("本机策略拒绝此操作");
  await dialog.getByRole("button", { name: "取消" }).click();
  emit({ type: "thread_activity", activity: { threadId: thread.id, status: "running", activitySource: "external", activeTurnId: "external" } });
  await page.getByRole("button", { name: "线程操作", exact: true }).click();
  await page.getByRole("button", { name: "会话权限", exact: true }).click();
  await expect(dialog.getByLabel("沙箱")).toHaveValue("read-only");
  await expect(dialog.getByLabel("沙箱")).toBeDisabled();
  await expect(dialog.getByRole("alert")).toContainText("其他 Codex 窗口");
});

test("wallpaper rejects portrait on desktop, covers without stretching, persists and falls back", async ({ page }) => {
  let calls = 0, offline = false;
  await page.route(/^https:\/\/www\.(loliapi\.com|dmoe\.cc)\//, async route => {
    calls++;
    if (offline) return route.abort();
    const dims = calls === 1 ? 'width="720" height="1280"' : 'width="1600" height="1000"';
    await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" ' + dims + '><rect width="100%" height="100%" fill="blue"/></svg>' });
  });
  const { errors } = await open(page);
  await page.getByRole("button", {name:"打开设置"}).click();
  await page.getByRole("button", {name:"浅色", exact:true}).click();
  await expect(page.getByRole("button", {name:"二次元"})).toHaveAttribute("aria-pressed","true");
  const img = page.locator(".wallpaper-layer img");
  await expect(img).toBeVisible();
  await expect(img).toHaveCSS("object-fit", "cover");
  expect(calls).toBe(2);
  await page.locator(".skin-controls input").first().fill("48");
  await page.reload();
  await expect(img).toBeVisible();
  await expect(page.locator(".wallpaper-layer")).toHaveCSS("opacity","0.48");
  await expect(page.locator(".main-column")).toHaveCSS("background-color","rgba(0, 0, 0, 0)");
  await expect(page.locator(".timeline")).toHaveCSS("background-color","rgba(0, 0, 0, 0)");
  const original = await img.getAttribute("src");
  offline = true;
  const before = calls;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => calls).toBeGreaterThanOrEqual(before + 3);
  await expect(img).toHaveAttribute("src", original!);
  await expect(img).toHaveCSS("object-fit", "cover");
  expect(await img.boundingBox()).toMatchObject({width:390, height:844});
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", {name:"打开设置"}).click();
  await page.getByRole("button", {name:"换一张"}).click();
  await expect(page.getByText(/已保留当前壁纸/)).toBeVisible();
  await expect(img).toHaveAttribute("src", original!);
  await page.reload();
  await page.getByRole("button", {name:"打开设置"}).click();
  await expect(page.getByText(/已使用极简背景/)).toBeVisible();
  await expect(img).toHaveCount(0);
  await page.getByRole("button", {name:"极简",exact:true}).click();
  await expect(page.locator(".wallpaper-layer")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a broken event or image renderer cannot hide subsequent replies", async ({ page }) => {
  const { emit, errors } = await open(page);
  const item = (item: unknown) => emit({ type: "thread_event", threadId: thread.id, event: { method: "item/completed", params: { item } } });
  item({ id: "malformed", type: { toString: null } });
  // A lone surrogate makes encodeURIComponent fail during image rendering.
  item({ id: "image", type: "imageGeneration", savedPath: "/tmp/\ud800.png" });
  await page.getByRole("button", { name: /展开执行过程/ }).click();
  await expect(page.getByText("这条消息无法显示", { exact: true })).toHaveCount(2);
  item({ id: "image", type: "imageGeneration", savedPath: "/tmp/restored.png" });
  await expect(page.locator(".tool-image")).toHaveAttribute("src", /restored\.png/);
  item({ id: "final", type: "agentMessage", phase: "final_answer", text: "Subsequent reply" });
  await expect(page.getByText("Subsequent reply", { exact: true })).toBeVisible();
  await expect(page.locator(".user-message")).toContainText("Initial prompt");
  expect(errors).toEqual([]);
});

for (const width of [390, 1440]) {
  test(`subagent previews survive reload and leave the parent subscribed at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { errors, actions, emit } = await open(page, true);
    const trigger = page.getByRole("button", { name: "查看子智能体" });
    await expect(trigger).toContainText("2");
    emit({ type: "thread_event", threadId: thread.id, event: { method: "item/completed", params: { item: {
      id: "new-child", type: "subAgentActivity", agentThreadId: "alice", kind: "started", agentPath: "/root/alice",
    } } } });
    await expect(trigger).toContainText("3");
    await trigger.click();
    const panel = page.getByRole("dialog", { name: "子智能体", exact: true });
    await panel.getByRole("button", { name: /Ada/ }).click();
    await expect(panel.locator("code")).toHaveText("npm test");
    await expect(panel.locator(".prose strong")).toHaveText("tests");
    await panel.getByRole("button", { name: /Bob/ }).click();
    await expect(panel.locator(".prose strong")).toHaveText("ready");
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(panel).not.toBeVisible();
    await expect(page.locator(".user-message")).toContainText("Initial prompt");
    await page.reload();
    await expect(trigger).toContainText("2");
    await trigger.click();
    await expect(panel.locator("code")).toHaveText("npm test");
    expect(actions.filter(a => a.type === "subscribe_thread").every(a => a.threadId === thread.id)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1440]) {
  test(`worker history uses the read-only conversation timeline at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { errors, actions } = await open(page, true);
    let calls = 0;
    let pages = 0;
    await page.route("**/api/fs/content?*", route => route.fulfill({ json: { ok: true,
      data: width === 390 ? { kind: "markdown", content: "**Result**" } : {},
    } }));
    await page.route("**/subagents/ada?*", route => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get("turnId") === "old") {
        pages++;
        return route.fulfill({ json: { ok: true, data: { items: [
          { id: "plan", turnId: "old", kind: "plan", text: "Read the spec" },
        ], nextCursor: null } } });
      }
      expect(query.get("timeline")).toBe("1");
      calls++;
      return route.fulfill({ json: { ok: true, data: { id: "ada", cwd: "/tmp", paginated: true, status: "running", items: [
        { id: "first", kind: "user", text: "Initial task", turnId: "old", deferredProcess: true },
        { id: "u", kind: "user", text: "Task **two**", turnId: "new" },
        { id: "progress", kind: "agent", status: "commentary", text: "Checking **tests**", turnId: "new" },
        { id: "cmd", kind: "command", command: "npm test", output: "all passed", exitCode: 0, durationMs: 1250, turnId: "new" },
        { id: "diff", kind: "file_change", path: "result.md", diff: "+done", turnId: "new" },
        { id: "final", kind: "agent", status: "final_answer", text: "**Done** [report](/tmp/result.md) " + calls, turnId: "new" },
      ] } } });
    });
    const trigger = page.getByRole("button", { name: "查看子智能体" });
    await expect(trigger).toContainText("2");
    await trigger.click();
    const panel = page.getByRole("dialog", { name: "子智能体", exact: true });
    await expect(panel.locator(".user-message")).toHaveCount(2);
    await expect(panel.locator(".user-message").last()).toContainText("任务");
    await expect(panel.locator(".message-edit-button,.message-branch-button")).toHaveCount(0);
    await expect(panel.locator(".process-agent-message strong")).toHaveText("tests");
    await panel.locator(".command-card summary").click();
    await expect(panel.locator(".command-output")).toHaveText("all passed");
    await expect(panel.locator(".tool-metadata")).toContainText("1.25");
    await panel.locator(".file-card summary").click();
    await expect(panel.locator(".diff-preview")).toHaveText("+done");
    await expect(panel.locator(".final-agent-message strong")).toHaveText("Done");
    expect(pages).toBe(0);
    await panel.getByRole("button", { name: "展开执行过程" }).click();
    await expect(panel.getByText("Read the spec")).toHaveCount(1);
    const previous = calls;
    await panel.getByRole("button", { name: "刷新子智能体" }).click();
    await expect.poll(() => calls).toBeGreaterThan(previous);
    await expect(panel.locator(".command-output")).toBeVisible();
    await expect(panel.getByText("Read the spec")).toHaveCount(1);
    expect(pages).toBe(1);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await panel.getByText("report", { exact: true }).click();
    await expect(panel.locator(".preview-overlay")).toBeVisible();
    if (width === 390) await expect(panel.locator(".markdown-preview strong")).toHaveText("Result");
    else await expect(panel.locator(".preview-error")).toHaveText("服务器未返回可预览的文本");
    await page.keyboard.press("Escape");
    await expect(panel.locator(".preview-overlay")).not.toBeVisible();
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    expect(actions.filter(a => a.type === "subscribe_thread").every(a => a.threadId === thread.id)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1121, 1440]) {
  test("task controls separate immediate guidance, queue, pause and recovery at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { actions, emit, errors, mutations, panel } = await open(page);
    const composer = page.locator(".composer textarea");
    await composer.fill("now");
    expect(await page.locator(".composer .task-panel, .composer .queue-count-button").count()).toBe(0);
    if (width === 390) await page.getByRole("button", { name: "切换上下文侧栏", exact: true }).click();
    const requests: Record<string, unknown>[] = [];
    const running = { profile: "api", turnId: "active", auto: true, phase: "running", attempts: 0 };
    const activity = (active: boolean) => emit({ type: "thread_activity", activity: {
      threadId: thread.id, status: active ? "running" : "completed",
      activitySource: "console", activeTurnId: active ? "active" : undefined, canInterrupt: active,
    } });
    await page.route("**/api/threads/capabilities/control", async route => {
      const body = route.request().postDataJSON();
      requests.push(body);
      await route.fulfill({ json: { ok: true, data: {
        ...running, phase: body.action === "pause" ? "pausing" : "running",
      } } });
    });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const auto = button("网络中断自动恢复");
    await expect(auto).toHaveAttribute("aria-pressed", "false");
    const toolbarHeight = () => page.locator(".composer-toolbar").evaluate(el => el.clientHeight);
    expect(await toolbarHeight()).toBeLessThanOrEqual(42);
    activity(true);
    await expect(button("暂停当前任务")).toBeVisible();
    await auto.click();
    await expect(auto).toHaveAttribute("aria-pressed", "true");
    await panel.getByLabel("后续指令", { exact: true }).fill("later");
    await button("加入后续指令").click();
    await expect.poll(() => mutations.find(a => a.method === "POST" && a.url.endsWith("/queue"))?.body.text).toBe("later");
    await expect(composer).toHaveValue("now");
    if (width === 390) await button("关闭上下文").click();
    await button("发送").click();
    await expect.poll(() => actions.find(a => a.text === "now")?.type).toBe("steer_turn");
    if (width === 390) await button("切换上下文侧栏").click();
    await button("暂停当前任务").click();
    await expect(page.locator(".task-status")).toContainText("正在暂停");
    activity(false);
    emit({ type: "turn_control", threadId: thread.id, control: { ...running, phase: "paused" } });
    await expect(page.locator(".task-status")).toHaveText("已暂停");
    await button("继续执行").click();
    await expect.poll(() => requests).toEqual([
      { action: "auto", enabled: true }, { action: "pause", turnId: "active" }, { action: "continue", turnId: "active" },
    ]);
    emit({ type: "turn_control", threadId: thread.id, control: { ...running, phase: "retrying", retryAt: Date.now() + 30000 } });
    await expect(page.locator(".task-status")).toContainText("秒后重试");
    await expect(button("取消本次续接")).toBeInViewport();
    await expect(button("执行下一条指令")).toBeInViewport();
    expect(await toolbarHeight()).toBeLessThanOrEqual(42);
    expect(await page.locator(".composer").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await button("执行下一条指令").click();
    await expect.poll(() => requests.at(-1)).toEqual({ action: "next", turnId: "active" });
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1440]) {
  test("live settings and side chat stay isolated from the primary composer at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { actions, emit, panel, tab, errors } = await open(page);
    const composer = page.locator(".composer textarea");
    await composer.fill("unsent draft");
    const requests: Record<string, unknown>[] = [];
    const messages: { question: string; answer: string; at: number }[] = [];
    await page.route("**/api/threads/capabilities/turn-settings", async route => {
      const body = route.request().postDataJSON();
      requests.push(body);
      await route.fulfill({ json: { ok: true, data: { auto: false, phase: "running", turnId: "live", overrides: body.changes } } });
    });
    await page.route("**/api/threads/capabilities/side-chat", async route => {
      const req = route.request();
      if (req.method() === "POST") messages.push({ question: req.postDataJSON().question, answer: "**独立回答** " + messages.length, at: Date.now() });
      if (req.method() === "DELETE") messages.length = 0;
      await route.fulfill({ json: { ok: true, data: { messages } } });
    });
    emit({ type: "thread_activity", activity: { threadId: thread.id, status: "running", activitySource: "console", activeTurnId: "live" } });
    await tab("任务");
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    await expect(panel.locator(".task-values")).toContainText("已关闭");
    await button("调整").click();
    await panel.getByLabel("本轮模型").selectOption("other-model");
    await panel.getByLabel("本轮思考程度").selectOption("high");
    await panel.getByLabel("本轮 Fast").selectOption("on");
    await button("应用到本轮").click();
    await expect(panel.locator(".task-values")).toContainText("已开启");
    expect(requests).toEqual([{ turnId: "live", changes: { model: "other-model", effort: "high", serviceTier: "priority" } }]);
    await expect(page.locator(".thread-meta")).toContainText("other-model");
    await expect(page.getByLabel("消息模型", { exact: true })).toHaveValue("test-model");
    await button("旁问").click();
    for (const q of ["进度", "为什么"]) {
      await panel.getByLabel("旁问内容").fill(q);
      await button("发送旁问").click();
      await expect(panel.locator(".side-log")).toContainText(q);
      await expect(panel.getByLabel("旁问内容")).toHaveValue("");
    }
    await expect(panel.locator(".side-log strong")).toHaveCount(2);
    await expect(composer).toHaveValue("unsent draft");
    expect(actions.filter(a => ["start_turn", "queue_turn", "steer_turn", "interrupt_turn"].includes(String(a.type)))).toEqual([]);
    await expect(page.locator(".timeline")).not.toContainText("独立回答");
    page.once("dialog", dialog => dialog.accept());
    await button("清空旁问记录").click();
    await expect(panel.locator(".side-log strong")).toHaveCount(0);
    emit({ type: "thread_activity", activity: { threadId: thread.id, status: "completed", activeTurnId: null } });
    await button("任务").click();
    await expect(panel.locator(".task-values")).toContainText("test-model");
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test("background side chat reports recovery, survives switching tabs and restores failed drafts", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel, tab, errors, actions } = await open(page);
  let posts = 0;
  let data: Record<string, unknown> = { messages: [] };
  await page.route("**/api/threads/capabilities/side-chat", async route => {
    if (route.request().method() === "POST") {
      const request = route.request().postDataJSON();
      expect(request.background).toBe(true);
      posts++;
      data = { messages: [], pending: request.question, recovering: "timeout" };
      await route.fulfill({ status: 202, json: { ok: true, data } });
    } else await route.fulfill({ json: { ok: true, data } });
  });
  await tab("旁问");
  const input = panel.getByLabel("旁问内容");
  const send = panel.getByRole("button", { name: "发送旁问" });
  await input.fill("阶段进度");
  await send.click();
  await expect(panel.getByRole("status")).toContainText("旁问超时");
  await expect(send).toBeDisabled();
  await panel.getByRole("button", { name: "任务", exact: true }).click();
  data = { messages: [{ question: "阶段进度", answer: "已经完成", at: 1, recovered: true }] };
  await panel.getByRole("button", { name: "旁问", exact: true }).click();
  await expect(panel.locator(".side-log")).toContainText("已自动重试");
  await expect(input).toBeEnabled();
  await input.fill("还有多久");
  await send.click();
  await expect(send).toBeDisabled();
  data = { messages: [], failure: { question: "还有多久", message: "旁问连接中断" } };
  await expect(panel.getByRole("alert")).toContainText("旁问连接中断");
  await expect(input).toHaveValue("还有多久");
  await expect(send).toBeEnabled();
  expect(posts).toBe(2);
  expect(actions.some(a => ["start_turn", "steer_turn", "interrupt_turn"].includes(String(a.type)))).toBe(false);
  expect(errors).toEqual([]);
});

for (const width of [390, 1440]) {
  test(`red stop offers explicit continuation without sending the draft at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { actions, errors, emit, panel, tab } = await open(page);
    const draft = page.locator(".composer textarea");
    const resume = page.getByRole("button", { name: "继续已中止的任务" });
    const control = (phase: string) => emit({ type: "turn_control", threadId: thread.id,
      control: { phase, auto: true, attempts: 0, profile: "api", turnId: phase === "idle" ? undefined : "t1" } });
    const turn = (id: string, status: string) => emit({ type: "thread_event", threadId: thread.id, event: {
      method: status === "inProgress" ? "turn/started" : "turn/completed", params: { turn: { id, status } },
    } });
    const requests: unknown[] = [];
    await page.route("**/api/threads/capabilities/control", async route => {
      requests.push(route.request().postDataJSON());
      await route.fulfill({ json: { ok: true, data: { phase: "running", turnId: "t2", profile: "api", attempts: 1 } } });
    });
    if (width === 390) emit({ type: "turn_queue_state", threadId: thread.id, queue: [] });
    turn("t1", "inProgress");
    await draft.fill("尚未发送的草稿");
    await page.getByRole("button", { name: "停止当前任务" }).click();
    await expect.poll(() => actions.find(a => a.type === "interrupt_turn")?.turnId).toBe("t1");
    control("stopping");
    turn("t1", "interrupted");
    await expect(resume).toHaveCount(0);
    control(width === 390 ? "idle" : "blocked");
    await expect(resume).toBeVisible();
    await tab("任务");
    const sidebar = panel.getByRole("button", { name: "继续执行", exact: true });
    await expect(sidebar).toBeVisible();
    expect(requests).toHaveLength(0);
    if (width === 390) {
      await panel.getByRole("button", { name: "关闭上下文" }).click();
      await resume.click();
    } else {
      await expect(panel.getByRole("button", { name: "执行下一条指令" })).toBeVisible();
      await sidebar.click();
    }
    await expect.poll(() => requests).toEqual([{ action: "continue", turnId: "t1" }]);
    turn("t2", "inProgress");
    await expect(resume).toHaveCount(0);
    await expect(draft).toHaveValue("尚未发送的草稿");
    turn("t2", "completed");
    control("idle");
    await expect(page.locator(".stop-button")).toHaveCount(0);
    await expect(resume).toHaveCount(0);
    expect(actions.some(a => ["start_turn", "queue_turn", "steer_turn"].includes(String(a.type)))).toBe(false);
    expect(errors).toEqual([]);
  });
}

test("a previously stopped conversation can also receive a new instruction directly", async ({ page }) => {
  const { emit, actions } = await open(page);
  emit({ type: "turn_queue_state", threadId: thread.id, queue: [] });
  emit({ type: "thread_snapshot", snapshot: { thread: { ...thread, status: "idle" },
    items: [], lastTurnStatus: "interrupted", lastTurnId: "old", pendingRequests: [] } });
  await expect(page.getByRole("button", { name: "继续已中止的任务" })).toBeVisible();
  await page.locator(".composer textarea").fill("新指令");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => actions.find(a => a.text === "新指令")?.type).toBe("start_turn");
});

test("desktop notifications require opt-in, deduplicate across tabs and preserve drafts", async ({ page, context }) => {
  const desktop = "http://localhost:8787";
  const events: { title: string; body: string }[] = [];
  let requests = 0;
  await context.exposeFunction("recordPermission", () => { requests++; });
  await context.exposeFunction("recordNotice", (event: typeof events[number]) => { events.push(event); });
  await context.addInitScript(() => {
    const w = window as unknown as {
      recordPermission(): void; recordNotice(event: object): void; latest?: { onclick?: () => void };
    };
    Object.defineProperty(window, "Notification", { value: class {
      static get permission() { return localStorage.getItem("test-granted") || "default"; }
      static async requestPermission() { await w.recordPermission(); localStorage.setItem("test-granted", "granted"); return "granted"; }
      onclick?: () => void;
      constructor(title: string, options: NotificationOptions) {
        w.latest = this;
        w.recordNotice({ title, body: options.body });
      }
      close() {}
    } });
  });
  const first = await open(page, false, desktop);
  const notice = { type: "task_stopped", status: "completed", title: "后台任务", threadId: "other", turnId: "one" };
  first.emit({ ...notice, turnId: "disabled" });
  const toggle = page.getByRole("switch", { name: "浏览器任务提醒" });
  await page.getByRole("button", { name: "打开设置" }).click();
  await expect(toggle).not.toBeChecked();
  expect(requests).toBe(0);
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(requests).toBe(1);
  await page.getByRole("button", { name: "测试提醒" }).click();
  await expect.poll(() => events.map(e => e.title)).toEqual(["Codex · 测试提醒"]);
  await page.getByRole("button", { name: "关闭设置" }).click();
  const draft = page.locator(".composer textarea");
  await draft.fill("保留草稿");
  const clickNotification = () => page.evaluate(() => (window as unknown as { latest: { onclick(): void } }).latest.onclick());
  first.emit(notice);
  await expect.poll(() => events.at(-1)).toEqual({ title: "Codex · 任务已完成", body: "后台任务" });
  await clickNotification();
  await expect(page.locator(".task-notice")).toContainText("保留当前草稿");
  await expect(draft).toHaveValue("保留草稿");
  const secondPage = await context.newPage();
  const second = await open(secondPage, false, desktop);
  await secondPage.getByRole("button", { name: "打开设置" }).click();
  const otherSwitch = secondPage.getByRole("switch", { name: "浏览器任务提醒" });
  await expect(otherSwitch).toBeChecked();
  for (const result of [first, second]) {
    result.emit(notice);
    result.emit({ ...notice, turnId: "two", status: "failed" });
  }
  await expect.poll(() => events.map(e => e.title)).toEqual(["Codex · 测试提醒", "Codex · 任务已完成", "Codex · 任务执行失败"]);
  await otherSwitch.click();
  await page.getByRole("button", { name: "打开设置" }).click();
  await expect(toggle).not.toBeChecked();
  first.emit({ ...notice, turnId: "three" });
  first.emit({ type: "thread_activity", activity: { threadId: thread.id, status: "interrupted" } });
  await expect(page.locator(".thread-meta")).toContainText("已中断");
  expect(events).toHaveLength(3);
  expect(requests).toBe(1);
  expect([...first.errors, ...second.errors]).toEqual([]);
});

for (const denied of [false, true]) {
  test(`falls back to in-page task alerts on ${denied ? "denied permission" : "insecure HTTP"}`, async ({ page }) => {
    if (denied) await page.addInitScript(() => {
      Object.defineProperty(window, "Notification", { value: class {
        static permission = "denied";
        static requestPermission() { throw new Error("must not prompt"); }
      } });
    });
    const { emit, errors } = await open(page, false, denied ? "http://localhost:8787" : origin);
    await page.getByRole("button", { name: "打开设置" }).click();
    await page.getByRole("switch", { name: "浏览器任务提醒" }).click();
    await expect(page.locator(".notification-options")).toContainText(denied ? "已阻止通知" : "HTTPS");
    await page.getByRole("button", { name: "关闭设置" }).click();
    emit({ type: "task_stopped", status: "paused", threadId: thread.id, turnId: "t", title: "任务 A" });
    const banner = page.locator(".task-notice");
    await expect(banner).toContainText("任务已暂停");
    await banner.getByLabel("关闭任务提醒").click();
    await expect(banner).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("edit a file and require confirmation before deleting a directory", async ({page}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async (text:string)=>{(window as any).copied=text;}}});
  });
  const {panel,tab,errors} = await open(page);
  const file = {name:"note.md",path:"/tmp/note.md",type:"file",kind:"markdown",size:10,modifiedAt:"a"};
  const folder = {name:"docs",path:"/tmp/docs",type:"directory",kind:"directory",size:0,modifiedAt:"a"};
  let saved = "", removed = "";
  await page.route("**/api/fs/list*", route => route.fulfill({json:{ok:true,data:{path:"/tmp",root:"/",parent:"/",entries:[file,folder]}}}));
  await page.route("**/api/fs/content*", route => route.fulfill({json:{ok:true,data:{...file,content:"old",revision:"r"}}}));
  await page.route("**/api/fs/save", route => {
    saved = route.request().postDataJSON().content;
    return route.fulfill({json:{ok:true,data:{revision:"new",size:3}}});
  });
  await page.route("**/api/fs/operate", route => {
    removed = route.request().postDataJSON().confirm;
    return route.fulfill({json:{ok:true,data:{path:removed}}});
  });
  await tab("Files");
  await panel.getByTitle("刷新",{exact:true}).click();
  await panel.getByTitle(file.path,{exact:true}).click();
  const preview = page.locator(".preview-window");
  await preview.getByLabel("复制文件内容").click();
  await expect.poll(()=>page.evaluate(()=>(window as any).copied)).toBe("old");
  await preview.getByText("编辑",{exact:true}).click();
  await preview.getByLabel("编辑文件内容").fill("new");
  await preview.getByLabel("复制文件内容").click();
  await expect.poll(()=>page.evaluate(()=>(window as any).copied)).toBe("new");
  await preview.getByText("保存",{exact:true}).click();
  await expect(preview).toContainText("new");
  expect(saved).toBe("new");
  await preview.getByTitle("关闭",{exact:true}).click();
  await panel.getByLabel("更多操作 docs").click();
  await panel.getByText("删除",{exact:true}).click();
  await expect(panel).toContainText("此文件夹及全部内容");
  expect(removed).toBe("");
  await panel.getByText("确认删除",{exact:true}).click();
  await expect.poll(()=>removed).toBe(folder.path);
  expect(errors).toEqual([]);
});

for (const width of [1440,390]) test("batch file actions and ZIP selection at " + width, async ({page}) => {
  await page.setViewportSize({width,height:850});
  const {panel,tab,mutations,errors} = await open(page);
  const entries = ["docs","a.txt","b.txt","c.txt","归档.zip"].map((name,i) => ({
    name,path:"/tmp/"+name,type:i ? "file":"directory",kind:i ? "text":"directory",size:1,modifiedAt:"t",
  }));
  await page.route("**/api/fs/list*", route => route.fulfill({json:{ok:true,data:{path:"/tmp",root:"/",parent:"/",entries}}}));
  await tab("Files");
  await panel.getByTitle("刷新",{exact:true}).click();
  await panel.getByLabel("选择 a.txt").check();
  if (width > 1000) {
    await panel.getByTitle("/tmp/c.txt",{exact:true}).click({modifiers:["Shift"]});
    await expect(panel.getByLabel("选择 b.txt")).toBeChecked();
    await panel.getByTitle("/tmp/a.txt",{exact:true}).dragTo(panel.getByTitle("/tmp/docs",{exact:true}));
    await expect(panel.getByLabel("目标文件夹")).toHaveValue("/tmp/docs");
    expect(mutations.filter(m=>m.url==="/api/fs/operate")).toHaveLength(0);
    await panel.getByText("确认移动",{exact:true}).click();
    await expect(panel.getByText("已移动 3 项")).toBeVisible();
    expect(mutations.at(-1)?.body.names).toEqual(["a.txt","b.txt","c.txt"]);
    await panel.getByLabel("选择 a.txt").check();
  }
  await panel.getByLabel("选择 docs").check();
  const zip = panel.locator(".fs-batch button").first();
  if (width > 1000) await panel.getByTitle("/tmp/a.txt",{exact:true}).dragTo(zip);
  else await zip.click();
  const input = panel.getByLabel("压缩为 ZIP名称");
  await expect(input).toHaveValue("归档 (2).zip");
  await input.fill("my archive");
  await panel.getByText("压缩为 ZIP",{exact:true}).click();
  await expect(panel.getByText("已创建 my archive.zip")).toBeVisible();
  expect(mutations.at(-1)?.body).toMatchObject({names:["docs","a.txt"],output:"my archive.zip"});
  await panel.getByLabel("筛选当前目录").fill(".txt");
  await panel.getByLabel("全选当前列表").check();
  await expect(panel.locator(".fs-selected")).toHaveCount(3);
  expect(await panel.locator(".workspace-files").evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
  expect(errors).toEqual([]);
});

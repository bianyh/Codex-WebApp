import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const origin = "http://10.0.0.123:8787";
const threads = ["first", "second"].map((id) => ({ id, title: `Thread ${id}`, cwd: "/tmp", status: "completed", canRetry: true, model: "test-model" }));
const items = (id: string, count = 720) => Array.from({ length: count }, (_, index) => ({ id: `${id}-${index}`, kind: index % 2 === 0 ? "user" : "agent", status: index % 2 ? "final_answer" : undefined, text: index === count - 1 ? `LATEST ${id}` : `History ${id} ${index}\n\n${"Content for a long conversation. ".repeat(5)}` }));
const model = { id: "test", model: "test-model", displayName: "Test model", isDefault: true, inputModalities: ["text"], supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }], serviceTiers: [{ id: "priority", name: "快速", description: "" }] };

async function openConsole(page: Page, { synchronousFirst = false, history = items } = {}) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const snapshots = new Map(threads.map((thread) => [thread.id, { thread, items: history(thread.id), pendingRequests: [] }]));
  const sockets: Array<{ send: (event: string) => void }> = [];
  const subscriptions: string[] = [];
  let delayed = false;
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      let data: unknown = [];
      if (url.pathname === "/api/auth/me") data = { authenticated: true };
      else if (url.pathname === "/api/threads") data = { threads, nextCursor: null };
      else if (url.pathname === "/api/models") data = [model];
      else if (url.pathname.endsWith("/goal")) data = { goal: null, supported: true, canControl: true };
      else if (url.pathname.startsWith("/api/threads/")) {
        const id = url.pathname.split("/").at(-1)!;
        if (id === "first" && !synchronousFirst && !delayed) { delayed = true; await new Promise((resolve) => setTimeout(resolve, 220)); }
        data = snapshots.get(id);
      } else if (url.pathname === "/api/fs/list") data = { path: "/tmp", root: "/tmp", parent: null, entries: [] };
      await route.fulfill({ json: { ok: true, data } }); return;
    }
    const filename = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    try { await route.fulfill({ body: await readFile(path.join(process.env.CODEX_CONSOLE_BUILD_DIR ?? process.cwd(), "dist/web", filename)), contentType: filename.endsWith(".js") ? "text/javascript" : filename.endsWith(".css") ? "text/css" : filename.endsWith(".html") ? "text/html" : "application/octet-stream" }); } catch { await route.fulfill({ status: 404 }); }
  });
  await page.routeWebSocket(`${origin.replace("http", "ws")}/ws`, (socket) => {
    sockets.push(socket);
    socket.onMessage((raw) => {
      const action = JSON.parse(String(raw));
      if (action.type === "subscribe_thread") { subscriptions.push(action.threadId); socket.send(JSON.stringify({ type: "thread_snapshot", snapshot: snapshots.get(action.threadId) })); }
    });
  });
  await page.goto(origin);
  await expect.poll(() => subscriptions.includes("first")).toBe(true);
  const emit = (value: unknown) => sockets.at(-1)!.send(JSON.stringify(value));
  return { errors, emit, snapshots, subscriptions };
}

async function expectLatest(page: Page, id: string) {
  const timeline = page.locator(".timeline");
  await expect(timeline).toContainText(`LATEST ${id}`);
  await expect.poll(() => timeline.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(3);
  const latest = page.locator(".final-agent-message").last();
  const message = await latest.boundingBox(); const composer = await page.locator(".composer").boundingBox();
  expect(message!.y + message!.height).toBeLessThan(composer!.y + 1);
  expect(await page.locator(".message").count()).toBeLessThanOrEqual(240);
}

test("long history opens and reopens at latest on desktop and refresh", async ({ page }) => {
  const { errors } = await openConsole(page);
  await expectLatest(page, "first");
  await page.locator(".timeline").hover(); await page.mouse.wheel(0, -1400);
  await expect(page.getByRole("button", { name: "回到最新", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Thread second/ }).click(); await expectLatest(page, "second");
  await page.getByRole("button", { name: /Thread first/ }).click(); await expectLatest(page, "first");
  await page.reload(); await expectLatest(page, "first"); expect(errors).toEqual([]);
});

test("same-thread hydration and new messages preserve a reader's scroll position", async ({ page }) => {
  const { emit, snapshots, errors } = await openConsole(page, { synchronousFirst: true });
  await expectLatest(page, "first");
  await page.locator(".timeline").hover(); await page.mouse.wheel(0, -1600);
  await expect(page.getByRole("button", { name: "回到最新", exact: true })).toBeVisible();
  const previous = await page.locator(".timeline").evaluate((element) => element.scrollTop);
  const snapshot = snapshots.get("first")!;
  emit({ type: "thread_snapshot", snapshot });
  emit({ type: "thread_event", threadId: "first", event: { method: "item/completed", params: { item: { id: "new-answer", type: "agentMessage", phase: "final_answer", text: "New final reply\n\n" + "More content. ".repeat(300) } } } });
  await expect(page.locator(".final-agent-message").last()).toContainText("New final reply");
  // Let font/resize settling run; it must have stopped on the user's wheel gesture.
  await expect.poll(() => page.locator(".timeline").evaluate((element, anchor) => Math.abs(element.scrollTop - anchor), previous)).toBeLessThan(3);
  await page.waitForTimeout(1700);
  expect(Math.abs((await page.locator(".timeline").evaluate((element) => element.scrollTop)) - previous)).toBeLessThan(3);
  expect(errors).toEqual([]);
});

test("initial same-length snapshot relayout settles at the latest message", async ({ page }) => {
  const { emit, snapshots, errors } = await openConsole(page);
  await expectLatest(page, "first");
  const snapshot = structuredClone(snapshots.get("first")!);
  snapshot.items[snapshot.items.length - 3]!.text += "\n\n" + "Extra hydration content. ".repeat(200);
  emit({ type: "thread_snapshot", snapshot });
  await expectLatest(page, "first"); expect(errors).toEqual([]);
});

for (const width of [390, 768]) {
  test(`compact execution settings and latest entry at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1024 });
    const { errors } = await openConsole(page);
    await expectLatest(page, "first");
    const composer = page.locator(".composer");
    const height = (await composer.boundingBox())!.height;
    const trigger = page.getByRole("button", { name: "下一轮执行设置", exact: true });
    expect(await trigger.evaluate((element) => Boolean(element.closest(".composer-toolbar")))).toBe(true);
    await trigger.click();
    const panel = page.getByRole("dialog", { name: "下一轮执行设置", exact: true });
    await expect(panel).toBeVisible();
    await panel.getByLabel("推理强度", { exact: true }).selectOption("high");
    await panel.getByLabel("执行模式", { exact: true }).selectOption("plan");
    expect((await composer.boundingBox())!.height).toBe(height);
    const box = (await panel.boundingBox())!; expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width); expect(box.y).toBeGreaterThanOrEqual(0);
    await page.screenshot({ path: path.join(process.env.CODEX_CONSOLE_BUILD_DIR ?? "/tmp", `execution-popover-${width}.png`) });
    await panel.getByRole("button", { name: "完成", exact: true }).click(); await expect(panel).toHaveCount(0);
    await expect(trigger).toContainText("计划 · high");
    await trigger.click(); await page.keyboard.press("Escape"); await expect(panel).toHaveCount(0); await expect(trigger).toBeFocused();
    await trigger.click(); await panel.getByRole("button", { name: "恢复默认", exact: true }).click(); await expect(trigger).toContainText("执行设置");
    await page.locator(".composer textarea").click(); await expect(panel).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
  });
}

for (const width of [390, 1440]) {
  test(`message navigation returns to the current question and jumps across history at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const { errors } = await openConsole(page);
    await expectLatest(page, "first");
    const counter = page.locator(".message-position");
    const up = page.getByRole("button", { name: "定位到上一条用户消息" });
    const input = page.getByLabel("提问序号", { exact: true });
    const expectAt = async (n: number) => {
      await expect(counter).toHaveText(n + "/360");
      const question = page.locator('[data-item-id="first-' + ((n - 1) * 2) + '"]');
      await expect.poll(() => question.evaluate(el =>
        Math.abs(el.getBoundingClientRect().top - el.closest(".timeline")!.getBoundingClientRect().top - 18)
      )).toBeLessThan(3);
    };
    await counter.click();
    await input.fill("361");
    await input.press("Enter");
    await expect(input).toBeVisible();
    await input.fill("12");
    await input.press("Enter");
    await expectAt(12);
    expect(await page.locator(".message").count()).toBeLessThanOrEqual(96);
    await expect(page.locator(".timeline")).not.toContainText("LATEST first");
    await page.locator(".timeline").hover(); await page.mouse.wheel(0, 90);
    await expect(up).toHaveAttribute("title", "回到本次提问");
    await up.click();
    await expectAt(12);
    await up.click();
    await expectAt(11);
    await page.getByRole("button", { name: "定位到下一条用户消息" }).click();
    await expectAt(12);
    await counter.click();
    await input.fill("1");
    await page.getByRole("button", { name: "跳转", exact: true }).click();
    await expect(counter).toHaveText("1/360");
    await expect(up).toBeDisabled();
    await page.locator(".timeline").hover(); await page.mouse.wheel(0, 100);
    await expect(up).toBeEnabled();
    await up.click();
    await expect(up).toBeDisabled();
    await counter.click();
    await input.fill("183");
    await input.press("Enter");
    await expectAt(183);
    await page.getByRole("button", { name: /加载后续消息/ }).click();
    await expect(page.locator('[data-item-id="first-490"]')).toHaveCount(1);
    await page.getByRole("button", { name: /加载更早消息/ }).click();
    await expect(page.locator('[data-item-id="first-250"]')).toHaveCount(1);
    await page.getByRole("button", { name: "回到最新" }).click();
    await expectLatest(page, "first");
    expect(errors).toEqual([]);
  });
}

test("draft survives incoming replies in long threads and sends the latest text", async ({ page }) => {
  const { emit } = await openConsole(page);
  await expectLatest(page, "first");
  const input = page.locator(".composer textarea");
  const send = page.locator(".send-button");
  await input.fill("   ");
  await expect(send).toBeDisabled();
  await input.fill("请继续");
  emit({ type: "thread_event", threadId: "first", event: { method: "item/completed", params: {
    item: { id: "update", type: "agentMessage", phase: "final_answer", text: "Incoming reply" }
  } } });
  await expect(page.locator(".timeline")).toContainText("Incoming reply");
  await expect(input).toHaveValue("请继续");
  await page.keyboard.insertText("处理");
  await page.keyboard.press("Control+Enter");
  await expect(page.locator(".timeline")).toContainText("请继续处理");
  await expect(input).toHaveValue("");
});

function longReplies(id: string, count: number) {
  return items(id, count * 2).map((item, index) => item.kind === "user" ? item : {
    ...item, text: "## 结果 " + index + "\n\n" + "这段内容包含测试所需的长正文。".repeat(550)
      + "\n\n```ts\nconst n = " + index + ";\n```\n\n**结尾 " + index + "**",
  });
}

test("large Markdown history limits parsing, preserves latest replies and supports direct jumps", async ({ page }) => {
  const { emit, errors, snapshots } = await openConsole(page, { history: id => longReplies(id, 102) });
  await expect(page.locator(".prose-code-block")).toHaveCount(3);
  for (const i of [199, 201, 203]) await expect(page.locator(".timeline")).toContainText("结尾 " + i);
  expect(await page.locator(".timeline").evaluate(el => el.textContent!.length)).toBeLessThan(65000);
  await page.locator(".message-position").click();
  await page.getByLabel("提问序号").fill("3");
  await page.getByLabel("提问序号").press("Enter");
  await expect(page.locator(".message-position")).toHaveText("3/102");
  const card = page.locator('[data-item-id="first-5"]');
  await expect(card).not.toContainText("结尾 5");
  await expect(page.locator(".prose-code-block")).toHaveCount(0);
  await card.getByRole("button", { name: "查看全部" }).click();
  await expect(card).toContainText("结尾 5");
  await expect(page.locator(".prose-code-block")).toHaveCount(1);
  const input = page.locator(".composer textarea");
  await input.fill("测试草稿");
  emit({ type: "thread_snapshot", snapshot: snapshots.get("first") });
  await expect(card).toContainText("结尾 5");
  await expect(input).toHaveValue("测试草稿");
  await card.getByRole("button", { name: "收起回复" }).click();
  await expect(card).not.toContainText("结尾 5");
  await expect(card.locator(".message-meta")).toBeInViewport();
  expect(errors).toEqual([]);
});

test("mobile bulk expansion only affects historical replies and resets on thread change", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { errors } = await openConsole(page, { history: id => longReplies(id, 6) });
  const timeline = page.locator(".timeline");
  await expect(page.locator(".reply-preview")).toHaveCount(3);
  const expand = page.getByRole("button", { name: "展开全部回复" });
  await expect(expand).toBeInViewport();
  await expand.click();
  await expect(page.locator(".reply-preview")).toHaveCount(0);
  await expect(page.locator(".prose-code-block")).toHaveCount(6);
  await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(4);
  await page.getByRole("button", { name: "收起历史长回复" }).click();
  await expect(page.locator(".reply-preview")).toHaveCount(3);
  await expect(page.locator(".prose-code-block")).toHaveCount(3);
  expect(await timeline.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expand.click();
  await expect(page.locator(".reply-preview")).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: /Thread second/ }).click();
  await expect(page.locator(".reply-preview")).toHaveCount(3);
  expect(errors).toEqual([]);
});

test("a new final reply does not fold the one being read", async ({ page }) => {
  const { emit } = await openConsole(page, { history: id => longReplies(id, 5) });
  await page.locator(".message-position").click();
  await page.getByLabel("提问序号").fill("3");
  await page.getByLabel("提问序号").press("Enter");
  const card = page.locator('[data-item-id="first-5"]');
  await expect(card.locator(".message-meta")).toBeInViewport();
  await expect(page.getByRole("button", { name: "回到最新" })).toBeVisible();
  emit({ type: "thread_event", threadId: "first", event: { method: "item/completed", params: {
    item: { id: "new-answer", type: "agentMessage", phase: "final_answer", text: "下一条回复" }
  } } });
  await expect(page.locator(".timeline")).toContainText("下一条回复");
  await expect(card).toContainText("结尾 5");
  await expect(card.locator(".message-meta")).toBeInViewport();
});

for (const width of [390, 1440]) {
  test(`composer grows, shrinks and resizes from its upper edge at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await page.addInitScript(() => {
      const supports = CSS.supports.bind(CSS);
      CSS.supports = (property: string, value?: string) => property !== "field-sizing" &&
        (value === undefined ? supports(property) : supports(property, value));
    });
    const { errors } = await openConsole(page);
    await expectLatest(page, "first");
    const field = page.locator(".composer textarea");
    const grip = page.getByRole("button", { name: "调整输入框高度" });
    const height = () => field.evaluate(el => el.clientHeight);
    const initial = await height();
    await field.fill("随着文字自动换行".repeat(45));
    await expect.poll(height).toBeGreaterThan(initial + 30);
    await field.fill("多行内容\n".repeat(70));
    await expect.poll(height).toBeGreaterThan(300);
    expect(await height()).toBeLessThan(340);
    await expectLatest(page, "first");
    await field.fill("短句");
    await expect.poll(height).toBe(initial);
    const box = (await grip.boundingBox())!;
    await page.mouse.move(box.x + 40, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y - 112, { steps: 6 });
    await page.mouse.up();
    await expect.poll(height).toBe(initial + 120);
    await grip.click();
    await expect.poll(height).toBe(initial);
    await grip.click();
    await expect.poll(height).toBeGreaterThan(400);
    await field.fill("");
    await expect.poll(height).toBe(initial);
    expect(errors).toEqual([]);
  });
}

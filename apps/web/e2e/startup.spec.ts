import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const origin = "http://10.0.0.123:8787";
const thread = (id: string) => ({ id, title: `Thread ${id}`, cwd: "/tmp", status: "completed", canRetry: true });
const snapshot = (id: string) => ({ thread: thread(id), items: [{ id: `${id}-user`, kind: "user", text: `Prompt ${id}` }, { id: `${id}-final`, kind: "agent", status: "final_answer", text: `Latest ${id}` }], pendingRequests: [] });

async function setup(page: Page, { saved, missing = false, fail = false, holdList = false }: { saved?: string; missing?: boolean; fail?: boolean; holdList?: boolean } = {}) {
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  if (saved) await page.addInitScript((id) => localStorage.setItem("codex-console-selected-thread", id), saved);
  let releaseList!: () => void;
  const listReady = holdList ? new Promise<void>((resolve) => { releaseList = resolve; }) : Promise.resolve();
  let listed = [thread("recent"), thread("saved")];
  const reads: string[] = []; const listQueries: string[] = [];
  let emit = (_event: unknown) => {};
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request(); const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) {
      let data: unknown = [];
      if (url.pathname === "/api/auth/me") data = { authenticated: true };
      else if (url.pathname === "/api/threads") { listQueries.push(url.search); await listReady; data = { threads: listed, nextCursor: null }; }
      else if (url.pathname === "/api/models") data = [];
      else if (url.pathname === "/api/threads/refresh") { emit({ type: "thread_index_updated", archived: request.postDataJSON().archived }); data = { scheduled: true }; }
      else if (url.pathname.endsWith("/goal")) data = { goal: null, supported: true, canControl: true };
      else if (url.pathname.startsWith("/api/threads/")) {
        const id = url.pathname.split("/").at(-1)!; reads.push(id);
        if (id === saved && (missing || fail)) { await route.fulfill({ status: missing ? 404 : 503, json: { ok: false, error: { message: missing ? "Thread no longer exists" : "Temporary failure" } } }); return; }
        data = snapshot(id);
      } else if (url.pathname === "/api/fs/list") data = { path: "/tmp", root: "/", parent: "/", entries: [] };
      await route.fulfill({ json: { ok: true, data } }); return;
    }
    const filename = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    try { await route.fulfill({ body: await readFile(path.join(process.env.CODEX_CONSOLE_BUILD_DIR ?? process.cwd(), "dist/web", filename)), contentType: filename.endsWith(".js") ? "text/javascript" : filename.endsWith(".css") ? "text/css" : filename.endsWith(".html") ? "text/html" : "application/octet-stream" }); }
    catch { await route.fulfill({ status: 404 }); }
  });
  await page.routeWebSocket(`${origin.replace("http", "ws")}/ws`, (socket) => {
    emit = (event) => socket.send(JSON.stringify(event));
    socket.onMessage((raw) => { const action = JSON.parse(String(raw)); if (action.type === "subscribe_thread") emit({ type: "thread_snapshot", snapshot: snapshot(action.threadId) }); });
  });
  await page.goto(origin);
  return { errors, reads, listQueries, releaseList, emit: (value: unknown) => emit(value), setList: (ids: string[]) => { listed = ids.map(thread); } };
}

test("browser and home screen icons load at their declared sizes", async ({ page }) => {
  await setup(page);
  const icons = await page.locator('link[rel="icon"], link[rel="apple-touch-icon"]').evaluateAll(links =>
    Promise.all(links.map(async link => {
      const image = new Image();
      image.src = (link as HTMLLinkElement).href;
      await image.decode();
      return [link.getAttribute("rel"), link.getAttribute("sizes"), image.naturalWidth, image.naturalHeight];
    })),
  );
  expect(icons).toEqual(expect.arrayContaining([
    ["icon", "16x16", 16, 16], ["icon", "32x32", 32, 32], ["apple-touch-icon", "180x180", 180, 180],
  ]));
});

test("each tab keeps its own conversation title through reload, live rename and logout", async ({ page, context }) => {
  const { emit, errors } = await setup(page);
  await expect(page).toHaveTitle("codex-Thread recent");
  const other = await context.newPage();
  await setup(other);
  await other.getByRole("button", { name: /Thread saved/ }).click();
  await expect(other).toHaveTitle("codex-Thread saved");

  await page.reload();
  await expect(page.locator(".final-agent-message")).toContainText("Latest recent");
  await expect(page).toHaveTitle("codex-Thread recent");
  emit({ type: "thread_event", threadId: "recent", event: { method: "thread/name/updated", params: { threadName: "网页 <优化> & 测试" } } });
  await expect(page).toHaveTitle("codex-网页 <优化> & 测试");
  await expect(other).toHaveTitle("codex-Thread saved");
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page).toHaveTitle("Codex Console");
  expect(errors).toEqual([]);
});

test("typing during the first index request survives initial selection but not a thread switch", async ({ page }) => {
  const { releaseList } = await setup(page, { holdList: true });
  const input = page.locator(".composer textarea");
  const send = page.getByRole("button", { name: "发送", exact: true });
  await input.fill("保留这段草稿");
  await expect(send).toBeDisabled();
  releaseList();
  await expect(page.locator(".final-agent-message")).toContainText("Latest recent");
  await expect(input).toHaveValue("保留这段草稿");
  await expect(send).toBeEnabled();
  await page.getByRole("button", { name: /Thread saved/ }).click();
  await expect(page.locator(".final-agent-message")).toContainText("Latest saved");
  await expect(input).toHaveValue("");
});

test("restores the last conversation while the sidebar list is still pending", async ({ page }) => {
  const { errors, releaseList, reads } = await setup(page, { saved: "saved", holdList: true });
  await expect(page.locator(".final-agent-message")).toHaveText(/Latest saved/);
  await expect(page).toHaveTitle("codex-Thread saved");
  expect(reads).toContain("saved");
  releaseList(); await expect(page.locator(".thread-row")).toHaveCount(2);
  await expect(page.locator(".topbar-title")).toContainText("Thread saved");
  const actions = page.getByRole("button", { name: "线程操作", exact: true });
  const dialog = page.getByRole("dialog", { name: "线程操作" });
  await actions.click();
  await expect(dialog.locator("code")).toHaveText("saved");
  await dialog.getByRole("button", { name: "关闭线程操作" }).click();
  await page.getByRole("button", { name: /Thread recent/ }).click();
  await expect(page.locator(".final-agent-message")).toContainText("Latest recent");
  await actions.click();
  await expect(dialog.locator("code")).toHaveText("recent");
  expect(await page.evaluate(() => localStorage.getItem("codex-console-selected-thread"))).toBe("recent");
  expect(errors).toEqual([]);
});

test("a missing saved conversation falls back without waiting for a retry loop", async ({ page }) => {
  const { errors, reads } = await setup(page, { saved: "saved", missing: true });
  await expect(page.locator(".final-agent-message")).toContainText("Latest recent");
  expect(reads.filter((id) => id === "saved").length).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem("codex-console-selected-thread"))).toBe("recent");
  expect(errors).toEqual([]);
});

test("temporary history errors do not silently change the saved conversation", async ({ page }) => {
  const { reads, errors } = await setup(page, { saved: "saved", fail: true });
  await expect(page.locator(".toast-error")).toContainText("Temporary failure");
  expect(await page.evaluate(() => localStorage.getItem("codex-console-selected-thread"))).toBe("saved");
  expect(reads).toEqual(["saved"]); expect(errors).toEqual([]);
});

test("background index updates and manual refresh preserve the current conversation and draft", async ({ page }) => {
  const { errors, emit, setList } = await setup(page);
  await expect(page.locator(".final-agent-message")).toContainText("Latest recent");
  await page.locator(".composer textarea").fill("Keep this draft");
  setList(["new", "recent", "saved"]); emit({ type: "thread_index_updated", archived: false });
  await expect(page.locator(".thread-row")).toHaveCount(3);
  await expect(page.locator(".final-agent-message")).toContainText("Latest recent");
  await expect(page.locator(".composer textarea")).toHaveValue("Keep this draft");
  setList(["newer", "new", "recent", "saved"]);
  await page.getByRole("button", { name: "刷新线程索引", exact: true }).click();
  await expect(page.locator(".thread-row")).toHaveCount(4);
  await expect(page.locator(".composer textarea")).toHaveValue("Keep this draft");
  expect(errors).toEqual([]);
});

for (const mobile of [false, true]) test("advanced content search and assistant " + (mobile ? "mobile" : "desktop"), async ({ page }) => {
  if (mobile) await page.setViewportSize({ width: 375, height: 780 });
  const { errors } = await setup(page);
  const calls: Record<string, unknown>[] = [];
  await page.route(origin + "/api/search/**", async route => {
    const request = route.request();
    calls.push(request.postDataJSON());
    const data = request.url().endsWith("assistant") ? { term: "PDF", reply: "按 PDF 检索", folder: "demo" } :
      { hits: [{ id: "saved", title: "Found", snippet: "PDF 阅读器", cwd: "/tmp/demo", profile: "api" }], nextCursor: null };
    await route.fulfill({ json: { ok: true, data } });
  });
  if (mobile) await page.getByRole("button", { name: "打开线程列表" }).click();
  await page.getByRole("button", { name: "高级搜索" }).click();
  const dialog = page.getByRole("dialog", { name: "高级搜索" });
  await dialog.getByLabel("文件夹筛选").fill("demo");
  await dialog.getByLabel("关键词").fill("阅读器");
  await dialog.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(dialog.locator(".search-hit")).toContainText("PDF 阅读器");
  await expect(dialog.locator(".search-hit mark")).toHaveText("阅读器");
  expect(calls[0]).toMatchObject({ term: "阅读器", folder: "demo", scope: "content", profile: "api" });
  await dialog.locator("summary").click();
  await dialog.getByLabel("搜索提示", { exact: true }).fill("找 PDF");
  await dialog.getByLabel("发送搜索提示").click();
  await expect(dialog.getByText("按 PDF 检索")).toBeVisible();
  expect(calls[1]).toEqual({ profile: "api", messages: ["找 PDF"] });
  await expect(dialog.getByLabel("关键词")).toHaveValue("PDF");
  expect(await dialog.locator(".new-thread-body").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.locator(".search-hit").click();
  await expect(page.locator(".topbar-title")).toContainText("Thread saved");
  expect(errors).toEqual([]);
});

test("pin a thread without opening it", async ({ page }) => {
  await setup(page);
  await page.route("**/api/threads/saved/pin", route => route.fulfill({ json: { ok:true, data:["saved"] } }));
  const saved = page.locator(".thread-line").filter({hasText:"Thread saved"}).first();
  await saved.getByRole("button", {name:"置顶", exact:true}).click();
  await expect(page.locator(".thread-row").first()).toContainText("Thread saved");
  await expect(saved.getByRole("button", {name:"取消置顶"})).toBeVisible();
});

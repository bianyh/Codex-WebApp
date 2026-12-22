import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const origin = "http://10.0.0.123:8787";

for (const mobile of [false, true]) test(`official device login, models and thread creation on ${mobile ? "mobile" : "desktop"}`, async ({ page }) => {
  if (mobile) await page.setViewportSize({ width: 375, height: 770 });
  const sent: Record<string, unknown>[] = [];
  let signedIn = false;
  const queries: string[] = [];
  let createdProfile: string | undefined;
  await page.addInitScript(() => {
    (window as Window & { __openedUrls?: string[] }).__openedUrls = [];
    window.open = ((url?: string | URL) => {
      (window as Window & { __openedUrls?: string[] }).__openedUrls?.push(String(url ?? ""));
      return null;
    }) as typeof window.open;
  });
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) {
      let data: unknown = [];
      if (url.pathname === "/api/auth/me") data = { authenticated: true };
      else if (url.pathname === "/api/profiles/official/quotas") {
        queries.push(request.method());
        data = { available: true, updatedAt: Date.now(), entries: [{ id: "test", name: "Codex", primary: { usedPercent: request.method() === "GET" ? 40 : 50 } }] };
      } else if (url.pathname === "/api/runtime/status") {
        const empty = { available: true, entries: [] };
        data = { quotas: empty, skills: empty, plugins: empty, mcp: empty, hooks: empty };
      }
      else if (url.pathname === "/api/profiles") data = { api: { available: true, signedIn: true }, official: { available: true, signedIn, proxyConfigured: true } };
      else if (url.pathname === "/api/profiles/official/login/start" && request.method() === "POST") data = { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH" };
      else if (url.pathname === "/api/threads" && request.method() === "GET") data = { threads: [{ id: "api-thread", title: "API conversation", cwd: "/tmp", status: "idle", profile: "api" }], nextCursor: null };
      else if (url.pathname === "/api/threads" && request.method() === "POST") {
        const body = request.postDataJSON() as { profile?: string };
        createdProfile = body.profile;
        data = { thread: { id: "official-thread", title: "Official conversation", cwd: "/tmp", status: "idle", profile: body.profile }, items: [], pendingRequests: [] };
      } else if (url.pathname === "/api/threads/official-thread") data = { thread: { id: "official-thread", title: "Official conversation", cwd: "/tmp", status: "idle", profile: "official" }, items: [], pendingRequests: [] };
      else if (url.pathname === "/api/threads/api-thread") data = { thread: { id: "api-thread", title: "API conversation", cwd: "/tmp", status: "idle", profile: "api" }, items: [], pendingRequests: [] };
      else if (url.pathname === "/api/fs/server-directories") data = { path: "/tmp", root: "/tmp", parent: null, entries: [] };
      else if (url.pathname === "/api/models") {
        const name = url.searchParams.get("profile") === "official" ? "ChatGPT model" : "API model";
        data = [{ id: "shared", model: name, displayName: name, isDefault: true, inputModalities: ["text"] }];
      }
      else if (url.pathname.endsWith("/goal")) data = { goal: null, supported: true, canControl: true };
      else if (url.pathname === "/api/runtime/status") data = { quotas: { available: false, entries: [] }, mcp: { available: false, entries: [] }, skills: { available: false, entries: [] }, plugins: { available: false, entries: [] }, hooks: { available: false, entries: [] } };
      await route.fulfill({ json: { ok: true, data } });
      return;
    }
    const filename = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const contentType = filename.endsWith(".js") ? "text/javascript" : filename.endsWith(".css") ? "text/css" : "text/html";
    try { await route.fulfill({ body: await readFile(path.join(process.env.CODEX_CONSOLE_BUILD_DIR ?? process.cwd(), "dist/web", filename)), contentType }); }
    catch { await route.fulfill({ status: 404 }); }
  });
  await page.routeWebSocket(`${origin.replace("http", "ws")}/ws`, (socket) => {
    socket.onMessage((raw) => {
      const action = JSON.parse(String(raw));
      if (action.type === "start_turn") sent.push(action);
      if (action.type === "subscribe_thread") socket.send(JSON.stringify({ type: "thread_snapshot", snapshot: { thread: { id: action.threadId, title: action.threadId === "official-thread" ? "Official conversation" : "API conversation", cwd: "/tmp", status: "idle", profile: action.threadId === "official-thread" ? "official" : "api" }, items: [], pendingRequests: [] } }));
    });
  });

  await page.goto(origin);
  await expect(page.locator(".profile-pill")).toHaveText("API 账号");
  await expect(page.getByLabel("消息模型", { exact: true })).toHaveValue("API model");
  if (mobile) await page.getByRole("button", { name: "打开线程列表" }).click();
  await page.getByRole("button", { name: "新建线程", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("工作区目录")).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Codex 账号" })).toHaveValue("api");
  await expect(dialog.getByLabel("沙箱")).toHaveValue("danger-full-access");
  await expect(dialog.getByLabel("审批策略")).toHaveValue("never");
  await expect(dialog.getByLabel("思考程度")).toHaveValue("medium");
  await dialog.getByRole("combobox", { name: "Codex 账号" }).selectOption("official");
  await dialog.getByRole("button", { name: "登录官方账号", exact: true }).click();
  await expect(dialog.getByText("ABCD-EFGH", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { __openedUrls?: string[] }).__openedUrls)).toContain("https://auth.openai.com/codex/device");
  await expect(dialog.getByRole("button", { name: "创建线程", exact: true })).toBeDisabled();

  await expect(dialog.getByRole("button", { name: "复制验证码" })).toBeVisible();
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  signedIn = true;
  await expect(dialog.getByText("官方 Codex 账号已登录")).toBeVisible({ timeout: 7000 });
  await expect(dialog.getByText("ABCD-EFGH")).toHaveCount(0);
  await dialog.getByLabel("模型（可选）").selectOption("ChatGPT model");
  await dialog.getByRole("button", { name: "创建线程", exact: true }).click();
  await expect.poll(() => createdProfile).toBe("official");
  await expect(page.locator(".profile-pill")).toHaveText("官方账号");
  await expect(page.locator(".profile-pill")).toBeVisible();
  const model = page.getByLabel("消息模型", { exact: true });
  await expect(model).toHaveValue("ChatGPT model");
  await expect(model.locator("option")).toHaveCount(2);
  await page.locator(".composer textarea").fill("Test");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => sent.at(-1)).toMatchObject({ threadId: "official-thread", model: "ChatGPT model", effort: "medium" });
  if (mobile) await page.getByRole("button", { name: "切换上下文侧栏", exact: true }).click();
  const panel = page.locator(".context-panel:visible");
  await panel.getByRole("button", { name: "状态", exact: true }).click();
  await expect(panel).toContainText("剩余 60%");
  expect(queries).toEqual(["GET"]);
  await panel.getByRole("button", { name: "更新额度" }).click();
  await expect(panel).toContainText("剩余 50%");
  expect(queries).toEqual(["GET", "POST"]);
  if (mobile) await page.locator(".context-panel:visible").getByRole("button", { name: /关闭/ }).first().click();
  await page.getByRole("button", { name: "打开设置" }).click();
  await expect(page.getByRole("dialog").getByText("官方 Codex 账号已登录")).toBeVisible();
  await page.getByLabel("关闭设置").click();
  if (mobile) await page.getByRole("button", { name: "打开线程列表" }).click();
  await page.getByRole("button", { name: "新建线程", exact: true }).click();
  await expect(dialog.getByRole("combobox", { name: "Codex 账号" })).toHaveValue("official");
  await dialog.getByRole("button", { name: "取消" }).click();
  if (mobile) await page.getByRole("button", { name: "关闭侧栏" }).first().click();
  await page.getByRole("button", { name: "打开设置" }).click();
  await dialog.getByLabel("默认账号").selectOption("api");
  await dialog.getByLabel("思考程度").selectOption("high");
  await dialog.getByLabel("沙箱").selectOption("read-only");
  await dialog.getByLabel("审批策略").selectOption("on-request");
  await page.reload();
  if (mobile) await page.getByRole("button", { name: "打开线程列表" }).click();
  await page.getByRole("button", { name: "新建线程", exact: true }).click();
  await expect(dialog.getByRole("combobox", { name: "Codex 账号" })).toHaveValue("api");
  await expect(dialog.getByLabel("思考程度")).toHaveValue("high");
  await expect(dialog.getByLabel("沙箱")).toHaveValue("read-only");
  await expect(dialog.getByLabel("审批策略")).toHaveValue("on-request");
});

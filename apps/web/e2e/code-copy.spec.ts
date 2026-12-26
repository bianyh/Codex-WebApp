import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const origin = "http://10.0.0.123:8787";
const thread = { id: "01912345-6789-7abc-8def-0123456789ab", title: "Code copy", cwd: "/tmp", status: "completed", canRetry: true };
const markdown = [
  "Fenced: `inline code`",
  "",
  "```ts",
  "const answer = 42;",
  "  return answer;",
  "```",
  "",
  "Indented text:",
  "",
  "    first line",
  "      second line",
].join("\n");
const markdownImagePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=", "base64");

async function openConsole(page: Page, { clipboard = "api", light = false, message = markdown, historical = false } = {}) {
  const snapshot = {
    thread,
    items: [
      { id: "copy-user", kind: "user", text: "Show code" },
      { id: "copy-agent", kind: "agent", text: message, status: "final_answer" },
      ...Array.from({ length: historical ? 3 : 0 }, (_, i) => ({ id: "recent-" + i, kind: "agent", text: "Recent", status: "final_answer" })),
    ],
    pendingRequests: [],
  };
  if (light) await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(({ mode, lightMode }) => {
    localStorage.setItem("codex-console-theme", lightMode ? "light" : "dark");
    let copied = "";
    Object.defineProperty(window, "__getCopiedText", {
      configurable: true,
      value: () => copied,
    });
    if (mode === "native") return;
    if (mode === "api") {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (value: string) => { copied = value; } },
      });
      return;
    }
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    document.execCommand = (command: string) => {
      if (command !== "copy") return false;
      copied = document.querySelector<HTMLTextAreaElement>("textarea[readonly]")?.value ?? "";
      return true;
    };
  }, { mode: clipboard, lightMode: light });
  await page.route(`${origin}/**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith("/api/")) {
      if (pathname === "/api/fs/raw") {
        await route.fulfill({ body: markdownImagePng, contentType: "image/png" });
        return;
      }
      let data: unknown = [];
      if (pathname === "/api/auth/me") data = { authenticated: true };
      else if (pathname === "/api/threads") data = [thread];
      else if (pathname.endsWith("/goal")) data = { goal: null, supported: true, canControl: true };
      else if (pathname.startsWith("/api/threads/")) data = snapshot;
      else if (pathname === "/api/models") data = [];
      else if (pathname === "/api/fs/list") data = { path: "/tmp", root: "/tmp", parent: null, entries: [] };
      await route.fulfill({ json: { ok: true, data } });
      return;
    }
    const filename = pathname === "/" ? "index.html" : pathname.slice(1);
    const buildDir = process.env.CODEX_CONSOLE_BUILD_DIR ?? process.cwd();
    const contentType = filename.endsWith(".js") ? "text/javascript" : filename.endsWith(".css") ? "text/css" : filename.endsWith(".html") ? "text/html" : "application/octet-stream";
    try { await route.fulfill({ body: await readFile(path.join(buildDir, "dist/web", filename)), contentType }); }
    catch { await route.fulfill({ status: 404 }); }
  });
  await page.routeWebSocket(`${origin.replace("http", "ws")}/ws`, (socket) => {
    socket.onMessage((raw) => {
      const action = JSON.parse(String(raw));
      if (action.type === "subscribe_thread") socket.send(JSON.stringify({ type: "thread_snapshot", snapshot }));
    });
  });
  await page.goto(origin);
  await expect(page.locator("html")).toHaveAttribute("data-theme", light ? "light" : "dark");
}

test("Markdown code and preformatted blocks provide copy buttons", async ({ page }) => {
  await openConsole(page);
  await expect(page.getByText("inline code", { exact: true })).toBeVisible();
  await expect(page.locator(".prose-code-block").getByRole("button", { name: "复制代码内容", exact: true })).toHaveCount(2);

  await page.locator(".prose-code-block").first().getByRole("button", { name: "复制代码内容", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __getCopiedText?: () => string }).__getCopiedText?.())).toBe("const answer = 42;\n  return answer;");
  await expect(page.getByRole("button", { name: "已复制代码内容", exact: true })).toBeVisible();

  await page.locator(".prose-code-block").nth(1).getByRole("button", { name: "复制代码内容", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __getCopiedText?: () => string }).__getCopiedText?.())).toBe("first line\n  second line");
  await expect(page.locator(".prose-code-block").nth(1).getByRole("button", { name: "已复制代码内容", exact: true })).toBeVisible();
});

test("mobile light theme copies through the HTTP clipboard fallback without overflow", async ({ page }) => {
  await openConsole(page, { clipboard: "fallback", light: true });
  const button = page.locator(".prose-code-block").first().getByRole("button", { name: "复制代码内容", exact: true });
  await expect(button).toBeVisible();
  await expect.poll(() => button.evaluate((element) => Math.round(element.getBoundingClientRect().height))).toBeGreaterThanOrEqual(40);
  await button.click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __getCopiedText?: () => string }).__getCopiedText?.())).toBe("const answer = 42;\n  return answer;");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("Markdown images from server paths render through the authenticated file endpoint", async ({ page }) => {
  const absolutePath = "/mnt/data_disk_2/bianyuhan/codex/16/world_map_1440x720.png";
  await openConsole(page, {
    message: [
      `![世界海陆判断图，1440×720](<${absolutePath}>)`,
      "![本地图片 2](file:///tmp/second-image.png)",
      "![本地图片 3](sandbox:/tmp/third-image.png)",
      "![线程目录下的相对图片](relative-image.png)",
      "![远程图片](https://images.example.test/remote.png)",
    ].join("\n\n"),
  });

  const images = page.locator(".agent-message img.markdown-image");
  await expect(images).toHaveCount(4);
  const expectedPaths = [absolutePath, "/tmp/second-image.png", "/tmp/third-image.png", "/tmp/relative-image.png"];
  const expectedAlt = ["世界海陆判断图，1440×720", "本地图片 2", "本地图片 3", "线程目录下的相对图片"];
  for (const [index, expectedPath] of expectedPaths.entries()) {
    const image = images.nth(index);
    await expect(image).toHaveAttribute("alt", expectedAlt[index]!);
    await expect(image).toHaveAttribute("src", `/api/fs/raw?path=${encodeURIComponent(expectedPath)}`);
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1);
  }
  await expect(page.locator('.agent-message img[src="https://images.example.test/remote.png"]')).toHaveCount(1);
});

test("thread actions show and copy the full thread ID on a narrow screen", async ({ page }) => {
  await openConsole(page, { clipboard: "fallback", light: true });
  await page.setViewportSize({ width: 320, height: 700 });
  await expect(page.getByText(thread.id, { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "线程操作", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "线程操作" });
  const label = dialog.getByText(thread.id, { exact: true });
  await expect(label).toHaveText(thread.id);
  await expect(label).toBeInViewport({ ratio: 1 });
  const copy = dialog.getByRole("button", { name: "复制对话 ID", exact: true });
  await expect(copy).toBeInViewport({ ratio: 1 });
  await copy.click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __getCopiedText?: () => string }).__getCopiedText?.())).toBe(thread.id);
  await expect(dialog.getByRole("button", { name: "已复制对话 ID", exact: true })).toBeVisible();
});

test("bare Mermaid flowcharts render and retain their Chinese source on mobile", async ({ page }) => {
  const source = [
    "flowchart LR",
    '    A["当前目标与待执行计划"] --> B["定位关键依赖和可替代能力"]',
    '    B --> C["按预期决策收益选择查询"]',
    '    C --> D["观测或反馈"]',
    '    D --> E["提交带版本和来源的图谱更新"]',
    '    E --> F["校验依赖并修复受影响步骤"]',
    '    F --> G["执行下一步"]',
    "    G --> D",
  ].join("\n");
  await openConsole(page, { clipboard: "fallback", light: true, message: `流程如下：${source}\n总结：根据观测修复计划。` });
  const block = page.locator(".mermaid-block");
  const image = block.getByRole("img", { name: "Mermaid 图表" });
  await expect(image).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
  expect(await image.evaluate(async (element: HTMLImageElement) => {
    const svg = await (await fetch(element.src)).text();
    return new DOMParser().parseFromString(svg, "image/svg+xml").documentElement.textContent;
  })).toContain("校验依赖并修复受影响步骤");
  await expect(page.getByText("总结：根据观测修复计划。")).toBeVisible();

  const preview = block.getByRole("region", { name: "Mermaid 图表预览" });
  expect(await preview.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await expect(block.locator("pre")).toBeHidden();
  await block.getByRole("button", { name: "查看源码" }).click();
  await expect(block.locator("pre")).toBeVisible();
  expect(await block.locator("pre").textContent()).toBe(source);
  await block.getByRole("button", { name: "复制 Mermaid 源码" }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __getCopiedText?: () => string }).__getCopiedText?.())).toBe(source);
  await block.getByRole("button", { name: "收起源码" }).click();
  await expect(block.locator("pre")).toBeHidden();
  await expect(image).toBeVisible();
});

test("fenced Mermaid supports other diagram types and exposes invalid source", async ({ page }) => {
  const source = "sequenceDiagram\n  Alice->>Bob: Hello";
  const invalidSource = "flowchart LR\n  A --> [";
  await openConsole(page, { message: [
    "```mermaid", source, "```", "",
    "~~~mermaid", invalidSource, "~~~",
  ].join("\n") });

  const diagrams = page.locator(".mermaid-block");
  await expect(diagrams).toHaveCount(2);
  const image = diagrams.first().getByRole("img", { name: "Mermaid 图表" });
  await expect(image).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
  await expect(diagrams.last().getByRole("status")).toHaveText("无法渲染此 Mermaid 图表");
  await expect(diagrams.last().locator("pre")).toBeVisible();
  await diagrams.last().getByRole("button", { name: "复制 Mermaid 源码" }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __getCopiedText?: () => string }).__getCopiedText?.())).toBe(invalidSource);
});

test("copy whole reply preserves original Markdown and offers readable plain text", async ({ page }) => {
  const message = "# **答案**\n\n公式 $x^2$\n\n" + markdown + "\n\n| A | B |\n|---|---|\n|甲|乙|";
  await openConsole(page, { message });
  const copied = () => page.evaluate(() => (window as Window & { __getCopiedText: () => string }).__getCopiedText());
  await page.getByRole("button", { name: "复制整条回复（Markdown）" }).click();
  await expect.poll(copied).toBe(message);
  await page.getByLabel("选择复制格式").selectOption("纯文本");
  await expect.poll(copied).toContain("A\tB\n甲\t乙");
  const text = await copied();
  expect(text).toContain("答案");
  expect(text).toContain("  return answer;");
  expect(text.split("x^2")).toHaveLength(2);
  expect(text).not.toMatch(/复制|代码|最终回复|Show code|\*\*|\x60/);
});

test("mobile LAN rich copy supplies HTML and plain text without internal image URLs", async ({ page }) => {
  await openConsole(page, { light: true, clipboard: "native", message: "**示例**\n\n![配图](/tmp/private.png)\n\n" + markdown });
  await page.getByLabel("选择复制格式").selectOption("富文本");
  await expect(page.getByText("已复制富文本", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.evaluate(() => {
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    editor.id = "paste-test";
    document.body.append(editor);
    editor.focus();
  });
  await page.keyboard.press("Control+v");
  const editor = page.locator("#paste-test");
  await expect(editor.locator("strong, b").first()).toHaveText("示例");
  await expect(editor).toContainText("配图");
  await expect(editor).toContainText("return answer;");
  expect(await editor.innerHTML()).not.toMatch(/button|private.png|api\/fs/);
});

test("fullscreen Mermaid fits, zooms, pans and returns to the inline diagram", async ({ page }) => {
  await openConsole(page, { message: 'flowchart LR\n A --> B --> C --> D --> E --> F --> G --> H --> I --> J' });
  const open = page.getByRole('button', { name: '全屏查看 Mermaid 图表' });
  await open.click();
  const viewer = page.getByRole('dialog', { name: 'Mermaid 全屏预览' });
  const image = viewer.getByRole('img', { name: 'Mermaid 图表' });
  await expect(image).toBeInViewport({ ratio: 1 });
  await page.mouse.move(720, 450);
  await page.mouse.wheel(0, -200);
  await expect(viewer.locator('output')).not.toHaveText('100%');
  const start = await image.boundingBox();
  await page.mouse.down();
  await page.mouse.move(810, 500);
  await page.mouse.up();
  await expect.poll(async () => (await image.boundingBox())!.x - start!.x).toBeCloseTo(90, 0);
  await viewer.getByText('适应窗口').click();
  await expect(image).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await open.click();
  await viewer.getByLabel('放大').click();
  await expect(viewer.locator('output')).toHaveText('125%');
  await viewer.getByLabel('关闭全屏预览').click();
  await expect(open).toBeVisible();
});

test("copy from a folded reply includes the unmounted Markdown and formatted tail", async ({ page }) => {
  const message = "## 标题\n\n" + "内容".repeat(800) + "\n\n**完整结尾**\n\n" + markdown;
  await openConsole(page, { message, historical: true });
  const card = page.locator('[data-item-id="copy-agent"]');
  await expect(card.locator(".reply-preview")).toHaveCount(1);
  await expect(card).not.toContainText("完整结尾");
  const copied = () => page.evaluate(() => (window as Window & { __getCopiedText: () => string }).__getCopiedText());
  await card.getByRole("button", { name: "复制整条回复（Markdown）" }).click();
  await expect.poll(copied).toBe(message);
  await card.getByLabel("选择复制格式").selectOption("纯文本");
  await expect.poll(copied).toContain("完整结尾");
  expect(await copied()).toContain("  return answer;");
  await expect(card.locator(".reply-preview")).toHaveCount(1);
  await expect(card.locator("pre")).toHaveCount(0);
});

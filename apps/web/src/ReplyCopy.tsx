import { useEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Check, ChevronDown, Copy, X } from "lucide-react";
import { copyText } from "./WorkspaceFiles";

type Format = "Markdown" | "纯文本" | "富文本";

// Build a detached document only on demand. Never put authenticated image URLs,
// preview controls, or duplicate KaTeX accessibility trees on the clipboard.
function formattedReply(prose: HTMLElement) {
  const output = document.createElement("div");
  const allowed = new Set("H1 H2 H3 H4 H5 H6 P STRONG EM DEL BLOCKQUOTE OL UL LI TABLE THEAD TBODY TR TH TD BR HR CODE PRE A".split(" "));
  function visit(node: Node, parent: HTMLElement): string {
    function literal(value: string) {
      parent.append(value);
      return value;
    }
    if (node.nodeType === Node.TEXT_NODE) return literal(node.textContent ?? "");
    if (!(node instanceof HTMLElement)) return "";
    if (node.matches(".prose-code-block")) {
      const pre = node.querySelector("pre");
      return pre ? visit(pre, parent) : "";
    }
    if (node.matches(".katex")) return literal(node.querySelector("annotation")?.textContent ?? node.innerText);
    if (node instanceof HTMLImageElement) return literal(node.alt || "[图片]");
    if (node instanceof HTMLInputElement) return literal(node.checked ? "☑" : "☐");
    const tag = node.tagName;
    const target = allowed.has(tag) ? document.createElement(tag) : parent;
    if (target !== parent) parent.append(target);
    if (node instanceof HTMLAnchorElement && /^https?:\/\//i.test(node.getAttribute("href") ?? "")) {
      target.setAttribute("href", node.href);
    }
    if (node instanceof HTMLOListElement) target.setAttribute("start", String(node.start));
    if (tag === "PRE") {
      target.textContent = node.textContent;
      return (node.textContent ?? "").replace(/\n$/, "");
    }
    if (tag === "BR" || tag === "HR") return "\n";
    if (["TABLE", "THEAD", "TBODY", "TR"].includes(tag)) {
      return Array.from(node.children, child => visit(child, target)).join(tag === "TR" ? "\t" : "\n");
    }
    const parts = Array.from(node.childNodes, child => visit(child, target));
    if (tag === "LI") {
      const list = node.parentElement;
      const marker = list instanceof HTMLOListElement
        ? String(list.start + Array.prototype.indexOf.call(list.children, node)) + ". "
        : "• ";
      return marker + parts.join("").trim();
    }
    return parts.join("");
  }
  const plain = Array.from(prose.childNodes, child => visit(child, output)).join("");
  return { plain, html: output.innerHTML };
}

async function copyRich(plain: string, html: string) {
  if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    await navigator.clipboard.write([new ClipboardItem({
      "text/plain": new Blob([plain], { type: "text/plain" }),
      "text/html": new Blob([html], { type: "text/html" }),
    })]);
    return;
  }
  // LAN HTTP does not expose the async clipboard API.
  let written = false;
  function onCopy(event: ClipboardEvent) {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", plain);
    event.clipboardData.setData("text/html", html);
    written = true;
  }
  document.addEventListener("copy", onCopy);
  try {
    if (!document.execCommand("copy") || !written) throw new Error("无法复制富文本");
  } finally {
    document.removeEventListener("copy", onCopy);
  }
}

// A collapsed reply has only an excerpt in the DOM. Parse the complete text
// for an explicit formatted copy without expanding or moving the timeline.
function formatUnabridged(content: ReactElement) {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    flushSync(() => root.render(content));
    if (!container.hasChildNodes()) throw new Error("无法生成完整回复");
    return formattedReply(container);
  } finally {
    root.unmount();
  }
}

export function ReplyCopy({ text, prose, fullContent }: { text: string; prose: RefObject<HTMLDivElement | null>; fullContent?: ReactElement }) {
  const [status, setStatus] = useState("");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy(format: Format) {
    try {
      if (format === "Markdown") await copyText(text);
      else {
        if (!prose.current) return;
        const { plain, html } = fullContent ? formatUnabridged(fullContent) : formattedReply(prose.current);
        if (format === "纯文本") await copyText(plain);
        else await copyRich(plain, html);
      }
      setStatus("已复制" + format);
    } catch {
      setStatus("复制失败");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus(""), 2200);
  }
  const label = status || "复制整条回复（Markdown）";
  return <div className="reply-copy">
    <button type="button" title={label} aria-label={label} onClick={() => void copy("Markdown")}>
      {status === "复制失败" ? <X size={15} color="var(--red)" /> : status ? <Check size={15} color="var(--green)" /> : <Copy size={15} />}
    </button>
    <label title="选择复制格式">
      <ChevronDown size={14} aria-hidden />
      <select aria-label="选择复制格式" value="" onChange={event => void copy(event.target.value as Format)}>
        <option value="" disabled>复制整条回复为…</option>
        <option>Markdown</option>
        <option>纯文本</option>
        <option>富文本</option>
      </select>
    </label>
    <small role="status">{status}</small>
  </div>;
}

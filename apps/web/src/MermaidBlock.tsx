import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Code2, LoaderCircle, Maximize, Minus, Plus, Scan, X } from "lucide-react";
import type { ThemeMode } from "./types";

export const MermaidTheme = createContext<ThemeMode>("dark");

type DiagramImage = { url: string; width?: number; height?: number };
type DiagramResult = { source: string; theme: ThemeMode; image: DiagramImage | null };

let renderQueue = Promise.resolve();
let renderId = 0;

function renderDiagram(source: string, theme: ThemeMode, signal: AbortSignal) {
  // Mermaid's configuration is shared by all diagrams in this page.
  const render = renderQueue.then(async (): Promise<DiagramImage | null> => {
    if (signal.aborted) return null;
    if (source.length > 50_000) throw new Error("Mermaid source is too large");

    // Preserve the original source for display and copy. The render input uses
    // the app's security and theme settings, with no remote image nodes.
    const diagram = source.replace(/\r\n?/g, "\n")
      .replace(/%%\{[\s\S]*?(?:\}%%|$)/g, "")
      .trim()
      .replace(/^---[ \t]*\n[\s\S]*?\n[ \t]*---[ \t]*(?:\n|$)/, "")
      .trim();
    if (!diagram || diagram.startsWith("---") || /@\{[^}]*\b(?:img|image)\b/i.test(diagram)) {
      throw new Error("Unsupported Mermaid source");
    }

    const { default: mermaid } = await import("mermaid");
    if (signal.aborted) return null;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      suppressErrorRendering: true,
      logLevel: "fatal",
      theme: theme === "dark" ? "dark" : "default",
      fontFamily: 'Arial, "Noto Sans CJK SC", sans-serif',
    });

    const container = document.createElement("div");
    container.className = "mermaid-render-container";
    container.setAttribute("aria-hidden", "true");
    document.body.append(container);
    try {
      const { svg } = await mermaid.render(`codex-mermaid-${++renderId}`, diagram, container);
      const documentSvg = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
      if (documentSvg.localName !== "svg") throw new Error("Invalid Mermaid SVG");
      const [, , viewWidth = 0, viewHeight = 0] = documentSvg.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number) ?? [];
      return {
        url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
        width: Number.isFinite(viewWidth) && viewWidth > 0 ? Math.ceil(viewWidth) : undefined,
        height: Number.isFinite(viewHeight) && viewHeight > 0 ? Math.ceil(viewHeight) : undefined,
      };
    } finally {
      container.remove();
    }
  });
  renderQueue = render.then(() => {}, () => {});
  return render;
}

export function MermaidBlock({ source, copyButton }: { source: string; copyButton: ReactNode }) {
  const theme = useContext(MermaidTheme);
  const sourceId = useId();
  const [expanded, setExpanded] = useState(false);
  const [sourceVisible, setSourceVisible] = useState<boolean>();
  const [result, setResult] = useState<DiagramResult>();
  const currentResult = result?.source === source && result.theme === theme ? result : undefined;
  const image = currentResult?.image;
  const failed = image === null;
  const showSource = sourceVisible ?? failed;

  useEffect(() => {
    const controller = new AbortController();
    const finish = (image: DiagramImage | null) => {
      if (!controller.signal.aborted) setResult({ source, theme, image });
    };
    // Give streamed code a chance to complete before starting another layout.
    const timer = window.setTimeout(() => {
      void renderDiagram(source, theme, controller.signal).then(finish, () => finish(null));
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [source, theme]);

  return (
    <div className="prose-code-block mermaid-block">
      <div className="prose-code-toolbar">
        <span>Mermaid</span>
        <div className="mermaid-actions">
          {image && <button type="button" className="prose-copy-button" aria-label="全屏查看 Mermaid 图表" onClick={() => setExpanded(true)}>
            <Maximize size={14} />全屏
          </button>}
          <button
            type="button"
            className="prose-copy-button"
            aria-controls={sourceId}
            aria-expanded={showSource}
            onClick={() => setSourceVisible(!showSource)}
          >
            <Code2 size={14} aria-hidden="true" />
            {showSource ? "收起源码" : "查看源码"}
          </button>
          {copyButton}
        </div>
      </div>
      {image ? (
        <div className="mermaid-preview" role="region" aria-label="Mermaid 图表预览" tabIndex={0}>
          <img
            src={image.url}
            width={image.width}
            height={image.height}
            alt="Mermaid 图表"
            onError={() => setResult({ source, theme, image: null })}
          />
        </div>
      ) : (
        <div className="mermaid-status" role="status">
          {!failed && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
          {failed ? "无法渲染此 Mermaid 图表" : "正在渲染图表"}
        </div>
      )}
      {expanded && image && <DiagramViewer url={image.url} onClose={() => setExpanded(false)} />}
      <pre id={sourceId} hidden={!showSource}><code>{source}</code></pre>
    </div>
  );
}

type Point = { x: number; y: number };
const fit = { x: 0, y: 0, scale: 1 };
const center = { x: 0, y: 0 };

function DiagramViewer({ url, onClose }: { url: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>()).current;
  const [view, setView] = useState(fit);

  // Coordinates are relative to the viewport center. Keep the point under the cursor
  // or pinch midpoint anchored as the scale changes.
  function transform(factor: number, from = center, to = from) {
    setView(old => {
      const scale = Math.max(0.25, Math.min(64, old.scale * factor));
      const ratio = scale / old.scale;
      return { scale, x: to.x + (old.x - from.x) * ratio, y: to.y + (old.y - from.y) * ratio };
    });
  }

  useLayoutEffect(() => {
    const modal = dialog.current!;
    const area = stage.current!;
    modal.showModal();
    const resize = new ResizeObserver(() => setView(fit));
    resize.observe(area);
    function wheel(event: WheelEvent) {
      event.preventDefault();
      const rect = area.getBoundingClientRect();
      const delta = event.deltaY * (event.deltaMode === 0 ? 1 : 16);
      transform(Math.exp(-Math.max(-300, Math.min(300, delta)) * 0.002), {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      });
    }
    area.addEventListener("wheel", wheel, { passive: false });
    return () => {
      area.removeEventListener("wheel", wheel);
      resize.disconnect();
      modal.close();
    };
  }, []);

  return createPortal(<dialog ref={dialog} className="diagram-viewer" aria-label="Mermaid 全屏预览"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header>
      <button type="button" aria-label="缩小" onClick={() => transform(0.8)}><Minus size={18} /></button>
      <output>{Math.round(view.scale * 100)}%</output>
      <button type="button" aria-label="放大" onClick={() => transform(1.25)}><Plus size={18} /></button>
      <button type="button" onClick={() => setView(fit)}><Scan size={18} />适应窗口</button>
      <button type="button" aria-label="关闭全屏预览" onClick={onClose}><X size={20} /></button>
    </header>
    <div ref={stage} className="diagram-stage"
      onPointerDown={event => {
        if (event.button !== 0 || pointers.size >= 2) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      }}
      onLostPointerCapture={event => pointers.delete(event.pointerId)}
      onPointerMove={event => {
        const prev = pointers.get(event.pointerId);
        if (!prev) return;
        const next = { x: event.clientX, y: event.clientY };
        pointers.set(event.pointerId, next);
        const other = [...pointers.values()].find(p => p !== next);
        if (!other) return transform(1, prev, next);
        const rect = event.currentTarget.getBoundingClientRect();
        const midpoint = (p: Point) => ({
          x: (p.x + other.x - rect.width) / 2 - rect.left,
          y: (p.y + other.y - rect.height) / 2 - rect.top,
        });
        const distance = (p: Point) => Math.max(1, Math.hypot(p.x - other.x, p.y - other.y));
        transform(distance(next) / distance(prev), midpoint(prev), midpoint(next));
      }}>
      <img src={url} alt="Mermaid 图表" draggable={false}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} />
    </div>
  </dialog>, document.body);
}

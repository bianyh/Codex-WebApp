import { useEffect, useRef, useState } from "react";
import { Image as Picture, Shuffle } from "lucide-react";

const key = "codex-console-skin";
const defaults = { enabled: true, opacity: 34, blur: 0 };
function preferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    return {
      enabled: saved.enabled !== false,
      opacity: Number.isInteger(saved.opacity) ? Math.max(0, Math.min(100, saved.opacity)) : defaults.opacity,
      blur: Number.isInteger(saved.blur) ? Math.max(0, Math.min(20, saved.blur)) : defaults.blur,
    };
  } catch { return defaults; }
}

// Require at least 80% of the image to remain visible after a centered cover crop.
function fits(image: HTMLImageElement) {
  const w = image.naturalWidth, h = image.naturalHeight;
  const ratio = (w / h) / (innerWidth / innerHeight);
  return ratio >= .8 && ratio <= 1.25 && Math.min(w, h) >= 480 &&
    Math.max(innerWidth / w, innerHeight / h) <= 1.6;
}

export function useWallpaper(authenticated: boolean) {
  const [settings, setSettings] = useState(preferences);
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState("");
  const host = useRef<HTMLDivElement>(null);
  const enabled = authenticated && settings.enabled;
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(settings)); } catch { /* Session-only preferences. */ }
  }, [settings]);
  useEffect(() => {
    const layer = host.current;
    if (!enabled || !layer) return;
    let stopped = false;
    let resizeTimer: number;
    let cancel: (() => void) | undefined;
    // The layer survives revisions. Keep its decoded image until the replacement is ready.
    let visible = layer.querySelector("img");
    const load = async () => {
      setStatus("正在挑选适合屏幕的壁纸…");
      for (let i = 0; i < 3 && !stopped; i++) {
        const image = new Image();
        image.alt = "";
        image.referrerPolicy = "no-referrer";
        image.decoding = "async";
        const url = i === 1 && innerWidth > innerHeight ? "https://www.dmoe.cc/random.php"
          : "https://www.loliapi.com/acg/" + (innerWidth > innerHeight ? "pc" : "pe");
        const ready = await new Promise<boolean>(resolve => {
          const timer = window.setTimeout(() => finish(false), 4000);
          function finish(ok: boolean) { clearTimeout(timer); resolve(ok); }
          cancel = () => finish(false);
          image.onerror = () => finish(false);
          image.onload = () => {
            if (!fits(image)) return finish(false);
            image.decode().then(() => finish(true), () => finish(false));
          };
          image.src = url + "?r=" + Date.now() + "-" + i;
        });
        cancel = undefined;
        image.onerror = image.onload = null;
        if (ready && !stopped && fits(image)) {
          layer.replaceChildren(image);
          visible = image;
          setStatus("");
          return;
        }
        image.removeAttribute("src");
      }
      if (!stopped) setStatus(visible ? "未取得合适的新图片，已保留当前壁纸" : "未取得合适的图片，已使用极简背景");
    };
    let ratio = innerWidth / innerHeight;
    const resize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (document.activeElement?.matches("textarea, input")) return;
        const next = innerWidth / innerHeight;
        if (visible ? !fits(visible) : Math.abs(Math.log(next / ratio)) > .22) setRevision(n => n + 1);
        ratio = next;
      }, 400);
    };
    window.addEventListener("resize", resize);
    void load();
    return () => {
      stopped = true;
      cancel?.();
      clearTimeout(resizeTimer);
      window.removeEventListener("resize", resize);
    };
  }, [enabled, revision]);

  return {
    background: enabled && <div ref={host} aria-hidden="true" className="wallpaper-layer"
      style={{ opacity: settings.opacity / 100, filter: settings.blur ? "blur(" + settings.blur + "px)" : undefined }} />,
    controls: <div className="skin-controls">
      <div className="theme-segment" role="group" aria-label="背景皮肤">
        <button aria-pressed={!settings.enabled} className={!settings.enabled ? "active" : ""} onClick={() => setSettings({ ...settings, enabled: false })}>极简</button>
        <button aria-pressed={settings.enabled} className={settings.enabled ? "active" : ""} onClick={() => setSettings({ ...settings, enabled: true })}><Picture size={15} />二次元</button>
      </div>
      {settings.enabled && <>
        <div className="skin-info"><span role="status">{status || "每次打开随机换图"}</span>
          <button className="secondary-button" onClick={() => setRevision(n => n + 1)}><Shuffle size={14}/>换一张</button></div>
        <label>不透明度<input type="range" min="0" max="100" value={settings.opacity} onChange={e => setSettings({ ...settings, opacity: Number(e.target.value) })}/><output>{settings.opacity}%</output></label>
        <label>模糊<input type="range" min="0" max="20" value={settings.blur} onChange={e => setSettings({ ...settings, blur: Number(e.target.value) })}/><output>{settings.blur}px</output></label>
        <small>浏览器直接从 LoliAPI、樱花获取随机图片，内容由第三方提供。</small>
      </>}
    </div>,
  };
}

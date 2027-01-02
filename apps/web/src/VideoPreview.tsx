import { deviceUrl } from "./device";
import { useEffect, useRef, useState } from "react";
import { Download, LoaderCircle } from "lucide-react";

export function VideoPreview({ path, name, rawUrl }: { path: string; name: string; rawUrl: string }) {
  const [compatible, setCompatible] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const compatibilityUrl = deviceUrl(`/api/fs/video-preview?path=${encodeURIComponent(path)}`);
  useEffect(() => () => request.current?.abort(), []);

  async function prepare() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPreparing(true);
    setError("");
    try {
      const response = await fetch(compatibilityUrl, { method: "POST", credentials: "same-origin", signal: controller.signal });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) throw new Error(body?.error?.message ?? "无法生成兼容版本。");
      if (!controller.signal.aborted) setCompatible(true);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "无法生成兼容版本。");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPreparing(false);
    }
  }

  const mediaFailed = (code?: number) => {
    setError(compatible
      ? "兼容版本无法播放或已过期，请重新生成或下载原视频。"
      : code === 2 ? "视频读取中断，请重新打开预览。" : "当前浏览器无法播放原视频，可尝试兼容播放。");
    if (compatible) setCompatible(false);
  };

  return <div className="video-preview">
    {!error && !preparing && (
      <video key={String(compatible)} src={compatible ? compatibilityUrl : rawUrl} aria-label={name} controls playsInline preload="metadata"
        onError={(event) => mediaFailed(event.currentTarget.error?.code)} />
    )}
    {preparing && <div className="preview-loading" role="status"><LoaderCircle size={20} className="spin" />正在生成兼容视频，长视频可能需要一些时间</div>}
    {error && <div className="video-preview-message">
      <p className="preview-error" role="alert">{error}</p>
      <button className="primary-button" type="button" onClick={() => void prepare()}>兼容播放</button>
      <a href={rawUrl} download={name}><Download size={14} /> 下载原视频</a>
    </div>}
  </div>;
}

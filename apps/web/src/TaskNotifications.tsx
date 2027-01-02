import { deviceKey } from "./device";
import { Bell, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { TaskStopped } from "../../daemon/src/types";

const preference = "codex-console-task-notifications";
const recent = preference + "-recent";
const labels = { completed: "任务已完成", failed: "任务执行失败", paused: "任务已暂停", interrupted: "任务已中止" };
type Notice = { title: string; body: string; tag: string; threadId?: string };

function enabledHere() {
  try { return localStorage.getItem(preference) === "true"; }
  catch { return false; }
}

function permission(): NotificationPermission | "insecure" | "unsupported" {
  if (!window.isSecureContext) return "insecure";
  if (typeof Notification !== "function" || typeof Notification.requestPermission !== "function") return "unsupported";
  return Notification.permission;
}

const hints = {
  insecure: "当前地址只能使用页内提醒。请改用 HTTPS，或通过 SSH 端口转发访问 localhost，再开启系统通知。",
  unsupported: "此浏览器不支持桌面通知，将使用页内提醒。",
  denied: "浏览器已阻止通知。请在网站权限中允许通知，当前仅使用页内提醒。",
  default: "开启时请允许浏览器通知。未授权时仅使用页内提醒。",
  granted: "保持任一已登录页面打开并连接即可，切到其他窗口也能收到通知。",
};

// All tabs receive the same WebSocket event. Serialize desktop delivery and
// remember only bounded turn identifiers, never conversation titles or text.
async function oncePerBrowser(tag: string, deliver: () => boolean) {
  const claim = () => {
    let keys: string[] = [];
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(recent) ?? "[]");
      if (Array.isArray(saved)) keys = saved.filter(key => typeof key === "string").slice(-63);
    } catch { /* Notification tags also coalesce equivalent system alerts. */ }
    if (keys.includes(tag) || !deliver()) return;
    try { localStorage.setItem(recent, JSON.stringify([...keys, tag])); } catch { /* Storage may be full. */ }
  };
  if (navigator.locks) await navigator.locks.request(preference, claim);
  else claim();
}

export function useTaskNotifications(signedIn: boolean, open: (threadId: string) => boolean) {
  const [enabled, setEnabled] = useState(enabledHere);
  const [access, setAccess] = useState(permission);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState<Notice | null>(null);
  const active = useRef(new Set<Notification>());
  const listening = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const refresh = () => { setAccess(permission()); setEnabled(enabledHere()); };
    window.addEventListener("focus", refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);
  useEffect(() => {
    if (!signedIn || !enabled) { setToast(null); return; }
    listening.current = true;
    const notifications = active.current;
    return () => {
      listening.current = false;
      for (const n of notifications) n.close();
      notifications.clear();
    };
  }, [signedIn, enabled]);
  useEffect(() => {
    if (!toast) return;
    let timer: number | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => setToast(null), 9000);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", schedule); };
  }, [toast]);

  async function toggle() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (!enabled && permission() === "default") {
        try { await Notification.requestPermission(); }
        catch { setError("浏览器未能授权，将使用页内提醒。"); }
      }
      setAccess(permission());
      localStorage.setItem(preference, String(!enabled));
      setEnabled(!enabled);
    } catch { setError("无法更改提醒设置，请检查浏览器权限和本地存储。"); }
    finally { setBusy(false); }
  }

  function visit(notice: Notice) {
    window.focus();
    if (notice.threadId && !openRef.current(notice.threadId)) {
      setToast({ ...notice, body: "已保留当前草稿，请处理后再切换会话。" });
    } else setToast(null);
  }

  function show(notice: Notice) {
    if (!listening.current || !enabledHere()) return false;
    if (permission() === "granted") {
      try {
        const n = new Notification(notice.title, {
          body: notice.body, tag: notice.tag,
          icon: document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href,
        });
        const oldest = active.current.values().next().value;
        if (oldest && active.current.size >= 20) { active.current.delete(oldest); oldest.close(); }
        active.current.add(n);
        n.onclick = () => { n.close(); visit(notice); };
        n.onclose = () => active.current.delete(n);
        n.onerror = () => { if (active.current.delete(n)) setToast(notice); };
        return true;
      } catch { /* Some browsers expose the API but reject desktop notifications. */ }
    }
    setToast(notice);
    return false;
  }

  const receive = useRef((_: TaskStopped) => {});
  receive.current = event => {
    if (!signedIn || !enabled || typeof event.threadId !== "string" || !event.threadId ||
      typeof event.turnId !== "string" || !event.turnId || !Object.hasOwn(labels, event.status)) return;
    const notice = {
      title: "Codex · " + labels[event.status],
      body: typeof event.title === "string" && event.title ? event.title : "会话 " + event.threadId.slice(-8),
      tag: deviceKey("codex-" + event.threadId + "-" + event.turnId), threadId: event.threadId,
    };
    if (permission() !== "granted") { setToast(notice); return; }
    void oncePerBrowser(notice.tag, () => show(notice)).catch(() => show(notice));
  };

  const settings = <section className="settings-section">
    <div className="settings-section-title">
      <Bell size={16}/><div><strong>任务提醒</strong><span>完成、失败、暂停或中止时提醒，包含会话标题。</span></div>
    </div>
    <div className="notification-options">
      <div>
        <button type="button" role="switch" className="task-auto" aria-label="浏览器任务提醒"
          aria-checked={enabled} disabled={busy} onClick={toggle}>
          <span aria-hidden="true"/>{busy ? "等待授权…" : enabled ? "已开启" : "未开启"}
        </button>
        {enabled && <button type="button" className="notification-test" onClick={() => show({
          title: "Codex · 测试提醒", body: "任务停止时，你将收到这样的提醒。", tag: "codex-test",
        })}>测试提醒</button>}
      </div>
      <small role="status">{error || hints[access]}</small>
    </div>
  </section>;
  const banner = signedIn && enabled && toast && <aside className="task-notice" role="status">
    <Bell size={17}/>
    <button onClick={() => visit(toast)}><strong>{toast.title}</strong><span>{toast.body}</span></button>
    <button aria-label="关闭任务提醒" onClick={() => setToast(null)}><X size={16}/></button>
  </aside>;
  return { settings, banner, receive };
}

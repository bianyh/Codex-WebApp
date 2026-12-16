import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, KeyRound, RefreshCw } from "lucide-react";
import type { DeviceLogin, ProfilesStatus } from "../../daemon/src/types";
import { CopyButton } from "./CopyButton";

type Api = <T>(url: string, init?: RequestInit) => Promise<T>;

export function useProfiles(authenticated: boolean | null, api: Api) {
  const [status, setStatus] = useState<ProfilesStatus>();
  const [login, setLogin] = useState<DeviceLogin>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const refresh = useCallback(async (failed = false) => {
    const current = ++generation.current;
    if (failed) {
      setLogin(undefined);
      setError("官方授权未完成或验证码已过期，请重新登录。");
    }
    try {
      const value = await api<ProfilesStatus>("/api/profiles");
      if (current !== generation.current) return;
      if (typeof value?.official?.signedIn !== "boolean" || typeof value.official.proxyConfigured !== "boolean") {
        throw new Error("invalid status");
      }
      setStatus(value);
      if (value.official.signedIn) {
        setLogin(undefined);
        setError("");
      }
    } catch {
      if (current === generation.current) setStatus(undefined);
    }
  }, [api]);

  useEffect(() => {
    if (!authenticated) {
      setStatus(undefined);
      setLogin(undefined);
      setError("");
      return;
    }
    void refresh();
    const check = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", check);
    return () => {
      generation.current++;
      document.removeEventListener("visibilitychange", check);
    };
  }, [authenticated, refresh]);

  useEffect(() => {
    if (!login) return;
    const poll = window.setInterval(() => { void refresh(); }, 3000);
    const expiry = window.setTimeout(() => { void refresh(true); }, 15 * 60_000);
    return () => { clearInterval(poll); clearTimeout(expiry); };
  }, [login, refresh]);

  const start = async () => {
    if (busy) return;
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    setBusy(true);
    setLogin(undefined);
    setError("");
    try {
      const value = await api<DeviceLogin>("/api/profiles/official/login/start", { method: "POST", body: "{}" });
      if (!value?.userCode || new URL(value.verificationUrl).origin !== "https://auth.openai.com") {
        throw new Error("未收到有效的官方登录信息");
      }
      setLogin(value);
      if (popup) popup.location.replace(value.verificationUrl);
      else window.open(value.verificationUrl, "_blank", "noopener,noreferrer");
    } catch (reason) {
      popup?.close();
      setError(reason instanceof Error ? reason.message : "无法开始官方登录");
      void refresh();
    } finally { setBusy(false); }
  };

  return { status, login, busy, error, start, refresh };
}

export type ProfileControls = ReturnType<typeof useProfiles>;

export function OfficialAccount({ profiles }: { profiles: ProfileControls }) {
  const { login, status, busy, error, start, refresh } = profiles;
  const official = status?.official;
  const reason = !official ? "暂时无法读取账号状态" : !official.proxyConfigured ? "尚未配置官方账号代理" :
    !official.available ? "官方 Codex 暂时不可用" : "";
  return (
    <section className="official-login-card" aria-label="官方 Codex 账号">
      <div>
        <KeyRound size={16} />
        <strong>{official?.signedIn ? "官方 Codex 账号已登录" : "官方 ChatGPT 账号"}</strong>
        <button className="icon-button" aria-label="刷新账号状态" onClick={() => void refresh()}><RefreshCw size={14} /></button>
      </div>
      {!official?.signedIn && <>
        {login ? <>
          <small>在官方页面输入下方一次性验证码，授权后返回此处。请勿与他人分享验证码。</small>
          <div><strong className="official-login-code">{login.userCode}</strong><CopyButton text={login.userCode} label="验证码" /></div>
          <a href={login.verificationUrl} target="_blank" rel="noopener noreferrer">打开官方验证页 <ExternalLink size={13} /></a>
        </> : <small>{reason || "服务器通过代理连接。请在能访问 OpenAI 的浏览器里完成设备授权。"}</small>}
        <button className="secondary-button" disabled={Boolean(reason) || busy} onClick={() => void start()}>
          {busy ? "正在连接…" : login ? "重新获取验证码" : "登录官方账号"}
        </button>
        {error && <span role="alert" className="file-error">{error}</span>}
      </>}
    </section>
  );
}

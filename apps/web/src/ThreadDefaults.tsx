import { deviceKey } from "./device";
import { approvalPolicies, sandboxModes, type PermissionUpdate } from "../../daemon/src/permissions";
import type { ProfilesStatus } from "../../daemon/src/types";
import { PermissionFields } from "./ThreadPermissions";

export const defaultsKey = deviceKey("codex-console-new-thread-defaults");
export type ThreadDefaults = Required<PermissionUpdate> & { account: "auto" | "official" | "api"; effort: string };
const efforts = ["", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
export function loadDefaults(): ThreadDefaults {
  let saved: Partial<ThreadDefaults> = {};
  try { saved = JSON.parse(localStorage.getItem(defaultsKey) ?? "{}") ?? {}; } catch { /* Invalid browser preferences. */ }
  return {
    account: saved.account === "api" || saved.account === "official" ? saved.account : "auto",
    sandbox: sandboxModes.find(x => x === saved.sandbox) ?? "danger-full-access",
    approvalPolicy: approvalPolicies.find(x => x === saved.approvalPolicy) ?? "never",
    effort: saved.effort !== undefined && efforts.includes(saved.effort) ? saved.effort : "medium",
  };
}

export function preferredAccount(account: ThreadDefaults["account"], status?: ProfilesStatus) {
  if (account !== "auto") return account;
  const official = status?.official;
  return official?.available && official.signedIn && official.proxyConfigured ? "official" : "api";
}

export function EffortField({ value, change }: { value: string; change: (effort: string) => void }) {
  return <label>思考程度<select value={value} onChange={event => change(event.target.value)}>
    {efforts.map(e => <option key={e} value={e}>{e === "medium" ? "中 · medium" : e || "沿用 Codex 设置"}</option>)}
  </select></label>;
}

export function AccessNotice({ value }: { value: PermissionUpdate }) {
  return value.sandbox === "danger-full-access" || value.approvalPolicy === "never" ?
    <small className="access-notice">{value.sandbox === "danger-full-access" && "完全访问允许读写系统用户可访问的文件及访问网络。"}
      {value.approvalPolicy === "never" && "不审批时不会要求你确认命令。"}</small> : null;
}

export function DefaultFields({ value, change }: { value: ThreadDefaults; change: (v: ThreadDefaults) => void }) {
  return <section className="settings-section">
    <div className="settings-section-title"><div><strong>新会话默认设置</strong><span>保存在此浏览器，已有会话不变</span></div></div>
    <div>
      <div className="thread-settings-grid default-fields">
        <label>默认账号<select value={value.account} onChange={event => change({ ...value, account: event.target.value as ThreadDefaults["account"] })}>
          <option value="auto">官方优先，未就绪用 API</option><option value="official">仅官方账号</option><option value="api">API 账号</option>
        </select></label>
        <EffortField value={value.effort} change={effort => change({ ...value, effort })} />
        <PermissionFields value={{ sandbox: value.sandbox, approvalPolicy: value.approvalPolicy }}
          onChange={v => change({ ...value, sandbox: v.sandbox ?? value.sandbox, approvalPolicy: v.approvalPolicy ?? value.approvalPolicy })} />
      </div>
      <AccessNotice value={value} />
    </div>
  </section>;
}

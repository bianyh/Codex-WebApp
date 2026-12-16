import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CodexProfiles, officialCodexEnvironment, prepareOfficialHome } from "./codexProfiles.js";
import { CodexProcess } from "./codex.js";

function setup() {
  const api = new CodexProcess();
  const official = new CodexProcess();
  const profiles = new CodexProfiles({ api, official });
  const apiRpc = vi.spyOn(api, "request").mockRejectedValue(new Error("no rollout found"));
  const officialRpc = vi.spyOn(official, "request").mockResolvedValue({});
  return { profiles, api, official, apiRpc, officialRpc };
}

describe("CodexProfiles", () => {
  it("merges pages, skips exhausted profiles and routes actions to the owner", async () => {
    const { profiles, apiRpc, officialRpc } = setup();
    apiRpc.mockResolvedValueOnce({ data: [{ id: "api", updatedAt: 1 }], nextCursor: "more" })
      .mockResolvedValueOnce({ data: [{ id: "older" }] });
    officialRpc.mockResolvedValueOnce({ data: [{ id: "official", updatedAt: 2 }] });
    const first = await profiles.listThreadPage({});
    expect(first.threads.map(({ id, profile }) => [id, profile])).toEqual([["official", "official"], ["api", "api"]]);
    const last = await profiles.listThreadPage({ cursor: first.nextCursor! });
    expect(last.nextCursor).toBeNull();
    expect(last.threads.map((t) => t.id)).toEqual(["older"]);
    expect(apiRpc).toHaveBeenLastCalledWith("thread/list", expect.objectContaining({ cursor: "more" }));
    expect(officialRpc).toHaveBeenCalledTimes(1);
    await profiles.forThread("official").startTurn("official", { text: "continue", attachments: [] });
    expect(officialRpc).toHaveBeenLastCalledWith("turn/start", expect.objectContaining({ threadId: "official" }));
    expect(apiRpc).toHaveBeenCalledTimes(2);
  });

  it("shares cold lookups for goal and history, without trying a write on the other account", async () => {
    const { profiles, apiRpc, officialRpc, official } = setup();
    officialRpc.mockResolvedValue({ thread: { id: "t" } });
    const [owner, summary] = await Promise.all([profiles.resolve("t"), profiles.readSummary("t")]);
    expect(owner).toBe(official);
    expect(summary.profile).toBe("official");
    expect(apiRpc).toHaveBeenCalledExactlyOnceWith("thread/read", { threadId: "t", includeTurns: false });
    expect(officialRpc).toHaveBeenCalledTimes(1);
    officialRpc.mockRejectedValue(new Error("offline"));
    await expect(profiles.resumeThread("t")).rejects.toThrow("offline");
    expect(apiRpc).toHaveBeenCalledTimes(1);
  });

  it("only accepts a signed-in ChatGPT profile and preserves new thread ownership", async () => {
    const { profiles, officialRpc, apiRpc } = setup();
    officialRpc.mockResolvedValueOnce({ account: { type: "apiKey" } });
    await expect(profiles.startThread({ profile: "official" })).rejects.toThrow("登录");
    officialRpc.mockResolvedValueOnce({ account: { type: "chatgpt" } }).mockResolvedValueOnce({ thread: { id: "new" } });
    const created = await profiles.startThread({ profile: "official", model: "m" });
    expect(created.thread.profile).toBe("official");
    expect(officialRpc).toHaveBeenLastCalledWith("thread/start", expect.objectContaining({ model: "m" }));
    expect(apiRpc).not.toHaveBeenCalled();
  });

  it("keeps device login private and limits the verification link to the official host", async () => {
    const { profiles, official, apiRpc, officialRpc } = setup();
    const link = { verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-CODE" };
    const response = { type: "chatgptDeviceCode", loginId: "id", ...link };
    const receive = vi.fn();
    profiles.onEvent(receive);
    officialRpc.mockResolvedValueOnce({ account: null }).mockResolvedValueOnce(response);
    expect(await profiles.startLogin()).toEqual(link);
    expect(officialRpc).toHaveBeenLastCalledWith("account/login/start", { type: "chatgptDeviceCode" }, 30000);
    expect(profiles.loginPending).toBe(true);
    official["handleLine"](JSON.stringify({ method: "account/login/completed", params: { loginId: "id", success: false, error: "private" } }));
    expect(profiles.loginPending).toBe(false);
    expect(receive.mock.calls[0]?.[0].event).toEqual({ failed: true });
    officialRpc.mockResolvedValueOnce({ account: null }).mockResolvedValueOnce({ ...response, verificationUrl: "https://example.org/device" });
    await expect(profiles.startLogin()).rejects.toThrow("验证地址");
    expect(apiRpc).not.toHaveBeenCalled();
  });

  it("separates identical approval IDs across app servers", async () => {
    const { api, official, profiles } = setup();
    for (const [server, threadId] of [[api, "a"], [official, "o"]] as const) {
      server["handleLine"](JSON.stringify({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId } }));
    }
    const reply = vi.spyOn(official, "respond").mockResolvedValue();
    await profiles.respond("o", 7, { decision: "decline" });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(api.getPendingRequests("a")).toHaveLength(1);
    await expect(profiles.respond("o", 8, {})).rejects.toThrow("待处理");
  });

  it("prevents API settings or inherited bypass rules from overriding the proxy", () => {
    const base = { OPENAI_API_KEY: "test", OPENAI_BASE_URL: "http://api.local", CODEX_SQLITE_HOME: "/tmp/api", NO_PROXY: "*" };
    const env = officialCodexEnvironment(base, "/tmp/official", "http://127.0.0.1:7890");
    expect(env.CODEX_HOME).toBe("/tmp/official");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBeUndefined();
    expect(env.CODEX_SQLITE_HOME).toBeUndefined();
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.no_proxy).toBe("localhost,127.0.0.1,::1");
    expect(base.NO_PROXY).toBe("*");
  });

  it("rejects direct connections and aliases of the API home", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "profiles-"));
    try {
      const home = path.join(dir, "official");
      const api = path.join(dir, "api");
      await mkdir(api, { mode: 0o700 });
      await expect(prepareOfficialHome(home, api, "")).rejects.toThrow("代理");
      await symlink(api, home);
      await expect(prepareOfficialHome(home, api, "http://localhost:8080")).rejects.toThrow("独立");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

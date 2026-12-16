import { describe, expect, it, vi } from "vitest";
import { CodexProcess } from "./codex.js";
import { permissionUpdateSchema } from "./executionSettings.js";
import { permissionsFromRuntime } from "./permissions.js";

function notify(process: CodexProcess, id: string, sandbox: string, approvalPolicy = "on-request") {
  process["handleLine"](JSON.stringify({ method: "thread/settings/updated", params: {
    threadId: id, threadSettings: { sandboxPolicy: { type: sandbox }, approvalPolicy, model: "m" },
  } }));
}

describe("existing thread permissions", () => {
  it("accepts partial updates and excludes arbitrary policy objects and unrelated settings", () => {
    for (const body of [{}, { permissions: ":workspace" }, { sandbox: "externalSandbox" }, { approvalPolicy: "on-failure" },
      { sandbox: "read-only", cwd: "/" }, { approvalPolicy: "never", model: "another" }, { sandboxPolicy: { type: "dangerFullAccess" } }]) {
      expect(permissionUpdateSchema.safeParse(body).success).toBe(false);
    }
    expect(permissionUpdateSchema.parse({ approvalPolicy: "never" })).toEqual({ approvalPolicy: "never" });
    expect(permissionsFromRuntime({ sandbox: "externalSandbox" }).sandbox).toBeUndefined();
  });

  it.each([
    ["workspace-write", ":workspace", "workspaceWrite"],
    ["danger-full-access", ":danger-full-access", "dangerFullAccess"],
    ["read-only", ":read-only", "readOnly"],
  ] as const)("updates only the requested sandbox with the native %s profile", async (sandbox, permissions, actual) => {
    const server = new CodexProcess();
    const rpc = vi.spyOn(server, "request").mockImplementation(async (method) => {
      if (method === "thread/resume") return { approvalPolicy: "on-request" };
      notify(server, "target", actual);
      return {};
    });
    const result = await server.updatePermissions("target", { sandbox });
    expect(result).toMatchObject({ sandbox: actual, model: "m", approvalPolicy: "on-request" });
    expect(rpc).toHaveBeenLastCalledWith("thread/settings/update", { threadId: "target", permissions });
    await server.updatePermissions("target", { sandbox });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("waits for the matching thread even when the empty RPC result arrives first", async () => {
    const server = new CodexProcess();
    const rpc = vi.spyOn(server, "request").mockResolvedValueOnce({ sandbox: { type: "readOnly" }, approvalPolicy: "on-request" }).mockResolvedValue({});
    const result = server.updatePermissions("t", { approvalPolicy: "untrusted" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(rpc).toHaveBeenLastCalledWith("thread/settings/update", { threadId: "t", approvalPolicy: "untrusted" });
    notify(server, "other", "dangerFullAccess", "untrusted");
    expect(server.runtimeSettings("t")?.approvalPolicy).toBe("on-request");
    notify(server, "t", "readOnly", "untrusted");
    await expect(result).resolves.toMatchObject({ sandbox: "readOnly", approvalPolicy: "untrusted" });
    expect(server["listeners"].size).toBe(0);
  });

  it("rejects unconfirmed changes without replacing effective settings", async () => {
    vi.useFakeTimers();
    try {
      const server = new CodexProcess();
      vi.spyOn(server, "request").mockResolvedValueOnce({ sandbox: { type: "readOnly" } }).mockResolvedValue({});
      const checked = expect(server.updatePermissions("t", { sandbox: "workspace-write" })).rejects.toThrow("确认");
      await vi.advanceTimersByTimeAsync(5100);
      await checked;
      expect(server.runtimeSettings("t")?.sandbox).toBe("readOnly");
      expect(server["listeners"].size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("does not mutate a thread held by another app-server", async () => {
    const server = new CodexProcess();
    const rpc = vi.spyOn(server, "request").mockRejectedValue(new Error("another writer"));
    await expect(server.updatePermissions("t", { approvalPolicy: "on-request" })).rejects.toThrow("接管");
    expect(rpc).toHaveBeenCalledExactlyOnceWith("thread/resume", { threadId: "t", excludeTurns: true });
  });
});

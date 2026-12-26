import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { finish, idle, isNetworkFailure, retry, setAuto, TurnControls, type TurnControl } from "./turnControl.js";

const disconnected = { message: "stream disconnected before completion: error sending request" };
const active: TurnControl = { ...idle("official", true), turnId: "first", phase: "running" };

it("only retries transport failures and rejects policy, auth and provider refusals", () => {
  for (const message of ["error sending request", "WebSocket closed by server before response.completed",
    "Reconnecting... waiting for network Connection failed", "connection reset by peer"]) expect(isNetworkFailure(message)).toBe(true);
  for (const code of ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected"]) {
    expect(isNetworkFailure({ codexErrorInfo: { [code]: { httpStatusCode: null } } })).toBe(true);
    expect(isNetworkFailure({ ...disconnected, codexErrorInfo: { [code]: { httpStatusCode: 401 } } })).toBe(false);
  }
  for (const code of ["usageLimitExceeded", "contextWindowExceeded", "unauthorized", "badRequest", "sandboxError",
    "rateLimitExceeded", "misalignmentPolicyViolation", "sessionBudgetExceeded"]) {
    expect(isNetworkFailure({ ...disconnected, codexErrorInfo: code })).toBe(false);
  }
  for (const message of ["unexpected status 429", "insufficient quota", "invalid API key", "certificate failure"])
    expect(isNetworkFailure({ ...disconnected, additionalDetails: message })).toBe(false);
  expect(isNetworkFailure("RPC timeout: thread/turns/list")).toBe(false);
  expect(isNetworkFailure({ codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 504 } } })).toBe(true);
  expect(isNetworkFailure({ codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } })).toBe(false);
});

it("holds the queue across pauses, stop requests and failures, releasing on success only", () => {
  expect(finish(active, "completed", disconnected, true)).toEqual(idle("official", true));
  expect(finish(active, "interrupted", disconnected, false)).toEqual(idle("official", true));
  expect(finish(active, "failed", "unauthorized", true).phase).toBe("blocked");
  expect(finish({ ...active, phase: "stopping" }, "failed", disconnected, true).phase).toBe("blocked");
  const paused = finish({ ...active, phase: "pausing" }, "interrupted", disconnected, true);
  expect(paused.phase).toBe("paused");
  expect(setAuto(paused, true).phase).toBe("paused");
  const manual = finish({ ...active, auto: false }, "failed", disconnected, true);
  expect(manual.phase).toBe("network");
  const scheduled = setAuto(manual, true);
  expect(scheduled.phase).toBe("retrying");
  expect(setAuto(scheduled, false)).toEqual({ ...manual, retryAt: undefined });
});

it("backs off on repeated failures without exhausting automatic recovery", () => {
  expect([0, 1, 2, 3, 4, 5, 6, 90].map(attempts => retry({ ...active, attempts }, 0).retryAt))
    .toEqual([5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000]);
});

it("restores only task metadata after restart, without persisting provider error text", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "control-"));
  try {
    const book = new TurnControls(dir, () => {});
    await book.save("thread", finish(active, "failed", disconnected, false));
    const data = await readFile(path.join(dir, "turn-controls.json"), "utf8");
    expect(data).not.toContain(disconnected.message);
    const second = new TurnControls(dir, () => {});
    await second.load();
    expect(second.get("thread")).toEqual(book.get("thread"));
    expect(second.held("thread")).toBe(true);
    await second.save("thread", idle("official"));
    expect(second.held("thread")).toBe(false);
    expect(await readFile(path.join(dir, "turn-controls.json"), "utf8")).toBe("[]");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

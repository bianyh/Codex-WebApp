import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import argon2 from "argon2";
import { WebSocket } from "ws";
import { isWindows, resolveCommandForSpawn, terminateProcessTree } from "../apps/daemon/src/platform.ts";

// On Windows the npm launcher and its native child can hold the temporary
// working directory independently. End the entire test tree before cleanup.
async function stopTestProcess(proc) {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise(resolve => proc.once("exit", resolve));
  if (isWindows) terminateProcessTree(proc, "SIGKILL");
  else proc.kill("SIGTERM");
  await exited;
}

// Keep the local mock independent of a running dual-profile daemon.
delete process.env.CODEX_OFFICIAL_PROXY_URL;
delete process.env.CODEX_OFFICIAL_HOME;
delete process.env.CODEX_SQLITE_HOME;
// A Windows CLI helper can survive its launcher and keep its working directory
// locked. Only the supervisor removes the fixture, after its private job ends.
const inJob = isWindows && process.argv[2] === "--windows-smoke-worker";
if (isWindows && !inJob) {
  const { runWindowsSmoke } = await import("./windows-smoke.mjs");
  process.exit(await runWindowsSmoke(import.meta.url));
}
const root = inJob ? process.env.CODEX_SMOKE_ROOT : await realpath(await mkdtemp(path.join(tmpdir(), "codex-console-smoke-")));
delete process.env.CODEX_SMOKE_ROOT;
const home = path.join(root, "codex");
await mkdir(home);
// Other threads can make background requests (for example after a goal
// update). Gate only the turn under test and track its actual response ID.
const survivorText = "Continue across Web crash " + randomUUID();
const releaseReply = Promise.withResolvers();
const networkText = "network test " + randomUUID();
let interruptNetwork = false;
const liveText = "live settings " + randomUUID();
const questionMarker = "side question " + randomUUID();
const recoveryQuestion = questionMarker + " recovery";
const stepGates = [Promise.withResolvers(), Promise.withResolvers()];
const primaryCalls = [];
const samples = [];
const pauseText = "Wait to be paused " + randomUUID();
const releasePause = Promise.withResolvers();
const stops = [false, true].map(queued => ({ queued, text: "Manual stop " + randomUUID(), gate: Promise.withResolvers(), seen: false }));
let pauseSeen = false;
let survivorRequests = 0;
let survivorReply;
let requests = 0;
let nextProviderDelay = 0;
let lastProviderBody = "";
const provider = createServer(async (request, response) => {
  if (!request.url.endsWith("/responses")) {
    response.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const chunk of request) body += chunk;
  lastProviderBody = body;
  let toolStep = 0;
  if (body.includes(questionMarker)) samples.push(body);
  else if (body.includes(liveText)) {
    const index = primaryCalls.push(JSON.parse(body)) - 1;
    if (stepGates[index]) {
      toolStep = index + 1;
      await stepGates[index].promise;
    }
  }
  if (!pauseSeen && body.includes(pauseText)) {
    pauseSeen = true;
    await releasePause.promise;
  }
  for (const stop of stops) {
    if (!stop.seen && body.includes(stop.text)) {
      stop.seen = true;
      await stop.gate.promise;
    }
  }
  const survivor = body.includes(survivorText);
  if (survivor) {
    survivorRequests++;
    await releaseReply.promise;
  }
  const providerDelay = nextProviderDelay; nextProviderDelay = 0;
  if (providerDelay) await new Promise((resolve) => setTimeout(resolve, providerDelay));
  requests += 1;
  const id = `resp_smoke_${requests}`;
  const message = { id: `msg_${requests}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: body.includes("SEARCH_HINT_TEST")
    ? JSON.stringify({ term: "Smoke reply", folder: "", reply: "Search assistant test" })
    : `Smoke reply ${requests}`, annotations: [] }] };
  response.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type, body) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
  event("response.created", { response: { id, status: "in_progress", output: [] } });
  if (body.includes(recoveryQuestion) && !body.includes("主会话近期进展")) {
    response.end();
    return;
  }
  if (toolStep) {
    const item = { id: "fc_" + requests, type: "function_call", name: "update_plan", call_id: "call_" + requests,
      arguments: JSON.stringify({ plan: [{ step: "progress-marker-" + toolStep, status: "in_progress" }] }) };
    event("response.output_item.added", { output_index: 0, item });
    event("response.output_item.done", { output_index: 0, item });
    event("response.completed", { response: { id, status: "completed", output: [item] } });
    response.end();
    return;
  }
  if (interruptNetwork && body.includes(networkText)) {
    response.end();
    return;
  }
  event("response.output_item.added", { output_index: 0, item: { ...message, status: "in_progress", content: [] } });
  event("response.content_part.added", { item_id: message.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
  event("response.output_text.delta", { item_id: message.id, output_index: 0, content_index: 0, delta: message.content[0].text });
  event("response.output_text.done", { item_id: message.id, output_index: 0, content_index: 0, text: message.content[0].text });
  event("response.output_item.done", { output_index: 0, item: message });
  event("response.completed", { response: { id, status: "completed", output: [message], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
  response.end();
  if (survivor) survivorReply = message.content[0].text;
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;
await writeFile(path.join(home, "config.toml"), `model = "smoke-model"\nmodel_provider = "smoke"\n[model_providers.smoke]\nname = "Isolated smoke provider"\nbase_url = "http://127.0.0.1:${providerPort}/v1"\nwire_api = "responses"\nstream_max_retries = 1\nrequires_openai_auth = false\n`, { mode: 0o600 });
const smokeEnv = { ...process.env, CODEX_HOME: home };
const codexSpec = resolveCommandForSpawn(process.env.CODEX_COMMAND ?? "codex", ["app-server", "--listen", "stdio://"], smokeEnv);
const child = spawn(codexSpec.command, codexSpec.args, {
  cwd: root,
  env: smokeEnv,
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
const pending = new Map();
const notifications = [];
let sequence = 0;
let stderr = "";
let adapter;
let daemon;
let runtime;
child.stderr.on("data", (chunk) => { stderr += chunk; });
createInterface({ input: child.stdout }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && pending.has(message.id)) {
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  } else notifications.push(message);
});
function rpc(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${method}`)); }, 20000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
}
async function completeTurn(threadId) {
  const { turn } = await rpc("turn/start", { threadId, input: [{ type: "text", text: "Say hello without tools", text_elements: [] }] });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const finished = notifications.find((event) => event.method === "turn/completed" && event.params.turn.id === turn.id);
    if (finished) { assert.equal(finished.params.turn.status, "completed"); return turn.id; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Turn did not complete");
}
try {
  const handshake = await rpc("initialize", { clientInfo: { name: "codex_console_smoke", version: "0.1.0" }, capabilities: { experimentalApi: true } });
  child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
  const { thread } = await rpc("thread/start", { cwd: root, approvalPolicy: "never", sandbox: "read-only" });
  const goalThread = await rpc("thread/start", { cwd: root, approvalPolicy: "never", sandbox: "read-only" });
  const pausedGoal = await rpc("thread/goal/set", { threadId: goalThread.thread.id, origin: "user", objective: "Goal protocol smoke", status: "paused", tokenBudget: 1000 });
  assert.equal(pausedGoal.goal.status, "paused");
  const loadedGoal = await rpc("thread/goal/get", { threadId: goalThread.thread.id });
  assert.equal(loadedGoal.goal.objective, "Goal protocol smoke");
  process.env.CODEX_HOME = home;
  process.env.CODEX_CWD = root;
  const { CodexProcess: GoalObserver } = await import("../apps/daemon/src/codex.ts");
  adapter = new GoalObserver();
  await adapter.start();
  console.log("Cross-process goal get:", (await adapter.request("thread/goal/get", { threadId: goalThread.thread.id })).goal?.status);
  try {
    const edited = await adapter.request("thread/goal/set", { threadId: goalThread.thread.id, origin: "user", objective: "Cross-process edited goal", status: "paused" });
    console.log("Cross-process goal edit:", edited.goal?.status);
  } catch (error) { console.log("Cross-process mutation:", error.message); }
  await adapter.stop();
  await rpc("thread/goal/set", { threadId: goalThread.thread.id, origin: "user", status: "active" });
  await rpc("thread/goal/set", { threadId: goalThread.thread.id, origin: "user", status: "paused" });
  await rpc("thread/goal/clear", { threadId: goalThread.thread.id, origin: "user" });
  assert.equal((await rpc("thread/goal/get", { threadId: goalThread.thread.id })).goal, null);
  console.log("Goal protocol get/set/pause/resume/clear: passed");
  await completeTurn(thread.id);
  const lastTurnId = await completeTurn(thread.id);
  await rpc("thread/revert", { threadId: thread.id, beforeTurnId: lastTurnId });
  await completeTurn(thread.id);
  const turns = await rpc("thread/turns/list", { threadId: thread.id, sortDirection: "asc", itemsView: "full" });
  assert.equal(turns.data.length, 2);
  assert.equal(turns.data[1].status, "completed");
  console.log(JSON.stringify({ version: handshake.userAgent, historyMode: thread.historyMode, turns: turns.data.length, rollbackAndResend: "passed", localProviderRequests: requests }));
  const legacyId = randomUUID();
  const turnId = randomUUID();
  const timestamp = new Date().toISOString();
  const sessions = path.join(home, "sessions", "2026", "01", "01");
  await mkdir(sessions, { recursive: true });
  const records = [
    { timestamp, type: "session_meta", payload: { id: legacyId, timestamp, cwd: root, originator: "codex_cli_rs", cli_version: "0.150.1", source: "cli", model_provider: "smoke" } },
    { timestamp, type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { timestamp, type: "event_msg", payload: { type: "user_message", message: "Legacy smoke message", images: [], local_images: [], text_elements: [] } },
    { timestamp, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Legacy smoke message" }] } },
    { timestamp, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Legacy smoke reply" }] } },
    { timestamp, type: "event_msg", payload: { type: "task_complete", turn_id: turnId } },
  ];
  await writeFile(path.join(sessions, `rollout-2026-01-01T00-00-00-${legacyId}.jsonl`), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  const resumed = await rpc("thread/resume", { threadId: legacyId });
  console.log("Legacy resume history:", resumed.thread.historyMode, resumed.thread.turns.length);
  const legacyTurnId = resumed.thread.turns.at(-1)?.id;
  assert.equal(legacyTurnId, turnId);
  await stopTestProcess(child);
  process.env.CODEX_HOME = home;
  process.env.CODEX_CWD = root;
  const { CodexProcess } = await import("../apps/daemon/src/codex.ts");
  adapter = new CodexProcess();
  await adapter.start();
  const replay = async (threadId, instance = adapter) => {
    const events = [];
    const unsubscribe = instance.onEvent((event) => events.push(event));
    try {
      const started = await instance.startTurn(threadId, { text: "Revised message without tools", attachments: [] });
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const completed = events.find((event) => event.sourceMethod === "turn/completed" && event.event.turn.id === started.turn.id);
        if (completed) { assert.equal(completed.event.turn.status, "completed"); return; }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("Adapter resend did not complete");
    } finally { unsubscribe(); }
  };
  const modern = await adapter.rollbackLastTurn(thread.id);
  assert.equal(modern.thread.id, thread.id);
  await replay(modern.thread.id);
  assert.equal((await adapter.readThread(thread.id)).items.filter((item) => item.kind === "user").length, 2);
  const replacement = await adapter.rollbackLastTurn(legacyId);
  assert.notEqual(replacement.thread.id, legacyId);
  assert.equal(replacement.items.length, 0);
  await replay(replacement.thread.id);
  assert.equal((await adapter.readThread(legacyId)).items.filter((item) => item.kind === "user").length, 1);
  console.log("Adapter paginated rollback/resend and first-turn legacy branching: passed");
  const forked = await adapter.request("thread/fork", { threadId: legacyId });
  await replay(forked.thread.id);
  const multiTurnReplacement = await adapter.rollbackLastTurn(forked.thread.id);
  assert.notEqual(multiTurnReplacement.thread.id, forked.thread.id);
  assert.equal(multiTurnReplacement.items.filter((item) => item.kind === "user").length, 1);
  await replay(multiTurnReplacement.thread.id);
  console.log("Adapter multi-turn legacy branching and resend: passed");
  for (const sourceId of [thread.id, forked.thread.id]) {
    const original = await adapter.readThread(sourceId);
    const turnIds = [...new Set(original.items.filter((item) => item.kind === "user").map((item) => item.turnId))];
    assert.equal(turnIds.length, 2);
    assert.ok(turnIds.every((id) => typeof id === "string"));
    for (const boundary of [{ lastTurnId: turnIds[0] }, { beforeTurnId: turnIds[1] }]) {
      const branch = await adapter.forkThread(sourceId, boundary);
      assert.notEqual(branch.thread.id, sourceId);
      assert.equal(branch.items.filter((item) => item.kind === "user").length, 1);
      assert.deepEqual(branch.items.map((item) => ({ kind: item.kind, text: item.text })), original.items.filter((item) => item.turnId === turnIds[0]).map((item) => ({ kind: item.kind, text: item.text })));
      await replay(branch.thread.id);
      assert.equal((await adapter.readThread(sourceId)).items.filter((item) => item.kind === "user").length, 2);
    }
    const emptyBranch = await adapter.forkThread(sourceId, { beforeTurnId: turnIds[0] });
    assert.equal(emptyBranch.items.length, 0);
    await replay(emptyBranch.thread.id);
  }
  console.log("Exact before/after-turn and first-turn branches: paginated and legacy passed; originals preserved");
  const { withConversationTranscript } = await import("../apps/daemon/src/profileContinuation.ts");
  const otherHome = path.join(root, "second-profile");
  await mkdir(otherHome, { mode: 0o700 });
  await writeFile(path.join(otherHome, "config.toml"), `model = "other-model"
model_provider = "other"
[model_providers.other]
name = "Second local smoke provider"
base_url = "http://127.0.0.1:${providerPort}/v1"
wire_api = "responses"
requires_openai_auth = false
`, { mode: 0o600 });
  const other = new CodexProcess({ environment: { ...process.env, CODEX_HOME: otherHome }, quiet: true });
  try {
    const before = requests;
    const history = await adapter.conversationTurns(thread.id);
    const continued = await withConversationTranscript(root, root, history, adapter.version,
      (source) => other.forkFromTranscript(source, root, undefined, { sandbox: "read-only", approvalPolicy: "never" }));
    assert.equal(continued.thread.runtimeSettings.sandbox, "readOnly");
    assert.equal(continued.thread.runtimeSettings.approvalPolicy, "never");
    assert.notEqual(continued.thread.id, thread.id);
    assert.equal(continued.thread.runtimeSettings.modelProvider, "other");
    assert.equal(continued.items.filter((item) => item.kind === "user").length, 2);
    assert.equal(requests, before);
    const changed = await other.updatePermissions(continued.thread.id, { sandbox: "workspace-write", approvalPolicy: "untrusted" });
    assert.equal(changed.sandbox, "workspaceWrite");
    assert.equal(changed.approvalPolicy, "untrusted");
    await other.stop();
    await other.start();
    const resumedPermissions = (await other.resumeThread(continued.thread.id)).thread.runtimeSettings;
    assert.equal(resumedPermissions.sandbox, "workspaceWrite");
    assert.equal(resumedPermissions.approvalPolicy, "untrusted");
    await other.updatePermissions(continued.thread.id, { sandbox: "read-only", approvalPolicy: "on-request" });
    assert.equal(requests, before);
    console.log("Permissions on a continued thread survive restart without generating a turn: passed");
    await replay(continued.thread.id, other);
    assert.ok(lastProviderBody.includes("Say hello without tools"));
    const expected = history.flatMap((turn) => turn.items.filter((item) => item.type === "agentMessage").map((item) => item.text));
    assert.equal(expected.length, 2);
    for (const answer of expected) assert.ok(lastProviderBody.includes(answer), "Prior reply missing from continued request");
    assert.equal((await other.readThread(continued.thread.id)).items.filter((item) => item.kind === "user").length, 3);
    assert.equal((await adapter.readThread(thread.id)).items.filter((item) => item.kind === "user").length, 2);
    console.log("Cross-profile history, target provider, restart and continued model context: passed");
  } finally { await other.stop(); }
  await adapter.stop();
  const dataDir = path.join(root, "console-state");
  await mkdir(dataDir);
  const password = randomUUID();
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ passwordHash: await argon2.hash(password), sessions: [], projects: [], preferences: {} }), { mode: 0o600 });
  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const port = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const repo = path.resolve(import.meta.dirname, "..");
  const env = {
    ...process.env, ...(isWindows ? { USERPROFILE: root } : {}), CODEX_CONSOLE_HOST: "127.0.0.1", CODEX_CONSOLE_PORT: String(port),
    CODEX_CONSOLE_DATA_DIR: dataDir, CODEX_CONSOLE_RUNTIME_DIR: path.join(root, "ipc"), LOG_LEVEL: "silent",
  };
  const startService = name => spawn(process.execPath, ["--import", "tsx", "apps/daemon/src/" + name + ".ts"], {
    cwd: repo, env, stdio: ["ignore", "ignore", "ignore"],
  });
  runtime = startService("runtime");
  const base = `http://127.0.0.1:${port}`;
  const startWeb = async () => {
    daemon = startService("index");
    for (let attempt = 0; attempt < 150; attempt += 1) {
      try {
        const health = await (await fetch(`${base}/api/healthz`)).json();
        if (health.data?.runtimeConnected && health.data.appServer === "ready") return;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Isolated Web and runtime services did not connect");
  };
  await startWeb();
  const loggedIn = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
  assert.equal(loggedIn.status, 200);
  const cookie = loggedIn.headers.get("set-cookie").split(";")[0];
  const http = async (url, method = "GET", body) => {
    const response = await fetch(`${base}${url}`, { method, headers: { cookie, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json();
    assert.equal(response.ok, true, `${url}: ${result.error?.message}`);
    return result.data;
  };
  const suggestion = await http("/api/search/assistant", "POST", { profile: "api", messages: ["SEARCH_HINT_TEST"] });
  assert.equal(suggestion.term, "Smoke reply");
  const matches = await http("/api/search/threads", "POST", { term: suggestion.term, folder: "", profile: "api", archived: false, scope: "content" });
  assert.ok(matches.hits.some(hit => hit.snippet.includes("Smoke reply")));
  console.log("Ephemeral search assistant and native message search: passed");
  const continueUrl = `${base}/api/threads/${thread.id}/continue`;
  const postContinuation = (body, headers) => fetch(continueUrl, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  assert.equal((await postContinuation({ profile: "official" })).status, 401);
  assert.equal((await postContinuation({ profile: "official", path: "/unexpected" }, { cookie })).status, 400);
  assert.equal((await postContinuation({ profile: "api" }, { cookie })).status, 409);
  const control = await http("/api/threads", "POST", { cwd: root, model: "smoke-model", approvalPolicy: "never", sandbox: "read-only" });
  const controlId = control.thread.id;
  const controlEvents = [];
  const controlSocket = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { cookie, origin: base } });
  controlSocket.on("message", (raw) => controlEvents.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => { controlSocket.once("open", resolve); controlSocket.once("error", reject); });
  controlSocket.send(JSON.stringify({ type: "subscribe_thread", threadId: controlId }));
  const until = async (predicate, label) => { for (let attempt = 0; attempt < 400; attempt += 1) { const result = await predicate(); if (result) return result; await new Promise((resolve) => setTimeout(resolve, 50)); } throw new Error(`Timeout: ${label}`); };
  await until(() => controlEvents.some((event) => event.type === "thread_snapshot"), "subscription");
  const permissionsUrl = `/api/threads/${controlId}/permissions`;
  const changePermissions = (body, headers) => fetch(base + permissionsUrl, {
    method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await changePermissions({ sandbox: "workspace-write" })).status, 401);
  assert.equal((await changePermissions({ approvalPolicy: "never", cwd: "/" }, { cookie })).status, 400);
  const permissions = await http(permissionsUrl, "PATCH", { sandbox: "workspace-write", approvalPolicy: "on-request" });
  assert.equal(permissions.sandbox, "workspaceWrite");
  assert.equal(permissions.approvalPolicy, "on-request");
  await until(() => controlEvents.some((event) => event.event?.method === "thread/settings/updated" &&
    event.event.params.threadSettings.sandboxPolicy.type === "workspaceWrite"), "permission notification");
  const refreshed = await http(`/api/threads/${controlId}`);
  assert.equal(refreshed.thread.id, controlId);
  assert.equal(refreshed.thread.runtimeSettings.sandbox, "workspaceWrite");
  assert.equal(refreshed.items.length, 0);
  assert.equal((await http(permissionsUrl, "PATCH", { sandbox: "read-only" })).approvalPolicy, "on-request");
  console.log("Authenticated in-place permissions, WS notification and reload before the first turn: passed");
  const listStarted = performance.now();
  const fastList = await http("/api/threads?page=true");
  const fastListMs = Math.round(performance.now() - listStarted);
  // A newly created empty thread is not necessarily materialized in the DB
  // until its first turn. Use the already persisted smoke conversation here.
  assert.ok(fastList.threads.some((entry) => entry.id === thread.id));
  assert.ok(fastListMs < 2000, "Interactive thread list should not wait for the deferred rollout scan");
  assert.equal((await fetch(`${base}/api/threads/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  await http("/api/threads/refresh", "POST", {});
  await until(() => controlEvents.some((event) => event.type === "thread_index_updated" && event.archived === false), "background thread index reconciliation");
  assert.equal((await fetch(`${base}/api/threads/${randomUUID()}`, { headers: { cookie } })).status, 404);
  console.log(`Fast indexed thread list: ${fastListMs} ms; authenticated background reconciliation: passed`);
  const controlSend = (action) => controlSocket.send(JSON.stringify({ threadId: controlId, ...action }));
  const pinUrl = "/api/threads/" + controlId + "/pin";
  assert.deepEqual(await http(pinUrl, "POST", { pinned: true }), [controlId]);
  assert.deepEqual((await http("/api/threads?page=true")).pinned, [controlId]);
  assert.deepEqual(await http(pinUrl, "POST", { pinned: false }), []);
  nextProviderDelay = 3000;
  controlSend({ type: "start_turn", text: "Queue blocker", model: "smoke-model", effort: "persistent", serviceTier: "default", mode: "plan" });
  await until(() => controlEvents.some((event) => event.event?.method === "turn/started"), "plan turn start");
  assert.equal((await http(permissionsUrl, "PATCH", { approvalPolicy: "untrusted" })).sandbox, "readOnly");
  assert.equal((await fetch(`${base}/api/threads/${controlId}/compact`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" })).status, 409);
  assert.equal((await fetch(`${base}/api/threads/${controlId}/fork`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" })).status, 409);
  const attachmentPath = path.join(dataDir, "uploads", "queue-note.txt");
  await mkdir(path.dirname(attachmentPath), { recursive: true });
  await writeFile(attachmentPath, "Attachment retained");
  controlSend({ type: "queue_turn", text: "First queued", model: "smoke-model", effort: "medium", mode: "default", attachments: [{ name: "queue-note.txt", path: attachmentPath, mime: "text/plain" }] });
  controlSend({ type: "queue_turn", text: "Second queued", model: "smoke-model" });
  await until(() => controlEvents.some((event) => event.type === "turn_queue_state" && event.queue?.length === 2), "queue entries");
  const queueUrl = `/api/threads/${controlId}/queue`;
  let queue = await http(queueUrl);
  assert.equal(queue.length, 2);
  queue = await http(queueUrl, "PATCH", { action: "edit", id: queue[0].id, text: "Edited queued" });
  assert.equal(queue[0].attachments[0].path, attachmentPath);
  assert.equal(queue[0].effort, "medium");
  assert.equal(queue[0].mode, "default");
  queue = await http(queueUrl, "PATCH", { action: "reorder", ids: [queue[1].id, queue[0].id] });
  assert.equal(queue[0].text, "Second queued");
  const staleQueue = await fetch(`${base}${queueUrl}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ action: "reorder", ids: ["missing"] }) });
  assert.equal(staleQueue.status, 409);
  for (const entry of queue) await http(queueUrl, "PATCH", { action: "delete", id: entry.id });
  assert.equal((await http(queueUrl)).length, 0);
  const firstComplete = await until(() => controlEvents.find((event) => event.event?.method === "turn/completed"), "plan turn completion");
  assert.equal(firstComplete.event.params.turn.status, "completed");
  assert.ok(controlEvents.some((event) => event.event?.method === "thread/settings/updated" && event.event.params.threadSettings.collaborationMode.mode === "plan"));
  const photo = path.join(dataDir, "uploads", "photo.png");
  await writeFile(photo, await readFile(path.join(repo, "apps/web/src/murasame-32.png")));
  controlSend({ type: "queue_turn", text: "Drain with saved settings", model: "smoke-model", effort: "medium", mode: "default", serviceTier: "default",
    attachments: [{ name: "photo.png", path: photo, mime: "image/png" }, { name: "note.txt", path: attachmentPath, mime: "text/plain" }] });
  await until(() => controlEvents.filter((event) => event.event?.method === "turn/completed").length === 2, "queue drain");
  const sent = (await http("/api/threads/" + controlId)).items.filter(item => item.kind === "user").at(-1);
  assert.deepEqual(sent.attachments?.map(a => a.kind).sort(), ["file","image"]);
  assert.equal((await http(queueUrl)).length, 0);
  assert.ok(controlEvents.some((event) => event.event?.method === "thread/settings/updated" && event.event.params.threadSettings.collaborationMode.mode === "default"));
  const controls = `/api/threads/${controlId}/control`;
  const notices = (id) => controlEvents.filter(event => event.type === "task_stopped" && event.threadId === id);
  assert.equal((await fetch(base + controls, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  await http(controls, "POST", { action: "auto", enabled: true });
  controlSend({ type: "start_turn", text: pauseText });
  await until(() => pauseSeen, "in-flight request to pause");
  const pausedTurn = await until(() => {
    const started = controlEvents.filter(event => event.event?.method === "turn/started");
    return started.length === 3 && started.at(-1).event.params.turn.id;
  }, "turn to pause");
  await http(queueUrl, "POST", { text: "After continuation" });
  await until(async () => (await http(queueUrl)).length === 1, "queue behind pause");
  await http(controls, "POST", { action: "pause", turnId: pausedTurn });
  await until(() => controlEvents.some(event => event.type === "turn_control" && event.control.phase === "paused"), "pause confirmed");
  releasePause.resolve();
  await new Promise(resolve => setTimeout(resolve, 1500));
  const paused = await http(`/api/threads/${controlId}`);
  assert.equal(paused.control.phase, "paused");
  assert.deepEqual(notices(controlId).filter(n => n.turnId === pausedTurn).map(n => n.status), ["paused"]);
  assert.equal(paused.control.auto, true);
  assert.equal((await http(queueUrl)).length, 1);
  await http(controls, "POST", { action: "continue", turnId: pausedTurn });
  await until(() => controlEvents.filter(event => event.event?.method === "turn/completed").length === 5, "continue then run queued instruction");
  assert.equal((await http(queueUrl)).length, 0);
  const continuedMessages = (await http(`/api/threads/${controlId}`)).items.filter(item => item.kind === "user");
  assert.equal(continuedMessages.at(-3).text, pauseText);
  assert.match(continuedMessages.at(-2).text, /上次中断/);
  assert.equal(continuedMessages.at(-1).text, "After continuation");
  console.log("Manual pause blocks automatic recovery and queued work until explicit continuation: passed");

  // End the SSE stream before response.completed through the CLI's own
  // retries. Only a new turn after the final failure should succeed.
  interruptNetwork = true;
  controlSend({ type: "start_turn", text: networkText });
  await until(() => controlEvents.some(event => event.event?.method === "turn/completed" && event.event.params.turn.status === "failed"), "network failure");
  interruptNetwork = false;
  await until(() => controlEvents.some(event => event.type === "turn_control" && event.control.phase === "retrying"), "retrying");
  await until(() => controlEvents.filter(event => event.event?.method === "turn/completed").length === 7, "auto-reconnect");
  assert.equal(controlEvents.filter(event => event.event?.method === "turn/completed").at(-1).event.params.turn.status, "completed");
  await http(controls, "POST", { action: "auto", enabled: false });
  assert.ok(!notices(controlId).some(n => n.status === "failed"), "automatic retries must not signal a stopped task");
  console.log("Automatic continuation after native retries and terminal stream failure: passed");
  for (const stop of stops) {
    const events = () => controlEvents.filter(e => e.event?.method === "turn/completed");
    const before = events().length;
    controlSend({ type: "start_turn", text: stop.text });
    await until(() => stop.seen, "in-flight turn for red stop");
    const turnId = (await http(`/api/threads/${controlId}`)).thread.activeTurnId;
    assert.ok(turnId);
    if (stop.queued) await http(queueUrl, "POST", { text: "Only after manual continuation" });
    controlSend({ type: "interrupt_turn", turnId });
    await until(() => events().some(e => e.event.params.turn.id === turnId && e.event.params.turn.status === "interrupted"), "stop confirmed");
    stop.gate.resolve();
    const stopped = await until(async () => {
      const data = await http(`/api/threads/${controlId}`);
      return data.lastTurnId === turnId && data.lastTurnStatus === "interrupted" && data.control?.phase !== "stopping" && data;
    }, "stopped turn in reloaded snapshot");
    assert.equal(stopped.control?.phase ?? "idle", stop.queued ? "blocked" : "idle");
    assert.deepEqual(notices(controlId).filter(n => n.turnId === turnId).map(n => n.status), ["interrupted"]);
    assert.equal((await http(queueUrl)).length, Number(stop.queued));
    await assert.rejects(http(controls, "POST", { action: "continue", turnId: "stale" }));
    await http(controls, "POST", { action: "continue", turnId });
    await until(() => events().length === before + 2 + Number(stop.queued), "continue stopped task, then drain queue");
    const resumed = await http(`/api/threads/${controlId}`);
    assert.equal(resumed.lastTurnStatus, "completed");
    const messages = resumed.items.filter(item => item.kind === "user");
    assert.match(messages.at(stop.queued ? -2 : -1).text, /上次中断/);
    if (stop.queued) assert.equal(messages.at(-1).text, "Only after manual continuation");
    await assert.rejects(http(controls, "POST", { action: "continue", turnId }));
    await assert.rejects(http(controls, "POST", { action: "continue", turnId: resumed.lastTurnId }));
  }
  console.log("Manual red stop supports explicit continuation with and without a queue, rejects stale or completed turns");
  const liveThread = await http("/api/threads", "POST", { cwd: root, model: "gpt-6.3-astra", approvalPolicy: "never", sandbox: "read-only" });
  const liveId = liveThread.thread.id;
  const liveUrl = "/api/threads/" + liveId;
  const askUrl = liveUrl + "/side-chat";
  const settingsUrl = liveUrl + "/turn-settings";
  assert.equal((await fetch(base + askUrl)).status, 401);
  assert.equal((await fetch(base + settingsUrl, { method: "PATCH", body: "{}" })).status, 401);
  controlSocket.send(JSON.stringify({ threadId: liveId, type: "start_turn", text: liveText, effort: "medium" }));
  await until(() => primaryCalls.length === 1, "first model request");
  const liveTurn = (await http(liveUrl)).thread.activeTurnId;
  assert.ok(liveTurn);
  const side1 = await http(askUrl, "POST", { question: questionMarker + " first" });
  assert.equal(side1.messages[0].sourceTurnId, liveTurn);
  assert.ok(samples[0].includes(liveText));
  assert.equal((await http(liveUrl)).thread.activeTurnId, liveTurn);
  await assert.rejects(http(settingsUrl, "PATCH", { turnId: "stale", changes: { effort: "high" } }));
  const changes = { model: "gpt-6.2-sol", effort: "high", serviceTier: "priority" };
  await http(settingsUrl, "PATCH", { turnId: liveTurn, changes });
  assert.deepEqual((await http(liveUrl)).control.overrides, changes);
  stepGates[0].resolve();
  await until(() => primaryCalls.length === 2, "step after live settings");
  assert.equal(primaryCalls[1].model, changes.model);
  assert.equal(primaryCalls[1].reasoning.effort, "high");
  assert.equal(primaryCalls[1].service_tier, "priority");
  const side2 = await http(askUrl, "POST", { question: questionMarker + " second" });
  assert.equal(side2.messages.length, 2);
  assert.ok(samples[1].includes(side1.messages[0].answer) && samples[1].includes("progress-marker-1"));
  assert.ok(!JSON.stringify(primaryCalls).includes(questionMarker));
  assert.deepEqual((await http(askUrl)).messages, side2.messages);
  const accepted = await http(askUrl, "POST", { question: recoveryQuestion, background: true });
  assert.equal(accepted.pending, recoveryQuestion);
  const recovered = await until(async () => {
    const value = await http(askUrl);
    return !value.pending && value;
  }, "isolated side-chat recovery");
  assert.equal(recovered.failure, undefined);
  assert.equal(recovered.messages.length, 3);
  assert.equal(recovered.messages[2].recovered, true);
  assert.equal(recovered.messages[2].sourceTurnId, liveTurn);
  assert.ok(samples.at(-1).includes(liveText));
  assert.ok(samples.at(-1).includes(side2.messages[1].answer));
  assert.equal(JSON.parse(samples.at(-1)).model, changes.model);
  assert.equal((await http(liveUrl)).thread.activeTurnId, liveTurn);
  assert.ok(!JSON.stringify(primaryCalls).includes(questionMarker));
  console.log("Side chat recovered after an incomplete stream without changing the active primary turn");
  await http(askUrl, "DELETE", {});
  assert.equal((await http(askUrl)).messages.length, 0);
  await http(settingsUrl, "PATCH", { turnId: liveTurn, changes: { serviceTier: "default", effort: "low" } });
  stepGates[1].resolve();
  await until(() => primaryCalls.length === 3, "step after disabling Fast");
  assert.equal(primaryCalls[2].reasoning.effort, "low");
  assert.equal(primaryCalls[2].service_tier, undefined);
  await until(async () => !(await http(liveUrl)).thread.activeTurnId, "live turn completion");
  const finished = await http(liveUrl);
  // The socket is subscribed to controlId, not this background thread.
  await until(() => notices(liveId).length, "background completion notice");
  assert.deepEqual(notices(liveId).map(n => [n.turnId, n.status]), [[liveTurn, "completed"]]);
  assert.ok(Object.keys(notices(liveId)[0]).every(key => ["type", "turnId", "threadId", "status", "title"].includes(key)));
  assert.equal(finished.items.filter(item => item.kind === "user").length, 1);
  assert.ok(!finished.control?.overrides);
  assert.equal(finished.thread.runtimeSettings.model, "gpt-6.3-astra");
  console.log("Live turn settings, two isolated samples and fresh in-progress context: passed");
  await http(`/api/threads/${controlId}/name`, "PATCH", { name: "Native capability smoke" });
  const page = await http("/api/threads?page=true&search=Native%20capability");
  assert.ok(page.threads.some((entry) => entry.id === controlId));
  const fork = await http(`/api/threads/${controlId}/fork`, "POST", {});
  assert.notEqual(fork.thread.id, controlId);
  const sourceHistory = await http(`/api/threads/${controlId}`);
  const sourceUserItems = sourceHistory.items.filter((item) => item.kind === "user");
  for (const boundary of [{ lastTurnId: sourceUserItems[0].turnId }, { beforeTurnId: sourceUserItems[1].turnId }]) {
    const branch = await http(`/api/threads/${controlId}/fork`, "POST", boundary);
    assert.equal(branch.items.filter((item) => item.kind === "user").length, 1);
  }
  for (const body of [{ lastTurnId: "a", beforeTurnId: "b" }, { beforeTurnId: "" }, { itemId: "unsupported" }]) {
    assert.equal((await fetch(`${base}/api/threads/${controlId}/fork`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) })).status, 400);
  }
  assert.equal((await fetch(`${base}/api/threads/${controlId}/fork`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ lastTurnId: randomUUID() }) })).status, 409);
  assert.equal((await fetch(`${base}/api/threads/${controlId}/fork`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  await http(`/api/threads/${fork.thread.id}/archive`, "POST", {});
  const archived = await http("/api/threads?page=true&archived=true");
  assert.ok(archived.threads.some((entry) => entry.id === fork.thread.id));
  await http(`/api/threads/${fork.thread.id}`);
  assert.ok((await http("/api/threads?page=true&archived=true")).threads.some((entry) => entry.id === fork.thread.id), "Opening an archive must not implicitly restore it");
  await http(`/api/threads/${fork.thread.id}/unarchive`, "POST", {});
  const status = await http(`/api/runtime/status?threadId=${controlId}`);
  assert.ok(status.skills.available);
  for (const key of ["quotas", "mcp", "skills", "plugins", "hooks"]) assert.equal(typeof status[key].available, "boolean");
  for (const endpoint of [`/api/threads/${controlId}/queue`, `/api/runtime/status?threadId=${controlId}`]) assert.equal((await fetch(`${base}${endpoint}`)).status, 401);
  await http(`/api/threads/${controlId}/compact`, "POST", {});
  await until(() => controlEvents.some((event) => event.event?.method === "item/completed" && event.event.params.item?.type === "contextCompaction") || controlEvents.some((event) => event.event?.method === "thread/compacted"), "context compaction");
  controlSocket.close();
  console.log("Native plan settings, queue edit/reorder/delete, attachments, thread management, inventories and context compaction: passed");
  for (const targetId of [thread.id, legacyId]) {
    const loaded = await fetch(`${base}/api/threads/${targetId}`, { headers: { cookie } });
    assert.equal(loaded.status, 200);
    const socket = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { cookie, origin: base } });
    const events = [];
    socket.on("message", (raw) => events.push(JSON.parse(String(raw))));
    await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.send(JSON.stringify({ type: "subscribe_thread", threadId: targetId }));
    for (let attempt = 0; attempt < 100 && !events.some((event) => event.type === "thread_snapshot"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    socket.send(JSON.stringify({ type: "retry_last_turn", threadId: targetId, text: "Revised through daemon" }));
    for (let attempt = 0; attempt < 200 && !events.some((event) => event.event?.method === "turn/completed"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    const failure = events.find((event) => event.type === "error");
    assert.equal(failure, undefined, failure?.error?.message);
    const completed = events.find((event) => event.event?.method === "turn/completed");
    assert.equal(completed?.event.params.turn.status, "completed", "Daemon retry did not complete");
    if (targetId === legacyId) assert.ok(events.some((event) => event.replacesThreadId === legacyId));
    socket.close();
  }
  console.log("Authenticated daemon WebSocket rollback/resend: paginated and legacy passed");
  const goalUrl = `${base}/api/threads/${thread.id}/goal`;
  assert.equal((await fetch(goalUrl)).status, 401);
  assert.equal((await fetch(goalUrl, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ objective: "Unauthorized" }) })).status, 401);
  assert.equal((await fetch(goalUrl, { method: "DELETE" })).status, 401);
  const patchGoal = async (body) => {
    const response = await fetch(goalUrl, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, 200, result.error?.message);
    return result.data;
  };
  assert.equal((await patchGoal({ objective: "HTTP goal test", tokenBudget: 1000 })).goal.status, "paused");
  assert.equal((await (await fetch(goalUrl, { headers: { cookie } })).json()).data.goal.objective, "HTTP goal test");
  assert.equal((await patchGoal({ objective: "Edited HTTP goal", tokenBudget: 2000 })).goal.status, "paused");
  assert.equal((await patchGoal({ tokenBudget: null })).goal.tokenBudget, null);
  await patchGoal({ status: "active" });
  await patchGoal({ status: "paused" });
  assert.equal((await fetch(goalUrl, { method: "DELETE", headers: { cookie } })).status, 200);
  assert.equal((await (await fetch(goalUrl, { headers: { cookie } })).json()).data.goal, null);
  const invalid = await fetch(goalUrl, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ status: "complete" }) });
  assert.equal(invalid.status, 400);
  const ownedGoal = await patchGoal({ objective: "Persistent goal", status: "paused", tokenBudget: 4000 });
  assert.equal(ownedGoal.goal.status, "paused");
  const socket = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { cookie, origin: base } });
  const goalEvents = [];
  socket.on("message", (raw) => goalEvents.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.send(JSON.stringify({ type: "subscribe_thread", threadId: thread.id }));
  for (let attempt = 0; attempt < 100 && !goalEvents.some((event) => event.type === "thread_snapshot"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(goalEvents.find((event) => event.type === "thread_snapshot")?.snapshot.goalState?.goal.objective, "Persistent goal");
  await patchGoal({ objective: "Live goal update" });
  for (let attempt = 0; attempt < 100 && !goalEvents.some((event) => event.type === "goal_state"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(goalEvents.some((event) => event.type === "goal_state" && event.state.goal.objective === "Live goal update"));
  const finalGoalClear = await fetch(goalUrl, { method: "DELETE", headers: { cookie } });
  assert.equal(finalGoalClear.status, 200);
  socket.close();
  console.log("Authenticated goal HTTP lifecycle and access control: passed");

  // Kill only Web while the real CLI is waiting on our local model. Allow it
  // to finish offline, then authenticate with the same cookie and read back.
  const survivor = await http("/api/threads", "POST", { cwd: root, model: "smoke-model", approvalPolicy: "never", sandbox: "read-only" });
  const live = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { cookie, origin: base } });
  await new Promise((resolve, reject) => { live.once("message", resolve); live.once("error", reject); });
  live.send(JSON.stringify({ type: "start_turn", threadId: survivor.thread.id, text: survivorText }));
  await until(() => survivorRequests > 0, "request sent to local provider");
  const webExited = new Promise(resolve => daemon.once("exit", resolve));
  daemon.kill("SIGKILL");
  await webExited;
  releaseReply.resolve();
  await until(() => survivorReply, "local response delivered during Web outage");
  await new Promise(resolve => setTimeout(resolve, 500));
  await startWeb();
  const replies = await until(async () => {
    const restored = await http("/api/threads/" + survivor.thread.id);
    const answers = restored.items.filter(item => item.kind === "agent" && item.text === survivorReply);
    return answers.length && answers;
  }, "restored answer");
  assert.equal(replies.length, 1);
  assert.equal(survivorRequests, 1);
  console.log("Real Codex completed its turn while Web was down and restored the answer exactly once");
} catch (error) {
  console.error(error.stack);
  if (stderr) console.error(stderr.slice(-2000));
  process.exitCode = 1;
} finally {
  for (const gate of stepGates) gate.resolve();
  for (const stop of stops) stop.gate.resolve();
  releasePause.resolve();
  releaseReply.resolve();
  for (const waiter of pending.values()) clearTimeout(waiter.timer);
  if (adapter) await adapter.stop();
  await stopTestProcess(daemon);
  await stopTestProcess(runtime);
  await stopTestProcess(child);
  await new Promise((resolve) => provider.close(resolve));
  if (!inJob) await rm(root, { recursive: true, force: true });
}

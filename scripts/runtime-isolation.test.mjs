import { createRequire } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as connectTls } from "node:tls";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { WebSocket } from "ws";

// Both profiles use the same approval ID and distinct long-running child tasks.
const fixture = `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const profile = process.argv.includes('model_provider="openai"') ? "official" : "api";
const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio:"ignore"});
const send = message => console.log(JSON.stringify(message));
const threadId = profile + "-thread";
let count = 0;
let last;
const save = () => writeFileSync(profile, JSON.stringify([process.pid,child.pid,count]));
save();
const event = (method, params, id) => send({method, id, params:{threadId, turnId:"turn"+count,...params}});
for await (const line of createInterface({input:process.stdin})) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialized") continue;
  if (!method && id===91) { event("turn/completed",{turn:{id:"turn"+count,status:"completed"}}); continue; }
  let result = {};
  if (method === "initialize") result = {userAgent:"codex/0.177.4"};
  if (method === "account/read") result = {account:{type:"chatgpt"}};
  if (method.startsWith("thread/")) result = {thread:{id:threadId,status:"idle",turns:last ? [last] : []}};
  if (method === "turn/start") {
    count++; save();
    result = {turn:{id:"turn"+count}};
    event("turn/started",result);
    if(count===1) event("item/commandExecution/requestApproval",{command:"pwd"},91);
  }
  if (method === "turn/steer" && params.input[0].text === "drop network") {
    const error = {message:"stream disconnected before completion: error sending request"};
    last = {id:"turn"+count, status:"failed", error, items:[]};
    event("error", {error,willRetry:false});
    event("turn/completed", {turn:last});
    event("turn/completed", {turn:last});
  }
  if (method === "turn/interrupt") event("turn/interrupted",{});
  send({id,result});
}
child.kill();
`;

async function eventually(read, check) {
  for (let i = 0; i < 160; i++) {
    const value = await read().catch(() => undefined);
    if (value !== undefined && check(value)) return value;
    await sleep(75);
  }
  throw new Error("Timed out waiting for " + check);
}

it.skipIf(process.platform !== "linux" && process.platform !== "win32")("reattaches to both running profiles and restores pending approvals and queues after Web SIGKILL", async () => {
  const isWin = process.platform === "win32";
  const dir = await mkdtemp(path.join(tmpdir(), "rt-"));
  const portProbe = createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const base = "http://127.0.0.1:" + port;
  const env = {
    ...(isWin ? {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATHEXT: process.env.PATHEXT,
      COMSPEC: process.env.COMSPEC,
      TEMP: dir,
      TMP: dir,
      USERPROFILE: dir,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
    } : {}),
    HOME: dir, PATH: process.env.PATH, CODEX_CWD: dir, CODEX_COMMAND: path.join(dir, "mock.mjs"),
    CODEX_CONSOLE_DATA_DIR: path.join(dir, "data"), CODEX_CONSOLE_RUNTIME_DIR: path.join(dir, "ipc"),
    CODEX_OFFICIAL_PROXY_URL: "http://127.0.0.1:1", CODEX_CONSOLE_PORT: String(port), LOG_LEVEL: "error",
  };
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const args = name => ["--import", tsxLoader, path.resolve("apps/daemon/src/" + name + ".ts")];
  const run = name => spawn(process.execPath, args(name), { cwd: dir, env, detached: !isWin, windowsHide: true, stdio: ["ignore","ignore","inherit"] });
  const stop = async (child, signal) => {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exited = once(child, "exit");
    if (isWin) {
      try { execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" }); }
      catch { try { child.kill(); } catch {} }
    } else {
      process.kill(-child.pid, signal);
    }
    await exited;
  };
  let runtime, web, socket, cookie;
  const api = async (route, data) => {
    const res = await fetch(base + "/api/" + route, {
      headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json" },
      ...(data ? { method: "POST", body: JSON.stringify(data) } : {}),
    });
    if (res.headers.has("set-cookie")) cookie = res.headers.get("set-cookie").split(";")[0];
    if (!res.ok) throw new Error(route + ": " + res.status);
    return (await res.json()).data;
  };
  const health = () => api("healthz");
  const pids = async profile => JSON.parse(await readFile(path.join(dir,profile), "utf8"));
  const connect = async () => {
    socket = new WebSocket(base.replace("http:", "ws:") + "/ws", { origin: base, headers: { cookie } });
    await once(socket,"message");
  };
  const send = (type, threadId, fields={}) => socket.send(JSON.stringify({ type, threadId, ...fields }));
  try {
    await writeFile(env.CODEX_COMMAND, fixture, { mode: 0o700 });
    const password = randomBytes(20).toString("hex");
    execFileSync(process.execPath, [...args("index"), "password", "set"], { cwd:dir, env, input:password });
    runtime = run("runtime");
    web = run("index");
    await eventually(health, data => data.runtimeConnected);
    if (!isWin) {
      expect((await stat(dir+"/ipc")).mode & 0o777).toBe(0o700);
      expect((await stat(dir+"/ipc/api.sock")).mode & 0o777).toBe(0o600);
    }
    await api("auth/login",{password});
    await connect();
    for (const profile of ["api","official"]) {
      const {thread} = await api("threads",{profile});
      send("start_turn",thread.id,{text:"first"});
    }
    await eventually(health,data=>data.activeThreads===2 && data.pendingRequests===2);
    send("queue_turn","api-thread",{text:"second"});
    await eventually(health,data=>data.queuedTurns===1);
    const before = [await pids("api"),await pids("official")];
    socket.terminate();
    await stop(web,"SIGKILL");
    for (const [pid, child] of before) { process.kill(pid,0); process.kill(child,0); }
    if (isWin) {
      const keys = await readdir(path.join(dir, ".local", "state", "codex-console", "pipe-keys"));
      const file = keys.find(name => name.endsWith("-api.key"));
      expect(file).toBeDefined();
      const peer = connectTls({
        path: "\\\\.\\pipe\\" + file.slice(0, -4),
        minVersion: "TLSv1.2", maxVersion: "TLSv1.2", ciphers: "PSK-AES256-GCM-SHA384",
        pskCallback: () => ({ identity: "codex-web", psk: randomBytes(32) }),
      });
      let connected = false, exposed = false;
      peer.on("data", () => { exposed = true; });
      peer.on("secureConnect", () => { exposed = true; });
      peer.on("connect", () => { connected = true; });
      peer.on("error", () => {});
      await new Promise(resolve => peer.once("close", resolve));
      expect(connected).toBe(true);
      expect(exposed).toBe(false);
    }
    web = run("index");
    await eventually(health,data=>data.runtimeConnected && data.activeThreads===2 && data.pendingRequests===2 && data.queuedTurns===1);
    expect([await pids("api"),await pids("official")]).toEqual(before);
    await connect();
    for (const id of ["api-thread","official-thread"]) {
      const result = await api("threads/"+id);
      expect(result.thread).toMatchObject({canInterrupt:true,status:"running",activeTurnId:"turn1"});
      expect(result.pendingRequests).toMatchObject([{id:91}]);
      send("subscribe_thread",id);
      send("respond_request",id,{requestId:91,response:{decision:"accept"}});
    }
    await eventually(health,data=>data.pendingRequests===0 && data.activeThreads===1 && data.queuedTurns===0);
    expect((await pids("api"))[2]).toBe(2);
    expect((await pids("official"))[2]).toBe(1);
    send("interrupt_turn","api-thread");
    await eventually(health,data=>data.activeThreads===0);
    const auto = "threads/api-thread/control";
    await api(auto, { action:"auto", enabled:true });
    send("start_turn","api-thread",{text:"network fixture"});
    await eventually(health,data=>data.activeThreads===1);
    send("queue_turn","api-thread",{text:"wait until success"});
    await eventually(health,data=>data.queuedTurns===1);
    send("steer_turn","api-thread",{turnId:"turn3",text:"drop network"});
    const state = async () => (await api("threads/api-thread")).control;
    await eventually(state, result=>result.phase==="retrying" && result.attempts===0);
    socket.terminate();
    await stop(web,"SIGKILL");
    web = run("index");
    await eventually(health,data=>data.runtimeConnected);
    await eventually(state, result=>result.phase==="running" && result.turnId==="turn4" && result.attempts===1);
    expect((await health()).queuedTurns).toBe(1);
    expect((await pids("api"))[2]).toBe(4);
    await connect();
    send("subscribe_thread","api-thread");
    send("steer_turn","api-thread",{turnId:"turn4",text:"drop network"});
    const failedAgain = await eventually(state, result=>result.phase==="retrying" && result.attempts===1);
    expect(failedAgain.retryAt).toBeGreaterThan(Date.now()+5000);
    await api(auto, { action:"auto", enabled:false });
    expect((await state()).phase).toBe("network");
    await api(auto, { action:"continue", turnId:"turn4" });
    await eventually(health,data=>data.activeThreads===1);
    send("interrupt_turn","api-thread",{turnId:"turn5"});
    await eventually(state, result=>result.phase==="blocked");
    expect((await health()).queuedTurns).toBe(1);
    await api(auto, { action:"next", turnId:"turn5" });
    await eventually(health,data=>data.activeThreads===1 && data.queuedTurns===0);
    expect((await pids("api"))[2]).toBe(6);
    expect((await pids("official"))[2]).toBe(1);
  } finally {
    socket?.terminate();
    await stop(web,"SIGKILL");
    await stop(runtime,"SIGTERM");
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
},45000);

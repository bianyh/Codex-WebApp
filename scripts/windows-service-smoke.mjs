import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

if (process.platform !== "win32") throw new Error("Run this check on a Windows runner");
const root = await mkdtemp(path.join(tmpdir(), "console smoke "));
const instances = [];
const env = { ...process.env, USERPROFILE: root };
for (const name of Object.keys(env)) {
  if (/^CODEX_/i.test(name)) delete env[name];
}

async function instance(name) {
  const dir = path.join(root, name);
  const file = dir + ".env";
  await mkdir(path.join(dir, "codex"), { recursive: true });
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  await writeFile(file, [
    "CODEX_HOME=" + path.join(dir, "codex"),
    "CODEX_CONSOLE_REPO=" + process.cwd(),
    "CODEX_CONSOLE_DATA_DIR=" + dir,
    "CODEX_CONSOLE_PORT=" + port,
    "CODEX_CONSOLE_HOST=127.0.0.1",
  ].join("\n"));
  const run = (name, ...args) => execFileSync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.resolve("deploy/windows", name + "-codex-console.ps1"),
    "-EnvironmentFile", file, ...args,
  ], { env, stdio: "inherit", timeout: 30000 });
  const address = "http://127.0.0.1:" + port + "/api/healthz";
  const check = async () => {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      const health = await fetch(address, { signal: AbortSignal.timeout(1500) }).then(r => r.json()).catch(() => null);
      if (health?.data?.runtimeConnected && health.data.appServer === "ready") return;
      await sleep(250);
    }
    for (const role of ["web", "runtime"]) {
      const stderr = await readFile(path.join(dir, "logs", role + ".err.log"), "utf8").catch(() => "");
      console.error(role, stderr.match(/(?:Error|WARN|ERROR)[^\n]*/g)?.slice(-3).map(s => s.slice(0, 180)) ?? "no errors");
    }
    throw new Error(name + " did not connect to its Codex runtime");
  };
  const pid = async role => JSON.parse(await readFile(path.join(dir, "logs", role + ".process.json"), "utf8")).ProcessId;
  instances.push(run);
  run("start");
  await check();
  return { run, check, runtime: await pid("runtime"), web: await pid("web"), pid };
}

try {
  const first = await instance("first");
  const second = await instance("second");
  assert.notEqual(first.runtime, second.runtime);
  first.run("stop");
  assert.throws(() => process.kill(first.web, 0), { code: "ESRCH" });
  for (const pid of [first.runtime, second.runtime, second.web]) process.kill(pid, 0);
  await second.check();
  first.run("start");
  await first.check();
  assert.equal(await first.pid("runtime"), first.runtime);
  console.log("Web-only restart preserved both runtimes and the other installation");
} finally {
  for (const run of instances) run("stop", "-IncludeRuntime");
  await sleep(500);
  await rm(root, { recursive: true, force: true });
}

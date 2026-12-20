import { spawn } from "node:child_process";
import { chmod, cp, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { artifactFingerprint, validateBuildManifest } from "./build-manifest.mjs";
import { resolveCommandForSpawn } from "./spawn-command.mjs";

export function isIdleHealth(response) {
  const state = response?.data;
  return response?.ok === true && state?.ok === true && state.appServer === "ready" && state.runtimeConnected !== false && state.activeThreads === 0 &&
    [state.activeCommands, state.activeUploads, state.activeVideoConversions, state.queuedTurns, state.pendingRequests, state.turnOperations].every((count) => count === undefined || count === 0);
}

export async function waitForIdle({ readHealth, sleep, requiredSamples = 6, onState = () => {} }) {
  let idleSamples = 0;
  while (idleSamples < requiredSamples) {
    let response;
    try { response = await readHealth(); } catch { response = undefined; }
    idleSamples = isIdleHealth(response) ? idleSamples + 1 : 0;
    onState(response?.data, idleSamples);
    if (idleSamples < requiredSamples) await sleep();
  }
}

export async function prepareRelease(buildDir, release, repo) {
  await mkdir(path.dirname(release), { recursive: true, mode: 0o700 });
  await cp(buildDir, release, { recursive: true, errorOnExist: true, force: false });
  await chmod(release, 0o700);
  await cp(path.join(repo, "package.json"), path.join(release, "package.json"));
  await symlink(await realpath(path.join(repo, "node_modules")), path.join(release, "node_modules"), process.platform === "win32" ? "junction" : undefined);
}

async function run(command, args) {
  const spec = resolveCommandForSpawn(command, args);
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(output.trim()) : reject(new Error(`${command} exited with ${code}`)));
  });
}

export function deploymentEnvironment(environment, { current, revision, codexCommand, officialProxy }) {
  if (codexCommand !== undefined && (!path.isAbsolute(codexCommand) || /[\r\n\0]/.test(codexCommand))) throw new Error("Codex command must be an absolute executable path");
  const cleaned = environment.replace(/^CODEX_CONSOLE_(RELEASE_DIR|BUILD_REVISION)=.*\n?/gm, "");
  let base = codexCommand ? cleaned.replace(/^CODEX_COMMAND=.*\n?/gm, "") : cleaned;
  if (officialProxy !== undefined) {
    if (/[\r\n\0]/.test(officialProxy) || !URL.canParse(officialProxy) || !["http:", "https:"].includes(new URL(officialProxy).protocol)) {
      throw new Error("The official profile requires an HTTP proxy URL");
    }
    base = base.replace(/^CODEX_OFFICIAL_PROXY_URL=.*\n?/gm, "").trimEnd() + `\nCODEX_OFFICIAL_PROXY_URL=${JSON.stringify(officialProxy)}\n`;
  }
  return base.trimEnd() + `\nCODEX_CONSOLE_RELEASE_DIR=${current}\nCODEX_CONSOLE_BUILD_REVISION=${revision}\n` + (codexCommand ? `CODEX_COMMAND=${JSON.stringify(codexCommand)}\n` : "");
}

export async function validateCodexCommand(command, expectedVersion) {
  if (!path.isAbsolute(command) || /[\r\n\0]/.test(command)) throw new Error("Codex command must be an absolute executable path");
  const executable = await realpath(command);
  if (!(await stat(executable)).isFile()) throw new Error("Codex command is not a file");
  const version = (await run(executable, ["--version"])).match(/^codex-cli ([^\s]+)$/m)?.[1];
  if (!version || (expectedVersion && version !== expectedVersion)) throw new Error("Unexpected Codex command version");
  return executable;
}

async function deploy() {
  const repo = await realpath(process.cwd());
  if (!process.env.CODEX_CONSOLE_BUILD_DIR) throw new Error("Set CODEX_CONSOLE_BUILD_DIR to a validated staged build outside the checkout");
  const buildDir = await realpath(process.env.CODEX_CONSOLE_BUILD_DIR);
  if (buildDir === repo || buildDir.startsWith(`${repo}${path.sep}`)) throw new Error("Build directory must be outside the checkout");
  for (const filename of ["apps/daemon/dist/index.js", "apps/daemon/dist/runtime.js", "dist/web/index.html"]) {
    if (!(await stat(path.join(buildDir, filename))).isFile()) throw new Error(`Missing staged artifact: ${filename}`);
  }
  const service = "codex-console.service";
  const runtime = "codex-console-runtime.service";
  const stateDir = path.join(homedir(), ".local/state/codex-console/deployment");
  const configDir = path.join(homedir(), ".config/codex-console");
  const unitPath = path.join(homedir(), ".config/systemd/user", service);
  const environmentPath = path.join(configDir, "environment");
  const snapshot = process.env.CODEX_CONSOLE_DEPLOY_SNAPSHOT === "1";
  if (!snapshot && await run("git", ["status", "--porcelain"])) throw new Error("Commit repository changes or explicitly deploy a validated build snapshot");
  const revision = snapshot ? await validateBuildManifest(buildDir, repo) : await run("git", ["rev-parse", "--short=12", "HEAD"]);
  const suffix = new Date().toISOString().replace(/[:.]/g, "-");
  const release = path.join(stateDir, "releases", `${suffix}-${revision}`);
  await prepareRelease(buildDir, release, repo);
  if (snapshot && await artifactFingerprint(buildDir) !== await artifactFingerprint(release)) throw new Error("Release artifacts do not match validated snapshot");
  const unitTemplate = await readFile(path.join(repo, "deploy/codex-console.service"), "utf8");
  const environment = await readFile(environmentPath, "utf8");
  const originalUnit = await readFile(unitPath, "utf8");
  const runtimePath = path.join(path.dirname(unitPath), runtime);
  const runtimeTemplate = await readFile(path.join(repo, "deploy", runtime), "utf8");
  const readRuntime = () => readFile(runtimePath, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const originalRuntime = await readRuntime();
  const wasEnabled = await run("systemctl", ["--user", "is-enabled", runtime]).then(() => true, () => false);
  const requestedCommand = process.env.CODEX_CONSOLE_DEPLOY_CODEX_COMMAND;
  const codexCommand = requestedCommand ? await validateCodexCommand(requestedCommand, process.env.CODEX_CONSOLE_EXPECTED_VERSION) : undefined;
  const configuredPort = environment.match(/^CODEX_CONSOLE_PORT=(\d+)$/m)?.[1] ?? "8787";
  const healthUrl = `http://127.0.0.1:${configuredPort}/api/healthz`;
  const readHealth = async () => {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("Health check failed");
    return response.json();
  };
  const readRoot = async () => (await fetch(`http://127.0.0.1:${configuredPort}/`, { signal: AbortSignal.timeout(5000) })).ok;
  const sleep = () => new Promise((resolve) => setTimeout(resolve, 5000));
  const current = path.join(stateDir, "current");
  const officialProxy = process.env.CODEX_CONSOLE_DEPLOY_OFFICIAL_PROXY;
  const updatedEnvironment = deploymentEnvironment(environment, { current, revision, codexCommand, officialProxy });
  const checkOfficial = /^CODEX_OFFICIAL_PROXY_URL=(?!\s*(?:""|'')?\s*$).+/m.test(updatedEnvironment);
  let previous;
  try { previous = await realpath(current); } catch {}
  const log = (message) => console.log(`${new Date().toISOString()} ${message}`);
  let lastState;
  log(`Prepared release ${revision}; waiting for six consecutive idle health checks`);
  do {
    await waitForIdle({ readHealth, sleep, onState: (state, samples) => {
      const key = JSON.stringify([state?.activeThreads, samples > 0]);
      if (key !== lastState) { log(`Activity: ${state?.activeThreads ?? "unknown"}; idle samples: ${samples}/6`); lastState = key; }
    } });
  } while (!isIdleHealth(await readHealth().catch(() => undefined)));
  if (!(await run("systemctl", ["--user", "is-active", service])).includes("active")) throw new Error("Service is not active; refusing automatic replacement");
  if (await readFile(environmentPath, "utf8") !== environment || await readFile(unitPath, "utf8") !== originalUnit || await readRuntime() !== originalRuntime) throw new Error("Service configuration changed while waiting; schedule a new deployment to preserve it");
  if (codexCommand) await validateCodexCommand(codexCommand, process.env.CODEX_CONSOLE_EXPECTED_VERSION);
  await mkdir(path.join(stateDir, "backups"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(stateDir, "backups", `${suffix}.environment`), environment, { mode: 0o600 });
  await writeFile(path.join(stateDir, "backups", `${suffix}.service`), originalUnit, { mode: 0o600 });
  if (originalRuntime !== null) await writeFile(path.join(stateDir, "backups", `${suffix}.runtime.service`), originalRuntime, { mode: 0o600 });
  const mounts = [repo, await realpath(path.join(release, "node_modules"))].map((dir) => {
    if (/[\r\n]/.test(dir)) throw new Error("Invalid service path");
    return '"' + dir.replaceAll("%", "%%").replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
  });
  const withMounts = template => template.replace("[Unit]\n", `[Unit]\nRequiresMountsFor=${mounts.join(" ")}\n`);
  const installFile = async (filename, content) => {
    const temporary = `${filename}.${suffix}.tmp`;
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, filename);
    await chmod(filename, 0o600);
  };
  const switchRelease = async (target) => {
    const temporary = `${current}.${suffix}.tmp`;
    await symlink(target, temporary);
    await rename(temporary, current);
  };
  const verify = async (expectedRevision) => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        const health = await readHealth();
        if (health.ok && health.data?.appServer === "ready" && (!expectedRevision || health.data.buildRevision === expectedRevision)) {
          if (expectedRevision && (!health.data.runtimeConnected || health.data.runtimeRevision !== expectedRevision)) throw new Error("Runtime has not attached to the new release");
          if (expectedRevision && process.env.CODEX_CONSOLE_EXPECTED_VERSION && health.data.codexVersion !== process.env.CODEX_CONSOLE_EXPECTED_VERSION) throw new Error("Unexpected Codex version");
          if (expectedRevision && checkOfficial && (health.data.officialAppServer !== "ready" || health.data.officialCodexVersion !== health.data.codexVersion)) throw new Error("Official app-server is not ready");
          return health.data;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error("Deployment health verification timed out");
  };
  // Full upgrades replace both units only after the idle gate. A normal Web
  // restart never stops the runtime. On first migration stop the legacy owner
  // before starting its replacement so the two never contend for the profiles.
  if (!isIdleHealth(await readHealth())) throw new Error("Activity changed before deployment");
  await run("systemctl", ["--user", "stop", service]);
  try {
    await switchRelease(release);
    await installFile(unitPath, withMounts(unitTemplate));
    await installFile(runtimePath, withMounts(runtimeTemplate));
    await installFile(environmentPath, updatedEnvironment);
    await run("systemctl", ["--user", "daemon-reload"]);
    await run("systemctl", ["--user", "enable", runtime, service]);
    await run("systemctl", ["--user", "restart", runtime]);
    await run("systemctl", ["--user", "start", service]);
    const health = await verify(revision);
    if (!(await readRoot())) throw new Error("Web page health check failed");
    await run("systemctl", ["--user", "is-enabled", service]);
    await run("systemctl", ["--user", "is-enabled", runtime]);
    const result = { status: "deployed", revision, codexVersion: health.codexVersion, officialAppServer: health.officialAppServer, release, completedAt: new Date().toISOString() };
    await writeFile(path.join(stateDir, "result.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
    log(`Deployment verified: ${revision}; Codex ${health.codexVersion}`);
  } catch (error) {
    log("Deployment failed; restoring the previous service configuration");
    await run("systemctl", ["--user", "stop", service]);
    await run("systemctl", ["--user", "stop", runtime]).catch(() => {});
    if (!wasEnabled) await run("systemctl", ["--user", "disable", runtime]).catch(() => {});
    if (originalRuntime !== null) await installFile(runtimePath, originalRuntime);
    else await rm(runtimePath, { force: true });
    if (previous) await switchRelease(previous);
    await installFile(unitPath, originalUnit);
    await installFile(environmentPath, environment);
    await run("systemctl", ["--user", "daemon-reload"]);
    if (originalRuntime !== null) await run("systemctl", ["--user", "start", runtime]);
    await run("systemctl", ["--user", "start", service]);
    await verify();
    await writeFile(path.join(stateDir, "result.json"), JSON.stringify({ status: "rolled_back", revision, completedAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  deploy().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

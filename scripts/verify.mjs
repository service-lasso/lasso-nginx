import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packageNginx } from "./package.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const platform = process.env.TARGET_PLATFORM ?? process.platform;
const nginxVersion = process.env.NGINX_VERSION ?? "1.30.0";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    shell: false,
    ...options,
  });

  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

async function reserveLoopbackPort() {
  const { createServer } = await import("node:net");
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to reserve loopback port.")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

function parseCommandlineArgs(commandline) {
  const args = [];
  let current = "";
  let quote = null;

  const trimmed = commandline.trim();
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index] ?? "";
    const nextChar = trimmed[index + 1];

    if (char === "\\" && quote === "\"" && (nextChar === "\"" || nextChar === "\\")) {
      current += nextChar;
      index += 1;
      continue;
    }

    if ((char === "\"" || char === "'") && (!quote || quote === char)) {
      quote = quote ? null : char;
      continue;
    }

    if (!quote && /\s/.test(char)) {
      if (current) {
        args.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (quote) {
    throw new Error(`Unclosed quote in commandline: ${commandline}`);
  }

  if (current) {
    args.push(current);
  }

  return args;
}

async function waitForOk(url, timeoutMs = 20_000) {
  const startedAt = Date.now();
  let lastError = null;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok && (await response.text()) === "ok\n") {
        return;
      }
      lastError = new Error(`${url} did not return expected health payload`);
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }

  throw lastError ?? new Error(`Timed out waiting for ${url}`);
}

function renderServiceText(value, serviceRoot, httpPort) {
  return value
    .replaceAll("${SERVICE_ROOT}", serviceRoot)
    .replaceAll("${HTTP_PORT}", String(httpPort));
}

function selectPlatformValue(values, targetPlatform = platform) {
  return values?.[targetPlatform] ?? values?.default;
}

function validateStopAction(serviceManifest) {
  const action = serviceManifest.actions?.stop;
  if (!action || action.mode !== "command" || action.requiredState !== "running") {
    throw new Error(`NGINX service.json must declare a running-state command stop action: ${JSON.stringify(action)}`);
  }

  const expected = {
    win32: {
      executable: "${SERVICE_ROOT}\\.state\\extracted\\current\\nginx.exe",
      configPath: "runtime\\nginx.conf",
    },
    darwin: {
      executable: "${SERVICE_ROOT}/.state/extracted/current/sbin/nginx",
      configPath: "runtime/nginx.conf",
    },
    linux: {
      executable: "${SERVICE_ROOT}/.state/extracted/current/sbin/nginx",
      configPath: "runtime/nginx.conf",
    },
    default: {
      executable: "${SERVICE_ROOT}/.state/extracted/current/sbin/nginx",
      configPath: "runtime/nginx.conf",
    },
  };

  for (const [targetPlatform, expectation] of Object.entries(expected)) {
    const commandline = action.commandline?.[targetPlatform];
    if (!commandline) {
      throw new Error(`NGINX stop action is missing ${targetPlatform} commandline.`);
    }
    const [executable, ...args] = parseCommandlineArgs(commandline);
    const expectedArgs = ["-p", "${SERVICE_ROOT}", "-c", expectation.configPath, "-s", "quit"];
    if (executable !== expectation.executable || JSON.stringify(args) !== JSON.stringify(expectedArgs)) {
      throw new Error(`NGINX stop action ${targetPlatform} commandline drifted: ${JSON.stringify({ executable, args })}`);
    }
  }
}

async function stopNginxWithManifestAction(serviceManifest, serviceRoot, httpPort, child) {
  const action = serviceManifest.actions.stop;
  const commandline = selectPlatformValue(action.commandline);
  if (!commandline) {
    throw new Error(`NGINX stop action is missing a commandline for ${platform}.`);
  }
  const [executable, ...args] = parseCommandlineArgs(renderServiceText(commandline, serviceRoot, httpPort));
  spawnSync(executable, args, {
    cwd: serviceRoot,
    stdio: "ignore",
    shell: false,
  });

  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("close", resolve)),
    sleep(5_000).then(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }),
  ]);
}

const artifact = await packageNginx(platform, nginxVersion);
const verifyRoot = path.join(repoRoot, "output", "verify", nginxVersion, platform);
const serviceRoot = path.join(verifyRoot, "service");
const extractRoot = path.join(serviceRoot, ".state", "extracted", "current");
const runtimeRoot = path.join(serviceRoot, "runtime");
const logsRoot = path.join(serviceRoot, "logs");
const tempNginxRoot = path.join(serviceRoot, "temp");
const serviceManifest = JSON.parse(await readFile(path.join(repoRoot, "service.json"), "utf8"));
const command = serviceManifest.artifact.platforms[platform].command;
const binaryPath = path.resolve(extractRoot, command);
const metadataPath = path.join(extractRoot, "SERVICE-LASSO-PACKAGE.json");
const httpPort = await reserveLoopbackPort();

if (serviceManifest.id !== "nginx" || serviceManifest.version !== nginxVersion) {
  throw new Error(`Unexpected service manifest identity: ${JSON.stringify({ id: serviceManifest.id, version: serviceManifest.version })}`);
}

if ("healthcheck" in serviceManifest) {
  throw new Error("NGINX service.json must use canonical healthchecks[] instead of singular healthcheck.");
}

validateStopAction(serviceManifest);

if (
  !Array.isArray(serviceManifest.healthchecks) ||
  serviceManifest.healthchecks.length !== 1 ||
  serviceManifest.healthchecks[0]?.id !== "http-health" ||
  serviceManifest.healthchecks[0].type !== "http" ||
  serviceManifest.healthchecks[0].url !== "http://127.0.0.1:${HTTP_PORT}/health" ||
  serviceManifest.healthchecks[0].expected_status !== 200
) {
  throw new Error(`NGINX service.json must declare canonical HTTP /health readiness: ${JSON.stringify(serviceManifest.healthchecks)}`);
}

if (serviceManifest.ports?.http !== 18080) {
  throw new Error(`NGINX service.json ports drifted: ${JSON.stringify(serviceManifest.ports)}`);
}

for (const key of ["NGINX_HTTP_PORT", "NGINX_URL", "NGINX_ROOT"]) {
  if (!serviceManifest.env?.[key] || !serviceManifest.globalenv?.[key]) {
    throw new Error(`NGINX service.json is missing env/globalenv ${key}.`);
  }
}

await rm(verifyRoot, { recursive: true, force: true });
await mkdir(extractRoot, { recursive: true });
run("tar", ["-xf", artifact, "-C", extractRoot]);

const packageMetadata = JSON.parse(await readFile(metadataPath, "utf8"));
if (
  packageMetadata.serviceId !== "nginx" ||
  packageMetadata.upstream?.version !== nginxVersion ||
  packageMetadata.packagedBy !== "service-lasso/lasso-nginx" ||
  packageMetadata.platform !== platform
) {
  throw new Error(`Unexpected package metadata: ${JSON.stringify(packageMetadata)}`);
}

run(binaryPath, ["-v"]);

await mkdir(path.join(runtimeRoot, "www"), { recursive: true });
await mkdir(logsRoot, { recursive: true });
await mkdir(tempNginxRoot, { recursive: true });
await writeFile(
  path.join(runtimeRoot, "www", "index.html"),
  "<!doctype html><html><body><h1>Service Lasso NGINX</h1></body></html>\n",
  "utf8",
);
await writeFile(path.join(runtimeRoot, "www", "health"), "ok\n", "utf8");
await writeFile(
  path.join(runtimeRoot, "nginx.conf"),
  serviceManifest.config.files[0].content.replaceAll("${HTTP_PORT}", String(httpPort)),
  "utf8",
);

const commandline = serviceManifest.commandline?.[platform] ?? serviceManifest.commandline?.default;
const renderedCommandline = renderServiceText(commandline, serviceRoot, httpPort);
const args = parseCommandlineArgs(renderedCommandline);
const nginx = spawn(binaryPath, args, {
  cwd: serviceRoot,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let stdout = "";
let stderr = "";
nginx.stdout?.on("data", (chunk) => {
  stdout += chunk.toString();
});
nginx.stderr?.on("data", (chunk) => {
  stderr += chunk.toString();
});

try {
  await waitForOk(`http://127.0.0.1:${httpPort}/health`);
  console.log("[lasso-nginx] verification passed");
} catch (error) {
  console.error("[lasso-nginx] stdout:");
  console.error(stdout);
  console.error("[lasso-nginx] stderr:");
  console.error(stderr);
  throw error;
} finally {
  await stopNginxWithManifestAction(serviceManifest, serviceRoot, httpPort, nginx);
}

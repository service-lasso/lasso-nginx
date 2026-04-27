import { spawnSync } from "node:child_process";
import { chmod, copyFile, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nginxVersion = process.env.NGINX_VERSION ?? "1.30.0";
const targetPlatform = process.env.TARGET_PLATFORM ?? process.platform;

const targets = {
  win32: {
    upstreamAsset: `nginx-${nginxVersion}.zip`,
    upstreamUrl: `https://nginx.org/download/nginx-${nginxVersion}.zip`,
    upstreamRoot: `nginx-${nginxVersion}`,
    archiveType: "zip",
    binary: "nginx.exe",
    command: ".\\nginx.exe",
  },
  linux: {
    upstreamAsset: `nginx-${nginxVersion}.tar.gz`,
    upstreamUrl: `https://nginx.org/download/nginx-${nginxVersion}.tar.gz`,
    upstreamRoot: `nginx-${nginxVersion}`,
    archiveType: "tar.gz",
    binary: "sbin/nginx",
    command: "./sbin/nginx",
  },
  darwin: {
    upstreamAsset: `nginx-${nginxVersion}.tar.gz`,
    upstreamUrl: `https://nginx.org/download/nginx-${nginxVersion}.tar.gz`,
    upstreamRoot: `nginx-${nginxVersion}`,
    archiveType: "tar.gz",
    binary: "sbin/nginx",
    command: "./sbin/nginx",
  },
};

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

function versionedAssetName(version, platform, archiveType) {
  return `lasso-nginx-${version}-${platform}.${archiveType === "zip" ? "zip" : "tar.gz"}`;
}

async function download(url, destination) {
  if (existsSync(destination)) {
    return;
  }

  const response = await fetch(url, {
    headers: {
      "user-agent": "service-lasso-lasso-nginx-packager",
    },
  });

  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  await writeFile(destination, bytes);
}

async function compressPackage(packageRoot, outputPath, archiveType) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await rm(outputPath, { force: true });

  if (archiveType === "zip") {
    run("powershell", [
      "-NoLogo",
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path ${JSON.stringify(path.join(packageRoot, "*"))} -DestinationPath ${JSON.stringify(outputPath)} -Force`,
    ]);
    return outputPath;
  }

  run("tar", ["-czf", outputPath, "-C", packageRoot, "."]);
  return outputPath;
}

async function packageWindows(target, outputRoot, packageRoot, upstreamArchive) {
  const extractRoot = path.join(outputRoot, "extract");
  await mkdir(extractRoot, { recursive: true });
  run("tar", ["-xf", upstreamArchive, "-C", extractRoot]);

  const extractedDistributionRoot = path.join(extractRoot, target.upstreamRoot);
  const binaryPath = path.join(extractedDistributionRoot, target.binary);
  if (!existsSync(binaryPath)) {
    throw new Error(`Expected NGINX binary was not found at ${binaryPath}`);
  }

  await cp(extractedDistributionRoot, packageRoot, { recursive: true });
}

async function packageFromSource(target, outputRoot, packageRoot, upstreamArchive) {
  const extractRoot = path.join(outputRoot, "extract");
  await mkdir(extractRoot, { recursive: true });
  run("tar", ["-xzf", upstreamArchive, "-C", extractRoot]);

  const sourceRoot = path.join(extractRoot, target.upstreamRoot);
  run("./configure", [
    `--prefix=${packageRoot}`,
    "--without-http_rewrite_module",
    "--without-http_gzip_module",
    "--with-cc-opt=-O2",
  ], { cwd: sourceRoot });
  run("make", ["-j2"], { cwd: sourceRoot });
  run("make", ["install"], { cwd: sourceRoot });
  await chmod(path.join(packageRoot, target.binary), 0o755);
}

export async function packageNginx(platform = targetPlatform, version = nginxVersion) {
  const target = targets[platform];
  if (!target) {
    throw new Error(`Unsupported target platform: ${platform}`);
  }

  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Expected NGINX version like "1.30.0", got "${version}".`);
  }

  const vendorRoot = path.join(repoRoot, "vendor", version, platform);
  const outputRoot = path.join(repoRoot, "output", "package", version, platform);
  const packageRoot = path.join(outputRoot, "payload");
  const upstreamArchive = path.join(vendorRoot, target.upstreamAsset);
  const assetName = versionedAssetName(version, platform, target.archiveType);
  const outputPath = path.join(repoRoot, "dist", assetName);

  await mkdir(vendorRoot, { recursive: true });
  await rm(outputRoot, { recursive: true, force: true });
  await mkdir(packageRoot, { recursive: true });

  await download(target.upstreamUrl, upstreamArchive);
  if (platform === "win32") {
    await packageWindows(target, outputRoot, packageRoot, upstreamArchive);
  } else {
    await packageFromSource(target, outputRoot, packageRoot, upstreamArchive);
  }

  if (!existsSync(path.join(packageRoot, target.binary))) {
    throw new Error(`Packaged NGINX command was not found at ${path.join(packageRoot, target.binary)}`);
  }

  await writeFile(
    path.join(packageRoot, "SERVICE-LASSO-PACKAGE.json"),
    `${JSON.stringify(
      {
        serviceId: "nginx",
        upstream: {
          repo: "nginx/nginx",
          source: "https://nginx.org/download/",
          version,
          asset: target.upstreamAsset,
          url: target.upstreamUrl,
        },
        packagedBy: "service-lasso/lasso-nginx",
        platform,
        arch: "x64",
        command: target.command,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  await compressPackage(packageRoot, outputPath, target.archiveType);
  console.log(`[lasso-nginx] packaged ${outputPath}`);
  return outputPath;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await packageNginx();
}

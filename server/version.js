"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const TRACKED_ASSETS = [
  "package.json",
  "index.html",
  "styles.css",
  "mobile.css",
  "pms-core.js",
  "pms-client.js",
  "app.js",
  "deposit-holds-ui.js",
  "finance-ui.js",
  "mobile.js",
  "manifest.json",
  "sw.js"
];

function computeAssetFingerprint(rootDir) {
  const hash = crypto.createHash("sha256");
  for (const rel of TRACKED_ASSETS) {
    const abs = path.join(rootDir, rel);
    hash.update(rel + "\0");
    if (fs.existsSync(abs)) {
      hash.update(fs.readFileSync(abs));
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

function readPackageVersion(rootDir) {
  try {
    const raw = fs.readFileSync(path.join(rootDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    return String(parsed.version || "1.0.0");
  } catch {
    return "1.0.0";
  }
}

function computeAppVersionInfo(rootDir, overrides = {}) {
  const pkgVersion = readPackageVersion(rootDir);
  const appVersion = String(
    overrides.appVersion ||
    process.env.APP_VERSION ||
    pkgVersion
  ).trim();

  const envCommit =
    overrides.buildId ||
    process.env.APP_BUILD_ID ||
    process.env.RENDER_GIT_COMMIT ||
    process.env.RAILWAY_GIT_COMMIT_SHA ||
    process.env.FLY_IMAGE_REF ||
    process.env.GITHUB_SHA ||
    "";

  const assetHash = computeAssetFingerprint(rootDir);
  const buildId = envCommit
    ? `${String(envCommit).replace(/[^a-zA-Z0-9._-]/g, "").slice(-12)}-${assetHash.slice(0, 6)}`
    : assetHash;

  return {
    appVersion,
    buildId,
    startedAt: new Date().toISOString()
  };
}

module.exports = { computeAppVersionInfo, computeAssetFingerprint, TRACKED_ASSETS };

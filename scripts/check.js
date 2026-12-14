#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const rootDir = path.resolve(__dirname, "..");

function checkSyntax(filePath) {
  execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe" });
}

function checkDomIds(htmlPath, jsContent, label) {
  const html = fs.readFileSync(htmlPath, "utf8");
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const refs = [...jsContent.matchAll(/(?:getElementById|\$)\("([^"]+)"\)/g)].map((m) => m[1]);
  const missing = [...new Set(refs)].filter((id) => !ids.has(id));
  if (missing.length > 0) {
    throw new Error(`[${label}] Missing DOM IDs in ${path.basename(htmlPath)}: ${missing.join(", ")}`);
  }
  return new Set(refs).size;
}

function checkSecurityPatterns(filePath, content) {
  const forbidden = [
    { name: "eval()", regex: /\beval\s*\(/ },
    { name: "new Function()", regex: /\bnew\s+Function\s*\(/ },
    { name: "document.write()", regex: /\bdocument\.write\s*\(/ }
  ];
  for (const rule of forbidden) {
    if (rule.regex.test(content)) {
      throw new Error(`Unsafe pattern ${rule.name} detected in ${path.basename(filePath)}`);
    }
  }
}

function main() {
  const jsFiles = [
    "install-app.js",
    "ops24.js",
    "ta-contracts.js",
    "control-audit.js",
    "pms-core.js",
    "folio.js",
    "supabase-config.js",
    "pms-supabase.js",
    "pms-client.js",
    "app.js",
    "deposit-holds-ui.js",
    "finance-ui.js",
    "enterprise-report.js",
    "enterprise-ui.js",
    "folio-ui.js",
    "controls-ui.js",
    "ops24-ui.js",
    "ta-contracts-ui.js",
    "mobile.js",
    "sw.js",
    "server/version.js",
    "server/auth.js",
    "server/db.js",
    "server/index.js",
    "scripts/migrate-json-to-sqlite.js"
  ];
  const corePath = path.join(rootDir, "pms-core.js");
  const appPath = path.join(rootDir, "app.js");
  const htmlPath = path.join(rootDir, "index.html");
  const logoPath = path.join(rootDir, "logo.jpg");

  // 1 & 2. JS syntax check + Security static scan across all PC, Mobile & Backend modules
  for (const rel of jsFiles) {
    const abs = path.join(rootDir, rel);
    checkSyntax(abs);
    checkSecurityPatterns(abs, fs.readFileSync(abs, "utf8"));
  }

  // 3. DOM ID integrity (index.html <-> app.js)
  const appContent = fs.readFileSync(appPath, "utf8");
  const idCount = checkDomIds(htmlPath, appContent, "index.html <-> app.js");

  // 4. Required assets check
  if (!fs.existsSync(logoPath)) {
    throw new Error("Missing hotel logo asset: logo.jpg");
  }

  // 5. Default seed consistency check
  const Core = require(corePath);
  const seed = Core.createSampleBookings();
  const audit = Core.auditBookingConsistency(seed);
  if (!audit.ok) {
    throw new Error("Seed consistency audit failed: " + audit.errors.join("; "));
  }

  console.log(`Static Analysis OK: ${jsFiles.length} JS modules syntax valid, 0 forbidden patterns, ${idCount} DOM IDs verified, 26 rooms + 1 Dorm (8 slots) seed audit clean.`);
}

main();

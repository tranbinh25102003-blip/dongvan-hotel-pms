#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");

const rootDir = path.resolve(__dirname, "..");
const releaseDir = path.join(rootDir, "release");
const bundleDir = path.join(releaseDir, "Dongvan-Hotel-PMS");
const singleHtmlPath = path.join(releaseDir, "Dongvan-Hotel-PMS.html");
const zipPath = path.join(releaseDir, "Dongvan-Hotel-PMS-Desktop.zip");

function buildSingleFileHtml() {
  let html = fs.readFileSync(path.join(rootDir, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(rootDir, "styles.css"), "utf8");
  const mobileCss = fs.readFileSync(path.join(rootDir, "mobile.css"), "utf8");
  const installAppJs = fs.readFileSync(path.join(rootDir, "install-app.js"), "utf8");
  const ops24Js = fs.readFileSync(path.join(rootDir, "ops24.js"), "utf8");
  const taContractsJs = fs.readFileSync(path.join(rootDir, "ta-contracts.js"), "utf8");
  const controlAuditJs = fs.readFileSync(path.join(rootDir, "control-audit.js"), "utf8");
  const coreJs = fs.readFileSync(path.join(rootDir, "pms-core.js"), "utf8");
  const folioJs = fs.readFileSync(path.join(rootDir, "folio.js"), "utf8");
  const sbConfigJs = fs.readFileSync(path.join(rootDir, "supabase-config.js"), "utf8");
  const sbJs = fs.readFileSync(path.join(rootDir, "pms-supabase.js"), "utf8");
  const clientJs = fs.readFileSync(path.join(rootDir, "pms-client.js"), "utf8");
  const appJs = fs.readFileSync(path.join(rootDir, "app.js"), "utf8");
  const depositHoldsUiJs = fs.readFileSync(path.join(rootDir, "deposit-holds-ui.js"), "utf8");
  const financeUiJs = fs.readFileSync(path.join(rootDir, "finance-ui.js"), "utf8");
  const enterpriseReportJs = fs.readFileSync(path.join(rootDir, "enterprise-report.js"), "utf8");
  const enterpriseUiJs = fs.readFileSync(path.join(rootDir, "enterprise-ui.js"), "utf8");
  const folioUiJs = fs.readFileSync(path.join(rootDir, "folio-ui.js"), "utf8");
  const controlsUiJs = fs.readFileSync(path.join(rootDir, "controls-ui.js"), "utf8");
  const ops24UiJs = fs.readFileSync(path.join(rootDir, "ops24-ui.js"), "utf8");
  const taContractsUiJs = fs.readFileSync(path.join(rootDir, "ta-contracts-ui.js"), "utf8");
  const mobileJs = fs.readFileSync(path.join(rootDir, "mobile.js"), "utf8");
  const logoB64 = fs.readFileSync(path.join(rootDir, "logo.jpg")).toString("base64");
  const logoDataUri = `data:image/jpeg;base64,${logoB64}`;

  // Strip relative PWA tags for single-file offline HTML and inject inline base64 favicon + CSS + scripts
  html = html.replace(/\s*<link rel="manifest" href="manifest\.json" \/>/g, "");
  html = html.replace(/\s*<link rel="icon" type="image\/png" href="icon-192\.png" \/>/g, "");
  html = html.replace(/\s*<link rel="apple-touch-icon"[^>]*\/>/g, "");
  html = html.replace(
    `<link rel="stylesheet" href="styles.css" />`,
    `<link rel="icon" type="image/jpeg" href="${logoDataUri}" />\n  <style>\n${css}\n  </style>`
  );
  html = html.replace(`<link rel="stylesheet" href="mobile.css" />`, `<style>\n${mobileCss}\n  </style>`);
  html = html.replaceAll(`src="logo.jpg"`, `src="${logoDataUri}"`);
  html = html.replace(`<script src="install-app.js"></script>`, `<script>\nwindow.__PMS_STANDALONE_LOCAL__ = true;\n${installAppJs}\n  </script>`);
  html = html.replace(`<script src="ops24.js"></script>`, `<script>\n${ops24Js}\n  </script>`);
  html = html.replace(`<script src="ta-contracts.js"></script>`, `<script>\n${taContractsJs}\n  </script>`);
  html = html.replace(`<script src="control-audit.js"></script>`, `<script>\n${controlAuditJs}\n  </script>`);
  html = html.replace(`<script src="pms-core.js"></script>`, `<script>\n${coreJs}\n  </script>`);
  html = html.replace(`<script src="folio.js"></script>`, `<script>\n${folioJs}\n  </script>`);
  html = html.replace(`<script src="supabase-config.js"></script>`, `<script>\n${sbConfigJs}\n  </script>`);
  html = html.replace(`<script src="pms-supabase.js"></script>`, `<script>\n${sbJs}\n  </script>`);
  html = html.replace(`<script src="pms-client.js"></script>`, `<script>\n${clientJs}\n  </script>`);
  html = html.replace(`<script src="app.js"></script>`, `<script>\n${appJs}\n  </script>`);
  html = html.replace(`<script src="deposit-holds-ui.js"></script>`, `<script>\n${depositHoldsUiJs}\n  </script>`);
  html = html.replace(`<script src="finance-ui.js"></script>`, `<script>\n${financeUiJs}\n  </script>`);
  html = html.replace(`<script src="mobile.js"></script>`, `<script>\n${mobileJs}\n  </script>`);
  html = html.replace(`<script src="enterprise-report.js"></script>`, `<script>\n${enterpriseReportJs}\n  </script>`);
  html = html.replace(`<script src="enterprise-ui.js"></script>`, `<script>\n${enterpriseUiJs}\n  </script>`);
  html = html.replace(`<script src="folio-ui.js"></script>`, `<script>\n${folioUiJs}\n  </script>`);
  html = html.replace(`<script src="controls-ui.js"></script>`, `<script>\n${controlsUiJs}\n  </script>`);
  html = html.replace(`<script src="ops24-ui.js"></script>`, `<script>\n${ops24UiJs}\n  </script>`);
  html = html.replace(`<script src="ta-contracts-ui.js"></script>`, `<script>\n${taContractsUiJs}\n  </script>`);

  if (/<(?:script|link|img)[^>]+(?:src|href)="https?:\/\//i.test(html)) {
    throw new Error("Release HTML still contains external HTTP asset references!");
  }
  if (html.includes(`href="styles.css"`) || html.includes(`href="mobile.css"`) || html.includes(`src="install-app.js"`) || html.includes(`src="ops24.js"`) || html.includes(`src="ta-contracts.js"`) || html.includes(`src="control-audit.js"`) || html.includes(`src="pms-core.js"`) || html.includes(`src="folio.js"`) || html.includes(`src="supabase-config.js"`) || html.includes(`src="pms-supabase.js"`) || html.includes(`src="pms-client.js"`) || html.includes(`src="app.js"`) || html.includes(`src="deposit-holds-ui.js"`) || html.includes(`src="finance-ui.js"`) || html.includes(`src="enterprise-report.js"`) || html.includes(`src="enterprise-ui.js"`) || html.includes(`src="folio-ui.js"`) || html.includes(`src="controls-ui.js"`) || html.includes(`src="ops24-ui.js"`) || html.includes(`src="ta-contracts-ui.js"`) || html.includes(`src="mobile.js"`) || html.includes(`src="logo.jpg"`)) {
    throw new Error("Failed to inline all local assets into standalone HTML.");
  }

  // Validate embedded JS syntax, DOM IDs, and PMSCore runtime
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  if (scripts.length !== 19) throw new Error(`Expected 19 inline scripts, found ${scripts.length}`);
  scripts.forEach((code, idx) => new vm.Script(code, { filename: `release_script_${idx}.js` }));

  const idSet = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const refIds = new Set();
  for (const code of scripts) {
    for (const m of code.matchAll(/(?:\$|getElementById)\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)/g)) {
      refIds.add(m[1]);
    }
  }
  const missing = [...refIds].filter((id) => !idSet.has(id));
  if (missing.length > 0) {
    throw new Error(`Missing DOM IDs in release HTML: ${missing.join(", ")}`);
  }

  const sandbox = { window: {}, globalThis: {} };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scripts[1], sandbox);
  vm.runInNewContext(scripts[2], sandbox);
  vm.runInNewContext(scripts[3], sandbox);
  vm.runInNewContext(scripts[4], sandbox);
  if (!sandbox.PMSCore || typeof sandbox.PMSCore.createBookingStore !== "function" || !sandbox.PMSControlAudit || !sandbox.PMSOps24 || !sandbox.PMSTaContracts) {
    throw new Error("PMSCore/PMSControlAudit/PMSOps24/PMSTaContracts failed runtime initialization inside release HTML.");
  }

  return { html, domIdCount: refIds.size };
}

function writeCrlf(filePath, text) {
  fs.writeFileSync(filePath, text.replace(/\r?\n/g, "\r\n"), "utf8");
}

function main() {
  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(bundleDir, { recursive: true });

  const { html, domIdCount } = buildSingleFileHtml();

  // 1. Standalone 1-file desktop app (direct download & double-click)
  fs.writeFileSync(singleHtmlPath, html, "utf8");
  fs.writeFileSync(path.join(bundleDir, "Dongvan-Hotel-PMS.html"), html, "utf8");

  // 2. Windows 1-Click App Mode Launcher (opens like a native desktop app without browser address bar)
  const winBat = `@echo off
chcp 65001 >nul
setlocal
set "APP_FILE=%~dp0Dongvan-Hotel-PMS.html"

if not exist "%APP_FILE%" (
  echo Khong tim thay file Dongvan-Hotel-PMS.html!
  pause
  exit /b 1
)

for /f "usebackq delims=" %%U in (\`powershell -NoProfile -Command "[System.Uri]::new($env:APP_FILE).AbsoluteUri"\`) do set "APP_URL=%%U"

set "BROWSER="
if exist "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" set "BROWSER=%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe"
if exist "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe" set "BROWSER=%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe"
if exist "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" set "BROWSER=%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe"
if exist "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" set "BROWSER=%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe"
if exist "%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe" set "BROWSER=%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe"

if defined BROWSER (
  start "" "%BROWSER%" --app="%APP_URL%" --start-maximized
) else (
  start "" "%APP_FILE%"
)
endlocal
`;
  writeCrlf(path.join(bundleDir, "MO-APP-TREN-WINDOWS.bat"), winBat);

  // 3. Windows 1-Click Desktop Shortcut Creator (creates a Desktop icon automatically)
  const winVbs = `Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")
strFolder = objFSO.GetParentFolderName(WScript.ScriptFullName)
strTarget = objFSO.BuildPath(strFolder, "MO-APP-TREN-WINDOWS.bat")
strDesktop = objShell.SpecialFolders("Desktop")
strLink = objFSO.BuildPath(strDesktop, "Dongvan Hotel PMS.lnk")

Set objShortcut = objShell.CreateShortcut(strLink)
objShortcut.TargetPath = strTarget
objShortcut.WorkingDirectory = strFolder
objShortcut.WindowStyle = 7
objShortcut.Description = "Phan mem Quan ly Dat phong - Dongvan Ville du H'mong Hotel"
objShortcut.Save

MsgBox "Da tao bieu tuong 'Dongvan Hotel PMS' ngoai man hinh Desktop thanh cong!" & vbCrLf & "Tu gio ban chi can nhap dup bieu tuong ngoai Desktop de mo app.", vbInformation, "Dongvan Ville du H'mong Hotel"
`;
  writeCrlf(path.join(bundleDir, "TAO-ICON-DESKTOP-WINDOWS.vbs"), winVbs);

  // 4. macOS 1-Click Launcher
  const macCmd = `#!/bin/bash
DIR="$(cd "$(dirname "$0")" && pwd)"
APP_FILE="$DIR/Dongvan-Hotel-PMS.html"
if [ -d "/Applications/Google Chrome.app" ]; then
  open -na "Google Chrome" --args --app="file://$APP_FILE"
elif [ -d "/Applications/Microsoft Edge.app" ]; then
  open -na "Microsoft Edge" --args --app="file://$APP_FILE"
else
  open "$APP_FILE"
fi
`;
  const macCmdPath = path.join(bundleDir, "MO-APP-TREN-MAC.command");
  fs.writeFileSync(macCmdPath, macCmd, "utf8");
  fs.chmodSync(macCmdPath, 0o755);

  // 5. Ultra-simple 3-step Vietnamese Quick Start Guide for Receptionists
  const readme = `================================================================
  PHAN MEM QUAN LY DAT PHONG - DONGVAN VILLE DU H'MONG HOTEL
  (26 phong khach + 1 phong Dorm noi bo 8 cho + Tang 5 Buffet)
================================================================

CACH MO VA SU DUNG (KHONG CAN CAI DAT, KHONG CAN MANG INTERNET):

[TREN MAY TINH WINDOWS]
  Buoc 1: Giai nen thu muc nay vao o D (vi du: D:\\Dongvan-Hotel-PMS).
  Buoc 2: Nhap dup file "TAO-ICON-DESKTOP-WINDOWS.vbs" (chi lam 1 lan duy nhat)
          de tu dong tao bieu tuong "Dongvan Hotel PMS" ngoai man hinh chinh.
  Buoc 3: Tu gio chi can nhap dup bieu tuong "Dongvan Hotel PMS" ngoai Desktop
          (hoac file "MO-APP-TREN-WINDOWS.bat") de mo phan mem!

  * Cach nhanh nhat: Nhap dup thang file "Dongvan-Hotel-PMS.html" cung chay ngay!

[TREN MAY TINH MACBOOK / IMAC]
  - Nhap dup file "Dongvan-Hotel-PMS.html" (hoac "MO-APP-TREN-MAC.command").

[KHUYEN NGHI AN TOAN DU LIEU CHO LE TAN]
  1. Moi thao tac them/sua/xoa deu da tu dong luu 30 moc lich su trong app.
  2. De an toan tuyet doi: Bam nut "Lich su" tren goc phai -> bam nut
     "Tu dong luu ra file may tinh" -> chon luu vao o D hoac thu muc Google Drive.
     Tu do moi lan nhan vien chinh sua, app se tu dong cap nhat ban sao luu ra file do.
  3. Cuoi tuan bam "Xuat Excel" de luu bao cao doanh thu & cong no.
`;
  writeCrlf(path.join(bundleDir, "HUONG-DAN-SU-DUNG-NHANH.txt"), readme);

  // 6. Build ZIP package via Python zipfile (guaranteed clean cross-platform archive)
  execFileSync("python3", [
    "-c",
    `
import os, zipfile
src = ${JSON.stringify(bundleDir)}
dst = ${JSON.stringify(zipPath)}
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zf:
    for name in sorted(os.listdir(src)):
        full = os.path.join(src, name)
        info = zipfile.ZipInfo.from_file(full, arcname=os.path.join("Dongvan-Hotel-PMS", name))
        info.compress_type = zipfile.ZIP_DEFLATED
        if name.endswith(".command"):
            info.external_attr = (0o100755 << 16)
        with open(full, "rb") as f:
            zf.writestr(info, f.read())
print(f"ZIP OK: {dst} ({os.path.getsize(dst)/1024:.1f} KB)")
`
  ], { stdio: "inherit" });

  // 7. Also sync live preview artifact if present
  const previewArtifact = "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/331ae503-d7c8-444a-b7ed-46d7771df17a/hotel_booking_app.html";
  if (fs.existsSync(path.dirname(previewArtifact))) {
    fs.writeFileSync(previewArtifact, html, "utf8");
  }

  console.log(`Standalone HTML OK: ${singleHtmlPath} (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KB, ${domIdCount}/${domIdCount} DOM IDs verified, 100% offline)`);
}

main();

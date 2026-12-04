#!/usr/bin/env node
/**
 * 微信 PC 扫码登录 · 一键脚本（实测跑通于 2026-11-27）
 *
 * 用法（在笔记本上）：
 *   node D:\mimicd\tools\pc-qr-login.mjs [--dry]
 *
 * 前置：
 *   - 手机 USB 连着、adb 可用；手机上是目标账号；
 *   - 笔记本只有 1 个 Weixin 主进程（多开会互相干扰，脚本会先检查）；
 *   - 可选：设置 DSH_VISION_TOKEN（API 视觉读按钮，比写死坐标稳）。
 *
 * 步骤来自 docs/pc-qr-login-runbook.md，坐标基准 1080x2160 手机 / 1920x1080 PC。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ADB = "D:\\deepseek harness\\.tools\\platform-tools\\adb.exe";
const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const WIN_HELPER = path.join(HERE, "pc-win.ps1");
const TOKEN_FILE = path.join(HERE, "pc-qr-login.token");
const DRY = process.argv.includes("--dry");

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(file, args, opts = {}) {
  return execFileSync(file, args, { encoding: "utf8", windowsHide: true, ...opts });
}
function adb(...args) {
  if (DRY) throw new Error("dry-run 不允许 adb");
  return run(ADB, args, { timeout: 30000 });
}
function ps(script) {
  return run(PS, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { timeout: 60000 });
}
function win(action) {
  return run(PS, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WIN_HELPER, "-Action", action], { timeout: 60000 }).trim();
}
function status() {
  try {
    return JSON.parse(win("status"));
  } catch {
    return { state: "unknown" };
  }
}
function focus() {
  const out = adb("shell", "dumpsys", "window");
  const m = out.match(/mCurrentFocus=(\S+)/);
  return m ? m[1] : "";
}
async function waitFocus(needle, timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const f = focus();
    if (f.includes(needle)) return true;
    await sleep(800);
  }
  return false;
}
function tap(x, y) {
  adb("shell", "input", "tap", String(x), String(y));
}
function screencapB64() {
  adb("shell", "screencap", "-p", "/sdcard/_login.png");
  const buf = execFileSync(ADB, ["exec-out", "cat", "/sdcard/_login.png"], { maxBuffer: 32 * 1024 * 1024 });
  return buf.toString("base64");
}
function visionToken() {
  if (process.env.DSH_VISION_TOKEN) return process.env.DSH_VISION_TOKEN;
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (t) return t;
  } catch {
    /* 没有 token 文件就继续回退 */
  }
  // 回退：直接从 DSH 凭证里取账户 token，避免再存一份密钥
  try {
    const home = process.env.USERPROFILE || "";
    const raw = fs.readFileSync(path.join(home, ".dsh", ".credentials.yaml"), "utf8");
    const m = raw.match(/deepseek-account-platform\/default:[\s\S]*?token:\s*(\S+)/);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}
async function vision(b64, prompt) {
  const token = visionToken();
  if (!token) return "";
  const r = await fetch("https://api.deepseek.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-dsh-auth-token": token },
    body: JSON.stringify({
      model: "deepseek-flash",
      temperature: 0,
      max_tokens: 400,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
        ],
      }],
    }),
  });
  if (!r.ok) return "";
  const j = await r.json();
  return j?.choices?.[0]?.message?.content ?? "";
}
function pickCoords(text, fallback) {
  const m = String(text).match(/\((\d{1,4})\s*[,，]\s*(\d{1,4})\)/);
  return m ? [Number(m[1]), Number(m[2])] : fallback;
}

async function openScanner() {
  for (let i = 0; i < 4; i++) {
    const f = focus();
    if (f.includes("BaseScanUI")) return true;
    if (f.includes("FTSMainUI")) {
      adb("shell", "input", "keyevent", "KEYCODE_BACK");
      await sleep(800);
    }
    tap(644, 2100); // 发现
    await sleep(900);
    tap(540, 775); // 扫一扫
    await sleep(2200);
    if (focus().includes("BaseScanUI")) return true;
  }
  return false;
}

async function main() {
  const st0 = status();
  log("初始状态:", st0.state, "进程数:", (st0.processes || []).length);
  if (st0.state === "logged_in") {
    log("PC 微信已处于登录状态，无需操作。");
    return 0;
  }
  if ((st0.processes || []).length > 1) {
    log("⚠️ 检测到多个 Weixin 进程，登录结果可能落到别的实例；建议先全部结束再启动一个。");
  }

  log("打开手机扫一扫…");
  if (!(await openScanner())) {
    log("❌ 没能打开扫一扫（前台类名不是 BaseScanUI）。手机可能停在设置/网页页，先退回微信主界面。");
    return 2;
  }
  log("扫一扫已打开");

  log("PC 登录窗置顶…");
  const pinned = win("pin");
  log("登录窗:", pinned);

  log("等手机进入「登录确认」…（最多 30s）");
  if (!(await waitFocus("ExtDeviceWXLoginUI", 30000))) {
    log("❌ 手机没有进入登录确认页 —— 原因通常是二维码没被识别（太小/太远/已刷新）。");
    return 3;
  }
  log("已进入登录确认页");
  await sleep(1200);

  let b64 = screencapB64();
  let ans = await vision(b64, "手机截图1080x2160，微信登录确认页。给出绿色「登录」按钮中心坐标，只输出 (x,y)。");
  const [lx, ly] = pickCoords(ans, [539, 1748]);
  log("点「登录」:", lx, ly, ans ? `(视觉给出)` : "(默认坐标)");
  tap(lx, ly);
  await sleep(2500);

  b64 = screencapB64();
  ans = await vision(b64, "手机截图1080x2160。若是「新设备登录提醒」页，给出「继续登录」按钮中心坐标；否则输出 NO。只输出 (x,y) 或 NO。");
  const [cx, cy] = pickCoords(ans, [540, 1750]);
  const needContinue = !/^NO/i.test(ans.trim());
  log("「继续登录」:", needContinue ? `${cx},${cy}` : "未出现（可能直接登录成功）");
  if (needContinue) {
    await sleep(3500); // 等 3 秒倒计时
    tap(cx, cy);
  }

  log("等待 PC 进入主界面…");
  for (let i = 0; i < 20; i++) {
    await sleep(1500);
    const st = status();
    if (st.state === "logged_in") {
      log("✅ 登录成功：PC 主窗口已出现（%sx%s）", st.main?.w, st.main?.h);
      return 0;
    }
  }
  log("❌ 20 次轮询后 PC 仍未进入主界面。看手机当前画面找原因。");
  return 4;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("异常:", e?.message || e);
  process.exit(1);
});
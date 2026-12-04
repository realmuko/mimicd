// 提交前隐私自检：扫一遍「会被 git 带走的文件」里有没有本机/账号/群名等真实信息。
//
//   node tools/dev/check-privacy.mjs
//   node tools/dev/check-privacy.mjs --verbose   # 命中时把整行打出来（默认只打片段）
//
// 敏感词从本机真实数据里现取，不写死在脚本里：
//   - data/config.json 的 policy.whitelist（真实群名/联系人名）
//   - data/pc-keys.json 的 dataDir → 账号目录名里的 wxid
//   - 微信 ini 指向的数据根（D:\...）
//   - 当前用户名 / home 目录
//
// 只认「会入库」的文件：git ls-files（已跟踪）+ git status（未跟踪、且没被 .gitignore 忽略）。
// data/、.vendor/ 这些本来就不入库，所以不会误报 —— 但它们也绝不能出现在 tracked 里，
// 脚本会单独检查这一点。

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const verbose = process.argv.includes("--verbose");

const TEXT_EXT = new Set([
  ".md", ".ts", ".mts", ".mjs", ".js", ".cjs", ".json", ".jsonl", ".yml", ".yaml",
  ".cmd", ".bat", ".ps1", ".vbs", ".txt", ".html", ".css", ".gitignore", ".example",
]);

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
}

/** 会进仓库的文件（tracked + untracked 且非 ignored） */
function candidateFiles() {
  const out = new Set();
  for (const line of git(["ls-files"]).split("\n")) {
    if (line.trim()) out.add(line.trim());
  }
  for (const line of git(["status", "--porcelain", "--untracked-files=all"]).split("\n")) {
    if (!line.trim()) continue;
    const rel = line.slice(3).trim();
    if (rel) out.add(rel);
  }
  return [...out];
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** 从真实数据里收集敏感词（不打印、不落盘） */
function collectSecrets() {
  const secrets = new Map(); // 词 → 来源说明
  const add = (word, why) => {
    const w = String(word ?? "").trim();
    if (w.length < 5) return; // 太短的词（「alice」这种）误报太多，单独由 username 规则处理
    if (!secrets.has(w)) secrets.set(w, why);
  };

  const cfg = readJson(resolve(ROOT, "data/config.json"));
  for (const name of cfg?.policy?.whitelist ?? []) add(name, "群名/联系人名（data/config.json）");

  const keys = readJson(resolve(ROOT, "data/pc-keys.json"));
  if (keys?.dataDir) {
    add(keys.dataDir, "微信库目录（data/pc-keys.json）");
    for (const m of String(keys.dataDir).matchAll(/(wxid_[A-Za-z0-9]+?)(?:_[0-9a-f]{3,8})?[\\/]/g)) {
      add(m[1], "微信账号 wxid（data/pc-keys.json）");
    }
  }

  // 本机路径：home 目录 + 用户名所在的那一段
  const home = homedir();
  add(home, "本机 home 目录");
  const user = process.env.USERNAME ?? "";
  if (user.length >= 3) add(`\\Users\\${user}`, "本机用户名路径");
  add(`/Users/${user}/`, "本机用户名路径");

  return secrets;
}

function main() {
  const files = candidateFiles();
  const secrets = collectSecrets();

  // 1) data/ .vendor/ 里的东西绝不能是 tracked
  const tracked = git(["ls-files"]).split("\n").map((s) => s.trim()).filter(Boolean);
  const trackedSensitive = tracked.filter((f) => /^(data\/|\.vendor\/)/.test(f));
  if (trackedSensitive.length) {
    console.error("✗ 有本机数据被 git 跟踪了（必须从索引里移除）:");
    for (const f of trackedSensitive) console.error(`  ${f}`);
  }

  // 2) 逐文件扫敏感词
  const hits = [];
  for (const rel of files) {
    const abs = resolve(ROOT, rel);
    if (!existsSync(abs)) continue;
    if (!TEXT_EXT.has(extname(rel)) && !rel.endsWith(".gitignore")) continue;
    let text;
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (const [word, why] of secrets) {
      if (!text.includes(word)) continue;
      const idx = lines.findIndex((l) => l.includes(word));
      hits.push({ rel, line: idx + 1, word, why, snippet: lines[idx]?.trim().slice(0, 160) });
    }
  }

  // 3) 结果
  const total = hits.length + trackedSensitive.length;
  if (total === 0) {
    console.log(`✓ 隐私自检通过：${files.length} 个文件里没有本机账号/群名/路径；data/ 与 .vendor/ 都没入库。`);
    return;
  }
  console.error(`✗ 发现 ${total} 处可能泄露本机信息（提交前先脱敏）：`);
  for (const h of hits) {
    console.error(`  ${h.rel}:${h.line}  「${h.word}」 — ${h.why}`);
    if (verbose && h.snippet) console.error(`     ${h.snippet}`);
  }
  process.exitCode = 1;
}

main();
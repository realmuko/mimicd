/**
 * v7.0：Windows 上控制 PC 微信窗口的底层驱动（包一层 PowerShell 助手）。
 *
 * 为什么是 PowerShell 而不是 Node 原生模块：这台笔记本的引擎进程跑在交互桌面
 * session 1 里，能直接调用 user32；用系统 PowerShell 的 Add-Type 做少量 P/Invoke
 * 就能完成「找窗口 / 切前台 / 截图 / 点击 / 粘贴 / 按键」，零编译、零新依赖。
 *
 * 已验证（2026-12-16 真机，由 Node 子进程经 dsh-run 的交互会话调用）：
 *   - focus：SetForegroundWindow 成功，GetForegroundWindow == 微信主窗；
 *   - shot：DWM extended frame 1102×801，与 CUA 截图坐标系一致；
 *   - click(520,650) → typeText("PC 操作层测试") → key("ENTER")
 *     → 测试群甲里出现这条绿色气泡（一次 Enter，不重复）。
 *
 * 边界：
 *   - 只负责「动作」。要不要发、发前核对哪个会话、发后查库确认，由上层负责；
 *   - 所有带系统输入的命令都要求微信主窗已经是**前台**。`focus()` 自己会切并核验，
 *     失败时返回 `ok:false`（不要把 `focus` 的 false 当成已经操作）；
 *   - `typeText` 走系统剪贴板 + Ctrl+V。会改写当前剪贴板；后续要补「保存/恢复文本」；
 *   - 目前坐标是窗口截图像素坐标（与 CUA 的 screenshot-pixels 一致）。
 */

import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WindowsUiOptions {
  /** 默认 tools/pc-ui/pc-wechat-ui.ps1；测试/部署可覆盖。 */
  helperPath?: string;
  /** 默认 powershell.exe。 */
  powershellPath?: string;
  timeoutMs?: number;
}

export interface WindowsWechatInfo {
  ok: boolean;
  error?: string;
  fgHwnd?: number;
  fgProcess?: string;
  wechatHwnd?: number;
  wechatX?: number;
  wechatY?: number;
  wechatW?: number;
  wechatH?: number;
  isWechatForeground?: boolean;
}

export interface WindowsWechatFocus {
  ok: boolean;
  error?: string;
  hwnd?: number;
  fgHwnd?: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface WindowsWechatShot {
  ok: boolean;
  error?: string;
  path?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export type WindowsWechatKey = "ENTER" | "ESC" | "TAB" | "BACKSPACE" | "DOWN" | "UP";

type HelperResult = Record<string, unknown> & { ok?: boolean; error?: string };
export type WindowsUiActionResult = Record<string, unknown> & { ok: boolean; error?: string };

export class WindowsWechatUi {
  readonly #helperPath: string;
  readonly #powershellPath: string;
  readonly #timeoutMs: number;

  constructor(opts: WindowsUiOptions = {}) {
    this.#helperPath = opts.helperPath ?? defaultHelperPath();
    this.#powershellPath = opts.powershellPath ?? "powershell.exe";
    this.#timeoutMs = opts.timeoutMs ?? 60_000;
  }

  get helperPath(): string {
    return this.#helperPath;
  }

  async #call(action: string, extra: string[] = []): Promise<WindowsUiActionResult> {
    const args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      this.#helperPath,
      "-Action",
      action,
      ...extra,
    ];
    let stdout: string;
    try {
      const r = await execFileAsync(this.#powershellPath, args, {
        encoding: "utf8",
        timeout: this.#timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      stdout = r.stdout;
    } catch (err) {
      return { ok: false, error: `helper failed: ${String((err as Error)?.message ?? err).slice(0, 300)}` };
    }
    const parsed = parseHelperResult(stdout);
    return { ...parsed, ok: parsed.ok === true };
  }

  async info(): Promise<WindowsWechatInfo> {
    return (await this.#call("info")) as WindowsWechatInfo;
  }

  async focus(): Promise<WindowsWechatFocus> {
    return (await this.#call("focus")) as WindowsWechatFocus;
  }

  async screenshot(outPath: string): Promise<WindowsWechatShot> {
    return (await this.#call("shot", ["-Out", outPath])) as WindowsWechatShot;
  }

  /** 窗口截图像素坐标（截图 = 1102×801 时就是该坐标系）。要求微信已在前台。 */
  async click(x: number, y: number): Promise<WindowsUiActionResult> {
    return this.#call("click", ["-X", String(Math.round(x)), "-Y", String(Math.round(y))]);
  }

  /** 右键窗口截图像素坐标（用于消息气泡上下文菜单，如「引用」）。 */
  async rightClick(x: number, y: number): Promise<WindowsUiActionResult> {
    return this.#call("rclick", ["-X", String(Math.round(x)), "-Y", String(Math.round(y))]);
  }

  /** 在窗口截图坐标 (x,y) 向上滚动若干格（用于把靠近底部的气泡挪上来，右键菜单才不被截断）。 */
  async scroll(x: number, y: number, notches = 3): Promise<WindowsUiActionResult> {
    return this.#call("scroll", ["-X", String(Math.round(x)), "-Y", String(Math.round(y)), "-Notches", String(Math.round(notches))]);
  }

  /** 粘贴一段 Unicode 文本到当前焦点输入框（会改写剪贴板）。 */
  async typeText(text: string): Promise<WindowsUiActionResult> {
    return this.#call("type", ["-TextB64", Buffer.from(text, "utf8").toString("base64")]);
  }

  /** 清空当前输入框草稿（Ctrl+A → Backspace），不会按发送键。 */
  async clearInput(): Promise<WindowsUiActionResult> {
    return this.#call("clear");
  }

  /** 发送一个真实按键（当前只支持 ENTER/ESC/TAB/BACKSPACE/DOWN/UP）。 */
  async key(key: WindowsWechatKey): Promise<WindowsUiActionResult> {
    return this.#call("key", ["-Key", key]);
  }
}

/** 把 helper stdout 解析成对象；helper 自己出错也会输出一行 JSON。 */
export function parseHelperResult(stdout: string): HelperResult {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length === 0) return { ok: false, error: "empty helper output" };
  try {
    const parsed = JSON.parse(lines[lines.length - 1]!) as HelperResult;
    return parsed && typeof parsed === "object" ? parsed : { ok: false, error: "helper returned non-object" };
  } catch {
    return { ok: false, error: `bad helper output: ${lines[lines.length - 1]!.slice(0, 200)}` };
  }
}

export function defaultHelperPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "tools", "pc-ui", "pc-wechat-ui.ps1");
}

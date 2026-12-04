/**
 * v5 · PC 本地识图：把「消息」和「PC 微信缓存里的缩略图」对上。
 *
 * 关键发现（2026-12-02）：微信 4.x 把聊天里的图缩略图明文缓存在
 *   <账号目录>/cache/<YYYY-MM>/Message/<md5(会话 id)>/Thumb/<local_id>_<时间>_thumb.jpg
 * 文件名里的 local_id 正好等于消息库 Msg_<同 md5> 表的 local_id —— 所以不用解密 .dat，
 * 也不用手机截图：拿到消息的 localId 就能直接读到那张图的 jpg，交给本机 qwen3-vl。
 *
 * 纯路径查找，不做 IO 之外的事；找不到就返回 null，调用方退回手机链路。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

export interface LocalImage {
  /** 缩略图 jpg 的绝对路径 */
  path: string;
  /** 所属会话 hash（md5） */
  hash: string;
  localId: number;
}

export interface FindOptions {
  /** 微信文件根目录；默认 D:\xwechat_files（可用 MIMICD_WECHAT_ROOT 覆盖） */
  root?: string;
  /** 消息时间（毫秒）；用来定位到月份子目录 */
  at?: number;
  /** 往前找几个月（默认 2） */
  monthsBack?: number;
}

function roots(root?: string): string[] {
  if (root) return [root];
  const env = process.env.MIMICD_WECHAT_ROOT;
  if (env) return [env];
  return ["D:\\xwechat_files", join(os.homedir(), "Documents", "xwechat_files")];
}

function monthDirs(at: number | undefined, monthsBack: number): string[] {
  const out: string[] = [];
  const base = new Date(at && at > 0 ? at : Date.now());
  for (let i = 0; i <= Math.max(0, monthsBack); i++) {
    const d = new Date(base.getFullYear(), base.getMonth() - i, 1);
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

/**
 * 按「会话 hash + local_id」找那张图的缩略图。
 * 微信缓存目录结构：<root>/<wxid_xxx>/cache/<YYYY-MM>/Message/<hash>/Thumb/<localId>_<ts>_thumb.jpg
 */
export function findLocalImage(hash: string, localId: number, opts: FindOptions = {}): LocalImage | null {
  if (!hash || !localId) return null;
  const months = monthDirs(opts.at, opts.monthsBack ?? 2);
  for (const root of roots(opts.root)) {
    if (!existsSync(root)) continue;
    for (const account of safeList(root)) {
      const cache = join(root, account, "cache");
      if (!existsSync(cache)) continue;
      for (const month of months) {
        for (const kind of ["Thumb", "Image", "Img"]) {
          const dir = join(cache, month, "Message", hash, kind);
          if (!existsSync(dir)) continue;
          const prefix = `${localId}_`;
          for (const name of safeList(dir)) {
            if (!name.startsWith(prefix)) continue;
            if (!/\.(jpe?g|png)$/i.test(name)) continue;
            return { path: join(dir, name), hash, localId };
          }
        }
      }
    }
  }
  return null;
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
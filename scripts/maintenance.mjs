/**
 * 手动维护窗口：ctl restart 期间让 watchdog 别把「端口短暂空着」当成引擎崩了。
 *
 * 约定：`data/maintenance.json` 里写 `{ at, until, reason }`。
 * watchdog 看到 now < until 就跳过健康检查/重启；过期自动删掉。
 */

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MAINTENANCE_MS = 60_000;

export function maintenanceFile(dataDir) {
  return path.join(dataDir, "maintenance.json");
}

export function writeMaintenance(dataDir, { reason = "manual", ms = DEFAULT_MAINTENANCE_MS } = {}) {
  const at = Date.now();
  const until = at + Math.max(5_000, Number(ms) || DEFAULT_MAINTENANCE_MS);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(maintenanceFile(dataDir), `${JSON.stringify({ at, until, reason }, null, 2)}\n`, "utf8");
  return { at, until, reason };
}

export function readMaintenance(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(maintenanceFile(dataDir), "utf8"));
    const until = Number(raw?.until ?? 0);
    if (!Number.isFinite(until) || until <= 0) return null;
    return {
      at: Number(raw?.at ?? 0) || 0,
      until,
      reason: String(raw?.reason ?? "manual"),
    };
  } catch {
    return null;
  }
}

export function clearMaintenance(dataDir) {
  try {
    fs.unlinkSync(maintenanceFile(dataDir));
  } catch {
    /* 不存在就算了 */
  }
}

/** 返回仍生效的维护窗口；过期会顺手清掉。 */
export function activeMaintenance(dataDir) {
  const m = readMaintenance(dataDir);
  if (!m) return null;
  if (m.until <= Date.now()) {
    clearMaintenance(dataDir);
    return null;
  }
  return m;
}
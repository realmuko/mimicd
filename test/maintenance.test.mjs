import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  activeMaintenance,
  clearMaintenance,
  maintenanceFile,
  readMaintenance,
  writeMaintenance,
} from "../scripts/maintenance.mjs";

test("维护窗口：写入后 active，过期自动清掉", () => {
  const dir = mkdtempSync(join(tmpdir(), "maint-"));
  writeMaintenance(dir, { reason: "ctl restart", ms: 60_000 });
  const m = activeMaintenance(dir);
  assert.ok(m);
  assert.equal(m.reason, "ctl restart");
  assert.ok(readMaintenance(dir));

  // 手动把 until 拨到过去
  writeMaintenance(dir, { reason: "old", ms: 5_000 });
  const raw = JSON.parse(readFileSync(maintenanceFile(dir), "utf8"));
  raw.until = Date.now() - 1;
  writeFileSync(maintenanceFile(dir), JSON.stringify(raw));
  assert.equal(activeMaintenance(dir), null);
  assert.equal(readMaintenance(dir), null, "过期文件应被删掉");
});

test("维护窗口：clear 后立即失效", () => {
  const dir = mkdtempSync(join(tmpdir(), "maint-"));
  writeMaintenance(dir, { reason: "x", ms: 60_000 });
  clearMaintenance(dir);
  assert.equal(activeMaintenance(dir), null);
});
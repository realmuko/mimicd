import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import { parseHelperResult } from "../src/pc/windows-ui.ts";
import { defaultHelperPath } from "../src/pc/windows-ui.ts";

test("windows-ui: 解析 helper 最后一行 JSON", () => {
  assert.deepEqual(parseHelperResult('noise\n{"ok":true,"w":1102,"h":801}\n'), { ok: true, w: 1102, h: 801 });
});

test("windows-ui: helper 空输出/坏 JSON 不抛，返回 ok=false", () => {
  assert.equal(parseHelperResult("").ok, false);
  assert.equal(parseHelperResult("not json").ok, false);
  assert.match(parseHelperResult("not json").error, /bad helper output/);
});

test("windows-ui: 默认 helper 路径指向 tools/pc-ui/pc-wechat-ui.ps1 且文件存在", () => {
  const p = defaultHelperPath();
  assert.match(p.replaceAll("\\", "/"), /tools\/pc-ui\/pc-wechat-ui\.ps1$/);
  assert.equal(existsSync(p), true);
});

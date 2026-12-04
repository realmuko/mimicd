/** PC 本地识图：按 md5(会话) + local_id 找缓存里的 jpg 缩略图。 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findLocalImage } from "../src/pc/image.ts";

function makeCache() {
  const root = mkdtempSync(join(tmpdir(), "pcimg-"));
  const hash = "33336ed24b61468a81a0a158376a78a1";
  const at = new Date(2026, 11, 2, 9, 0, 0).getTime();
  const dir = join(root, "wxid_test_1234", "cache", "2026-12", "Message", hash, "Thumb");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "24939_1796172565_thumb.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return { root, hash, at };
}

test("findLocalImage：按 local_id 找到缩略图", () => {
  const { root, hash, at } = makeCache();
  const hit = findLocalImage(hash, 24939, { root, at });
  assert.ok(hit);
  assert.match(hit.path, /24939_1796172565_thumb\.jpg$/);
});

test("findLocalImage：找不到就 null（调用方退回手机）", () => {
  const { root, hash, at } = makeCache();
  assert.equal(findLocalImage(hash, 99999, { root, at }), null);
});

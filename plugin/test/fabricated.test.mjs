import test from "node:test";
import assert from "node:assert/strict";

import { checkFabricated, checkFabricatedBatch } from "../lib/fabricated.js";

test("fabricated：答应参加联机/活动要拦（算我一个 / 我也玩 / 带我 / 上号）", () => {
  for (const text of [
    "战锤的话算我一个，正好想打",
    "带我一起打",
    "带带我",
    "我也玩",
    "我也来",
    "加我一个",
    "我上号了",
    "我正好想打两把",
    "我也想一起玩",
    "这个我会玩，带我一个",
    "我们一起玩吧",
    "我可以玩",
    "拉我一个",
    "我加入",
    "我跟你们打",
    "我玩辅助",
    "我来一把",
  ]) {
    const r = checkFabricated(text);
    assert.equal(r.ok, false, text);
    assert.ok(r.hit, text);
  }
});

test("fabricated：声称和群友一起做过/联机过要拦", () => {
  for (const text of [
    "我昨天和你们打了一晚上战锤",
    "上次我们一起开黑",
    "昨天和你们一起吃了个饭",
  ]) {
    const r = checkFabricated(text);
    assert.equal(r.ok, false, text);
    assert.match(String(r.reason), /记忆里没有/, text);
  }
});

test("fabricated：普通个人状态/经历（很累、看完视频、吃了火锅）放行", () => {
  for (const text of [
    "我昨天很累",
    "我刚看完视频",
    "我昨天吃了火锅",
    "我昨天去了趟杭州",
    "我养了只猫",
    "你们打，我围观",
    "我平时就打游戏",
    "我觉得这游戏不错",
    "这游戏看着挺爽",
    "我去，这也行",
    "我玩不来这个",
  ]) {
    assert.equal(checkFabricated(text).ok, true, text);
  }
});

test("fabricated：记忆/自己说过的话里能找到依据就放行", () => {
  const evidence = "你记得的关于这个会话的事：\n- 我：我昨天和他们打了一晚上战锤";
  assert.equal(checkFabricated("我昨天和他们打了一晚上战锤", evidence).ok, true);
  assert.equal(checkFabricated("我也来", evidence).ok, false, "没出处的仍然要拦");
});

test("fabricated：batch 检查返回第几条命中", () => {
  const r = checkFabricatedBatch(["好", "你们打，我围观", "算我一个"], "");
  assert.equal(r.ok, false);
  assert.equal(r.index, 2);
  assert.equal(checkFabricatedBatch(["好", "我围观"], "").ok, true);
});
import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_SPLIT, describeSegments, splitReplySegments } from "../src/text/split.ts";

test("短句不拆：整句不到 9 个字就原样发", () => {
  assert.deepEqual(splitReplySegments("没输出啊"), ["没输出啊"]);
  assert.deepEqual(splitReplySegments("唱吧我准备好了"), ["唱吧我准备好了"]);
});

test("句号当硬断点：两句就拆两条", () => {
  assert.deepEqual(splitReplySegments("这波我不亏。你先上，我后面补。"), ["这波我不亏", "你先上，我后面补"]);
});

test("问号也断，而且保留问号", () => {
  const out = splitReplySegments("你们真要开吗？那我先撤了");
  assert.deepEqual(out, ["你们真要开吗？", "那我先撤了"]);
});

test("逗号不是默认断点：短句里有逗号也不拆", () => {
  assert.deepEqual(splitReplySegments("阵容比对面好，然电棍出的啥几把"), ["阵容比对面好，然电棍出的啥几把"]);
});

test("太长才按逗号拆：超过 18 字才动逗号", () => {
  const long = "以前还要沙比兮兮的渲染压制，现在一句话两分钟就剪好了，真省事";
  const out = splitReplySegments(long);
  assert.ok(out.length >= 2, `应该拆开，实际 ${JSON.stringify(out)}`);
  assert.ok(out.every((s) => s.length <= 25), `每段别太长，实际 ${JSON.stringify(out)}`);
});

test("碎片段并回上一条，不会发一串单字", () => {
  const out = splitReplySegments("行。嗯。那我们走了。");
  assert.deepEqual(out, ["行，嗯，那我们走了"]);
});

test("三个字的「晚安」该单独发就单独发（硬断点不按 4 字并）", () => {
  assert.deepEqual(splitReplySegments("先睡了。晚安"), ["先睡了", "晚安"]);
});

test("条数按内容来：五句话就是五条，不硬折", () => {
  const out = splitReplySegments("我先去开一局。你在这儿等着。别乱动我东西。第四句了。第五句。");
  assert.equal(out.length, 5, JSON.stringify(out));
});

test("真要收紧才折（显式给 maxSegments）", () => {
  const out = splitReplySegments("我先去开一局。你在这儿等着。别乱动我东西。", { maxSegments: 2 });
  assert.equal(out.length, 2, JSON.stringify(out));
  assert.ok(out[1].includes("，"));
});

test("句尾句号被去掉（群里没人用句号收尾）", () => {
  assert.deepEqual(splitReplySegments("我先睡了。"), ["我先睡了"]);
});

test("换行也当断点", () => {
  assert.deepEqual(splitReplySegments("第一句在这\n第二句在那"), ["第一句在这", "第二句在那"]);
});

test("空输入给空数组，不炸", () => {
  assert.deepEqual(splitReplySegments(""), []);
  assert.deepEqual(splitReplySegments("   "), []);
});

test("参数可调：maxSegments=1 时永远只发一条", () => {
  assert.equal(splitReplySegments("一。二。三。", { maxSegments: 1 }).length, 1);
});

test("describeSegments 给出长度串，方便在日志里认", () => {
  assert.equal(describeSegments(["没输出啊", "那你上"]), "4+3");
  assert.equal(DEFAULT_SPLIT.maxSegments, 8, "默认几乎不限，条数按内容来");
});

test("两个汉字之间的空格够长才当断点", () => {
  assert.deepEqual(splitReplySegments("半价再跑 白天跑就是烧钱"), ["半价再跑", "白天跑就是烧钱"]);
  // 英文/数字之间的空格不动，别把 "60tps 真的太慢" 拆坏
  assert.deepEqual(splitReplySegments("60tps 真的太慢"), ["60tps 真的太慢"]);
});


test("句号这种强断点，短句也照拆", () => {
  assert.deepEqual(splitReplySegments("先睡了。晚安"), ["先睡了", "晚安"]);
});

test("空格是弱断点：短句不拆（不然每条回复都会变成两条）", () => {
  // 2026-11-23 用户：「现在全是两条两条」——根因就是把空格当断点、短句也拆了
  assert.deepEqual(splitReplySegments("光馒头太干 得配点咸菜"), ["光馒头太干 得配点咸菜"]);
  assert.deepEqual(splitReplySegments("让我吐槽 得先管饭"), ["让我吐槽 得先管饭"]);
  // 整句够长才按空格分
  assert.deepEqual(splitReplySegments("27B 本地能跑起来就不错了 别跟大模型比"), ["27B 本地能跑起来就不错了", "别跟大模型比"]);
});

test("没断点的短句仍然不拆", () => {
  assert.deepEqual(splitReplySegments("我太老了"), ["我太老了"]);
  assert.deepEqual(splitReplySegments("没输出啊"), ["没输出啊"]);
});

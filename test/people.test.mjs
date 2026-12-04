import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PeopleBook,
  avatarForMessage,
  avatarSignature,
  bestName,
  displayName,
  findAvatarBlocks,
  hashDistance,
  matchPerson,
  rememberHash,
  voteName,
} from "../src/perception/people.ts";

/** 造一张像微信聊天背景的图：亮灰底 + 左侧几个暗方块（当头像）。 */
function synthChat({ avatars = [], w = 1080, h = 2160 } = {}) {
  const data = Buffer.alloc(w * h * 4, 0);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = 237;
    data[i * 4 + 1] = 237;
    data[i * 4 + 2] = 237;
    data[i * 4 + 3] = 255;
  }
  const bmp = { width: w, height: h, data };
  const fill = (r, color) => {
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) {
        const p = (y * w + x) * 4;
        data[p] = color[0];
        data[p + 1] = color[1];
        data[p + 2] = color[2];
      }
    }
  };
  // 每个头像左右两半颜色不同，dHash 才有区分度
  for (const a of avatars) {
    fill(a.rect, a.color ?? [40, 60, 90]);
    fill({ x: a.rect.x + Math.round(a.rect.w * 0.55), y: a.rect.y, w: Math.round(a.rect.w * 0.45), h: a.rect.h }, a.color2 ?? [200, 120, 40]);
  }
  return bmp;
}

test("找头像：左侧竖带里的方块能被逮出来", () => {
  const bmp = synthChat({
    avatars: [
      { rect: { x: 32, y: 330, w: 107, h: 107 } },
      { rect: { x: 32, y: 522, w: 107, h: 107 } },
    ],
  });
  const blocks = findAvatarBlocks(bmp);
  assert.equal(blocks.length, 2, JSON.stringify(blocks));
  assert.ok(Math.abs(blocks[0].x - 32) <= 2, `x 应该贴着左边，实际 ${blocks[0].x}`);
  assert.ok(Math.abs(blocks[0].y - 330) <= 2, `y 对不上，实际 ${blocks[0].y}`);
  assert.ok(Math.abs(blocks[0].w - 107) <= 3, `宽应该接近 107，实际 ${blocks[0].w}`);
});

test("找头像：没有头像的空会话不误报", () => {
  const blocks = findAvatarBlocks(synthChat({ avatars: [] }));
  assert.deepEqual(blocks, []);
});

test("头像和消息按纵坐标对应，取重叠最多的那个", () => {
  const blocks = [
    { x: 32, y: 330, w: 107, h: 107 },
    { x: 32, y: 522, w: 107, h: 107 },
  ];
  assert.equal(avatarForMessage(blocks, { y: 340, h: 40 })?.y, 330);
  assert.equal(avatarForMessage(blocks, { y: 530, h: 40 })?.y, 522);
  // 落在两条消息之间：允许就近认（连发的消息也得归到人头上），但只认 1.2 个头像高以内
  assert.equal(avatarForMessage(blocks, { y: 452, h: 20 })?.y, 330);
  assert.equal(avatarForMessage(blocks, { y: 500, h: 20 })?.y, 522);
  // 离谁都远就不认，宁可认不出也别认错
  assert.equal(avatarForMessage([{ x: 32, y: 100, w: 107, h: 107 }], { y: 900, h: 20 }), null);
});

test("同一个头像两次签名能认成同一个人", () => {
  const bmp = synthChat({ avatars: [{ rect: { x: 32, y: 330, w: 107, h: 107 } }] });
  const [block] = findAvatarBlocks(bmp);
  const a = avatarSignature(bmp, block);
  const b = avatarSignature(bmp, block);
  assert.equal(hashDistance(a.dhash, b.dhash), 0);

  const book = new PeopleBook();
  const first = book.identify(a, "阿瓜");
  const second = book.identify(b, "阿瓜");
  assert.equal(first.isNew, true);
  assert.equal(second.isNew, false);
  assert.equal(second.person.id, first.person.id);
  assert.equal(bestName(second.person), "阿瓜");
});

test("不同头像不会被认成同一个人（宁可当新人，也别认错）", () => {
  const one = synthChat({ avatars: [{ rect: { x: 32, y: 330, w: 107, h: 107 }, color: [20, 20, 20], color2: [250, 250, 250] }] });
  const two = synthChat({ avatars: [{ rect: { x: 32, y: 330, w: 107, h: 107 }, color: [220, 30, 30], color2: [30, 30, 220] }] });
  const s1 = avatarSignature(one, findAvatarBlocks(one)[0]);
  const s2 = avatarSignature(two, findAvatarBlocks(two)[0]);
  const book = new PeopleBook();
  book.identify(s1, "阿瓜");
  const r = book.identify(s2, "BX");
  assert.equal(r.isNew, true, "应该当成新的人");
});

test("名字投票：读歪一两次盖不过多数票", () => {
  const bmp = synthChat({ avatars: [{ rect: { x: 32, y: 330, w: 107, h: 107 } }] });
  const sig = avatarSignature(bmp, findAvatarBlocks(bmp)[0]);
  const book = new PeopleBook();
  book.identify(sig, "魔法师老咸鱼");
  book.identify(sig, "魔法师老咸鱼");
  book.identify(sig, "魔法师老咸");
  book.identify(sig, undefined); // 这一帧没读到昵称，不该清掉已知的名字
  const p = book.list()[0];
  assert.equal(bestName(p), "魔法师老咸鱼");
});

test("没有名字的人给个兜底称呼，不会冒出空字符串", () => {
  const bmp = synthChat({ avatars: [{ rect: { x: 32, y: 330, w: 107, h: 107 } }] });
  const sig = avatarSignature(bmp, findAvatarBlocks(bmp)[0]);
  const book = new PeopleBook();
  const { person } = book.identify(sig);
  assert.equal(bestName(person), null);
  assert.equal(displayName(person, "群友"), "群友");
});

test("voteName 挡住明显的噪声（纯数字、超长、空）", () => {
  const p = { id: "x", dhash: "", color: [0, 0, 0], names: {}, seen: 0, lastSeenAt: 0 };
  assert.equal(voteName(p, "12345"), null);
  assert.equal(voteName(p, ""), null);
  assert.equal(voteName(p, "一二三四五六七八九十十一十二十三"), null);
  assert.equal(voteName(p, "阿瓜："), "阿瓜");
  assert.equal(p.names["阿瓜"], 1);
});

test("matchPerson 空名单返回 null，不炸", () => {
  const bmp = synthChat({ avatars: [{ rect: { x: 32, y: 330, w: 107, h: 107 } }] });
  const sig = avatarSignature(bmp, findAvatarBlocks(bmp)[0]);
  assert.equal(matchPerson([], sig), null);
});

test("存了能读回来（重启后还认得同一个人）", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "people-"));
  const file = join(dir, "people.json");
  try {
    const bmp = synthChat({ avatars: [{ rect: { x: 32, y: 330, w: 107, h: 107 } }] });
    const sig = avatarSignature(bmp, findAvatarBlocks(bmp)[0]);
    const a = new PeopleBook(file);
    const created = a.identify(sig, "阿瓜");
    a.save();

    const b = new PeopleBook(file);
    b.load();
    const again = b.identify(sig, "阿瓜");
    assert.equal(again.isNew, false);
    assert.equal(again.person.id, created.person.id);
    assert.equal(b.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("同一个人的头像抖一点点，仍然算同一个人（名册里别裂成两个 id）", () => {
  const bmp = synthChat({ avatars: [{ rect: { x: 32, y: 330, w: 107, h: 107 } }] });
  const sig = avatarSignature(bmp, findAvatarBlocks(bmp)[0]);
  const book = new PeopleBook();
  const first = book.identify(sig, "Retrovirus");
  // 造一个「抖动版」：色差在容差内、哈希差几位
  const drifted = { dhash: sig.dhash.slice(0, 15) + (sig.dhash[15] === "0" ? "1" : "0"), color: [sig.color[0] + 2, sig.color[1], sig.color[2]] };
  const second = book.identify(drifted, "Retrovirus");
  assert.equal(second.person.id, first.person.id);
  assert.equal(book.size, 1);
  assert.ok((second.person.hashes ?? []).length >= 1, "应该记下了新样子");
});

test("rememberHash 不会把同一个哈希塞两遍", () => {
  const p = { id: "x", dhash: "ffffffffffffffff", color: [0, 0, 0], names: {}, seen: 0, lastSeenAt: 0 };
  rememberHash(p, "ffffffffffffffff");
  rememberHash(p, "0000000000000000");
  rememberHash(p, "0000000000000000");
  assert.deepEqual(p.hashes, ["0000000000000000"]);
});

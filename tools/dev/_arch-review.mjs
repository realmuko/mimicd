// 临时：让视觉模型检查架构图排版（重叠/裁切/看不清）
import { readFileSync } from "node:fs";
import { VisionDescriber } from "../../src/brain/vision.ts";

const files = process.argv.slice(2);
let key = "";
try {
  key = readFileSync("data/bailian-key.txt", "utf8").trim();
} catch {
  /* ignore */
}
const v = new VisionDescriber({
  provider: "bailian",
  apiKey: key,
  baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
  model: "qwen4-max",
  timeoutMs: 60000,
});
const prompt =
  "这是一张中文架构图。请只做排版检查：1) 文字有没有互相重叠/压住；2) 文字有没有被卡片边框裁掉；3) 字号是否小到看不清；4) 箭头是否穿字。按区域描述问题（左上/中间/右下等），指出具体是哪段文字。不要评价内容，不要复述整张图。";
for (const f of files) {
  const r = await v.describeFile(f, prompt);
  console.log(`\n===== ${f} =====`);
  console.log(r.ok ? r.text : `FAILED ${r.raw ?? ""}`);
}
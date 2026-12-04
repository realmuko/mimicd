import fs from "node:fs";

const [imgPath, prompt] = process.argv.slice(2);
const TOKEN = process.env.DSH_VISION_TOKEN;
const b64 = fs.readFileSync(imgPath).toString("base64");
const ext = imgPath.toLowerCase().endsWith(".jpg") || imgPath.toLowerCase().endsWith(".jpeg") ? "jpeg" : "png";

const body = {
  model: "deepseek-flash",
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: `data:image/${ext};base64,${b64}` } },
      ],
    },
  ],
  max_tokens: 1200,
  temperature: 0,
};

const r = await fetch("https://api.deepseek.com/v1/chat/completions", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-dsh-auth-token": TOKEN,
  },
  body: JSON.stringify(body),
});

const text = await r.text();
if (!r.ok) {
  console.log("HTTP", r.status, text.slice(0, 500));
  process.exit(1);
}
const j = JSON.parse(text);
console.log(j.choices?.[0]?.message?.content ?? text.slice(0, 800));
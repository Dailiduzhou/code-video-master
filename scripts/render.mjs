#!/usr/bin/env bun
// 按时间轴逐帧截图。状态是 t 的纯函数，所以可以分片并行。
//   bun scripts/render.mjs <project-dir> [--shards N] [--from F] [--to F] [--out DIR]
// 产物：<project>/build/frames/frame_00000.png …
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const templateDir = path.join(here, "..", "assets", "template");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

const projectDir = path.resolve(process.argv[2] || ".");
const timeline = JSON.parse(readFileSync(path.join(projectDir, "build", "timeline.json"), "utf8"));
const { meta } = timeline;
const outDir = path.resolve(arg("out", path.join(projectDir, "build", "frames")));
const total = meta.frames;
const from = Number(arg("from", 0));
const to = Number(arg("to", total));
const shards = Number(arg("shards", 1));
const chrome = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

if (shards > 1) {
  // 分片并行：每个 worker 是一个独立浏览器进程，帧号是全局的，互不重叠
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const per = Math.ceil((to - from) / shards);
  const jobs = [];
  for (let i = 0; i < shards; i += 1) {
    const a = from + i * per;
    const b = Math.min(to, a + per);
    if (a >= b) break;
    jobs.push(
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), projectDir, "--from", String(a), "--to", String(b), "--out", outDir], {
          stdio: "inherit",
        });
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`分片 ${i} 退出码 ${code}`))));
      }),
    );
  }
  await Promise.all(jobs);
  console.log(`分片渲染完成：${jobs.length} 个 worker，帧 ${from}–${to} → ${outDir}`);
  process.exit(0);
}

mkdirSync(outDir, { recursive: true });
const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ["--force-device-scale-factor=1", "--hide-scrollbars"],
});
const page = await browser.newPage();
// 逻辑舞台 1280×720，deviceScaleFactor = scale → 输出按 scale 放大（1080p = 1.5）
await page.setViewport({
  width: timeline.style.layout.stageW,
  height: timeline.style.layout.stageH,
  deviceScaleFactor: meta.scale,
});
await page.evaluateOnNewDocument(`window.__TIMELINE = ${JSON.stringify(timeline)};`);
await page.goto(`file://${path.join(templateDir, "index.html")}`);
await page.evaluate(async () => {
  await document.fonts.load('27.75px "JetBrains Mono"');
  await document.fonts.load('28px "PingFang SC"');
  await document.fonts.ready;
});

const started = Date.now();
for (let f = from; f < to; f += 1) {
  await page.evaluate((t) => window.renderAt(t), f / meta.fps);
  await page.screenshot({
    path: path.join(outDir, `frame_${String(f).padStart(5, "0")}.png`),
    clip: { x: 0, y: 0, width: timeline.style.layout.stageW, height: timeline.style.layout.stageH },
    optimizeForSpeed: true,
  });
}
await browser.close();
const secs = (Date.now() - started) / 1000;
console.log(
  `帧 ${from}–${to}（${to - from} 帧）→ ${outDir}，${secs.toFixed(1)} s（${((secs * 1000) / Math.max(1, to - from)).toFixed(0)} ms/帧）`,
);

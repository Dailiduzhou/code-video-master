#!/usr/bin/env bun
// 按时间轴逐帧截图。状态是 t 的纯函数，所以可以分片并行。
//   bun scripts/render.mjs <project-dir> [--shards N] [--from F] [--to F] [--out DIR]
// 产物：<project>/build/frames/frame_00000.png …
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const isWorker = process.argv.includes("--worker");
const chrome = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const framePath = (f) => path.join(outDir, `frame_${String(f).padStart(5, "0")}.png`);

const shotOptions = {
  clip: { x: 0, y: 0, width: timeline.style.layout.stageW, height: timeline.style.layout.stageH },
  captureBeyondViewport: false,
  optimizeForSpeed: true,
};

// 逻辑舞台 1280×720，deviceScaleFactor = scale → 输出按 scale 放大（1080p = 1.5）
async function openPage() {
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ["--force-device-scale-factor=1", "--hide-scrollbars"],
  });
  const page = await browser.newPage();
  await page.setViewport({
    width: timeline.style.layout.stageW,
    height: timeline.style.layout.stageH,
    deviceScaleFactor: meta.scale,
  });
  await page.evaluateOnNewDocument(`window.__TIMELINE = ${JSON.stringify(timeline)};`);
  await page.goto(`file://${path.join(templateDir, "index.html")}`);
  await page.evaluate(async (fs) => {
    await document.fonts.load(`${fs.code}px "JetBrains Mono"`);
    await document.fonts.load(`${fs.sub}px "PingFang SC"`);
    await document.fonts.ready;
  }, { code: timeline.style.layout.codeFs, sub: timeline.style.layout.subFs });
  return { browser, page };
}

// 等两次 rAF，让合成器把新状态真正画出来再截（能把坏帧率降到约 1/3）
const settle = (page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const shoot = async (page) => Buffer.from(await page.screenshot(shotOptions));

// 合成器有约 0.1–0.25% 的概率把表面画成「3×3 平铺」的半成品帧（单帧闪烁，肉眼可见）。
// 平铺帧重复内容多，PNG 明显更小（实测小 3.5–17%）；正常帧之间只有 <0.2% 的编码差异。
// 所以连拍到连续两次大小相差 <0.5% 才采用。
async function shootStable(page) {
  let prev = await shoot(page);
  for (let k = 0; k < 6; k += 1) {
    const cur = await shoot(page);
    if (Math.abs(cur.length - prev.length) <= prev.length * 0.005) return cur;
    prev = cur;
  }
  return prev;
}

// 坏帧修复：连拍校验会漏掉「连续两次都截到平铺帧」的情况。
// 相邻两帧大小几乎相同（<0.5%）而中间这一帧偏了 >2%，就是坏帧——重拍到大小回到邻居的水平。
// 字幕切换的那一帧本来就没有字幕（上一条已淡出、下一条还没淡入），PNG 也会小，别误判。
const cueStarts = new Set(timeline.tracks.subtitle.map((s) => Math.round(s.from * meta.fps)));
function findBadFrames() {
  const size = (f) => {
    try {
      return statSync(framePath(f)).size;
    } catch {
      return null;
    }
  };
  const bad = [];
  for (let f = Math.max(from, 1); f < Math.min(to, total - 1); f += 1) {
    if (cueStarts.has(f)) continue;
    const p = size(f - 1);
    const s = size(f);
    const n = size(f + 1);
    if (p === null || s === null || n === null) continue;
    if (Math.abs(p - n) <= p * 0.005 && Math.abs(s - p) > p * 0.02) bad.push({ f, target: (p + n) / 2 });
  }
  return bad;
}

async function repairBadFrames() {
  const bad = findBadFrames();
  if (!bad.length) return;
  const { browser, page } = await openPage();
  const stillBad = [];
  for (const { f, target } of bad) {
    let buf = null;
    for (let k = 0; k < 10; k += 1) {
      await page.evaluate((t) => window.renderAt(t), f / meta.fps);
      await settle(page);
      buf = await shoot(page);
      if (Math.abs(buf.length - target) <= target * 0.01) break;
    }
    if (Math.abs(buf.length - target) > target * 0.01) stillBad.push(f);
    writeFileSync(framePath(f), buf);
  }
  await browser.close();
  console.log(`修复坏帧 ${bad.length} 帧：${bad.map((b) => b.f).join(", ")}${stillBad.length ? `（重拍后仍异常：${stillBad.join(", ")}）` : ""}`);
}

if (process.argv.includes("--repair")) {
  // 只复检已有帧，不重新渲染
  await repairBadFrames();
  process.exit(0);
}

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
        const child = spawn(
          process.execPath,
          [fileURLToPath(import.meta.url), projectDir, "--from", String(a), "--to", String(b), "--out", outDir, "--worker"],
          { stdio: "inherit" },
        );
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`分片 ${i} 退出码 ${code}`))));
      }),
    );
  }
  await Promise.all(jobs);
  console.log(`分片渲染完成：${jobs.length} 个 worker，帧 ${from}–${to} → ${outDir}`);
  await repairBadFrames();
  process.exit(0);
}

mkdirSync(outDir, { recursive: true });
const { browser, page } = await openPage();
const started = Date.now();
for (let f = from; f < to; f += 1) {
  await page.evaluate((t) => window.renderAt(t), f / meta.fps);
  await settle(page);
  writeFileSync(framePath(f), await shootStable(page));
}
await browser.close();
const secs = (Date.now() - started) / 1000;
console.log(
  `帧 ${from}–${to}（${to - from} 帧）→ ${outDir}，${secs.toFixed(1)} s（${((secs * 1000) / Math.max(1, to - from)).toFixed(0)} ms/帧）`,
);
if (!isWorker) await repairBadFrames();

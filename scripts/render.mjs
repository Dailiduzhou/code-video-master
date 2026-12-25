#!/usr/bin/env bun
// 按时间轴逐帧截图。状态是 t 的纯函数，所以可以分片并行。
//   bun scripts/render.mjs <project-dir> [--shards N] [--from F] [--to F] [--out DIR]
//                          [--format png|jpeg] [--quality 95] [--fast] [--repair]
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
const format = arg("format", "png");
const quality = Number(arg("quality", 95));
if (!["png", "jpeg"].includes(format)) throw new Error("--format 仅支持 png 或 jpeg");
if (format === "jpeg" && (!Number.isInteger(quality) || quality < 0 || quality > 100)) {
  throw new Error("--quality 必须是 0–100 的整数");
}
const fast = process.argv.includes("--fast");
const ext = format === "jpeg" ? "jpg" : "png";
const isWorker = process.argv.includes("--worker");
const chrome = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const framePath = (f) => path.join(outDir, `frame_${String(f).padStart(5, "0")}.${ext}`);

const shotOptions = {
  clip: { x: 0, y: 0, width: timeline.style.layout.stageW, height: timeline.style.layout.stageH },
  captureBeyondViewport: false,
  optimizeForSpeed: true,
  ...(format === "jpeg" ? { type: "jpeg", quality } : { type: "png" }),
};

// 坏帧体积阈：PNG 帧间差异小；JPEG 编码噪声大，放宽
const sizeTol = format === "jpeg" ? { neighbor: 0.02, bad: 0.06, repair: 0.03 } : { neighbor: 0.005, bad: 0.02, repair: 0.01 };

const CHROME_ARGS = [
  "--force-device-scale-factor=1",
  "--hide-scrollbars",
  "--mute-audio",
  "--no-proxy-server",
  "--disable-component-update",
  "--disable-background-networking",
  "--disable-sync",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-default-apps",
  "--disable-features=OptimizationGuideModelDownloading,Translate,MediaRouter,CalculateNativeWinOcclusion",
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  // 确定性合成：降低「3×3 平铺」半成品帧概率
  "--run-all-compositor-stages-before-draw",
  "--disable-threaded-animation",
  "--disable-threaded-scrolling",
  "--disable-checker-imaging",
  "--disable-new-content-rendering-timeout",
  "--disable-partial-raster",
];

const profileRoot = path.join(tmpdir(), `code-video-master-${process.getuid?.() ?? "user"}`);
const profileTemplate = path.join(profileRoot, "template");

function launch(userDataDir) {
  return puppeteer.launch({ executablePath: chrome, headless: true, userDataDir, pipe: true, args: CHROME_ARGS });
}

async function ensureProfileTemplate() {
  if (existsSync(profileTemplate)) return;
  mkdirSync(profileRoot, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(path.join(profileRoot, "warm-"));
  try {
    const browser = await launch(dir);
    try {
      const page = await browser.newPage();
      await page.goto("about:blank");
      await new Promise((resolve) => setTimeout(resolve, 1500));
    } finally {
      await browser.close();
    }
    // 只发布预热完成的目录；并发启动时复用先完成的模板。
    try {
      renameSync(dir, profileTemplate);
    } catch (err) {
      if (!existsSync(profileTemplate)) throw err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function openPage() {
  await ensureProfileTemplate();
  const dir = mkdtempSync(path.join(profileRoot, "worker-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  let browser;
  try {
    cpSync(profileTemplate, dir, { recursive: true, mode: constants.COPYFILE_FICLONE });
    browser = await launch(dir);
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
    return { browser, page, cleanup };
  } catch (e) {
    await browser?.close().catch(() => {});
    cleanup();
    throw e;
  }
}

async function closePage({ browser, cleanup }) {
  await browser.close().catch(() => {});
  cleanup();
}

// 等两次 rAF，让合成器把新状态真正画出来再截（能把坏帧率降到约 1/3）
const settle = (page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const settleFast = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
const shoot = async (page) => Buffer.from(await page.screenshot(shotOptions));

// 合成器有约 0.1–0.25% 的概率把表面画成「3×3 平铺」的半成品帧（单帧闪烁，肉眼可见）。
// 平铺帧重复内容多，PNG 明显更小（实测小 3.5–17%）；正常帧之间只有 <0.2% 的编码差异。
// 所以连拍到连续两次大小相差 <0.5% 才采用。（--fast 时跳过此校验）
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
    if (Math.abs(p - n) <= p * sizeTol.neighbor && Math.abs(s - p) > p * sizeTol.bad) bad.push({ f, target: (p + n) / 2 });
  }
  return bad;
}

async function repairBadFrames() {
  const bad = findBadFrames();
  if (!bad.length) return;
  const handle = await openPage();
  const { page } = handle;
  try {
    const stillBad = [];
    for (const { f, target } of bad) {
      let buf = null;
      for (let k = 0; k < 10; k += 1) {
        await page.evaluate((t) => window.renderAt(t), f / meta.fps);
        await settle(page);
        buf = await shoot(page);
        if (Math.abs(buf.length - target) <= target * sizeTol.repair) break;
      }
      if (Math.abs(buf.length - target) > target * sizeTol.repair) stillBad.push(f);
      await writeFile(framePath(f), buf);
    }
    console.log(
      `修复坏帧 ${bad.length} 帧：${bad.map((b) => b.f).join(", ")}${stillBad.length ? `（重拍后仍异常：${stillBad.join(", ")}）` : ""}`,
    );
  } finally {
    await closePage(handle);
  }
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
  await ensureProfileTemplate();
  const per = Math.ceil((to - from) / shards);
  const jobs = [];
  for (let i = 0; i < shards; i += 1) {
    const a = from + i * per;
    const b = Math.min(to, a + per);
    if (a >= b) break;
    const childArgs = [
      fileURLToPath(import.meta.url),
      projectDir,
      "--from",
      String(a),
      "--to",
      String(b),
      "--out",
      outDir,
      "--format",
      format,
      "--quality",
      String(quality),
      "--worker",
    ];
    if (fast) childArgs.push("--fast");
    jobs.push(
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, childArgs, { stdio: "inherit" });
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
const handle = await openPage();
const { page } = handle;
const started = Date.now();
const stats = { render: 0, settle: 0, shot: 0 };
let writes = Promise.resolve();
try {
  for (let f = from; f < to; f += 1) {
    const t0 = performance.now();
    await page.evaluate((t) => window.renderAt(t), f / meta.fps);
    const t1 = performance.now();
    await (fast ? settleFast(page) : settle(page));
    const t2 = performance.now();
    const buf = await (fast ? shoot(page) : shootStable(page));
    const t3 = performance.now();
    stats.render += t1 - t0;
    stats.settle += t2 - t1;
    stats.shot += t3 - t2;
    writes = writes.then(() => writeFile(framePath(f), buf));
  }
  await writes;
} finally {
  await closePage(handle);
}
const secs = (Date.now() - started) / 1000;
const n = Math.max(1, to - from);
console.log(
  `帧 ${from}–${to}（${n} 帧）→ ${outDir}，${secs.toFixed(1)} s（${((secs * 1000) / n).toFixed(0)} ms/帧）` +
    `｜均摊 renderAt ${(stats.render / n).toFixed(1)} + settle ${(stats.settle / n).toFixed(1)} + shot ${(stats.shot / n).toFixed(1)} ms`,
);
if (!isWorker) await repairBadFrames();

#!/usr/bin/env bun
// 按时间轴逐帧截图。状态是 t 的纯函数，所以可以分片并行。
//   bun scripts/render.mjs <project-dir> [--shards N] [--from F] [--to F] [--out DIR]
//                          [--format png|jpeg] [--quality 95] [--fast] [--repair]
import { spawn } from "node:child_process";
import {
  accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, unlinkSync,
} from "node:fs";
import { open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkLayout, closePage, openPage } from "./scene-page.mjs";

export function parseRenderArgs(argv, total) {
  const flags = new Map();
  let project;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!flag.startsWith("--")) {
      if (project !== undefined || !flag.trim() || flag.includes("\0")) throw new Error(`无效参数：${flag}`);
      project = flag;
      continue;
    }
    if (flags.has(flag)) throw new Error(`重复参数：${flag}`);
    if (["--worker", "--fast", "--repair"].includes(flag)) {
      flags.set(flag, true);
      continue;
    }
    if (!["--out", "--format", "--quality", "--shards", "--from", "--to"].includes(flag)) {
      throw new Error(`未知参数：${flag}`);
    }
    const value = argv[++i];
    if (!value?.trim() || value.startsWith("--") || value.includes("\0")) throw new Error(`${flag} 缺少参数值`);
    flags.set(flag, value);
  }
  function integer(name, fallback) {
    if (!flags.has(name)) return fallback;
    const value = flags.get(name);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${name} 必须是非负整数`);
    return Number(value);
  }
  const from = integer("--from", 0);
  const to = integer("--to", total);
  const shards = integer("--shards", 1);
  const quality = integer("--quality", 95);
  const format = flags.get("--format") ?? "png";
  const repair = flags.has("--repair");
  if (shards < 1) throw new Error("--shards 必须是正整数");
  if (!Number.isSafeInteger(total) || total < 0 || from > to || to > total || (!repair && from === to)) {
    throw new Error(`帧范围无效：--from ${from} --to ${to}（总帧数 ${total}）`);
  }
  if (!["png", "jpeg"].includes(format)) throw new Error("--format 仅支持 png 或 jpeg");
  if (quality > 100) throw new Error("--quality 必须是 0–100 的整数");
  const projectDir = path.resolve(project ?? ".");
  return {
    projectDir, outDir: path.resolve(flags.get("--out") ?? path.join(projectDir, "build", "frames")),
    from, to, total, shards, quality, format, ext: format === "jpeg" ? "jpg" : "png",
    fast: flags.has("--fast"), isWorker: flags.has("--worker"), repair,
  };
}

const framePath = ({ outDir, ext }, f) => path.join(outDir, `frame_${String(f).padStart(5, "0")}.${ext}`);

export function cleanFrameFiles({ outDir, from, to, total, isWorker, repair }) {
  if (repair) return;
  mkdirSync(outDir, { recursive: true });
  if (isWorker) return;
  const full = from === 0 && to === total;
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    const match = /^frame_(\d{5})\.(?:png|jpg)(\.tmp\..+)?$/.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    const f = Number(match[1]);
    if (full || (match[2] && from <= f && f < to)) unlinkSync(path.join(outDir, entry.name));
  }
}

async function writeFrame(file, buf) {
  const temp = `${file}.tmp.${process.pid}`;
  const handle = await open(temp, "wx");
  try {
    try {
      await handle.writeFile(buf);
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

export function createWriteQueue({ concurrency = 4, writer = writeFile } = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("concurrency 必须是正整数");
  const active = new Set();
  let firstError;
  let closed = false;
  return {
    get error() { return firstError; },
    async push(file, buf) {
      while (!firstError && !closed && active.size >= concurrency) await Promise.race(active);
      if (firstError) throw firstError;
      if (closed) throw new Error("写帧队列已关闭");
      const job = Promise.resolve()
        .then(() => writer(file, buf))
        .catch((err) => { firstError ??= err || new Error("写帧失败"); })
        .finally(() => active.delete(job));
      active.add(job);
    },
    async drain() {
      closed = true;
      await Promise.all(active);
      if (firstError) throw firstError;
    },
  };
}

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

export function readImageDimensions(data, ext) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.subarray(0, 8).equals(pngSignature)) {
    if ((ext && ext !== "png") || buf.length < 24 || buf.readUInt32BE(8) !== 13 || buf.toString("latin1", 12, 16) !== "IHDR") {
      throw new Error("PNG 格式或 IHDR 无效");
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width && height) return { width, height };
  } else if (buf[0] === 0xff && buf[1] === 0xd8 && (!ext || ext === "jpg" || ext === "jpeg")) {
    // 跳过 APP、量化表等变长段，不能在段内搜索 SOF 标记。
    let i = 2;
    while (i < buf.length && buf[i] === 0xff) {
      while (buf[i] === 0xff) i++;
      const marker = buf[i++];
      if (marker === 0xda || marker === 0xd9 || i + 2 > buf.length) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = buf.readUInt16BE(i);
      if (length < 2 || i + length > buf.length) break;
      if (marker >= 0xc0 && marker <= 0xc2) {
        if (length < 11 || length !== 8 + 3 * buf[i + 7]) break;
        const height = buf.readUInt16BE(i + 3);
        const width = buf.readUInt16BE(i + 5);
        if (width && height) return { width, height };
        break;
      }
      i += length;
    }
  }
  throw new Error(`无效的 ${ext ?? "PNG/JPEG"} 图像头`);
}

function checkDimensions(buf, { ext, expectedWidth, expectedHeight }) {
  const { width, height } = readImageDimensions(buf, ext);
  if (width !== expectedWidth || height !== expectedHeight) {
    throw new Error(`尺寸 ${width}×${height}，预期 ${expectedWidth}×${expectedHeight}`);
  }
}

// 正常截图只读文件头；JPEG 的 APP 段可能很长，必要时再读完整文件。
function verifyHeader(file, options, header) {
  const fd = openSync(file, "r");
  try {
    const n = readSync(fd, header, 0, header.length, 0);
    try {
      checkDimensions(header.subarray(0, n), options);
    } catch (err) {
      if (options.ext !== "jpg" || n < header.length) throw err;
      checkDimensions(readFileSync(fd), options);
    }
  } finally {
    closeSync(fd);
  }
}

function frameSize(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size) throw new Error("不是普通文件或文件为空");
  accessSync(file, constants.R_OK);
  return stat.size;
}

function scanFrames(options, checkHeader = false) {
  const { from, to } = options;
  const sizes = new Map();
  const errors = [];
  const header = Buffer.alloc(options.ext === "png" ? 24 : 1024);
  for (let f = from; f < to; f++) {
    const file = framePath(options, f);
    try {
      sizes.set(f, frameSize(file));
      if (checkHeader) verifyHeader(file, options, header);
    } catch (err) {
      errors.push(`${file}：${err.message}`);
    }
  }
  if (errors.length) throw new Error(`帧校验失败（${errors.length} 帧）：\n${errors.join("\n")}`);
  return sizes;
}

export function verifyFrames(options) {
  return scanFrames(options, true);
}

// PNG 帧间差异小；JPEG 编码噪声大，放宽。
const tolerances = (ext) => ext === "jpg"
  ? { neighbor: 0.02, bad: 0.06, repair: 0.03 }
  : { neighbor: 0.005, bad: 0.02, repair: 0.01 };

export function findBadFrames(options) {
  return detectAnomalies(options, scanFrames(options));
}

function detectAnomalies(options, sizes) {
  const { from, to, total = to, cueStarts = new Set(), extraFrames = [] } = options;
  const unstable = new Set(extraFrames);
  const tol = tolerances(options.ext);
  // 局部复检时可借用范围外已存在的相邻帧，但不要求它们存在。
  for (const f of [from - 1, to]) {
    if (f < 0 || f >= total) continue;
    try {
      sizes.set(f, frameSize(framePath(options, f)));
    } catch {
      // 仅范围外的邻居可缺省。
    }
  }
  const bad = [];
  for (let f = from; f < to; f++) {
    const p = sizes.get(f - 1);
    const s = sizes.get(f);
    const n = sizes.get(f + 1);
    // 字幕切换帧本来就可能更小，不按邻居大小误判。
    const comparable = !cueStarts.has(f) && !unstable.has(f - 1) && !unstable.has(f + 1)
      && p && n && Math.abs(p - n) <= p * tol.neighbor;
    if (unstable.has(f) || (comparable && Math.abs(s - p) > p * tol.bad)) {
      bad.push({ f, target: comparable ? (p + n) / 2 : null });
    }
  }
  return bad;
}

const settle = (page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const settleFast = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));

function makeShooter(page, { timeline, format, quality }) {
  const { stageW: width, stageH: height } = timeline.style.layout;
  const shotOptions = {
    clip: { x: 0, y: 0, width, height },
    captureBeyondViewport: false,
    optimizeForSpeed: true,
    ...(format === "jpeg" ? { type: "jpeg", quality } : { type: "png" }),
  };
  return async () => Buffer.from(await page.screenshot(shotOptions));
}

// 合成器偶尔会截到「3×3 平铺」半成品，连拍到连续两次大小相差 <0.5% 才采用。
const stableSize = (prev, cur) => Math.abs(cur.length - prev.length) <= prev.length * 0.005;
async function shootStable(shoot) {
  let prev = await shoot();
  for (let k = 0; k < 6; k++) {
    const buf = await shoot();
    if (stableSize(prev, buf)) return { buf, stable: true };
    prev = buf;
  }
  return { buf: prev, stable: false };
}

// captureFrame 可用于离线复检测试；正常渲染仅发现异常时才启动 Chrome。
export async function repairBadFrames(options, captureFrame) {
  const bad = findBadFrames(options);
  const unstable = new Set(options.extraFrames);
  const tol = tolerances(options.ext);
  const stillBad = [];
  let handle;
  let writing;
  try {
    if (bad.length && !captureFrame) {
      handle = await openPage(options.timeline, { onShutdown: () => writing });
      const { page } = handle;
      const shoot = makeShooter(page, options);
      captureFrame = async (f) => {
        await page.evaluate((t) => window.renderAt(t), f / options.timeline.meta.fps);
        await settle(page);
        return shoot();
      };
    }
    for (const { f, target: neighborTarget } of bad) {
      let repaired = false;
      let previous;
      for (let k = 0; k < 10; k++) {
        const buf = await captureFrame(f);
        try {
          checkDimensions(buf, options);
        } catch {
          previous = undefined;
          continue;
        }
        // 端点、字幕切换或相邻帧也不稳定时，只能用上一次有效重拍作基准。
        const target = neighborTarget ?? previous?.length;
        const stable = !unstable.has(f) || (previous && stableSize(previous, buf));
        previous = buf;
        if (!stable || Math.abs(buf.length - target) > target * tol.repair) continue;
        if (handle?.cleaned) throw new Error("修复已中止");
        writing = writeFrame(framePath(options, f), buf);
        await writing;
        repaired = true;
        break;
      }
      if (!repaired) stillBad.push(f);
    }
  } finally {
    if (handle) await closePage(handle);
  }
  if (stillBad.length) {
    console.error(`重拍后仍异常，保留原帧：${stillBad.join(", ")}`);
    throw new Error(`坏帧修复失败：${stillBad.join(", ")}`);
  }
  const sizes = verifyFrames(options);
  if (bad.length) {
    // 相邻帧重拍后，原来无法比较的帧可能显出异常。
    const remaining = detectAnomalies({ ...options, extraFrames: [] }, sizes);
    if (remaining.length) throw new Error(`复检仍有异常帧：${remaining.map((b) => b.f).join(", ")}`);
    console.log(`修复坏帧 ${bad.length} 帧：${bad.map((b) => b.f).join(", ")}`);
  }
}

async function renderRange(options) {
  const { timeline, fast, from, to, outDir, isWorker } = options;
  const queue = createWriteQueue({ writer: writeFrame });
  const handle = await openPage(timeline, { check: !isWorker, onShutdown: queue.drain });
  const { page } = handle;
  const started = Date.now();
  const stats = { render: 0, settle: 0, shot: 0 };
  const unstable = [];
  try {
    cleanFrameFiles(options);
    const shoot = makeShooter(page, options);
    for (let f = from; f < to; f++) {
      if (queue.error) throw queue.error;
      const t0 = performance.now();
      await page.evaluate((t) => window.renderAt(t), f / timeline.meta.fps);
      const t1 = performance.now();
      await (fast ? settleFast(page) : settle(page));
      const t2 = performance.now();
      const { buf, stable } = fast ? { buf: await shoot(), stable: true } : await shootStable(shoot);
      const t3 = performance.now();
      stats.render += t1 - t0;
      stats.settle += t2 - t1;
      stats.shot += t3 - t2;
      if (!stable) unstable.push(f);
      await queue.push(framePath(options, f), buf);
    }
  } finally {
    try {
      await queue.drain();
    } finally {
      await closePage(handle);
    }
  }
  const secs = (Date.now() - started) / 1000;
  const n = to - from;
  console.log(
    `帧 ${from}–${to}（${n} 帧）→ ${outDir}，${secs.toFixed(1)} s（${((secs * 1000) / n).toFixed(0)} ms/帧）` +
      `｜均摊 renderAt ${(stats.render / n).toFixed(1)} + settle ${(stats.settle / n).toFixed(1)} + shot ${(stats.shot / n).toFixed(1)} ms`,
  );
  return unstable;
}

async function renderShards(options) {
  const { projectDir, outDir, from, to, shards, format, quality, fast } = options;
  const per = Math.ceil((to - from) / shards);
  const jobs = [];
  const live = new Set();
  const unstable = [];
  let failure;
  let timer;

  function terminate(signal) {
    for (const child of live) {
      if (!child.pid || child.exitCode != null || child.signalCode != null) continue;
      try {
        child.kill(signal);
      } catch (err) {
        console.error(`终止分片进程 ${child.pid} 失败：`, err);
      }
    }
  }
  function abort(error, code = 1) {
    if (failure) return;
    failure = error;
    process.exitCode = code;
    terminate("SIGTERM");
    timer = setTimeout(() => terminate("SIGKILL"), 6500);
  }
  const interrupt = () => abort(new Error("收到 SIGINT，停止渲染"), 130);
  const terminateParent = () => abort(new Error("收到 SIGTERM，停止渲染"), 143);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminateParent);
  try {
    for (let a = from; a < to && !failure; a += per) {
      const b = Math.min(to, a + per);
      const i = jobs.length;
      const childArgs = [
        fileURLToPath(import.meta.url), projectDir, "--from", String(a), "--to", String(b),
        "--out", outDir, "--format", format, "--quality", String(quality), "--worker",
      ];
      if (fast) childArgs.push("--fast");
      try {
        const child = spawn(process.execPath, childArgs, { stdio: ["inherit", "inherit", "inherit", "ipc"] });
        live.add(child);
        child.on("message", (frames) => {
          for (const f of frames) unstable.push(f);
        });
        jobs.push(new Promise((resolve) => {
          // error 后仍等待 close，确保进程及其通信通道已退出。
          child.on("error", (err) => abort(new Error(`分片 ${i} 失败：${err.message}`)));
          child.once("close", (code, signal) => {
            live.delete(child);
            if (code !== 0) abort(new Error(`分片 ${i} 退出码 ${signal ?? code}`));
            resolve();
          });
        }));
      } catch (err) {
        abort(err);
      }
    }
    await Promise.allSettled(jobs);
    if (failure) throw failure;
    return { extraFrames: unstable, count: jobs.length };
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminateParent);
  }
}

async function main() {
  // 先检查全部参数，再读取时间轴校验总帧数。两轮校验通过后才允许改动输出目录。
  const argv = process.argv.slice(2);
  const { projectDir } = parseRenderArgs(argv, Number.MAX_SAFE_INTEGER);
  const timeline = JSON.parse(readFileSync(path.join(projectDir, "build", "timeline.json"), "utf8"));
  const { meta } = timeline;
  if (![meta.width, meta.height].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("时间轴的输出尺寸无效");
  }
  const options = {
    ...parseRenderArgs(argv, meta.frames), timeline,
    expectedWidth: meta.width, expectedHeight: meta.height,
    cueStarts: new Set(timeline.tracks.subtitle.map((s) => Math.round(s.from * meta.fps))),
  };
  const { repair, isWorker, shards, from, to, outDir } = options;
  if (repair) return repairBadFrames(options);
  if (shards > 1 && !isWorker) {
    await checkLayout(timeline);
    cleanFrameFiles(options);
    const { extraFrames, count } = await renderShards(options);
    await repairBadFrames({ ...options, extraFrames });
    console.log(`分片渲染完成：${count} 个 worker，帧 ${from}–${to} → ${outDir}`);
    return;
  }
  const extraFrames = await renderRange(options);
  if (isWorker) {
    if (extraFrames.length) {
      if (!process.send) throw new Error(`分片存在不稳定帧：${extraFrames.join(", ")}`);
      process.send(extraFrames);
    }
    return;
  }
  await repairBadFrames({ ...options, extraFrames });
}

if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    console.error(err.message);
    if (!process.exitCode) process.exitCode = 1;
  }
}

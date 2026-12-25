import puppeteer from "puppeteer-core";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const chrome = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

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

const tracked = new Set();
const closing = new WeakMap();
const signals = { SIGINT: 130, SIGTERM: 143 };
let shuttingDown = false;

export function safeCloseBrowser(browser, { timeoutMs = 5000 } = {}) {
  if (closing.has(browser)) return closing.get(browser);
  const done = (async () => {
    let timer;
    try {
      await Promise.race([
        browser.close(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`超时 ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
      return true;
    } catch (err) {
      console.error("关闭 Chrome 失败，尝试强制终止：", err);
      try {
        const child = browser.process?.();
        if (child && child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
      } catch (killError) {
        console.error("强制终止 Chrome 失败：", killError);
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  })();
  closing.set(browser, done);
  return done;
}

async function onSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await cleanupTrackedPages();
  } finally {
    process.exit(signals[signal]);
  }
}

function createProfile(prefix) {
  if (shuttingDown) throw new Error("正在终止渲染");
  const dir = mkdtempSync(path.join(profileRoot, prefix));
  const resource = {
    dir,
    browser: null,
    launching: null,
    controller: new AbortController(),
    cleaned: null,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }),
  };
  if (!tracked.size) {
    for (const signal of Object.keys(signals)) {
      if (!process.listenerCount(signal)) process.on(signal, onSignal);
    }
  }
  tracked.add(resource);
  return resource;
}

async function launch(resource) {
  resource.launching = puppeteer.launch({
    executablePath: chrome,
    headless: true,
    userDataDir: resource.dir,
    pipe: true,
    args: CHROME_ARGS,
    signal: resource.controller.signal,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  resource.browser = await resource.launching;
  if (resource.cleaned) throw new Error("Chrome 启动期间已请求关闭");
  return resource.browser;
}

export function closePage(handle) {
  if (handle.cleaned) return handle.cleaned;
  handle.cleaned = (async () => {
    try {
      // 信号可能在 launch 尚未返回时到达，同时处理取消与启动成功的竞态。
      if (!handle.browser && handle.launching) {
        handle.controller.abort();
        await Promise.allSettled([handle.launching]);
      }
      if (handle.browser) await safeCloseBrowser(handle.browser);
    } finally {
      try {
        handle.cleanup();
      } finally {
        tracked.delete(handle);
        if (!tracked.size) {
          for (const signal of Object.keys(signals)) process.off(signal, onSignal);
        }
      }
    }
  })();
  return handle.cleaned;
}

export async function cleanupTrackedPages() {
  const results = await Promise.allSettled(Array.from(tracked, async (handle) => {
    try {
      await handle.onShutdown?.();
    } finally {
      await closePage(handle);
    }
  }));
  for (const result of results) {
    if (result.status === "rejected") console.error("清理渲染资源失败：", result.reason);
  }
}

async function ensureProfileTemplate() {
  if (existsSync(profileTemplate)) return;
  mkdirSync(profileRoot, { recursive: true, mode: 0o700 });
  const resource = createProfile("warm-");
  try {
    const browser = await launch(resource);
    const page = await browser.newPage();
    await page.goto("about:blank");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (!(await safeCloseBrowser(browser)) || resource.cleaned) throw new Error("Chrome 预热未正常完成");
    // 只发布预热完成的目录；并发启动时复用先完成的模板。
    try {
      renameSync(resource.dir, profileTemplate);
    } catch (err) {
      if (!existsSync(profileTemplate)) throw err;
    }
  } finally {
    await closePage(resource);
  }
}

export async function openPage(timeline, { check = true, onShutdown } = {}) {
  await ensureProfileTemplate();
  const handle = createProfile("worker-");
  handle.onShutdown = onShutdown;
  try {
    cpSync(profileTemplate, handle.dir, { recursive: true, mode: constants.COPYFILE_FICLONE });
    const browser = await launch(handle);
    const page = await browser.newPage();
    await page.setViewport({
      width: timeline.style.layout.stageW,
      height: timeline.style.layout.stageH,
      deviceScaleFactor: timeline.meta.scale,
    });
    await page.evaluateOnNewDocument(`window.__TIMELINE = ${JSON.stringify(timeline)};`);
    await page.goto(new URL("../assets/template/index.html", import.meta.url).href);
    const errors = await page.evaluate(async (check) => {
      const { codeFs, subFs } = window.__TIMELINE.style.layout;
      await document.fonts.load(`${codeFs}px "JetBrains Mono"`);
      await document.fonts.load(`${subFs}px "PingFang SC"`);
      await document.fonts.ready;
      if (check) return window.checkLayout();
      window.renderAt(0);
      return [];
    }, check);
    if (errors.length) throw new Error(errors.join("\n"));
    handle.page = page;
    return handle;
  } catch (e) {
    await closePage(handle);
    throw e;
  }
}

export async function checkLayout(timeline) {
  const handle = await openPage(timeline);
  await closePage(handle);
}

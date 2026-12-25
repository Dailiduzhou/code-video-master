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

export async function openPage(timeline, { check = true } = {}) {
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
    return { browser, page, cleanup };
  } catch (e) {
    await browser?.close().catch(() => {});
    cleanup();
    throw e;
  }
}

export async function closePage({ browser, cleanup }) {
  await browser.close().catch(() => {});
  cleanup();
}

export async function checkLayout(timeline) {
  const handle = await openPage(timeline);
  await closePage(handle);
}

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanFrameFiles, createWriteQueue, findBadFrames, parseRenderArgs,
  readImageDimensions, repairBadFrames, verifyFrames,
} from "../scripts/render.mjs";

let options;
beforeEach(() => {
  options = {
    outDir: mkdtempSync(join(tmpdir(), "render-")), from: 0, to: 3, total: 3,
    ext: "png", expectedWidth: 640, expectedHeight: 360,
  };
});
afterEach(() => rmSync(options.outDir, { recursive: true, force: true }));
const file = (name) => join(options.outDir, name);
const names = () => readdirSync(options.outDir).sort();
const middle = "frame_00001.png";

test("全量只清理帧及其临时文件，包括旧格式和超出片长的帧", () => {
  const keep = ["notes.tmp.1", "frame_cover.png", "poster.jpg"];
  for (const name of [...keep, middle, "frame_00999.png", "frame_00000.jpg", middle + ".tmp.1", "frame_00002.jpg.tmp.2"]) {
    writeFileSync(file(name), "data");
  }
  mkdirSync(file("frame_00003.png"));
  writeFileSync(file("frame_00003.png/frame_00000.jpg"), "nested");
  cleanFrameFiles(options);
  expect(names()).toEqual([...keep, "frame_00003.png"].sort());
  expect(readFileSync(file("frame_00003.png/frame_00000.jpg"), "utf8")).toBe("nested");
});

test("局部只清理 [from,to) 内的临时帧，worker 和 repair 跳过清理", () => {
  const keep = ["frame_00000.png", "frame_00002.jpg", "frame_00002.jpg.tmp.1", middle];
  const all = [...keep, middle + ".tmp.1", middle + ".tmp.123.1"];
  for (const name of all) writeFileSync(file(name), "data");
  cleanFrameFiles({ ...options, repair: true });
  cleanFrameFiles({ ...options, isWorker: true });
  expect(names()).toEqual(all.sort());
  cleanFrameFiles({ ...options, from: 1, to: 2 });
  expect(names()).toEqual(keep.sort());
});

// 仅构造尺寸检查所需的文件头，填充字节模拟压缩后的大小。
function png(size = 1000, width = 640) {
  const buf = Buffer.alloc(size);
  buf.write("89504e470d0a1a0a0000000d49484452", "hex");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(360, 20);
  return buf;
}

function anomalousFrame() {
  writeFileSync(file("frame_00000.png"), png());
  writeFileSync(file(middle), png(700));
  writeFileSync(file("frame_00002.png"), png());
  expect(findBadFrames(options)).toEqual([{ f: 1, target: 1000 }]);
  return statSync(file(middle)).ino;
}

test("重拍耗尽保留原文件和字节，不遗留临时帧", async () => {
  const ino = anomalousFrame();
  let attempts = 0;
  await expect(repairBadFrames(options, async () => {
    attempts++;
    return png(950);
  })).rejects.toThrow("坏帧修复失败：1");
  expect(attempts).toBe(10);
  expect(statSync(file(middle)).ino).toBe(ino);
  expect(readFileSync(file(middle))).toEqual(png(700));
  expect(names()).toHaveLength(3);
});

test("同进程并发重拍同一帧使用独立临时文件，最终保留一张完整帧", async () => {
  anomalousFrame();
  const captures = [png(998), png(1002)];
  const results = await Promise.allSettled(captures.map((buf) => repairBadFrames(options, async () => buf)));
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const saved = readFileSync(file(middle));
  expect(captures.some((buf) => saved.equals(buf))).toBe(true);
  expect(names()).toHaveLength(3);
});

test("重拍跳过错误尺寸和超出容差的结果，再原子替换", async () => {
  const ino = anomalousFrame();
  const retries = [png(1000, 320), png(980), png(1005)];
  await repairBadFrames(options, async (f) => {
    expect(f).toBe(1);
    expect(readFileSync(file(middle))).toEqual(png(700));
    return retries.shift();
  });
  expect(retries).toHaveLength(0);
  expect(statSync(file(middle)).ino).not.toBe(ino);
  expect(readFileSync(file(middle))).toEqual(png(1005));
  expect(names()).toHaveLength(3);
  expect(findBadFrames(options)).toEqual([]);
  expect(verifyFrames(options).get(1)).toBe(1005);
});

for (const empty of [false, true]) {
  test(empty ? "空帧在扫描时失败" : "缺帧在扫描时失败", async () => {
    const range = { ...options, from: 1, to: 2 };
    if (empty) writeFileSync(file(middle), "");
    const error = empty ? /frame_00001.png.*为空/ : /frame_00001.png.*ENOENT/;
    expect(() => findBadFrames(range)).toThrow(error);
    expect(() => verifyFrames(range)).toThrow(error);
    await expect(repairBadFrames(range, async () => png())).rejects.toThrow(error);
  });
}

test("写队列保留首个错误，停止接收任务，等在途写入结束再拒绝", async () => {
  const unhandled = [];
  const listener = (err) => unhandled.push(err);
  process.on("unhandledRejection", listener);
  const first = new Error("first");
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queue = createWriteQueue({ concurrency: 2, writer: async (name) => {
    started.push(name);
    if (name === "fail") throw first;
    await gate;
    throw new Error("second");
  } });
  try {
    await queue.push("slow");
    await queue.push("fail");
    await Bun.sleep(5);
    expect(queue.error).toBe(first);
    await expect(queue.push("late")).rejects.toBe(first);
    let settled = false;
    const result = queue.drain().catch((err) => { settled = true; return err; });
    await Bun.sleep(5);
    expect(settled).toBe(false);
    release();
    expect(await result).toBe(first);
    expect(started).toEqual(["slow", "fail"]);
    await Bun.sleep(5);
    expect(unhandled).toEqual([]);
  } finally {
    release();
    process.off("unhandledRejection", listener);
  }
});

test("PNG IHDR、JPEG SOF0/SOF2、损坏的头和错误尺寸", () => {
  const dims = { width: 640, height: 360 };
  expect(readImageDimensions(png(), "png")).toEqual(dims);
  for (const marker of ["c0", "c2"]) {
    // APP 段内部的 ff c0 不是 SOF。
    const jpg = Buffer.from("ffd8ffe00004ffc0ff" + marker + "000b080168028001011100", "hex");
    expect(readImageDimensions(jpg, "jpg")).toEqual(dims);
    expect(() => readImageDimensions(jpg.subarray(0, -1))).toThrow();
  }
  for (const buf of [Buffer.alloc(0), png(24, 0), png().subarray(0, 23), Buffer.from("ffd8ffc00001", "hex")]) {
    expect(() => readImageDimensions(buf)).toThrow();
  }
  expect(() => readImageDimensions(png(), "jpg")).toThrow();
  writeFileSync(file(middle), png(1000, 320));
  expect(() => verifyFrames({ ...options, from: 1, to: 2 })).toThrow("320×360");
});

test("命令行拒绝无效整数、范围、未知、重复和缺值参数", () => {
  const parse = (...args) => parseRenderArgs([".", ...args], 10);
  for (const flag of ["--from", "--to", "--shards", "--quality"]) {
    for (const value of ["", "abc", "NaN", "Infinity", "-1", "2.5", "9007199254740992"]) {
      expect(() => parse(flag, value)).toThrow(flag);
    }
    expect(() => parse(flag)).toThrow("缺少参数值");
    expect(() => parse(flag, "--fast")).toThrow("缺少参数值");
    expect(() => parse(flag, "2", flag, "2")).toThrow("重复");
  }
  for (const args of [
    ["--from", "8", "--to", "7"], ["--from", "5", "--to", "5"], ["--to", "0"],
    ["--repair", "--from", "2", "--to", "2"],
    ["--from", "11"], ["--to", "11"], ["--shards", "0"], ["--quality", "101"],
    ["--format", "gif"], ["--unknown"], ["--out"], ["--fast", "--fast"],
  ]) expect(() => parse(...args)).toThrow();
  expect(parse("--from", "0", "--to", "10", "--quality", "0").quality).toBe(0);
  expect(parse("--quality", "100").quality).toBe(100);
});

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { highlightBlock, readBlock } from "../scripts/build-highlight.mjs";
import { buildTimeline, loadDurations, STYLE, toSrt } from "../scripts/build-timeline.mjs";
import { validateTimelineData } from "../scripts/validate-timeline.mjs";
import { checkTtsReport } from "../scripts/check-tts-report.mjs";

const lines = Array.from({ length: 50 }, (_, i) => "line " + (i + 1));
const block = { lines, segments: lines.map(() => []) };
const highlight = { blocks: { main: block, A: block, B: block, C: block } };
const segment = { id: "s", duration: 3, text: "检查 {code}", say: "检查代码" };
function build(overrides = {}, script = {}) {
  return buildTimeline({ highlight, script: { segments: [{ ...segment, ...overrides }], ...script } });
}
const errors = (tl) => validateTimelineData(tl).errors.join("\n");

test("段落必须非空、ID 唯一且时长至少一帧", () => {
  for (const duration of ["3", -1, 0, NaN, Infinity, 0.001, undefined]) {
    expect(() => build({ duration })).toThrow("duration");
  }
  expect(() => build({}, { segments: [] })).toThrow("非空数组");
  for (const id of [undefined, " ", 1]) expect(() => build({ id })).toThrow(".id");
  expect(() => build({}, { segments: [segment, segment] })).toThrow("重复");
});

test("规格和舞台比例在构建与独立校验中都受约束", () => {
  for (const spec of [{ fps: 0 }, { fps: NaN }, { fps: "60" }, { width: -1 }, { height: Infinity }, { width: 1920.1 }]) {
    expect(() => build({}, { spec })).toThrow(/fps|width|height/);
  }
  expect(() => build({}, { style: { layout: { stageH: 0 } } })).toThrow("stageH");
  const portrait = { width: 1080, height: 1920 };
  expect(() => build({}, { spec: portrait })).toThrow("宽高比");
  const tl = build();
  Object.assign(tl.meta, portrait);
  expect(errors(tl)).toContain("宽高比");
});

// 用真实 renderAt 采样。这里只需要记录节点的样式，无需字体、排版或浏览器。
function scene(tl) {
  function node() {
    return {
      style: { setProperty() {} }, children: [],
      appendChild(child) { this.children.push(child); },
      querySelectorAll() { return []; },
    };
  }
  const elements = {};
  const document = {
    documentElement: node(), head: node(), fonts: { addEventListener() {} },
    getElementById: (id) => elements[id] ??= node(), createElement: node,
  };
  const window = { __TIMELINE: tl };
  runInNewContext(readFileSync(join(import.meta.dir, "../assets/template/scene.js"), "utf8"), { document, window });
  return { elements, render: window.renderAt };
}

for (const duration of [0.1, 1 / 60]) {
  test(`短卡片 ${duration}s 在自己的窗口内显示，换卡不重叠`, () => {
    const segments = ["A", "B", "C"].map((id) => ({
      ...segment, id, duration: id === "B" ? duration : 2, card: { block: id },
    }));
    const tl = build({}, { segments });
    const keys = tl.tracks.card;
    expect(keys.map((k) => k.at)).toEqual(keys.map((k) => k.at).sort((a, b) => a - b));
    expect(errors(tl)).toBe("");
    const { elements, render } = scene(tl);
    const peaks = [0, 0, 0];
    const step = tl.meta.fps * 8;
    for (let i = 0; i < tl.meta.frames * 8; i++) {
      const t = i / step;
      render(t);
      const opacity = elements.card.children.map((n) => Number(n.style.opacity));
      const active = tl.tracks.subtitle.findIndex((s) => s.from <= t && t < s.to);
      peaks[active] = Math.max(peaks[active], opacity[active]);
      expect(opacity.filter((_, j) => j !== active)).toEqual([0, 0]);
    }
    expect(peaks).toEqual([1, 1, 1]);
  });
}

test("连续 morph 在打断点从实际位置继续，前后不跳回", () => {
  const tl = build({ focus: [{ from: 1 }, { at: 1, from: 21 }, { at: 1.2, from: 31 }] });
  const key = tl.tracks.highlight[2];
  expect(key.startFrom).toBeCloseTo(11);
  expect(key.startTo).toBeCloseTo(11);
  const { render, elements } = scene(tl);
  const { firstLineY, margin, lineH } = tl.style.layout;
  const positions = [1, 1.19999, 1.2, 1.20001, 1.4, 1.6].map((t) => {
    render(t);
    const band = elements.codeInner.children.find((n) => n.className === "hl");
    expect(parseFloat(band.style.height)).toBeCloseTo(lineH);
    return 1 + (parseFloat(band.style.top) + margin + lineH / 2 - firstLineY) / lineH;
  });
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  positions.forEach((p, i) => expect(p).toBeCloseTo([1, 11, 11, 11, 21, 31][i]));
});

test("聚焦行号与时间边界，独立校验也拒绝手改的倒序轨道", () => {
  for (const focus of [
    { from: 3, to: 2 }, { from: 1.5 }, { from: 1, to: 2.5 }, { from: 51 },
    { from: 1, at: -0.1 }, { from: 1, at: 3 }, [{ from: 1, at: 1 }, { from: 2, at: 0.2 }],
  ]) expect(() => build({ focus })).toThrow("focus");
  const tl = build({ focus: [{ from: 1 }, { at: 1, from: 21 }] });
  tl.tracks.highlight.reverse();
  tl.tracks.highlight.at(-1).from = 2;
  tl.tracks.highlight[1].to = 21.5;
  expect(errors(tl)).toContain("倒序");
  expect(validateTimelineData(tl).errors.filter((e) => e.includes("行号"))).toHaveLength(2);
});

test("终端补齐 reveal 后决定高亮时间，检查切组、收起和片尾", () => {
  const terminal = { lines: ["a", "b", "c", "d"], reveal: [0.1], highlight: 4 };
  const tl = build({ terminal });
  expect(tl.tracks.terminal.find((k) => k.highlight).at).toBe(1.6);
  expect(errors(tl)).toBe("");
  for (const highlight of [0, 1.5, 5]) {
    expect(() => build({ terminal: { ...terminal, highlight } })).toThrow("terminal.highlight");
  }
  expect(() => build({ duration: 1.2, terminal })).toThrow(/reveal.*可见窗口/);
  expect(() => build({ duration: 1.6, terminal })).toThrow(/highlightAt.*可见窗口/);
  expect(() => build({}, { segments: [{ ...segment, terminal, duration: 2.2 }, { ...segment, id: "next" }] }))
    .toThrow(/highlightAt.*可见窗口/);
  const keys = tl.tracks.terminal;
  keys[2].group = 9;
  keys[3].line = 4;
  Object.assign(keys.at(-1), { highlight: 5, at: tl.meta.duration });
  for (const msg of ["无效的 group", "line 必须", "highlight 必须", "可见窗口"]) expect(errors(tl)).toContain(msg);
});

test("默认文字颜色、卡片 morph 时长和线性滚动", () => {
  expect(STYLE.palette.id).toBe("#c8ccd4");
  const style = { timing: { fadeIn: 0.1, morph: 0.53 }, focus: { ease: "linear" } };
  const focus = [{ from: 1 }, { at: 1, from: 21 }, { at: 1.2, from: 31 }];
  const tl = build({ card: { block: "A", focus }, focus }, { style });
  expect(tl.tracks.highlight.find((k) => k.block === "A" && k.morph).morph).toBe(0.53);
  const [first, next] = tl.tracks.scroll;
  expect(first.ease).toBe("linear");
  expect(next.from).toBeCloseTo(first.to * 0.2 / first.dur);
  expect(errors(tl)).toBe("");
  expect(() => build({}, { style: { focus: { ease: "unknown" } } })).toThrow("ease");
  next.ease = "unknown";
  expect(errors(tl)).toContain("ease");
});

test("时长文件只在缺失时回退，按 ID 覆盖脚本", () => {
  const root = mkdtempSync(join(tmpdir(), "duration-"));
  const file = join(root, "durations.json");
  try {
    expect(loadDurations(file)).toEqual({});
    for (const raw of ["{", "null", "[]", '{"s":0}', '{"s":-1}', '{"s":"3"}', '{"s":1e999}']) {
      writeFileSync(file, raw);
      expect(() => loadDurations(file)).toThrow("durations.json");
    }
    writeFileSync(file, '{"s":2}');
    const tl = buildTimeline({ highlight, script: { segments: [segment] }, durations: loadDurations(file) });
    expect(tl.meta.duration).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TTS 报告必须逐段连续，字段完整有效", () => {
  const script = { segments: [segment, { ...segment, id: "b" }] };
  const a = { index: 1, start: 0, duration: 2, slot: 3, speed: 1, status: "synth" };
  const b = { ...a, index: 2, start: 3 };
  const check = (cues) => checkTtsReport({ cues }, script);
  for (const cues of [undefined, [], [a], [b, a], [a, a], [a, null], [a, { index: 2 }]]) {
    expect(() => check(cues)).toThrow("cues");
  }
  for (const bad of [{ speed: NaN }, { start: -1 }, { slot: 0 }, { status: "bad" }, { duration: "2" }]) {
    expect(() => check([a, { ...b, ...bad }])).toThrow("cues[1]");
  }
  expect(check([a, b])).toEqual({ total: 5, fixes: [], rows: [] });
  expect(check([{ ...a, index: 0 }, { ...b, index: 1, speed: 1.25, status: "fit" }]).fixes)
    .toEqual([{ id: "b", from: 3, to: 2.7 }]);
});

test("显示与朗读 SRT 分别校验条数、时间戳、文本", () => {
  const projectDir = mkdtempSync(join(tmpdir(), "srt-"));
  const tl = build();
  const check = () => validateTimelineData(tl, { projectDir });
  try {
    mkdirSync(join(projectDir, "build"));
    const files = [["subtitles.srt", "plain"], ["tts.srt", "say"]];
    for (const [file, field] of files) writeFileSync(join(projectDir, "build", file), toSrt(tl, field));
    expect(check()).toEqual({ errors: [], warnings: [] });
    for (const [file, field] of files) {
      const srt = toSrt(tl, field);
      const path = join(projectDir, "build", file);
      for (const bad of ["", srt.replace("03,000", "04,000"), toSrt(tl, field === "plain" ? "say" : "plain")]) {
        writeFileSync(path, bad);
        expect(check().errors.join("\n")).toContain(file);
      }
      writeFileSync(path, srt);
    }
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

for (const fixture of ["cpp-ring", "rust-counter", "go-defer"]) {
  test(fixture + " 离线高亮并构建时间轴，无错误或警告", async () => {
    const root = join(import.meta.dir, "fixtures", fixture);
    const script = Bun.YAML.parse(readFileSync(join(root, "script.yaml"), "utf8"));
    const blocks = {};
    for (const [name, decl] of Object.entries({ main: script.code, ...script.blocks })) {
      const { code, lang } = readBlock(root, decl, name);
      blocks[name] = await highlightBlock(code, lang, { semantic: false });
      expect(blocks[name].segments.flat().length).toBeGreaterThan(0);
    }
    const tl = buildTimeline({ script, highlight: { blocks } });
    expect(validateTimelineData(tl)).toEqual({ errors: [], warnings: [] });
  });
}

test("风格合并过滤危险键，修改一份时间轴不会污染其他工程", () => {
  const unsafe = JSON.parse('{"__proto__":{"injected":1},"constructor":{"prototype":{"injected":2}},"prototype":3}');
  const { style } = build({}, { style: { ...unsafe, layout: { ...unsafe, codeFs: 24 } } });
  for (const obj of [style, style.layout]) {
    for (const key of Object.keys(unsafe)) expect(Object.hasOwn(obj, key)).toBe(false);
    expect(obj.injected).toBeUndefined();
  }
  expect({}.injected).toBeUndefined();
  expect(style.layout.codeFs).toBe(24);
  style.layout.cardBox[0] = 10;
  style.timing.fadeIn = 10;
  expect(build().style.layout.cardBox[0]).toBe(283);
  expect(build().style.timing.fadeIn).toBe(0.4);
});

test("构建和独立校验都检查风格分区、尺寸、坐标、焦点和动画时长", () => {
  for (const section of ["palette", "layout", "focus", "timing"]) {
    for (const value of [null, false, 42, "bad", []]) {
      expect(() => build({}, { style: { [section]: value } })).toThrow(`style.${section}`);
      const tl = build();
      tl.style[section] = value;
      expect(errors(tl)).toContain(`style.${section}`);
    }
  }
  const check = (section, field, value) => {
    const label = `style.${section}.${field}`;
    expect(() => build({}, { style: { [section]: { [field]: value } } })).toThrow(label);
    const tl = build();
    tl.style[section][field] = value;
    expect(errors(tl)).toContain(label);
  };
  for (const field of ["codeFs", "lineH", "cardFs", "cardLineRatio", "subH", "subFs", "chipFs", "chipH"]) {
    check("layout", field, 0);
  }
  for (const field of [
    "margin", "radius", "boxPad", "subPadX", "subRadius", "chipPadX", "chipGap", "panelTop",
    "firstLineY", "codeX0", "gutterRight", "termTop", "termX0", "cardX0", "cardFirstY", "subY",
  ]) check("layout", field, -1);
  for (const field of ["panelBottom", "panelBottomOpen"]) check("layout", field, STYLE.layout.panelTop);
  for (const size of [0, -1, 1.5, Infinity, "4"]) check("layout", "tabSize", size);
  for (const box of [null, [0, 1, 2], [0, 0, 0, 2], [0, 2, 1, 1], [0, 0, 1, Infinity], [0, 0, "1", 2]]) {
    check("layout", "cardBox", box);
  }
  check("focus", "centerY", NaN);
  check("focus", "secPerPx", -1);
  for (const field of Object.keys(STYLE.timing)) check("timing", field, -1);
  expect(errors(build({}, { style: { timing: { fadeIn: 0 }, focus: { centerY: -5, secPerPx: 0 } } }))).toBe("");
});

test("旧版内联列号遇到非法 tabSize 返回校验错误", () => {
  const tl = build({ inline: "line 50" });
  delete tl.tracks.inline[0].text;
  for (const size of [-1, 0, Infinity]) {
    tl.style.layout.tabSize = size;
    expect(errors(tl)).toContain("tabSize");
  }
});

test("高亮块结构、段落文字和内联行号在使用前检查", () => {
  const make = (input) => buildTimeline({ script: { segments: [segment] }, highlight: input });
  for (const input of [undefined, null, false, {}, { blocks: null }, { blocks: [] }, { blocks: "bad" }]) {
    expect(() => make(input)).toThrow("highlight");
  }
  for (const bad of [null, {}, { ...block, lines: [1] }, { ...block, segments: {} }]) {
    expect(() => make({ blocks: { main: block, extra: bad } })).toThrow("blocks.extra");
  }
  for (const field of ["text", "say"]) {
    for (const value of [123, false, null]) expect(() => build({ [field]: value })).toThrow(field);
  }
  for (const inline of [[], 1, true, null]) expect(() => build({ inline })).toThrow("inline");
  for (const line of [0, 51, "1", 1.5, false, null]) {
    expect(() => build({ inline: { line, text: "line" } })).toThrow("inline.line");
  }
});

test("卡片和终端连续反转时从打断点继续，倒序采样结果相同", () => {
  const tl = build();
  const moves = [{ at: 0, dur: 1 }, { at: 0.5, dur: 1, out: true }, { at: 1, dur: 1 }];
  tl.tracks.cardBox = moves;
  tl.tracks.card = moves.map((k) => ({ ...k, block: "A" }));
  tl.tracks.terminal = moves.map((k) => k.out ? k : { ...k, open: true });
  const { render, elements } = scene(tl);
  const { margin, panelBottom, panelBottomOpen } = tl.style.layout;
  for (const [t, expected] of [[0.5, 0.5], [1, 0.25], [1.5, 0.625], [2, 1], [1, 0.25], [0.5, 0.5]]) {
    render(t);
    expect(Number(elements.card.style.opacity)).toBeCloseTo(expected);
    expect(Number(elements.card.children[0].style.opacity)).toBeCloseTo(expected);
    const bottom = parseFloat(elements.codePanel.style.height) + margin;
    expect((panelBottom - bottom) / (panelBottom - panelBottomOpen)).toBeCloseTo(expected);
  }
});

function cli(cwd, name, ...args) {
  return Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts", name + ".mjs"), ...args], { cwd });
}

test("TTS 参数顺序可换，项目目录可省略，区分用法错误和读文件失败", () => {
  const root = mkdtempSync(join(tmpdir(), "tts-"));
  const run = (...args) => cli(root, "check-tts-report", ...args);
  try {
    writeFileSync(join(root, "script.yaml"), "segments: [{ id: s }]");
    const cue = { index: 0, start: 0, slot: 2, duration: 1, speed: 1, status: "synth" };
    writeFileSync(join(root, "r.json"), JSON.stringify({ cues: [cue] }));
    for (const args of [["--report", "r.json"], ["--report", "r.json", "."], [".", "--report", "r.json"]]) {
      expect(run(...args).exitCode).toBe(0);
    }
    for (const args of [[], ["--report"], ["--report", "--report"], ["--report", "r.json", "--report", "r.json"]]) {
      const result = run(...args);
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain("用法");
    }
    const missing = run("--report", "missing.json");
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toStartWith("✗ ");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("各 CLI 在读取工程前拒绝未知选项和额外目录，只打印简洁错误", () => {
  for (const name of ["build-highlight", "build-timeline", "validate-timeline", "check-tts-report", "render"]) {
    for (const arg of ["--unknown", "extra-dir"]) {
      const result = cli(import.meta.dir, name, ".", arg);
      expect(result.exitCode).toBe(name === "check-tts-report" ? 2 : 1);
      const stderr = result.stderr.toString();
      expect(stderr).toStartWith("✗ ");
      expect(stderr).toContain(arg);
      expect(stderr).not.toContain("ENOENT");
      expect(stderr).not.toContain("    at ");
    }
  }
});

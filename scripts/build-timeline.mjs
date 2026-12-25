#!/usr/bin/env bun
// script.yaml (+ build/highlight.json + 可选 durations.json) → build/timeline.json + subtitles.srt + tts.srt
//   bun scripts/build-timeline.mjs <project-dir>
//
// 时间轴是渲染器和 TTS 的共同契约：渲染器逐帧采样轨道，TTS 用 tts.srt。
// 所有轨道时间都对齐到 1/fps 帧栅格。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs, runCli } from "./cli.mjs";

// ---- 风格与版式（逻辑像素 1280×720，渲染时按 scale 放大）-----------------
export const STYLE = {
  palette: {
    outer: "#1e222a", panel: "#0c1016",
    kw: "#5cb39b", "kw-type": "#6cb6ff", "kw-modifier": "#d3869b",
    "kw-import": "#5cb39b", "kw-coroutine": "#5cb39b", "kw-directive": "#5cb39b",
    "kw-exception": "#e06c75",
    type: "#d0a983", "type-builtin": "#56a2a0", module: "#d0a983", namespace: "#d0a983",
    fn: "#9dc088", macro: "#56a2a0",
    // 字段、常量、变量、参数各自一色，和 rust-analyzer 的语义分类对齐
    field: "#f0a45d", const: "#4fc1ff", label: "#f0a45d",
    id: "#c8ccd4", var: "#c8ccd4", param: "#a7b3c2",
    self: "#e06c75", lifetime: "#c792ea", attr: "#d3869b",
    // 字符串不能和函数同色（原来都是 #9dc088），否则链式调用和字面量分不开
    str: "#b4a7e8", num: "#56a2a0", com: "#7c8086", pun: "#9aa1ab", op: "#9aa1ab",
    gut: "#4a5058", band: "#142733", accent: "#33c1fc", box: "#4b96b4",
    term: "#d9dde3", chip: "#43dafa", text: "#ffffff",
  },
  layout: {
    stageW: 1280, stageH: 720, margin: 8, radius: 8,
    codeFs: 27.75, lineH: 42, firstLineY: 40, codeX0: 114, gutterRight: 85, tabSize: 4,
    panelTop: 8, panelBottom: 712, panelBottomOpen: 466,
    termTop: 474, termX0: 36,
    cardBox: [283, 13, 996, 655], cardX0: 382, cardFirstY: 36, cardFs: 28, cardLineRatio: 1.4,
    subY: 684, subH: 57, subFs: 28, subPadX: 18, subRadius: 8,
    chipFs: 26, chipH: 42, chipPadX: 10, chipGap: 5,
    boxPad: 5,
  },
  focus: { centerY: 360, ease: "easeInOutSine", secPerPx: 0.37 / 42 },
  // 动画时长（秒）
  timing: { fadeIn: 0.4, fadeOut: 0.3, morph: 0.4, termSlide: 0.8, termLine: 0.3, cardFade: 0.8, blur: 11, subIn: 0.2, subOut: 0.1 },
};

const FOCUS_BLOCK = "main";

function snap(t, fps) {
  return Math.round(t * fps) / fps;
}

const positive = (n) => Number.isFinite(n) && n > 0;
const nonNegative = (n) => Number.isFinite(n) && n >= 0;

function plainObject(value) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// 只修改本次构建的默认风格副本。数组整体替换，不逐项合并。
function deepMerge(base, override, label = "style") {
  if (!plainObject(override)) throw new Error(`${label} 必须是普通对象`);
  for (const [k, v] of Object.entries(override)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (Object.hasOwn(base, k) && plainObject(base[k])) deepMerge(base[k], v, `${label}.${k}`);
    else base[k] = v;
  }
  return base;
}

export function styleErrors(style) {
  const errors = [];
  for (const section of Object.keys(STYLE)) {
    if (!plainObject(style?.[section])) errors.push(`style.${section} 必须是普通对象`);
  }
  const { layout, focus, timing } = style ?? {};
  if (plainObject(layout)) {
    for (const name of [
      "stageW", "stageH", "codeFs", "lineH", "cardFs", "cardLineRatio", "subH", "subFs", "chipFs", "chipH",
    ]) {
      if (!positive(layout[name])) errors.push(`style.layout.${name} 必须是有限正数`);
    }
    for (const name of [
      "margin", "radius", "boxPad", "subPadX", "subRadius", "chipPadX", "chipGap", "panelTop",
      "firstLineY", "codeX0", "gutterRight", "termTop", "termX0", "cardX0", "cardFirstY", "subY",
    ]) {
      if (!nonNegative(layout[name])) errors.push(`style.layout.${name} 必须是有限非负数`);
    }
    if (!Number.isSafeInteger(layout.tabSize) || layout.tabSize < 1) errors.push("style.layout.tabSize 必须是正整数");
    for (const name of ["panelBottom", "panelBottomOpen"]) {
      if (!Number.isFinite(layout[name]) || layout[name] <= layout.panelTop) {
        errors.push(`style.layout.${name} 必须是大于 panelTop 的有限数`);
      }
    }
    const box = layout.cardBox;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite) || !(box[2] > box[0] && box[3] > box[1])) {
      errors.push("style.layout.cardBox 必须是四个有限数 [x1, y1, x2, y2]，且 x2 > x1、y2 > y1");
    }
  }
  if (plainObject(focus)) {
    if (!Number.isFinite(focus.centerY)) errors.push("style.focus.centerY 必须是有限数");
    if (!nonNegative(focus.secPerPx)) errors.push("style.focus.secPerPx 必须是有限非负数");
    if (typeof focus.ease !== "string" || !Object.hasOwn(EASING, focus.ease)) errors.push("style.focus.ease 不受支持");
  }
  if (plainObject(timing)) {
    for (const name of Object.keys(STYLE.timing)) {
      if (!nonNegative(timing[name])) errors.push(`style.timing.${name} 必须是有限非负数`);
    }
  }
  return errors;
}

export function blockErrors(blocks) {
  if (!plainObject(blocks)) return ["blocks 必须是对象"];
  const errors = [];
  if (!Object.hasOwn(blocks, "main")) errors.push("blocks.main.lines 缺少主面板代码行");
  for (const [name, block] of Object.entries(blocks)) {
    if (!Array.isArray(block?.lines) || !block.lines.every((line) => typeof line === "string")) {
      errors.push(`blocks.${name}.lines 必须是字符串数组`);
    }
    if (!Array.isArray(block?.segments)) errors.push(`blocks.${name}.segments 必须是数组`);
  }
  return errors;
}

export function focusScroll(from, to, style = STYLE, centerY = style.focus.centerY) {
  const { firstLineY, lineH } = style.layout;
  return firstLineY + ((from + to) / 2 - 1) * lineH - centerY;
}

function maxScroll(lineCount, { firstLineY, lineH }, panelBottom) {
  return Math.max(0, firstLineY - lineH / 2 + lineCount * lineH - panelBottom);
}

function boundedScroll(from, to, lineCount, style, panelBottom) {
  const { lineH, margin } = style.layout;
  const spanHalf = ((to - from + 1) * lineH) / 2;
  const centerY = Math.max(margin + spanHalf, Math.min(style.focus.centerY, panelBottom - spanHalf));
  const target = focusScroll(from, to, style, centerY);
  return Math.max(0, Math.min(target, maxScroll(lineCount, style.layout, panelBottom)));
}

function cardLayout(lines, { cardBox, cardX0, cardFirstY, cardFs, cardLineRatio, tabSize }) {
  let maxWidth = 0;
  for (const line of lines) {
    let cols = 0;
    for (const ch of line.trimEnd()) {
      if (ch === "\t") cols += tabSize - (cols % tabSize);
      else cols += ch.codePointAt(0) <= 0x7f ? 1 : 1 / 0.6;
    }
    maxWidth = Math.max(maxWidth, cols * 0.6);
  }
  const available = cardBox[2] - cardX0 - 16;
  const fs = maxWidth * cardFs > available ? Math.max(12, available / (maxWidth * 1.02)) : cardFs;
  const lineH = fs * cardLineRatio;
  return { fs, lineH, top0: cardFirstY - cardBox[1] - lineH / 2 };
}

function boundedCardScroll(from, to, { lines, cardLayout: { top0, lineH } }, cardBox) {
  const height = cardBox[3] - cardBox[1];
  const limit = top0 + lines.length * lineH - height;
  const center = top0 + ((from + to - 1) / 2) * lineH;
  return Math.max(0, Math.min(center - height / 2, limit));
}

// 与 assets/template/scene.js 保持一致，打断动画时按原曲线取值。
export const EASING = {
  easeInOutSine: (x) => (1 - Math.cos(Math.PI * x)) / 2,
  easeInOutCubic: (x) => x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2,
  easeOutCubic: (x) => 1 - (1 - x) ** 3,
  linear: (x) => x,
};

const progress = (elapsed, dur) => dur > 0 ? Math.max(0, Math.min(1, elapsed / dur)) : 1;

function addScroll(keys, at, to, focus, { block, instant, duration } = {}) {
  const prev = keys.findLast((k) => k.block === block && k.at <= at);
  if (!prev && to === 0) return;
  if (!instant && prev?.to === to) return;
  let from = instant ? to : 0;
  if (!instant && prev) {
    const u = EASING[prev.ease ?? "easeInOutSine"](progress(at - prev.at, prev.dur));
    from = prev.from + (prev.to - prev.from) * u;
  }
  const dur = duration ?? Math.min(0.65, Math.max(0.15, Math.abs(to - from) * focus.secPerPx));
  keys.push({ block, at, from, to, dur, ease: focus.ease });
}

function parseChips(text) {
  const chips = [];
  const plain = text.replace(/\{([^}]*)\}/g, (_, inner) => {
    chips.push(inner);
    return inner;
  });
  return { plain, chips };
}

export function srtTime(t) {
  const ms = Math.round(t * 1000);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

function focusSteps(focus, block, segId, start, end, fps) {
  if (focus == null) return [];
  const list = Array.isArray(focus) ? focus : [focus];
  const duration = snap(end - start, fps);
  let previous = 0;
  return list.map((step, i) => {
    const { at = 0, from, to = from } = step ?? {};
    const label = `段落 ${segId}: focus[${i}]`;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from > to || to > block.lines.length) {
      throw new Error(`${label} 行号无效，须满足 1 <= from <= to <= ${block.lines.length}`);
    }
    if (!Number.isFinite(at) || at < previous || at >= duration) {
      throw new Error(`${label}.at 必须在 [0, ${duration}) 秒内且按非递减顺序排列`);
    }
    previous = at;
    // 合法偏移靠近段尾时，舍入最多到本段最后一帧。
    return { at: Math.min(snap(start + at, fps), snap(end - 1 / fps, fps)), from, to };
  });
}

function addHighlight(keys, active, block, step, timing) {
  const prev = active.get(block);
  const key = { block, ...step };
  if (prev) {
    const u = EASING.easeInOutSine(progress(step.at - prev.at, prev.morph));
    const { startFrom = prev.from, startTo = prev.to } = prev;
    key.startFrom = startFrom + (prev.from - startFrom) * u;
    key.startTo = startTo + (prev.to - startTo) * u;
    key.morph = timing.morph;
  } else {
    key.fadeIn = timing.fadeIn;
  }
  keys.push(key);
  active.set(block, key);
}

function findInline(block, spec, segId) {
  if (typeof spec !== "string" && !plainObject(spec)) {
    throw new Error(`段落 ${segId}: inline 必须是字符串或普通对象`);
  }
  const { text, line, occurrence } = typeof spec === "string" ? { text: spec } : spec;
  const label = `段落 ${segId}: 内联文本 ${JSON.stringify(text)}`;
  if (typeof text !== "string" || !text.trim()) throw new Error(`${label} 不能为空`);
  if (line !== undefined && (!Number.isInteger(line) || line < 1 || line > block.lines.length)) {
    throw new Error(`${label} 的 inline.line 必须是 1 到 ${block.lines.length} 的整数`);
  }
  const hits = [];
  block.lines.forEach((raw, i) => {
    if (line !== undefined && line !== i + 1) return;
    for (let col = raw.indexOf(text); col >= 0; col = raw.indexOf(text, col + text.length)) {
      hits.push({ line: i + 1, col, len: text.length, text });
    }
  });
  if (!hits.length) throw new Error(`${label} ${line === undefined ? "不存在" : `不在第 ${line} 行`}`);
  if (hits[0].line !== hits.at(-1).line) throw new Error(`${label} 出现在多行，请指定 line`);
  if (hits.length > 1 && occurrence === undefined) throw new Error(`${label} 在第 ${hits[0].line} 行重复，请指定 occurrence`);
  const n = occurrence ?? 1;
  if (!Number.isInteger(n) || !hits[n - 1]) throw new Error(`${label} 没有第 ${n} 次匹配`);
  return hits[n - 1];
}

export function buildTimeline({ script, highlight, durations = {} }) {
  if (!Array.isArray(script?.segments) || !script.segments.length) throw new Error("script.segments 必须是非空数组");
  const { width = 1920, height = 1080, fps = 60 } = script.spec ?? {};
  const { style: overrides = {} } = script;
  const style = deepMerge(structuredClone(STYLE), overrides);
  const invalidStyle = styleErrors(style);
  if (invalidStyle.length) throw new Error(invalidStyle.join("，"));
  const { stageW, stageH } = style.layout;
  for (const [name, value] of Object.entries({ width, height, fps })) {
    if (!positive(value)) throw new Error(`${name} 必须是有限正数`);
  }
  if (!Number.isInteger(width) || !Number.isInteger(height)) throw new Error("width 和 height 必须是正整数");
  const scale = width / stageW;
  if (!positive(scale) || Math.abs(scale - height / stageH) > 1e-4) {
    throw new Error(`宽高比不匹配：输出 ${width}×${height}，舞台 ${stageW}×${stageH}`);
  }
  const invalidBlocks = blockErrors(plainObject(highlight) ? highlight.blocks : undefined);
  if (invalidBlocks.length) throw new Error(`highlight.${invalidBlocks.join("，")}`);
  const blocks = Object.fromEntries(
    Object.entries(highlight.blocks).map(([name, { lang, lines, segments }]) => [name, { lang, lines, segments }]),
  );
  const ids = new Set();
  const tracks = { scroll: [], cardScroll: [], highlight: [], inline: [], terminal: [], card: [], cardBox: [], subtitle: [] };
  const terminalGroups = [];
  const active = new Map(); // block -> 当前高亮关键帧
  let cardEntryKey = null;
  let cardRun = false; // 卡片框是否已经淡入（连续多张卡片算一次出现）
  let terminalOpen = null;
  let t = 0;
  for (const [index, seg] of script.segments.entries()) {
    if (typeof seg?.id !== "string" || !seg.id.trim()) {
      throw new Error(`segments[${index}].id 必须是非空字符串`);
    }
    if (ids.has(seg.id)) throw new Error(`段落 id 重复：${seg.id}`);
    ids.add(seg.id);
    for (const field of ["text", "say"]) {
      if (seg[field] !== undefined && typeof seg[field] !== "string") {
        throw new Error(`段落 ${seg.id}: ${field} 必须是字符串`);
      }
    }
    const next = script.segments[index + 1];
    const rawDur = Object.hasOwn(durations, seg.id) ? durations[seg.id] : seg.duration;
    if (!positive(rawDur)) throw new Error(`段落 ${seg.id}: duration 必须是有限正数`);
    const start = snap(t, fps);
    const end = snap(t + rawDur, fps);
    if (!Number.isFinite(end) || end <= start) throw new Error(`段落 ${seg.id}: duration 对齐后必须至少有 1 帧且结束时间有限`);
    const { plain, chips } = parseChips(seg.text ?? "");

    tracks.subtitle.push({
      id: seg.id,
      from: start,
      to: end,
      text: seg.text ?? "",
      plain,
      chips,
      say: seg.say ?? plain,
    });

    // ---- 聚焦 → 高亮关键帧 + 滚动 ----
    const blockName = FOCUS_BLOCK;
    const block = blocks[blockName];
    const hit = seg.inline === undefined ? null : findInline(block, seg.inline, seg.id);
    const steps = focusSteps(seg.focus, block, seg.id, start, end, fps);
    const panelBottom = seg.terminal ? style.layout.panelBottomOpen : style.layout.panelBottom;
    if (hit && !steps.length) {
      const target = boundedScroll(hit.line, hit.line, block.lines.length, style, panelBottom);
      addScroll(tracks.scroll, start, target, style.focus, { instant: start === 0 });
    }
    for (const step of steps) {
      addHighlight(tracks.highlight, active, blockName, step, style.timing);
      const target = boundedScroll(step.from, step.to, block.lines.length, style, panelBottom);
      addScroll(tracks.scroll, step.at, target, style.focus, { instant: step.at === 0 });
    }

    if (seg.card) {
      const cardBlock = seg.card.block;
      const block = blocks[cardBlock];
      if (!Object.hasOwn(blocks, cardBlock)) throw new Error(`段落 ${seg.id}: 卡片代码块 ${cardBlock} 不存在`);
      block.cardLayout ??= cardLayout(block.lines, style.layout);
      // 同一张卡片连续出现时不重复淡入；换卡片时旧内容先淡完、新内容再淡入
      if (!cardRun) {
        tracks.cardBox.push({ at: start, dur: style.timing.cardFade });
        cardRun = true;
      }
      const entering = cardEntryKey?.block !== cardBlock;
      if (entering) {
        cardEntryKey = { at: start, dur: style.timing.cardFade, block: cardBlock };
        tracks.card.push(cardEntryKey);
      }
      for (const step of focusSteps(seg.card.focus, block, seg.id, start, end, fps)) {
        addHighlight(tracks.highlight, active, cardBlock, step, style.timing);
        const target = boundedCardScroll(step.from, step.to, block, style.layout.cardBox);
        addScroll(tracks.cardScroll, step.at, target, style.focus, { block: cardBlock, instant: entering && step.at === start });
      }
    }

    // ---- 内联框 ----
    if (hit) {
      tracks.inline.push({
        block: blockName,
        at: start,
        until: end,
        ...hit,
        fadeIn: style.timing.fadeIn,
        fadeOut: style.timing.fadeOut,
      });
    }

    // ---- 终端 ----
    if (seg.terminal) {
      const term = seg.terminal;
      const label = `段落 ${seg.id}: terminal`;
      if (!Array.isArray(term.lines) || !term.lines.every((s) => typeof s === "string")) {
        throw new Error(`${label}.lines 必须是字符串数组`);
      }
      const group = terminalGroups.length;
      terminalGroups.push(term.lines);
      if (!terminalOpen) {
        terminalOpen = { at: start, dur: style.timing.termSlide, open: true };
        tracks.terminal.push(terminalOpen);
      }
      const closing = next && !next.terminal;
      const groupVisibleEnd = closing
        ? snap(Math.max(start, end - style.timing.termSlide, (terminalOpen.at + end) / 2), fps)
        : end;
      const eventTime = (name, offset) => {
        if (!Number.isFinite(offset) || offset < 0) throw new Error(`${label}.${name} 必须是有限非负数`);
        const at = snap(start + offset, fps);
        if (at >= groupVisibleEnd) {
          throw new Error(`${label}.${name} 在 ${at}s，超出可见窗口 [${start}, ${groupVisibleEnd})s`);
        }
        return at;
      };
      tracks.terminal.push({ at: start, group });
      const reveals = term.lines.map((_, i) => term.reveal?.[i] ?? (i + 1) * style.timing.termLine);
      reveals.forEach((offset, line) => {
        const at = eventTime(`reveal[${line}]`, offset);
        tracks.terminal.push({ at, line, group, dur: style.timing.termLine });
      });
      if (term.highlight !== undefined) {
        if (!Number.isInteger(term.highlight) || term.highlight < 1 || term.highlight > term.lines.length) {
          throw new Error(`${label}.highlight 必须是 1 到 ${term.lines.length} 的整数`);
        }
        const offset = term.highlightAt === undefined ? Math.max(0, ...reveals) + 0.4 : term.highlightAt;
        const at = eventTime("highlightAt", offset);
        tracks.terminal.push({ at, highlight: term.highlight, group, dur: style.timing.fadeIn });
      }
      if (closing) {
        const closeAt = groupVisibleEnd;
        terminalOpen.dur = Math.min(terminalOpen.dur, closeAt - terminalOpen.at);
        tracks.terminal.push({ at: closeAt, dur: end - closeAt, out: true });
        terminalOpen = null;

        const last = tracks.scroll.at(-1);
        const limit = maxScroll(blocks.main.lines.length, style.layout, style.layout.panelBottom);
        if (last && last.to > limit) {
          const at = Math.max(closeAt, last.at);
          addScroll(tracks.scroll, at, limit, style.focus, { duration: Math.max(1 / fps, end - at) });
        }
      }
    }

    // ---- 段落结束时收起没有后续的高亮；卡片同理换下 ----
    for (const name of active.keys()) {
      // 主面板的高亮跟着下一段的 focus 走；卡片的高亮只跟着同一张卡片走
      const continues = name === FOCUS_BLOCK
        ? (Array.isArray(next?.focus) ? next.focus.length > 0 : next?.focus != null)
        : next?.card?.block === name;
      if (!continues) {
        tracks.highlight.push({ block: name, at: end, fadeOut: style.timing.fadeOut });
        active.delete(name);
      }
    }
    // 换卡片：旧内容在段落结束前淡完，新内容从下一段起点淡入，框保持不透明（两张内容不会叠在一起）；
    // 后面没有卡片：整张卡片连框一起淡出。视频结束时保持到最后一帧。
    const nextCard = next?.card?.block ?? null;
    if (cardEntryKey && next && nextCard !== cardEntryKey.block) {
      // 先按整帧为淡出留出空间，再裁短淡入。仅一帧时直接显示。
      const span = end - cardEntryKey.at;
      const exitDur = Math.max(1 / fps, Math.min(style.timing.fadeOut, span / 2));
      const at = snap(Math.max(cardEntryKey.at, end - exitDur), fps);
      cardEntryKey.dur = Math.min(cardEntryKey.dur, at - cardEntryKey.at);
      tracks.card.push({ at, dur: Math.max(1 / fps, end - at), block: cardEntryKey.block, out: true });
      cardEntryKey = null;
      if (!nextCard && cardRun) {
        tracks.cardBox.push({ at: end, dur: style.timing.cardFade, out: true });
        cardRun = false;
      }
    }

    t = end;
  }

  tracks.terminal.sort((a, b) => a.at - b.at);
  const duration = snap(t, fps);
  return {
    meta: {
      width,
      height,
      fps,
      scale,
      frames: Math.round(duration * fps),
      duration,
    },
    style,
    terminal: { groups: terminalGroups },
    blocks,
    tracks,
    problems: [],
  };
}

// field=plain 是字幕显示文本；field=say 是送 TTS 的文本（可能和显示文本不同）
export function toSrt(timeline, field = "plain") {
  return (
    timeline.tracks.subtitle
      .map((s, i) => `${i + 1}\n${srtTime(s.from)} --> ${srtTime(s.to)}\n${s[field]}\n`)
      .join("\n") + "\n"
  );
}

export function loadDurations(durFile) {
  let durations;
  try {
    durations = JSON.parse(readFileSync(durFile, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw new Error(`无法读取或解析 ${durFile}：${err.message}`, { cause: err });
  }
  if (!durations || typeof durations !== "object" || Array.isArray(durations)) {
    throw new Error(`${durFile} 必须是以段落 id 为键的 JSON 对象`);
  }
  for (const [id, dur] of Object.entries(durations)) {
    if (!positive(dur)) throw new Error(`${durFile} 段落 ${id} 的 duration 必须是有限正数`);
  }
  return durations;
}

function main() {
  const { projectDir } = parseArgs(process.argv.slice(2));
  const script = Bun.YAML.parse(readFileSync(path.join(projectDir, "script.yaml"), "utf8"));
  const highlight = JSON.parse(readFileSync(path.join(projectDir, "build", "highlight.json"), "utf8"));

  const durations = loadDurations(path.join(projectDir, "durations.json"));
  if (Object.keys(durations).length) {
    console.log(`使用 TTS 回灌时长：${Object.keys(durations).length} 段`);
  }

  const timeline = buildTimeline({ script, highlight, durations });
  const buildDir = path.join(projectDir, "build");
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(path.join(buildDir, "timeline.json"), JSON.stringify(timeline, null, 1));
  writeFileSync(path.join(buildDir, "subtitles.srt"), toSrt(timeline, "plain"));
  writeFileSync(path.join(buildDir, "tts.srt"), toSrt(timeline, "say"));
  for (const p of timeline.problems) console.error(`⚠ ${p}`);
  console.log(
    `→ timeline.json（${timeline.meta.frames} 帧 @ ${timeline.meta.fps} fps，${timeline.meta.width}×${timeline.meta.height}）` +
      ` / subtitles.srt + tts.srt（各 ${timeline.tracks.subtitle.length} 条）`,
  );
}

if (import.meta.main) await runCli(main);

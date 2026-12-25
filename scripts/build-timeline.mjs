#!/usr/bin/env bun
// script.yaml (+ build/highlight.json + 可选 durations.json) → build/timeline.json + build/subtitles.srt
//   bun scripts/build-timeline.mjs <project-dir>
//
// 时间轴是渲染器和 TTS 的共同契约：渲染器逐帧采样轨道，TTS 用 subtitles.srt / subtitle 轨道。
// 所有轨道时间都对齐到 1/fps 帧栅格。
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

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
    var: "#c8ccd4", param: "#a7b3c2",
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

// script.yaml 的 style: 深度合并到默认风格上（数组整体替换，不逐项合并）
function deepMerge(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override ?? {})) {
    const b = base[k];
    const mergeable = (x) => x && typeof x === "object" && !Array.isArray(x);
    out[k] = mergeable(v) && mergeable(b) ? deepMerge(b, v) : v;
  }
  return out;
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

const sine = (x) => (1 - Math.cos(Math.PI * Math.max(0, Math.min(1, x)))) / 2;

function addScroll(keys, at, to, focus, { block, instant, duration } = {}) {
  const prev = keys.findLast((k) => k.block === block && k.at <= at);
  if (!prev && to === 0) return;
  if (!instant && prev?.to === to) return;
  let from = instant ? to : 0;
  if (!instant && prev) from = prev.from + (prev.to - prev.from) * sine((at - prev.at) / prev.dur);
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

function srtTime(t) {
  const ms = Math.round(t * 1000);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

function normalizeFocus(focus) {
  if (!focus) return [];
  const list = Array.isArray(focus) ? focus : [{ at: 0, ...focus }];
  return list.map((f) => ({ at: f.at ?? 0, from: f.from, to: f.to ?? f.from }));
}

function findInline(block, spec, segId) {
  const { text, line, occurrence } = typeof spec === "string" ? { text: spec } : spec;
  const label = `段落 ${segId}: 内联文本 ${JSON.stringify(text)}`;
  if (typeof text !== "string" || !text.trim()) throw new Error(`${label} 不能为空`);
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
  const spec = script.spec || {};
  const width = spec.width ?? 1920;
  const height = spec.height ?? 1080;
  const fps = spec.fps ?? 60;
  const blocks = Object.fromEntries(
    Object.entries(highlight.blocks).map(([name, { lang, lines, segments }]) => [name, { lang, lines, segments }]),
  );
  const style = deepMerge(STYLE, script.style);

  const tracks = { scroll: [], cardScroll: [], highlight: [], inline: [], terminal: [], card: [], cardBox: [], subtitle: [] };
  const terminalGroups = [];
  const active = new Map(); // block -> 当前是否还有高亮
  let cardShown = null; // 当前显示的卡片代码块
  let cardRun = false; // 卡片框是否已经淡入（连续多张卡片算一次出现）
  let terminalOpen = null;
  let t = 0;
  const problems = [];

  for (const [index, seg] of (script.segments || []).entries()) {
    const rawDur = durations[seg.id] ?? seg.duration;
    if (rawDur === undefined) {
      throw new Error(
        `段落 ${seg.id} 没有 duration：请由 agent 按旁白长度估一个写进 script.yaml，或用 TTS 的 durations.json 回灌`,
      );
    }
    const start = snap(t, fps);
    const end = snap(t + rawDur, fps);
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
    const hit = seg.inline == null ? null : findInline(block, seg.inline, seg.id);
    const steps = normalizeFocus(seg.focus);
    const panelBottom = seg.terminal ? style.layout.panelBottomOpen : style.layout.panelBottom;
    if (hit && !steps.length) {
      const target = boundedScroll(hit.line, hit.line, block.lines.length, style, panelBottom);
      addScroll(tracks.scroll, start, target, style.focus, { instant: start === 0 });
    }
    for (const step of steps) {
      const at = snap(start + step.at, fps);
      if (step.to > block.lines.length) {
        problems.push(`段落 ${seg.id}: 聚焦到第 ${step.to} 行，但 ${blockName} 只有 ${block.lines.length} 行`);
      }
      tracks.highlight.push({
        block: blockName,
        at,
        from: step.from,
        to: step.to,
        [active.get(blockName) ? "morph" : "fadeIn"]: style.timing[active.get(blockName) ? "morph" : "fadeIn"],
      });
      active.set(blockName, true);

      const target = boundedScroll(step.from, step.to, block.lines.length, style, panelBottom);
      addScroll(tracks.scroll, at, target, style.focus, { instant: at === 0 });
    }

    if (seg.card) {
      const cardBlock = seg.card.block;
      const block = blocks[cardBlock];
      if (!block) throw new Error(`段落 ${seg.id}: 卡片代码块 ${cardBlock} 不存在`);
      block.cardLayout ??= cardLayout(block.lines, style.layout);
      // 同一张卡片连续出现时不重复淡入；换卡片时旧内容先淡完、新内容再淡入
      if (!cardRun) {
        tracks.cardBox.push({ at: start, dur: style.timing.cardFade });
        cardRun = true;
      }
      const entering = cardShown !== cardBlock;
      if (entering) {
        tracks.card.push({ at: start, dur: style.timing.cardFade, block: cardBlock });
        cardShown = cardBlock;
      }
      for (const step of normalizeFocus(seg.card.focus)) {
        const at = snap(start + step.at, fps);
        tracks.highlight.push({
          block: cardBlock,
          at,
          from: step.from,
          to: step.to,
          [active.get(cardBlock) ? "morph" : "fadeIn"]: style.timing.fadeIn,
        });
        active.set(cardBlock, true);

        const target = boundedCardScroll(step.from, step.to, block, style.layout.cardBox);
        addScroll(tracks.cardScroll, at, target, style.focus, { block: cardBlock, instant: entering && at === start });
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
      const group = terminalGroups.length;
      terminalGroups.push(term.lines || []);
      if (!terminalOpen) {
        terminalOpen = { at: start, dur: style.timing.termSlide, open: true };
        tracks.terminal.push(terminalOpen);
      }
      tracks.terminal.push({ at: start, group });
      (term.lines || []).forEach((_, i) => {
        const rel = term.reveal?.[i] ?? (i + 1) * style.timing.termLine;
        tracks.terminal.push({ at: snap(start + rel, fps), line: i, group, dur: style.timing.termLine });
      });
      if (term.highlight !== undefined) {
        const lastReveal = term.reveal?.at(-1) ?? (term.lines?.length ?? 1) * style.timing.termLine;
        const rel = term.highlightAt ?? lastReveal + 0.4;
        tracks.terminal.push({ at: snap(start + rel, fps), highlight: term.highlight, group, dur: style.timing.fadeIn });
      }
    }

    // ---- 段落结束时收起没有后续的高亮；卡片同理换下 ----
    const next = script.segments[index + 1];
    if (terminalOpen && next && !next.terminal) {
      const closeAt = snap(Math.max(end - style.timing.termSlide, (terminalOpen.at + end) / 2), fps);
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
    for (const [name] of active) {
      // 主面板的高亮跟着下一段的 focus 走；卡片的高亮只跟着同一张卡片走
      const continues = next && (name === FOCUS_BLOCK ? normalizeFocus(next.focus).length > 0 : next.card?.block === name);
      if (!continues && active.get(name)) {
        tracks.highlight.push({ block: name, at: end, fadeOut: style.timing.fadeOut });
        active.set(name, false);
      }
    }
    // 换卡片：旧内容在段落结束前淡完，新内容从下一段起点淡入，框保持不透明（两张内容不会叠在一起）；
    // 后面没有卡片：整张卡片连框一起淡出。视频结束时保持到最后一帧。
    const nextCard = next?.card?.block ?? null;
    if (cardShown && next && nextCard !== cardShown) {
      tracks.card.push({ at: snap(end - style.timing.fadeOut, fps), dur: style.timing.fadeOut, block: cardShown, out: true });
      cardShown = null;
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
      scale: width / style.layout.stageW,
      frames: Math.round(duration * fps),
      duration,
    },
    style,
    terminal: { groups: terminalGroups },
    blocks,
    tracks,
    problems,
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

async function main() {
  const projectDir = path.resolve(process.argv[2] || ".");
  const script = Bun.YAML.parse(readFileSync(path.join(projectDir, "script.yaml"), "utf8"));
  const highlight = JSON.parse(readFileSync(path.join(projectDir, "build", "highlight.json"), "utf8"));

  let durations = {};
  const durFile = path.join(projectDir, "durations.json");
  try {
    durations = JSON.parse(readFileSync(durFile, "utf8"));
    console.log(`使用 TTS 回灌时长：${Object.keys(durations).length} 段`);
  } catch {
    // 没有 durations.json 就用 script.yaml 里的 duration
  }

  const timeline = buildTimeline({ script, highlight, durations });
  const buildDir = path.join(projectDir, "build");
  writeFileSync(path.join(buildDir, "timeline.json"), JSON.stringify(timeline, null, 1));
  writeFileSync(path.join(buildDir, "subtitles.srt"), toSrt(timeline, "plain"));
  writeFileSync(path.join(buildDir, "tts.srt"), toSrt(timeline, "say"));
  for (const p of timeline.problems) console.error(`⚠ ${p}`);
  console.log(
    `→ timeline.json（${timeline.meta.frames} 帧 @ ${timeline.meta.fps} fps，${timeline.meta.width}×${timeline.meta.height}）` +
      ` / subtitles.srt + tts.srt（各 ${timeline.tracks.subtitle.length} 条）`,
  );
}

if (import.meta.main) await main();

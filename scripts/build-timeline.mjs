#!/usr/bin/env bun
// script.yaml (+ build/highlight.json + 可选 durations.json) → build/timeline.json + build/subtitles.srt
//   bun scripts/build-timeline.mjs <project-dir>
//
// 时间轴是渲染器和 TTS 的共同契约：渲染器逐帧采样轨道，TTS 用 subtitles.srt / subtitle 轨道。
// 所有轨道时间都对齐到 1/fps 帧栅格。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
    cardBox: [283, 13, 996, 655], cardX0: 382, cardFirstY: 36, cardFs: 28,
    subY: 684, subH: 57, subFs: 28, subPadX: 18, subRadius: 8,
    chipFs: 26, chipH: 42, chipPadX: 10, chipGap: 5,
    boxPad: 5,
  },
  // 聚焦滚动：聚焦中心落在中间 50% 带外才滚，滚到最近的带边
  focus: { centerY: 360, bandHalf: 180, ease: "easeInOutSine", secPerPx: 0.37 / 42 },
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

// 聚焦区间（1 起始行号）→ 让它的中心落在中间 50% 带内所需的滚动量（逻辑像素）
export function focusScroll(from, to, style = STYLE) {
  const { firstLineY, lineH } = style.layout;
  const { centerY, bandHalf } = style.focus;
  const center = firstLineY + ((from - 1) + (to - 1)) / 2 * lineH;
  if (center > centerY + bandHalf) return center - (centerY + bandHalf);
  if (center < centerY - bandHalf) return Math.max(0, center - (centerY - bandHalf));
  return 0;
}

const sine = (x) => (1 - Math.cos(Math.PI * Math.max(0, Math.min(1, x)))) / 2;

// 滚动轨道在 t 时刻的值（生成新关键帧时用，避免上一段还没走完就起跳）
function evalScroll(keys, t) {
  let y = 0;
  for (const k of keys) {
    if (t < k.at) break;
    y = k.from + (k.to - k.from) * sine((t - k.at) / k.dur);
  }
  return y;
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

function findInline(block, spec, segId, style = STYLE) {
  const text = typeof spec === "string" ? spec : spec.text;
  const wanted = typeof spec === "string" ? null : spec.line;
  const tab = " ".repeat(style.layout.tabSize);
  const hits = [];
  block.lines.forEach((raw, i) => {
    const col = raw.replace(/\t/g, tab).indexOf(text);
    if (col >= 0) hits.push({ line: i + 1, col, len: text.length });
  });
  if (!hits.length) throw new Error(`段落 ${segId}: 找不到内联文本 ${JSON.stringify(text)}`);
  if (hits.length > 1 && wanted === null) {
    throw new Error(`段落 ${segId}: 内联文本出现在第 ${hits.map((h) => h.line).join("/")} 行，请用 { text, line } 指定`);
  }
  return wanted === null ? hits[0] : hits.find((h) => h.line === wanted) ?? hits[0];
}

export function buildTimeline({ script, highlight, durations = {} }) {
  const spec = script.spec || {};
  const width = spec.width ?? 1920;
  const height = spec.height ?? 1080;
  const fps = spec.fps ?? 60;
  const blocks = highlight.blocks;
  const style = deepMerge(STYLE, script.style);

  const tracks = { scroll: [], highlight: [], inline: [], terminal: [], card: [], cardBox: [], subtitle: [] };
  const terminalLines = [];
  const active = new Map(); // block -> 当前是否还有高亮
  let cardShown = null; // 当前显示的卡片代码块
  let cardRun = false; // 卡片框是否已经淡入（连续多张卡片算一次出现）
  let scroll = 0;
  let t = 0;
  const problems = [];

  for (const seg of script.segments || []) {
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
    const blockName = seg.card?.block ? FOCUS_BLOCK : FOCUS_BLOCK;
    const steps = normalizeFocus(seg.focus);
    for (const step of steps) {
      const at = snap(start + step.at, fps);
      const block = blocks[blockName];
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

      const target = focusScroll(step.from, step.to, style);
      const from = evalScroll(tracks.scroll, at);
      const dist = Math.abs(target - from);
      if (dist >= 0.5) {
        tracks.scroll.push({
          at,
          from,
          to: target,
          dur: dist * style.focus.secPerPx,
          ease: style.focus.ease,
        });
      }
      scroll = target;
    }

    // 卡片场景：卡片自己的高亮不参与滚动
    if (seg.card) {
      const cardBlock = seg.card.block;
      if (!blocks[cardBlock]) throw new Error(`段落 ${seg.id}: 卡片代码块 ${cardBlock} 不存在`);
      // 同一张卡片连续出现时不重复淡入；换卡片时旧内容先淡完、新内容再淡入
      if (!cardRun) {
        tracks.cardBox.push({ at: start, dur: style.timing.cardFade });
        cardRun = true;
      }
      if (cardShown !== cardBlock) {
        tracks.card.push({ at: start, dur: style.timing.cardFade, block: cardBlock });
        cardShown = cardBlock;
      }
      for (const step of normalizeFocus(seg.card.focus)) {
        tracks.highlight.push({
          block: cardBlock,
          at: snap(start + step.at, fps),
          from: step.from,
          to: step.to,
          [active.get(cardBlock) ? "morph" : "fadeIn"]: style.timing.fadeIn,
        });
        active.set(cardBlock, true);
      }
    }

    // ---- 内联框 ----
    if (seg.inline) {
      const hit = findInline(blocks[blockName], seg.inline, seg.id, style);
      tracks.inline.push({
        block: blockName,
        at: start,
        until: end,
        line: hit.line,
        col: hit.col,
        len: hit.len,
        fadeIn: style.timing.fadeIn,
        fadeOut: style.timing.fadeOut,
      });
    }

    // ---- 终端 ----
    if (seg.terminal) {
      const term = seg.terminal;
      if (!tracks.terminal.length) tracks.terminal.push({ at: start, dur: style.timing.termSlide });
      terminalLines.push(...(term.lines || []));
      (term.lines || []).forEach((_, i) => {
        const rel = term.reveal?.[i] ?? (i + 1) * style.timing.termLine;
        tracks.terminal.push({ at: snap(start + rel, fps), line: i, dur: style.timing.termLine });
      });
      if (term.highlight !== undefined) {
        const lastReveal = term.reveal?.at(-1) ?? (term.lines?.length ?? 1) * style.timing.termLine;
        const rel = term.highlightAt ?? lastReveal + 0.4;
        tracks.terminal.push({ at: snap(start + rel, fps), highlight: term.highlight, dur: style.timing.fadeIn });
      }
    }

    // ---- 段落结束时收起没有后续的高亮；卡片同理换下 ----
    const next = script.segments[script.segments.indexOf(seg) + 1];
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
    terminal: { lines: terminalLines },
    blocks: Object.fromEntries(
      Object.entries(blocks).map(([name, b]) => [name, { lang: b.lang, lines: b.lines, segments: b.segments }]),
    ),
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

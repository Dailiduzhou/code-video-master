#!/usr/bin/env bun
// 时间轴自检：帧对齐、行号越界、字幕重叠、滚动越界、内联框越界、SRT 条数。
//   bun scripts/validate-timeline.mjs <project-dir>
// 有 error 时退出码为 1。
import { readFileSync } from "node:fs";
import path from "node:path";
import { checkLayout } from "./scene-page.mjs";

const projectDir = path.resolve(process.argv[2] || ".");
const timeline = JSON.parse(readFileSync(path.join(projectDir, "build", "timeline.json"), "utf8"));
const { meta, blocks, tracks } = timeline;
const errors = [];
const warnings = [];

const isFrameAligned = (t) => Math.abs(t * meta.fps - Math.round(t * meta.fps)) < 1e-6;
const checkTime = (label, t) => {
  if (typeof t !== "number" || Number.isNaN(t)) errors.push(`${label}: 时间不是数字`);
  else if (!isFrameAligned(t)) errors.push(`${label}: ${t}s 没有对齐到 1/${meta.fps} 帧栅格`);
};

if (meta.frames !== Math.round(meta.duration * meta.fps)) {
  errors.push(`meta.frames=${meta.frames} 与 duration×fps=${meta.duration * meta.fps} 不一致`);
}

// 轨道时间
for (const [name, list] of Object.entries(tracks)) {
  list.forEach((k, i) => {
    const fields = name === "subtitle" ? ["from", "to"] : ["at", "until"];
    for (const field of fields) {
      if (k[field] !== undefined) checkTime(`${name}[${i}].${field}`, k[field]);
    }
  });
}

// 行号越界
for (const [i, k] of tracks.highlight.entries()) {
  const block = blocks[k.block];
  if (!block) {
    errors.push(`highlight[${i}]: 代码块 ${k.block} 不存在`);
    continue;
  }
  if (k.from !== undefined && (k.from < 1 || k.to > block.lines.length)) {
    errors.push(`highlight[${i}]: 第 ${k.from}–${k.to} 行超出 ${k.block} 的 ${block.lines.length} 行`);
  }
}

// 滚动越界
for (const name of ["scroll", "cardScroll"]) {
  (tracks[name] || []).forEach((k, i) => {
    if (k.from < 0 || k.to < 0) errors.push(`${name}[${i}]: 滚动量出现负值`);
    if (k.to > 100000) warnings.push(`${name}[${i}]: 滚动量 ${k.to} 过大，检查聚焦规则`);
  });
}

// 内联框越界
tracks.inline.forEach((k, i) => {
  const raw = blocks[k.block]?.lines[k.line - 1];
  if (k.block !== "main" || !Number.isInteger(k.line) || raw === undefined) {
    errors.push(`inline[${i}]: 主面板第 ${k.line} 行不存在`);
    return;
  }
  const line = k.text === undefined ? raw.replace(/\t/g, " ".repeat(timeline.style.layout.tabSize)) : raw;
  if (!Number.isInteger(k.col) || !Number.isInteger(k.len) || k.col < 0 || k.len <= 0 || k.col + k.len > line.length) {
    errors.push(`inline[${i}]: 第 ${k.line} 行选区 ${k.col}+${k.len} 无效`);
  } else if (k.text !== undefined && line.slice(k.col, k.col + k.len) !== k.text) {
    errors.push(`inline[${i}]: 第 ${k.line} 行框选内容与 ${JSON.stringify(k.text)} 不一致`);
  }
});

// 字幕：有序、不重叠、不为空
tracks.subtitle.forEach((s, i) => {
  if (s.to <= s.from) errors.push(`subtitle[${i}] (${s.id}): 结束时间不晚于开始时间`);
  if (i > 0 && s.from < tracks.subtitle[i - 1].to) {
    errors.push(`subtitle[${i}] (${s.id}): 与上一条重叠（${tracks.subtitle[i - 1].to} → ${s.from}）`);
  }
  if (!s.plain.trim()) warnings.push(`subtitle[${i}] (${s.id}): 文本为空`);
  if (s.say !== s.plain && !s.say.trim()) errors.push(`subtitle[${i}] (${s.id}): say 为空`);
});

// SRT 条数
const srt = readFileSync(path.join(projectDir, "build", "subtitles.srt"), "utf8");
const cues = srt.split(/\n\s*\n/).filter((c) => c.trim()).length;
if (cues !== tracks.subtitle.length) errors.push(`SRT 有 ${cues} 条，字幕轨道有 ${tracks.subtitle.length} 条`);

// 终端与卡片的引用
tracks.terminal.forEach((k, i) => {
  if (k.highlight !== undefined && k.highlight < 1) errors.push(`terminal[${i}]: highlight 行号从 1 起`);
});
tracks.card.forEach((k, i) => {
  if (!blocks[k.block]) errors.push(`card[${i}]: 代码块 ${k.block} 不存在`);
});

if (!errors.length) {
  try {
    await checkLayout(timeline);
  } catch (err) {
    errors.push(`排版检查失败：${err.message}`);
  }
}

for (const w of warnings) console.warn(`⚠ ${w}`);
for (const e of errors) console.error(`✗ ${e}`);
if (errors.length) {
  console.error(`\n${errors.length} 个错误`);
  process.exit(1);
}
console.log(
  `✓ 时间轴通过：${meta.frames} 帧 @ ${meta.fps} fps，${meta.width}×${meta.height}，` +
    `字幕 ${tracks.subtitle.length} 条，高亮 ${tracks.highlight.length} 帧，滚动 ${tracks.scroll.length} 次` +
    (warnings.length ? `，${warnings.length} 个警告` : ""),
);

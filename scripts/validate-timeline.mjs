#!/usr/bin/env bun
// bun scripts/validate-timeline.mjs <project-dir>
import { readFileSync } from "node:fs";
import path from "node:path";
import { blockErrors, EASING, srtTime, styleErrors } from "./build-timeline.mjs";
import { parseArgs, runCli } from "./cli.mjs";

function checkSrt(projectDir, file, field, subtitles, errors) {
  let data;
  try {
    data = readFileSync(path.join(projectDir, "build", file), "utf8");
  } catch (err) {
    errors.push(`${file}: 读取失败，${err.message}`);
    return;
  }
  const srt = data.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  const cues = srt ? srt.split(/\n{2,}/) : [];
  if (cues.length !== subtitles.length) {
    errors.push(`${file} 有 ${cues.length} 条，字幕轨道有 ${subtitles.length} 条`);
  }
  for (const [i, cue] of cues.entries()) {
    const s = subtitles[i];
    if (!s) break;
    const [index, time, ...text] = cue.split("\n");
    const label = `${file} 第 ${i + 1} 条 (${s.id})`;
    if (index !== String(i + 1)) errors.push(`${label}: 序号错误`);
    const expected = `${srtTime(s.from)} --> ${srtTime(s.to)}`;
    if (time !== expected) errors.push(`${label}: 时间戳应为 ${expected}`);
    if (text.join("\n") !== s[field]) errors.push(`${label}: 文本与 ${field} 不一致`);
  }
}

function checkTerminal(keys, groups, duration, errors) {
  if (!Array.isArray(groups)) {
    errors.push("terminal.groups 必须是数组");
    return;
  }
  for (const [i, lines] of groups.entries()) {
    if (!Array.isArray(lines) || !lines.every((s) => typeof s === "string")) {
      errors.push(`terminal.groups[${i}] 必须是字符串数组`);
    }
  }

  let open = false;
  let active = null;
  let lastEvent = -Infinity;
  for (const [i, k] of keys.entries()) {
    const label = `terminal[${i}]`;
    const reveal = k.line !== undefined;
    const highlight = k.highlight !== undefined;
    const control = k.open || k.out;
    if ([k.open, k.out, reveal, highlight].filter(Boolean).length > 1) {
      errors.push(`${label}: 终端事件类型冲突`);
      continue;
    }
    if (k.group !== undefined || !control) {
      if (!Number.isInteger(k.group) || k.group < 0 || k.group >= groups.length) {
        errors.push(`${label}: 无效的 group ${k.group}`);
        continue;
      }
    }
    if (!reveal && !highlight) {
      // 关闭或切换内容时，上一组的事件必须严格早于该帧。
      if (lastEvent >= k.at) errors.push(`${label}: 上一组事件必须在关闭或切换之前`);
      if (k.open) open = true;
      if (k.out) open = false;
      active = k.group ?? null;
      if (active !== null && !open) errors.push(`${label}: 终端未打开，无法切换 group`);
      continue;
    }
    if (!open || active !== k.group || k.at >= duration) {
      errors.push(`${label}: ${k.at}s 不在 group ${k.group} 的可见窗口内`);
    }
    lastEvent = k.at;
    const count = groups[k.group]?.length ?? 0;
    if (reveal && (!Number.isInteger(k.line) || k.line < 0 || k.line >= count)) {
      errors.push(`${label}: line 必须是 [0, ${count}) 内的整数`);
    }
    if (highlight && (!Number.isInteger(k.highlight) || k.highlight < 1 || k.highlight > count)) {
      errors.push(`${label}: highlight 必须是 [1, ${count}] 内的整数`);
    }
  }
}

// 只做数据检查，供测试与 CLI 复用。浏览器排版检查留给 CLI。
export function validateTimelineData(timeline, { projectDir } = {}) {
  const { meta = {}, style, blocks, tracks } = timeline ?? {};
  const errors = [];
  const warnings = [];
  const { width, height, fps, frames, duration, scale } = meta ?? {};
  const { stageW, stageH, tabSize } = style?.layout ?? {};
  errors.push(...styleErrors(style), ...blockErrors(blocks));
  for (const [name, value] of Object.entries({ width, height, fps, frames, duration, scale })) {
    if (!Number.isFinite(value) || value <= 0) errors.push(`${name} 必须是有限正数`);
  }
  for (const [name, value] of Object.entries({ width, height, frames })) {
    if (!Number.isInteger(value)) errors.push(`meta.${name} 必须是整数`);
  }
  if (Math.abs(width / stageW - height / stageH) > 1e-4) errors.push("输出与舞台宽高比不匹配");
  if (Math.abs(scale - width / stageW) > 1e-4) errors.push("meta.scale 与 width / stageW 不匹配");
  const checkTime = (label, t) => {
    if (!Number.isFinite(t) || t < 0 || t > duration) errors.push(`${label}: 时间必须在 [0, ${duration}] 秒内`);
    else if (Math.abs(t * fps - Math.round(t * fps)) >= 1e-6) errors.push(`${label}: ${t}s 没有对齐到 1/${fps} 帧栅格`);
  };
  checkTime("meta.duration", duration);
  if (frames !== Math.round(duration * fps)) errors.push(`meta.frames=${frames} 与 duration×fps=${duration * fps} 不一致`);

  const perBlock = new Set(["highlight", "card", "cardScroll"]);
  for (const name of [...perBlock, "scroll", "inline", "cardBox", "terminal", "subtitle"]) {
    const list = tracks?.[name];
    if (!Array.isArray(list) || list.some((k) => !k || typeof k !== "object" || Array.isArray(k))) {
      errors.push(`tracks.${name} 必须是关键帧数组`);
      return { errors, warnings };
    }
    const previous = new Map();
    for (const [i, k] of list.entries()) {
      const label = `${name}[${i}]`;
      const field = name === "subtitle" ? "from" : "at";
      const block = perBlock.has(name) ? k.block : null;
      checkTime(`${label}.${field}`, k[field]);
      if (name === "subtitle") checkTime(`${label}.to`, k.to);
      if (name === "inline") {
        checkTime(`${label}.until`, k.until);
        if (k.until <= k.at) errors.push(`${label}: until 必须晚于 at`);
      }
      if (k[field] < previous.get(block)) errors.push(`${label}: 关键帧时间倒序`);
      previous.set(block, k[field]);
      if (perBlock.has(name) && (typeof block !== "string" || !Array.isArray(blocks?.[block]?.lines))) {
        errors.push(`${label}: 代码块 ${block} 不存在`);
      }
      for (const key of ["dur", "fadeIn", "fadeOut", "morph"]) {
        if (k[key] !== undefined && (!Number.isFinite(k[key]) || k[key] < 0)) {
          errors.push(`${label}.${key} 必须是有限非负数`);
        }
      }
    }
  }

  for (const [i, k] of tracks.highlight.entries()) {
    const count = blocks?.[k.block]?.lines?.length ?? 0;
    const kind = ["fadeIn", "fadeOut", "morph"].filter((name) => k[name] !== undefined);
    if (kind.length !== 1) errors.push(`highlight[${i}]: 须指定一种高亮动画`);
    if (k.fadeOut !== undefined && k.from === undefined && k.to === undefined) continue;
    if (!Number.isInteger(k.from) || !Number.isInteger(k.to) || k.from < 1 || k.from > k.to || k.to > count) {
      errors.push(`highlight[${i}]: 行号须满足 1 <= from <= to <= ${count}`);
    }
    if (k.startFrom !== undefined || k.startTo !== undefined) {
      if (!Number.isFinite(k.startFrom) || !Number.isFinite(k.startTo) ||
          k.startFrom < 1 || k.startFrom > k.startTo || k.startTo > count) {
        errors.push(`highlight[${i}]: startFrom / startTo 超出范围`);
      }
    }
  }

  for (const name of ["scroll", "cardScroll"]) {
    tracks[name].forEach((k, i) => {
      if (![k.from, k.to].every((v) => Number.isFinite(v) && v >= 0)) errors.push(`${name}[${i}]: 滚动量必须是有限非负数`);
      if (k.to > 100000) warnings.push(`${name}[${i}]: 滚动量 ${k.to} 过大，检查聚焦规则`);
      if (k.ease !== undefined && (typeof k.ease !== "string" || !Object.hasOwn(EASING, k.ease))) {
        errors.push(`${name}[${i}].ease 不受支持`);
      }
    });
  }

  tracks.inline.forEach((k, i) => {
    const raw = blocks?.[k.block]?.lines?.[k.line - 1];
    if (k.block !== "main" || !Number.isInteger(k.line) || typeof raw !== "string") {
      errors.push(`inline[${i}]: 主面板第 ${k.line} 行不存在`);
      return;
    }
    // 旧时间轴按展开 Tab 后的列号定位。只计算长度，避免按用户给定的 tabSize 分配字符串。
    let length = raw.length;
    if (k.text === undefined) {
      if (!Number.isSafeInteger(tabSize) || tabSize < 1) return;
      for (const ch of raw) if (ch === "\t") length += tabSize - 1;
    }
    if (!Number.isInteger(k.col) || !Number.isInteger(k.len) || k.col < 0 || k.len <= 0 || k.col + k.len > length) {
      errors.push(`inline[${i}]: 第 ${k.line} 行选区 ${k.col}+${k.len} 无效`);
    } else if (k.text !== undefined && raw.slice(k.col, k.col + k.len) !== k.text) {
      errors.push(`inline[${i}]: 第 ${k.line} 行框选内容与 ${JSON.stringify(k.text)} 不一致`);
    }
  });

  const ids = new Set();
  if (!tracks.subtitle.length) errors.push("tracks.subtitle 不能为空");
  tracks.subtitle.forEach((s, i) => {
    const label = `subtitle[${i}] (${s.id})`;
    if (typeof s.id !== "string" || !s.id.trim()) errors.push(`${label}: id 必须是非空字符串`);
    if (ids.has(s.id)) errors.push(`${label}: id 重复`);
    ids.add(s.id);
    if (s.to <= s.from) errors.push(`${label}: 结束时间不晚于开始时间`);
    if (i > 0 && s.from < tracks.subtitle[i - 1].to) errors.push(`${label}: 与上一条重叠`);
    if (typeof s.plain !== "string" || typeof s.say !== "string" || typeof s.text !== "string") {
      errors.push(`${label}: text、plain、say 必须是字符串`);
    } else {
      if (!s.plain.trim()) warnings.push(`${label}: 文本为空`);
      if (s.say !== s.plain && !s.say.trim()) errors.push(`${label}: say 为空`);
    }
  });

  checkTerminal(tracks.terminal, timeline.terminal?.groups, duration, errors);
  if (projectDir !== undefined) {
    checkSrt(projectDir, "subtitles.srt", "plain", tracks.subtitle, errors);
    checkSrt(projectDir, "tts.srt", "say", tracks.subtitle, errors);
  }
  return { errors, warnings };
}

async function main() {
  const { projectDir } = parseArgs(process.argv.slice(2));
  const timeline = JSON.parse(readFileSync(path.join(projectDir, "build", "timeline.json"), "utf8"));
  const { errors, warnings } = validateTimelineData(timeline, { projectDir });
  if (!errors.length) {
    try {
      const { checkLayout } = await import("./scene-page.mjs");
      await checkLayout(timeline);
    } catch (err) {
      errors.push(`排版检查失败：${err.message}`);
    }
  }

  for (const w of warnings) console.warn(`⚠ ${w}`);
  for (const e of errors) console.error(`✗ ${e}`);
  if (errors.length) {
    console.error(`\n${errors.length} 个错误`);
    process.exitCode = 1;
  } else {
    const { meta, tracks } = timeline;
    console.log(
      `✓ 时间轴通过：${meta.frames} 帧 @ ${meta.fps} fps，${meta.width}×${meta.height}，` +
        `字幕 ${tracks.subtitle.length} 条，高亮 ${tracks.highlight.length} 帧，滚动 ${tracks.scroll.length} 次` +
        (warnings.length ? `，${warnings.length} 个警告` : ""),
    );
  }
}

if (import.meta.main) await runCli(main);

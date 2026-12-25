#!/usr/bin/env bun
// 读 TTS 工具的 report.json（GPT-SoVITS 的 gsv_srt.py / MLX 的 srt_timeline 都产出），
// 找出被加速太多或溢出的字幕，给出该放宽到多少秒。
//   bun scripts/check-tts-report.mjs <project-dir> --report <report.json>
// 报告里的 cue 按序号对应 script.yaml 的 segments 顺序。
import { readFileSync } from "node:fs";
import path from "node:path";

// 超过这个倍速，可懂度会明显下降（实测 1.22 倍时已经听不清）
const SPEED_WARN = 1.15;

export function checkTtsReport(report, script) {
  if (!report || typeof report !== "object" || Array.isArray(report) || !Array.isArray(report.cues)) {
    throw new Error("report 必须是包含 cues 数组的对象");
  }
  const segments = script?.segments;
  if (!Array.isArray(segments) || !segments.length) throw new Error("script.segments 必须是非空数组");
  if (report.cues.length !== segments.length) {
    throw new Error(`report.cues 有 ${report.cues.length} 条，script.segments 有 ${segments.length} 段，数量不一致`);
  }

  const base = report.cues[0]?.index;
  if (base !== 0 && base !== 1) throw new Error("cues[0].index 必须是 0 或 1");
  const rows = [];
  const fixes = [];
  let total = 0;
  for (const [idx, cue] of report.cues.entries()) {
    if (cue?.index !== base + idx) throw new Error(`cues[${idx}].index 必须是 ${base + idx}，序号必须连续`);
    for (const field of ["start", "slot", "duration", "speed"]) {
      const value = cue[field];
      if (!Number.isFinite(value) || (field === "start" ? value < 0 : value <= 0)) {
        throw new Error(`cues[${idx}].${field} 必须是有限${field === "start" ? "非负数" : "正数"}`);
      }
    }
    if (!["synth", "fit", "overflow"].includes(cue.status)) {
      throw new Error(`cues[${idx}].status 必须是 synth、fit 或 overflow`);
    }
    total = Math.max(total, cue.start + cue.duration);
    const seg = segments[idx];
    const id = seg?.id ?? `#${cue.index}`;
    // status: synth（自然语速就放得下）/ fit（加速后放得下）/ overflow（加速到上限仍超出）
    const overflow = cue.status === "overflow";
    const fast = cue.speed > SPEED_WARN;
    if (overflow || fast) {
      // 语速回到 1.0 需要多长：时长 ∝ 1/速度
      const natural = cue.duration * cue.speed;
      const suggest = Math.ceil((natural + 0.2) * 10) / 10;
      fixes.push({ id, from: cue.slot, to: suggest });
      rows.push(
        `  ${id.padEnd(6)} ${overflow ? "溢出" : "加速"}  slot ${cue.slot.toFixed(2)}s  音频 ${cue.duration.toFixed(2)}s  语速 ${cue.speed.toFixed(2)}×  → 建议 duration ≥ ${suggest}`,
      );
    }
  }
  return { total, rows, fixes };
}

function main() {
  const projectDir = path.resolve(process.argv[2] || ".");
  const i = process.argv.indexOf("--report");
  if (i < 0 || !process.argv[i + 1]) {
    console.error("用法：bun scripts/check-tts-report.mjs <project-dir> --report <report.json>");
    process.exit(2);
  }
  const report = JSON.parse(readFileSync(path.resolve(process.argv[i + 1]), "utf8"));
  const script = Bun.YAML.parse(readFileSync(path.join(projectDir, "script.yaml"), "utf8"));
  const { total, rows } = checkTtsReport(report, script);
  console.log(
    `TTS 报告：${report.cues.length} 条，采样率 ${report.sample_rate} Hz，音频总长 ${total.toFixed(2)} s` +
      `（时间轴 ${report.total_duration?.toFixed?.(2) ?? "?"} s）`,
  );
  if (!rows.length) {
    console.log("✓ 没有加速过多或溢出的字幕，音频能按时间轴落位");
    return;
  }
  console.log(`⚠ ${rows.length} 条需要放宽：`);
  console.log(rows.join("\n"));
  console.log("\n改 script.yaml 里对应段落的 duration，然后重跑：");
  console.log("  bun scripts/build-timeline.mjs <project>   # 重新出 tts.srt");
  console.log("  <TTS 工具> --srt <project>/build/tts.srt   # 缓存按内容哈希，改时间轴不重新合成");
  process.exitCode = 1;
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exitCode = 1;
  }
}

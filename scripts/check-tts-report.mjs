#!/usr/bin/env bun
// 读 TTS 工具的 report.json（GPT-SoVITS 的 gsv_srt.py / MLX 的 srt_timeline 都产出），
// 找出被加速太多或溢出的字幕，给出该放宽到多少秒。
//   bun scripts/check-tts-report.mjs <project-dir> --report <report.json>
// 报告里的 cue 按序号对应 script.yaml 的 segments 顺序。
import { readFileSync } from "node:fs";
import path from "node:path";

const projectDir = path.resolve(process.argv[2] || ".");
const i = process.argv.indexOf("--report");
if (i < 0) {
  console.error("用法：bun scripts/check-tts-report.mjs <project-dir> --report <report.json>");
  process.exit(2);
}
const report = JSON.parse(readFileSync(path.resolve(process.argv[i + 1]), "utf8"));
const script = Bun.YAML.parse(readFileSync(path.join(projectDir, "script.yaml"), "utf8"));
const segments = script.segments || [];

// 超过这个倍速，可懂度会明显下降（实测 1.22 倍时已经听不清）
const SPEED_WARN = 1.15;

const rows = [];
const fixes = [];
report.cues.forEach((cue, idx) => {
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
});

const total = report.cues.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
console.log(
  `TTS 报告：${report.cues.length} 条，采样率 ${report.sample_rate} Hz，音频总长 ${total.toFixed(2)} s` +
    `（时间轴 ${report.total_duration?.toFixed?.(2) ?? "?"} s）`,
);
if (!rows.length) {
  console.log("✓ 没有加速过多或溢出的字幕，音频能按时间轴落位");
  process.exit(0);
}
console.log(`⚠ ${rows.length} 条需要放宽：`);
console.log(rows.join("\n"));
console.log("\n改 script.yaml 里对应段落的 duration，然后重跑：");
console.log("  bun scripts/build-timeline.mjs <project>   # 重新出 tts.srt");
console.log("  <TTS 工具> --srt <project>/build/tts.srt   # 缓存按内容哈希，改时间轴不重新合成");
process.exit(1);

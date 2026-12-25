---
name: code-video-master
description: 用代码生成"代码讲解视频"——代码面板、行高亮、内联高亮框、跨多行高亮、终端面板、浮动卡片、烧录字幕，以及给 TTS 用的字幕时间轴（SRT + timeline.json）。只要用户提到代码讲解视频、代码演示动画、把代码做成视频、给代码配字幕/旁白时间轴、复刻 B 站「如果代码会说话」那类风格、或者要给某段代码做讲解视频，就用这个技能。Web 方案，1920×1080 @ 60fps 起。
---

# code-video-master

输入一份脚本（代码 + 字幕段落 + 聚焦意图），产出**带烧录字幕的视频**和**字幕时间轴**。
TTS 不在技能范围内——时间轴是给你跑 TTS 用的，跑完把时长回灌即可重新对时。

## 工作流

```bash
cd <技能目录>            # 依赖已随仓库装好（bun install）
bun scripts/build-highlight.mjs  <project>   # 1. tree-sitter + 语言服务器 → 着色分段
bun scripts/build-timeline.mjs  <project>   # 2. script.yaml → timeline.json + subtitles.srt（显示 plain）+ tts.srt（朗读 say，默认 plain）
bun scripts/validate-timeline.mjs <project>  # 3. 自检（帧对齐 / Chrome 实测内联框与字幕宽度）
bun scripts/render.mjs           <project>   # 4. 逐帧截图 → build/frames/（--shards N 并行；--fast 单拍；--format jpeg --quality 90；--repair 只复检已有帧）
# 5. 编码：用 ffmpeg-skill 的 sequence.py
python3 <ffmpeg-skill>/scripts/sequence.py --dir <project>/build/frames \
    --pattern "frame_%05d.png" --fps 60 -o <project>/out.mp4
```

`render.mjs` 长片加 `--shards N` 分片并行（帧号是全局的，拼接无接缝）。

- Chrome 加载本地 `file://` 页面，关闭系统代理和组件更新。每个 worker 从临时目录里的预热模板复制独立 profile，文件系统支持时使用写时复制。
- `--fast` 只等一次 rAF、每帧只截一次，渲染结束后仍会复检坏帧。
- `--format jpeg --quality N` 输出 JPEG（0–100，默认 95），编码时改用 `frame_%05d.jpg`；单独 `--repair` 时传入相同的格式和质量。
- 全量渲染只清理 `--out` 顶层的旧帧（`frame_*.png`、`frame_*.jpg`，星号为五位数字）及对应的 `.tmp.*` 临时文件，保留其他文件和子目录。局部渲染（`--from` 含、`--to` 不含）只清理范围内的帧临时文件，保留范围外的帧。`--repair` 不做预清理。
- 坏帧最多重拍 10 次。新帧通过尺寸和大小检查后才写入同目录临时文件，再原子替换。重试耗尽时保留原帧。修复失败、缺帧、空帧或最终尺寸不符都会以非零状态退出。

配 TTS（工具自备，本技能只管对接）：

```bash
# build/tts.srt 是送 TTS 的文本（段落里的 say，缺省等于显示文本）
<你的 TTS> --srt <project>/build/tts.srt --fit        # → timeline.wav + report.json + aligned.srt
bun scripts/check-tts-report.mjs <project> --report <report.json>   # 找出加速过多/溢出的段落
# 有告警就调整对应段落的时长，重跑 build-timeline + TTS
# 最后混音：用 ffmpeg-skill 的 audio.py 把 timeline.wav 合进 out.mp4
```

调时长前先检查 `<project>/durations.json`。同一段落 ID 的值优先于 `script.yaml` 的 `duration`。要用脚本调时长，请同步更新或移除覆盖值。

## 项目长什么样

```
<project>/
├── script.yaml          唯一的手写输入
├── src/main.rs          代码（也可以内联 source:）
├── durations.json       可选：TTS 回灌的每段时长
├── build/               highlight.json / timeline.json / subtitles.srt / tts.srt / frames/
└── out.mp4
```

`script.yaml` 的完整写法见 `references/timeline.md`。最小例子：

```yaml
spec: { width: 1920, height: 1080, fps: 60 }
code: { file: ./src/main.rs, lang: rust }
segments:
  - id: s1
    text: "这段代码先定义了一个带生命周期的结构体"
    duration: 2.6
    focus: { from: 4, to: 8 }
```

## 几条硬约束

- **每段必须有有效时长**（来自 `duration` 或对应的回灌值）。没有 TTS 时由你按旁白长度估一个写进脚本——不要写死公式，
  估错了改脚本比改代码便宜。**宁可估宽**：TTS 的 `--fit` 会加速塞进槽位，
  实测 1.22 倍以上可懂度明显下降，1.30 倍是上限，超了直接溢出。
- **节拍挂在字幕段落上**，不要手写绝对秒数。这样 TTS 时长回灌后，高亮和滚动自动跟着重新对时。
- **聚焦区间用行号**（1 起始，可跨多行），内联框用**文本**而不是列号。重复匹配时指定 `line` 和 `occurrence`（均从 1 起）。
- 字幕保持单行。校验器报告超宽时拆分字幕段落并重建时间轴，不要缩小全片字号。
- **改风格只改两处**：全局默认是 `scripts/build-timeline.mjs` 的 `STYLE`；单个工程用 `script.yaml` 的
  `style:` 深度合并覆盖（数组整体替换，见 `references/style.md`）。不要散着改 CSS。
- **编码交给 ffmpeg-skill**（`sequence.py` / `join.py`），不要自己拼 ffmpeg 命令。
- **语言服务器缺失不是错误**：`build-highlight` 会自动降级成纯 tree-sitter，输出里 `semantic: false`。

## 参考文件

| 文件 | 什么时候读 |
|---|---|
| `references/style.md` | 要改版式、配色、动画时长；或者要核对某个尺寸的来源 |
| `references/timeline.md` | 写 `script.yaml`、加轨道、做 TTS 回灌、换分辨率/帧率 |
| `references/highlight.md` | 加一门语言、语义层和语法层打架、跨行结构、内联框定位 |
| `references/pitfalls.md` | 渲染结果不对（模糊失效、元素被盖、chip 溢出、列号错位） |

## 产物

| 文件 | 用途 |
|---|---|
| `build/highlight.json` | 每个代码块的着色分段（调试高亮用） |
| `build/timeline.json` | 渲染器和 TTS 的共同契约 |
| `build/subtitles.srt` | 显示文本（`plain`，去掉 chip 的花括号） |
| `build/tts.srt` | TTS 输入（`say`，默认取 `plain`） |
| `build/frames/` | 逐帧 PNG 或 JPEG（1080p60 下 20 s ≈ 1200 帧） |
| `out.mp4` | 成片 |

## 规格

- 默认逻辑舞台 1280×720，输出 `width:height` 必须匹配 `stageW:stageH`。`deviceScaleFactor = width/stageW`，所以 1080p 是 1.5 倍输出、1440p 是 2 倍
- 关键帧时间戳（`at`、字幕的 `from` / `to`、`until`）对齐到 `1/fps`，动画时长 `dur` 可用连续秒数
- 聚焦尽量居中，滚动不越过内容首尾。默认使用 easeInOutSine，时长按距离 × 0.37 s / 42 px 计算，限制在 0.15–0.65 s。
- 默认截图前等两次 rAF，最多连拍 7 次，连续两次大小相差 ≤0.5% 即停止，否则标记为不稳定；渲染后按相邻帧大小复检、重拍坏帧。
  headless Chrome 约 0.1–0.25% 的概率截到「3×3 平铺」的半成品帧，表现为单帧闪烁

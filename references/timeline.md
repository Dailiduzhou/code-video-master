# 时间轴

`timeline.json` 是**渲染器和 TTS 的共同契约**：渲染器逐帧采样轨道，同一条字幕轨道生成两份时间戳相同的文件。`build/subtitles.srt` 保存显示文本（`plain`），`build/tts.srt` 提供 TTS 输入（`say`，默认取 `plain`）。`script.yaml` 是唯一的手写输入。

## script.yaml

```yaml
spec: { width: 1920, height: 1080, fps: 60 }
code:  { file: ./src/main.rs, lang: rust }      # 主代码块（名字固定叫 main）
blocks:                                          # 额外代码块，给卡片用
  runtime: { file: ./runtime.rs, lang: rust }
  entry: { file: ./entry.rs, lang: rust }

style:                                           # 可选：深度合并覆盖 STYLE（数组整体替换）
  layout:
    cardBox: [140, 13, 1140, 655]
    cardFs: 24

segments:
  - id: s1
    text: "这段代码先定义了一个带生命周期的结构体"   # {} 里是行内 code chip
    duration: 2.6                                # 秒；agent 估，或 TTS 回灌
    focus: { from: 4, to: 8 }                    # 聚焦/高亮的行区间（1 起始，可跨多行）

  - id: s2
    text: "tally 方法按 {split} 逐词统计"
    duration: 3.0
    focus:
      - { at: 0.0, from: 15, to: 15 }            # 也可以给多步，at 是相对段落起点的秒
      - { at: 0.8, from: 15, to: 23 }            # → 色带从 1 行生长到 9 行
    inline: "self.text.split"                    # 内联高亮框（按文本定位，不写列号）

  - id: s3
    text: "从运行输出可以看到"
    duration: 2.4
    scene: terminal
    focus: { from: 26, to: 30 }                  # 代码面板仍聚焦这些行
    terminal:
      lines: ["$ cargo run", "done", "cost(ms): 0"]
      reveal: [0.3, 0.6, 0.9]                    # 每行相对段落起点的出现时间
      highlight: 3                               # 高亮终端第几行（1 起始）
      highlightAt: 1.4                           # 可选，默认补齐后最晚的 reveal + 0.4s

  - id: s4
    text: "通过 {nextDefer} 逆序取出已经注册的 {defer}"
    duration: 5.0
    scene: card
    card: { block: runtime, focus: { from: 8, to: 8 } }

  - id: s5
    text: "换成另一个调用点"
    duration: 4.0
    scene: card
    card: { block: entry, focus: { from: 3, to: 4 } }   # 换卡片：旧内容先淡完，新内容再淡入
```

每段须有唯一的非空字符串 ID 和有限正数时长，对齐后至少占一帧。可按旁白长度估算时长写进脚本，或用 TTS 的 `durations.json` 回灌。
**不要写死公式**：语速因人而异，估错了改脚本比改代码便宜。

## 轨道

| 轨道 | 关键帧 | 语义 |
|---|---|---|
| `scroll` | `{at, from, to, dur, ease}` | 代码面板滚动量（逻辑像素） |
| `cardScroll` | `{block, at, from, to, dur, ease}` | 每张卡片独立的滚动量（逻辑像素） |
| `highlight` | `{block, at, from, to, fadeIn}` / `{block, at, from, to, morph}` / `{block, at, fadeOut}` | 某个代码块的高亮色带 |
| `inline` | `{block, at, until, line, col, len, text, fadeIn, fadeOut}` | 内联高亮框 |
| `terminal` | `{at, dur, open/out}` / `{at, group}` / `{at, group, line, dur}` / `{at, group, highlight, dur}` | 面板滑入滑出、切换 `terminal.groups` 内容、逐行显示与高亮 |
| `card` | `{at, dur, block}` / `{at, dur, block, out}` | 某张卡片的内容淡入 / 淡出（背景同时模糊压暗） |
| `cardBox` | `{at, dur}` / `{at, dur, out}` | 卡片框淡入 / 淡出；连续多张卡片只算一次出现 |
| `subtitle` | `{id, from, to, text, plain, chips, say}` | 字幕（`text` 带 `{}` 标记，`plain` 去掉标记，`say` 送 TTS） |

色带在同一代码块上连续出现时用 `morph`（滑动/生长），第一次出现用 `fadeIn`，
段落结束且下一段不接着高亮时补一个 `fadeOut`。连续变形时，`startFrom` / `startTo` 记录上一段动画被打断时的实际位置。

## 终端

终端按原字号自动换行，保留空格、Tab 和手动换行。`reveal` 和 `highlight` 仍按 `terminal.lines` 的原始条目计数，折行后的内容一起显示和高亮。超出字幕上方可见区域时，终端滚动到新输出或高亮条目。

`reveal` 缺项按行号（从 1 起）乘以 `timing.termLine` 补齐。`highlight` 从 1 起，默认 `highlightAt` 为补齐后的最大偏移加 0.4 秒。例如四行只写 `reveal: [0.1]` 时，默认依次在 0.1、0.6、0.9、1.2 秒显示，1.6 秒高亮。所有显示和高亮事件对齐后都必须落在本组可见窗口内，从段首开始，严格早于切组、开始收起或视频结束。

## 卡片

- `card: { block, focus }` 写在哪一段，卡片就在那一段出现；相邻段落写同一个 `block` 时保持显示，不重复淡入
- 换 `block`：旧内容在上一段结束前淡完，新内容从下一段起点淡入，卡片框不重新淡入，两张内容不会叠在一起
- 短卡片的内容过渡压缩到显示窗口内，先为淡出（`fadeOut`）留出时间，再缩短淡入（`cardFade`，色带淡入另用 `fadeIn`）。仅一帧时直接显示，换卡时相邻内容不会重叠。
- 后面没有卡片：内容在段尾淡完，框从段尾开始淡出；视频以卡片结尾时保持到最后一帧
- 卡片的高亮只跟着同一张卡片延续，不跟主面板的 `focus` 混
- 内联框只支持主面板，卡片里没有
- 卡片按最长行缩小字号，行高随字号等比调整。`blocks[名称].cardLayout` 保存实际字号、行高和首行顶部偏移，供排版、高亮与滚动共用

## 聚焦滚动

主面板的 `inline` 目标超出右侧时，代码和框一起横滚，行号固定；目标在视口内时无需横滚。只有 `inline` 而没有 `focus` 时，也会纵向定位到目标行。指定了 `focus` 时，须保证内联框在聚焦范围附近。

主面板把聚焦区间尽量移到 `focus.centerY`，卡片按自身高度居中。滚动不越过内容首尾；终端滑入滑出时，主面板按实际可见高度限制滚动量。

首帧和卡片入场时可直接定位。后续滚动从当前实际位置开始，使用 `focus.ease`（默认 `easeInOutSine`），时长为距离 × `focus.secPerPx`（默认 0.37 秒 / 42 px），限制在 0.15–0.65 秒。终端收起时的边界调整跟随面板动画。

## 帧对齐

关键帧时间戳（`at`、字幕的 `from` / `to`、内联框的 `until`）对齐到 `1/fps` 栅格。动画时长 `dur` 可以是连续秒数。聚焦的 `from` / `to` 是行号，滚动轨道上则是像素。
换帧率时不需要改脚本，`build-timeline` 会重新对齐。

## 配 TTS

时间轴和 TTS 天然对齐：`build-timeline` 出的 SRT 槽位就是 TTS 摆放音频的位置，
所以视频字幕和语音用同一份时间，不用二次对时。

流程：

1. `build-timeline` 产出两份 SRT：
   - `build/subtitles.srt` — 显示文本（`plain`，`{}` 里的 chip 标记已去掉）
   - `build/tts.srt` — 送 TTS 的文本（`say`，段落里没写 `say` 就等于显示文本）
2. TTS 吃 `tts.srt`，吐出 `timeline.wav` + `report.json` + `aligned.srt`
3. `bun scripts/check-tts-report.mjs <project> --report <report.json>` 体检
4. 有告警 → 调整对应段落的有效时长（先看下方的覆盖规则） → 重跑 `build-timeline` + TTS
   （TTS 的片段缓存按内容哈希，改时间轴不重新合成，很快）
5. 渲染 → 用 ffmpeg-skill 的 `audio.py` 把 `timeline.wav` 合进成片

`report.json` 的 `cues[]` 按序号对应 `script.yaml` 的 `segments` 顺序，字段：
`start`（起点）、`slot`（槽位）、`duration`（实际音频长度）、`speed`（语速）、
`status`（`synth` 自然语速放得下 / `fit` 加速后放得下 / `overflow` 加速到上限仍超出）。

**时长要估宽**。实测：7 个字塞进 1.0 秒，加速到 1.22 倍可懂度就明显下降；
1.30 倍是 `--fit` 的上限，再长直接 `overflow`，音频会压到下一条上——视频救不了，
只能放宽槽位或精简文案。

## durations.json（另一条路）

如果你是**先有音频时长再定时间轴**（比如先合成再排版），写 `<project>/durations.json`：
`{ "s1": 2.61, "s2": 3.04 }`，`build-timeline` 会优先用它覆盖 `script.yaml` 里的 `duration`。
运行 `check-tts-report.mjs` 后若要改用脚本调时长，须同步更新或删除对应覆盖项，也可移除整个文件。未列出的 ID 仍用脚本时长。只有文件不存在（`ENOENT`）才按无覆盖处理。文件不可读、JSON 损坏、顶层不是对象或任一值不是有限正数都会立即报错。

## 校验

`scripts/validate-timeline.mjs` 先校验数据，通过后再用 Chrome 实测排版。任一环节报错时退出码为 1。

- 检查 `meta` 的正数、整数约束，帧数与时长、帧率是否一致，输出与舞台宽高比及缩放是否匹配。
- 各轨道时间戳须在片长内、对齐且非递减（高亮、卡片内容和卡片滚动按代码块分别检查）。检查引用的代码块、动画时长、滚动量和缓动名称。
- 高亮行号须为整数且满足 `1 <= from <= to <= 行数`。检查内联框的时间区间、源码位置与文本。
- 检查终端组内容、事件类型、组号、显示行索引（从 0 起）、高亮行号（从 1 起）及事件是否处于当前组的可见窗口。
- 字幕 ID 唯一，时间有序且不重叠。逐一核对 `subtitles.srt` 和 `tts.srt` 的条数、序号、时间戳及文本（分别对应 `plain` 和 `say`）。

自检和渲染都使用 Chrome（可用 `CHROME_PATH` 指定）加载同一模板与字体。自检会抽查聚焦稳定后和段落结束前的内联框，检查文字边界、面板裁剪和字幕遮挡。单句字幕连同代码 chip、间距和底框内边距不能超过 `stageW - 2 × margin`；超宽时按提示拆分段落，再生成时间轴。

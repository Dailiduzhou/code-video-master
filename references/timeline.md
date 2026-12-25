# 时间轴

`timeline.json` 是**渲染器和 TTS 的共同契约**：渲染器逐帧采样轨道，TTS 用 `subtitles.srt`
或 `timeline.json` 里的 `subtitle` 轨道。`script.yaml` 是唯一的手写输入。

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
      highlightAt: 1.4                           # 可选，默认 reveal 最后一行 + 0.4s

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

`duration` 缺一个就报错——由 agent 按旁白长度估一个写进脚本，或用 TTS 的 `durations.json` 回灌。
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
段落结束且下一段不接着高亮时补一个 `fadeOut`。

终端按原字号自动换行，保留空格、Tab 和手动换行。`reveal` 和 `highlight` 仍按 `terminal.lines` 的原始条目计数，折行后的内容一起显示和高亮。超出字幕上方可见区域时，终端滚动到新输出或高亮条目。

## 卡片

- `card: { block, focus }` 写在哪一段，卡片就在那一段出现；相邻段落写同一个 `block` 时保持显示，不重复淡入
- 换 `block`：旧内容在上一段结束前淡完，新内容从下一段起点淡入，卡片框保持不透明——两张内容不会叠在一起
- 后面没有卡片：整张卡片连框一起淡出；视频以卡片结尾时保持到最后一帧
- 卡片的高亮只跟着同一张卡片延续，不跟主面板的 `focus` 混
- 内联框只支持主面板，卡片里没有
- 卡片按最长行缩小字号，行高随字号等比调整。`blocks[名称].cardLayout` 保存实际字号、行高和首行顶部偏移，供排版、高亮与滚动共用

## 聚焦滚动

主面板的 `inline` 目标超出右侧时，代码和框一起横滚，行号固定；目标在视口内时无需横滚。只有 `inline` 而没有 `focus` 时，也会纵向定位到目标行。指定了 `focus` 时，须保证内联框在聚焦范围附近。

主面板把聚焦区间尽量移到 `focus.centerY`，卡片按自身高度居中。滚动不越过内容首尾；终端滑入滑出时，主面板按实际可见高度限制滚动量。

首帧和卡片入场时可直接定位。后续滚动从当前实际位置开始，使用 easeInOutSine，时长为距离 × `focus.secPerPx`（默认 0.37 秒 / 42 px），限制在 0.15–0.65 秒。终端收起时的边界调整跟随面板动画。

## 帧对齐

所有轨道时间都 `snap` 到 1/fps 栅格。60 fps 下 0.4 s = 24 帧；30 fps 下 0.4 s = 12 帧。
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
4. 有告警 → 改 `script.yaml` 里对应段落的 `duration` → 重跑 `build-timeline` + TTS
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
存在时优先于脚本里的值。

## 校验

`scripts/validate-timeline.mjs` 检查：帧对齐、行号越界、字幕有序不重叠、滚动非负、
内联框与源码匹配、SRT 条数 = 字幕轨道条数、卡片/终端引用的代码块存在。有 error 时退出码 1。

自检和渲染都使用 Chrome（可用 `CHROME_PATH` 指定）加载同一模板与字体。自检会抽查聚焦稳定后和段落结束前的内联框，检查文字边界、面板裁剪和字幕遮挡。单句字幕连同代码 chip、间距和底框内边距不能超过 `stageW - 2 × margin`；超宽时按提示拆分段落，再生成时间轴。

# 时间轴

`timeline.json` 是**渲染器和 TTS 的共同契约**：渲染器逐帧采样轨道，TTS 用 `subtitles.srt`
或 `timeline.json` 里的 `subtitle` 轨道。`script.yaml` 是唯一的手写输入。

## script.yaml

```yaml
spec: { width: 1920, height: 1080, fps: 60 }
code:  { file: ./src/main.rs, lang: rust }      # 主代码块（名字固定叫 main）
blocks:                                          # 额外代码块，给卡片用
  runtime: { file: ./runtime.rs, lang: rust }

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
```

`duration` 缺一个就报错——由 agent 按旁白长度估一个写进脚本，或用 TTS 的 `durations.json` 回灌。
**不要写死公式**：语速因人而异，估错了改脚本比改代码便宜。

## 轨道

| 轨道 | 关键帧 | 语义 |
|---|---|---|
| `scroll` | `{at, from, to, dur, ease}` | 代码面板滚动量（逻辑像素） |
| `highlight` | `{block, at, from, to, fadeIn}` / `{block, at, from, to, morph}` / `{block, at, fadeOut}` | 某个代码块的高亮色带 |
| `inline` | `{block, at, until, line, col, len, fadeIn, fadeOut}` | 内联高亮框 |
| `terminal` | `{at, dur}`（面板滑入）/ `{at, line, dur}`（某行出现）/ `{at, highlight, dur}` | 终端面板 |
| `card` | `{at, dur, block}` | 浮动卡片淡入 + 背景模糊 |
| `subtitle` | `{id, from, to, text, plain, chips, say}` | 字幕（`text` 带 `{}` 标记，`plain` 去掉标记，`say` 送 TTS） |

色带在同一代码块上连续出现时用 `morph`（滑动/生长），第一次出现用 `fadeIn`，
段落结束且下一段不接着高亮时补一个 `fadeOut`。

## 聚焦滚动

聚焦区间的中心要落在视频**中间 50% 带**（y 180–540）内：

- 已经在带内 → 不滚
- 低于带 → 滚到带的下沿
- 高于带 → 本该往下滚，但内容已经顶到头，保持 0

滚动量是聚焦区间的**纯函数**（`focusScroll()`），不是状态。所有过渡统一用 easeInOutSine，
时长 = 距离 × 0.37 s / 42 px——这两个数是照原片逐帧实测出来的（一次 1 行 42px 的滚动约 0.37 s，
速度先升后降）。

生成关键帧时 `from` 取**上一段过渡在该时刻的实际值**（`evalScroll`），避免上一段没走完就起跳。

## 帧对齐

所有轨道时间都 `snap` 到 1/fps 栅格。60 fps 下 0.4 s = 24 帧；30 fps 下 0.4 s = 12 帧。
换帧率时不需要改脚本，`build-timeline` 会重新对齐。

## TTS 回灌

1. `build-timeline` 产出 `build/subtitles.srt` 和 `timeline.json`（含每段 `say`）
2. 拿 `say` 去跑 TTS，得到每段音频时长
3. 写 `<project>/durations.json`：`{ "s1": 2.61, "s2": 3.04, ... }`
4. 重跑 `build-timeline` → 字幕、高亮、滚动全部按新时长重新对时
5. 重跑 `render` → 编码

`durations.json` 存在时优先于 `script.yaml` 里的 `duration`。

## 校验

`scripts/validate-timeline.mjs` 检查：帧对齐、行号越界、字幕有序不重叠、滚动非负、
内联框不越界、SRT 条数 = 字幕轨道条数、卡片/终端引用的代码块存在。有 error 时退出码 1。

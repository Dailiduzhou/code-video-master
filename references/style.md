# 风格与版式

版式常量集中在 `scripts/build-timeline.mjs` 的 `STYLE` 里，渲染时写进 `timeline.json` 的 `style`，
模板 `assets/template/scene.js` 把它们注入成 CSS 变量。**改风格只改这一处**
（单个工程可以用 `script.yaml` 的 `style:` 覆盖，见文末）。

所有尺寸都是**逻辑像素**（舞台 1280×720）。渲染时 `deviceScaleFactor = meta.scale`，
1080p 就是 1.5 倍输出，1440p 是 2 倍——字形是矢量、模糊半径按 CSS 像素缩放，不需要重排。

## 版式（从原片逐项实测）

| 常量 | 值 | 含义 |
|---|---|---|
| `stageW × stageH` | 1280 × 720 | 逻辑舞台 |
| `margin` / `radius` | 8 / 8 | 外框边距、面板圆角 |
| `codeFs` | 27.75 | JetBrains Mono 字号（字符前进宽度 = 0.6em = 16.65px） |
| `lineH` | 42 | 行高 |
| `firstLineY` | 40 | 第 1 行中心的 y |
| `codeX0` / `gutterRight` | 114 / 85 | 代码左缘、行号右缘 |
| `tabSize` | 4 | Tab 制表位间隔（列） |
| `panelBottom` / `panelBottomOpen` | 712 / 466 | 面板底边（终端未开 / 已开） |
| `termTop` / `termX0` | 474 / 36 | 终端面板顶边、文字左缘 |
| `cardBox` | 283,13 → 996,655 | 浮动卡片 |
| `cardX0` / `cardFirstY` / `cardFs` | 382 / 36 / 28 | 卡片内代码左缘、首行中心、默认字号 |
| `cardLineRatio` | 1.4 | 卡片行高与实际字号的比值；各卡片独立缩放，不影响主面板和终端 |
| `subY` / `subH` / `subFs` | 684 / 57 / 28 | 字幕框中心、高度、字号 |
| `chipFs` / `chipH` / `chipPadX` | 26 / 42 / 10 | 字幕里的 code chip |
| `boxPad` | 5 | 内联高亮框左右留白（高度 = 行高） |

## 配色

| 类名 | 色值 | 用在哪 |
|---|---|---|
| `kw` | `#5cb39b` | 关键字（`impl` `let` `for` `if` `where`） |
| `kw-type` | `#6cb6ff` | 类型关键字（`struct` `enum` `trait` `type` `union`） |
| `kw-modifier` | `#d3869b` | 修饰符（`pub` `mut` `const` `static` `ref` `dyn`） |
| `kw-import` `kw-coroutine` `kw-directive` | `#5cb39b` | 导入、协程、指令 |
| `kw-exception` | `#e06c75` | `try` `panic!` `assert!` |
| `type` `module` `namespace` | `#d0a983` | 类型标识符、模块、命名空间 |
| `type-builtin` | `#56a2a0` | 内建类型（`usize` `str` `char`） |
| `fn` | `#9dc088` | 函数 / 方法 |
| `field` `label` | `#f0a45d` | 字段、标签 |
| `const` | `#4fc1ff` | 常量 |
| `id` `var` | `#c8ccd4` | 未着色代码的默认文字、变量 |
| `param` | `#a7b3c2` | 参数 |
| `self` | `#e06c75` | `self` |
| `lifetime` | `#c792ea` | 生命周期 `'a` |
| `macro` | `#56a2a0` | 宏 |
| `attr` | `#d3869b` | 属性 / 注解 |
| `str` | `#b4a7e8` | 字符串 |
| `num` | `#56a2a0` | 数字 |
| `com` | `#7c8086` | 注释 |
| `pun` `op` | `#9aa1ab` | 标点、运算符 |
| `gut` | `#4a5058` | 行号 |
| `band` / `accent` | `#142733` / `#33c1fc` | 高亮色带 / 左侧 4px 竖条 |
| `box` | `#4b96b4` | 内联高亮框描边 |
| `term` / `chip` / `text` | `#d9dde3` / `#43dafa` / `#ffffff` | 终端文字 / chip 文字 / 字幕文字 |
| `outer` / `panel` | `#1e222a` / `#0c1016` | 外框 / 面板底色 |

**类名就是 palette 的键**：高亮管线输出的 class 直接对应，`scene.js` 用 palette 的键生成
`.类名 { color: var(--类名) }`。

## 字幕

- `style.layout.subY` 指定 `#subtitle` 的垂直中心。内联框与字幕水平相交时，模板按该中心和字幕高度计算安全底边，必要时上移代码避让。
- 底框：`rgba(255,255,255,0.08)` + 圆角 8px + `backdrop-filter: blur(12px)`（硬边圆角 + 毛玻璃）
- chip：`rgba(255,255,255,0.10)` + 文字 `#43dafa`，**必须显式 `line-height: 26px; padding: 8px 10px`**，
  否则会继承字幕的 `line-height: 57px` 再加 padding，chip 高 66px 直接溢出底框
- 淡入淡出只作用在 `.sub-bg` 和 `.sub-text` 上——容器一旦 `opacity < 1` 就变成 backdrop root，
  里面 `.sub-bg` 的 `backdrop-filter` 看不到框外内容，模糊会失效

## 动画时长

`STYLE.timing`：`fadeIn 0.4` / `fadeOut 0.3` / `morph 0.4`（色带滑动、生长）、
`termSlide 0.8` / `termLine 0.3`、`cardFade 0.8`、`blur 11`（卡片背景高斯模糊半径）、
`subIn 0.2` / `subOut 0.1`。

`style.focus.ease` 控制主面板和卡片的聚焦滚动，支持 `easeInOutSine`（默认）、`easeInOutCubic`、`easeOutCubic`、`linear`。其他名称会导致构建失败。淡入淡出和色带变形仍使用 `easeInOutSine`。

## 单个工程覆盖（`script.yaml` 的 `style:`）

`style:` 会**深度合并**到 `STYLE` 上：对象逐层合并，数组整体替换。只写要改的键，不用复制整份：

```yaml
style:
  layout:
    cardBox: [140, 13, 1140, 655]   # 数组整体替换，不是逐项合并
    cardX0: 200
    cardFs: 24
  timing:
    cardFade: 0.6
```

合并后的值写进 `timeline.json` 的 `style`，渲染器和 `render.mjs` 的字体预加载都读它，不用再改别处。

常见用途：卡片默认 713px 宽、28px 字号，只放得下约 36 个字符，而真实代码一行常超过；
加宽到 1000px、字号 24 就放得下约 65 个字符。

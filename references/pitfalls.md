# 踩过的坑

按"什么时候会踩"排序。都是实测出来的，不是猜的。

## 浏览器 / CSS

- **Chrome 的 `file://` 不允许 ES module 导入**（CORS）。页面要么用经典 `<script>`，
  要么用 `bun build` 打成单文件。`render.mjs` 走的是经典脚本 + 注入 `window.__TIMELINE`。
- **`backdrop-filter` 所在的元素，祖先一旦 `opacity < 1` 就变成 backdrop root**，
  模糊只能看到框内内容。所以字幕的淡入淡出必须作用在 `.sub-bg` / `.sub-text` 上，
  容器保持 `opacity: 1`。
- **chip 继承 `line-height` 会溢出**：字幕 `line-height: 57px`，chip 再加 padding 就变 66px，
  底框只有 57px。chip 必须显式写 `line-height`。
- **绝对定位的子元素在 flex 容器里画在文字上面**（定位层在流内内容之后）。
  字幕背景、终端高亮条都要先于文字创建。
- **`z-index: -1` 的伪元素会跑到面板下面**（父元素没有 stacking context 时）。
  用 `isolation: isolate` 把 z-index 留在框内，或者干脆用子元素按 DOM 顺序叠放。
- **`backdrop-filter` 在 headless Chrome 截图里是生效的**，但只有压住内容时才看得出效果。
- **`transform` 会创建 backdrop root**：早期版本用 `transform: translateY()` 做滚动，
  色带的 backdrop-filter 就失效了；改成 `top` 就正常。

## 词法 / 排版

- **`indexOf` 算的是字符下标，tab 只算 1 个字符**，而 CSS `tab-size: 4` 展开成 4 列。
  内联框定位必须先 `replace(/\t/g, "    ")`。
- **tree-sitter 的列号是 UTF-16 码元**（和 JS 字符串下标、LSP 一致），中文注释不会错位。
- **手写正则词法器只对一门语言正确**：关键字表、块注释、原始字符串、生命周期、属性都认不出。
  要么按语言扩展，要么直接用 tree-sitter。
- **多行结构要整段高亮再按行切**，逐行高亮会把块注释、原始字符串切断。

## 渲染

- **`renderAt(t)` 必须是 t 的纯函数**，页面里不能有 CSS 动画/过渡，否则逐帧截图不确定。
- **1080p60 的帧数是 30fps 的两倍**：20 s = 1200 帧，1080p 下约 60 ms/帧 → 1–2 分钟；
  11 分钟要 40 分钟以上，用 `--shards N` 分片并行。
- **分片时帧号用全局的**，各 worker 写同一个目录（或各自编码后 `join.py --copy`），
  拼接处没有接缝。
- **字体要用具名字体**（`"JetBrains Mono"`、`"PingFang SC"`），`system-ui` 在 macOS 上量不准。
- **headless Chrome 约 0.1–0.25% 的概率把表面画成「3×3 平铺」的半成品帧**（同一个左上角区域重复九次，
  没有高亮条和字幕），单帧 16 ms，肉眼就是闪一下；之前「个别帧字幕没有高斯模糊」也是它。
  截图前等两次 rAF 能把概率降到约 1/3；连拍到连续两次 PNG 大小相差 <0.5% 才采用
  （平铺帧 PNG 小 3.5–17%，正常帧之间 <0.2%）；渲染后再按相邻帧大小复检、重拍。
  `captureBeyondViewport: false` 和各种 Chrome 参数（`--run-all-compositor-stages-before-draw`、
  `--disable-partial-raster`、`--disable-gpu`）都压不住。

## 依赖

- **tree-sitter 语法 WASM** 从 `@vscode/tree-sitter-wasm/wasm/` 取，版本要和 `web-tree-sitter` 对得上。
- **nvim-treesitter 的 `#has-ancestor?` / `#has-parent?`** web-tree-sitter 不支持，会被静默忽略。
- **语言服务器不一定装**（gopls 常见缺失）→ 自动降级，别让流程因此中断。
- **编码用 ffmpeg-skill 的 `sequence.py`**（帧序列 → 视频），不要自己拼 ffmpeg 命令；
  多段拼接用 `join.py --copy`。

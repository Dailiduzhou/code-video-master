# code-video-master

用代码生成「代码讲解视频」的 agent skill：输入一份脚本（代码 + 字幕段落 + 聚焦意图），
产出**带烧录字幕的 1080p60 视频**，以及给 TTS 用的字幕时间轴（`subtitles.srt` / `tts.srt` / `timeline.json`）。

画面是 Web 方案：逻辑舞台 1280×720，按 `deviceScaleFactor` 放大输出；语法高亮走 tree-sitter + 语言服务器语义层；
滚动、色带生长、内联框、终端面板、浮动卡片都是时间轴上的关键帧，逐帧截图后编码。TTS 不在本技能范围内。

## 安装

需要 Node.js 22.20+（`npx skills` 的要求）。在项目目录里执行：

```bash
npx skills add Dailiduzhou/code-video-master
```

交互式选择装到哪个 agent；默认装到当前项目，加 `-g` 装到用户目录。常用变体：

```bash
npx skills add Dailiduzhou/code-video-master --list          # 先看仓库里有哪些 skill，不安装
npx skills add Dailiduzhou/code-video-master -a claude-code  # 指定 agent
npx skills add Dailiduzhou/code-video-master -g -y           # 全局、非交互
npx skills add https://github.com/Dailiduzhou/code-video-master   # 完整 URL 也可以
```

项目级安装会记进 `skills-lock.json`，提交后换机器用 `npx skills install` 还原。

装完进技能目录装依赖（脚本用 bun）：

```bash
cd .agents/skills/code-video-master && bun install
```

还需要本机有 Chrome / Chromium（`CHROME_PATH` 可指定路径），以及 ffmpeg-skill（`sequence.py`）来编码。
语言服务器（rust-analyzer / clangd / gopls）可选，缺了自动降级成纯 tree-sitter。

## 用法

写一份 `script.yaml`（代码块 + 字幕段落 + 聚焦行号），然后：

```bash
bun scripts/build-highlight.mjs   <project>              # tree-sitter + 语言服务器 → 着色分段
bun scripts/build-timeline.mjs    <project>              # script.yaml → timeline.json + SRT
bun scripts/validate-timeline.mjs <project>              # 帧对齐 / 越界 / 重叠自检
bun scripts/render.mjs            <project> --shards 8   # 逐帧截图（分片并行）
python3 <ffmpeg-skill>/scripts/sequence.py --dir <project>/build/frames \
    --pattern "frame_%05d.png" --fps 60 -o <project>/out.mp4
```

完整流程和硬约束见 `SKILL.md`，`script.yaml` 的写法见 `references/timeline.md`，
版式与配色见 `references/style.md`，踩过的坑见 `references/pitfalls.md`。

## 更新与卸载

```bash
npx skills check                       # 看有没有新版本
npx skills update code-video-master    # 更新
npx skills remove code-video-master    # 卸载
```

## 配套技能

旁白用 [code-video-tts](https://github.com/Dailiduzhou/code-video-tts)：吃 `build/tts.srt`，产出 `timeline.wav`，
再把每段实测时长回灌给本技能重新对时。

## License

MIT

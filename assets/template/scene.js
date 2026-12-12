// 读 window.__TIMELINE（由 scripts/render.mjs 注入），按轨道采样。
// 所有状态都是 t 的纯函数：页面里没有 CSS 动画/过渡，所以可以逐帧确定性截图。
(() => {
  const TL = window.__TIMELINE;
  const { style, blocks, tracks } = TL;
  const L = style.layout;
  const T = style.timing;
  const F = style.focus;

  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const lerp = (a, b, k) => a + (b - a) * k;
  // 全片统一用 easeInOutSine（滚动曲线是照原片逐帧实测出来的）
  const ease = (x) => (1 - Math.cos(Math.PI * clamp01(x))) / 2;
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // ---- 样式变量 -----------------------------------------------------------
  const root = document.documentElement.style;
  const px = (v) => `${v}px`;
  for (const [k, v] of Object.entries(style.palette)) root.setProperty(`--${k}`, v);
  root.setProperty("--stage-w", px(L.stageW));
  root.setProperty("--stage-h", px(L.stageH));
  root.setProperty("--margin", px(L.margin));
  root.setProperty("--radius", px(L.radius));
  root.setProperty("--code-fs", px(L.codeFs));
  root.setProperty("--line-h", px(L.lineH));
  root.setProperty("--code-x0", px(L.codeX0));
  root.setProperty("--gutter-right", px(L.gutterRight));
  root.setProperty("--tab-size", L.tabSize);
  root.setProperty("--panel-bottom", px(L.panelBottom));
  root.setProperty("--term-top", px(L.termTop));
  root.setProperty("--term-x0", px(L.termX0));
  root.setProperty("--card-left", px(L.cardBox[0]));
  root.setProperty("--card-top", px(L.cardBox[1]));
  root.setProperty("--card-w", px(L.cardBox[2] - L.cardBox[0]));
  root.setProperty("--card-h", px(L.cardBox[3] - L.cardBox[1]));
  root.setProperty("--card-x0", px(L.cardX0 - L.cardBox[0]));
  root.setProperty("--card-fs", px(L.cardFs));
  root.setProperty("--sub-h", px(L.subH));
  root.setProperty("--sub-fs", px(L.subFs));
  root.setProperty("--sub-pad-x", px(L.subPadX));
  root.setProperty("--sub-radius", px(L.subRadius));
  root.setProperty("--chip-fs", px(L.chipFs));
  root.setProperty("--chip-h", px(L.chipH));
  root.setProperty("--chip-pad-x", px(L.chipPadX));
  root.setProperty("--chip-gap", px(L.chipGap));

  // 配色类：类名就是 palette 的键（高亮管线输出的 class 直接对应）
  const NOT_CLASS = new Set(["outer", "panel", "gut", "band", "accent", "box", "term", "chip", "text"]);
  const classCss = Object.keys(style.palette)
    .filter((k) => !NOT_CLASS.has(k))
    .map((k) => `.${k} { color: var(--${k}); }`)
    .join("\n");
  const sheet = document.createElement("style");
  sheet.textContent = classCss;
  document.head.appendChild(sheet);

  // ---- DOM -----------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const scene = $("scene");
  const codePanel = $("codePanel");
  const codeInner = $("codeInner");
  const termPanel = $("termPanel");
  const card = $("card");
  const subtitle = $("subtitle");

  function el(tag, cls, parent, style = {}) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    Object.assign(node.style, style);
    parent.appendChild(node);
    return node;
  }

  function segmentsToHTML(line, segs) {
    let out = "";
    let pos = 0;
    for (const [start, end, cls] of segs || []) {
      if (start > pos) out += esc(line.slice(pos, start));
      out += `<span class="${cls}">${esc(line.slice(start, end))}</span>`;
      pos = end;
    }
    return out + esc(line.slice(pos));
  }

  // 高亮层和内联框先建，保证画在文字下面
  function buildPanel(block, container, { top0, gutter, inlineCount = 0 }) {
    const hl = el("div", "hl", container);
    el("div", "hl-fill", hl);
    el("div", "hl-bar", hl);
    const inlineEls = Array.from({ length: inlineCount }, () => el("div", "inline", container));
    block.lines.forEach((raw, i) => {
      const line = el("div", "line", container, { top: `${top0 + i * L.lineH}px` });
      const html = segmentsToHTML(raw, block.segments[i]);
      line.innerHTML = gutter
        ? `<span class="gut">${i + 1}</span><span class="code">${html}</span>`
        : `<span class="code">${html}</span>`;
    });
    return { hl, inlineEls };
  }

  const mainInline = tracks.inline.filter((k) => k.block === "main");
  const main = buildPanel(blocks.main, codeInner, {
    top0: L.firstLineY - L.lineH / 2 - L.margin,
    gutter: true,
    inlineCount: mainInline.length,
  });

  // 卡片：每个代码块一个宿主层，各自淡入淡出（换卡片时旧内容先淡完、新内容再淡入）
  const cardTop0 = L.cardFirstY - L.lineH / 2 - L.cardBox[1];
  const cardPanels = {};
  for (const name of new Set(tracks.card.map((k) => k.block))) {
    const host = el("div", "", card, { position: "absolute", inset: "0", opacity: 0 });
    cardPanels[name] = { host, ...buildPanel(blocks[name], host, { top0: cardTop0, gutter: false }) };
  }

  // 高亮条先建，保证画在终端文字下面
  const termHl = el("div", "hl", termPanel);
  el("div", "hl-fill", termHl);
  el("div", "hl-bar", termHl);
  const termLines = (TL.terminal?.lines || []).map((text, i) => {
    const line = el("div", "line", termPanel, { top: `${L.lineH * (i + 1) - L.lineH / 2}px`, opacity: 0 });
    line.textContent = text;
    return line;
  });

  const subEls = tracks.subtitle.map((s) => {
    const node = el("div", "sub", subtitle);
    const bg = el("div", "sub-bg", node);
    const text = el("span", "sub-text", node);
    text.innerHTML = s.text
      .split(/(\{[^}]*\})/)
      .map((part) => {
        const m = /^\{([^}]*)\}$/.exec(part);
        return m ? `<code>${esc(m[1])}</code>` : esc(part);
      })
      .join("");
    return { bg, text };
  });

  // ---- 轨道采样 -----------------------------------------------------------
  const hlByBlock = {};
  for (const k of tracks.highlight) (hlByBlock[k.block] ??= []).push(k);

  function highlightState(entries, t) {
    let state = null;
    let prev = null;
    for (const k of entries || []) {
      if (t < k.at) break;
      if (k.fadeOut !== undefined) {
        state = { from: state.from, to: state.to, opacity: 1 - ease((t - k.at) / k.fadeOut) };
      } else if (k.fadeIn !== undefined) {
        state = { from: k.from, to: k.to, opacity: ease((t - k.at) / k.fadeIn) };
        prev = { from: k.from, to: k.to };
      } else if (k.morph !== undefined) {
        const u = ease((t - k.at) / k.morph);
        state = {
          from: lerp(prev.from, k.from, u),
          to: lerp(prev.to, k.to, u),
          opacity: 1,
        };
        if (u >= 1) prev = { from: k.from, to: k.to };
      }
    }
    return state;
  }

  function applyHighlight(node, entries, t, top0) {
    const s = highlightState(entries, t);
    if (!s) {
      node.style.opacity = 0;
      return;
    }
    node.style.top = `${top0 + (s.from - 1) * L.lineH}px`;
    node.style.height = `${(s.to - s.from + 1) * L.lineH}px`;
    node.style.opacity = s.opacity;
  }

  function scrollAt(t) {
    let y = 0;
    for (const k of tracks.scroll) {
      if (t < k.at) break;
      y = lerp(k.from, k.to, ease((t - k.at) / k.dur));
    }
    return y;
  }

  // 浮动卡片：内容按每张卡片自己的 in / out 关键帧取值；框只看 cardBox 轨道（换卡片时框不闪）
  function trackOpacity(list, t, block) {
    let o = 0;
    for (const k of list) {
      if ((block && k.block !== block) || t < k.at) continue;
      o = k.out ? 1 - ease((t - k.at) / k.dur) : ease((t - k.at) / k.dur);
    }
    return o;
  }

  const ADV = L.codeFs * 0.6; // JetBrains Mono 的字符前进宽度 = 0.6em

  function renderAt(t) {
    // 滚动
    codeInner.style.top = `${-scrollAt(t)}px`;

    // 主面板高亮 + 内联框
    applyHighlight(main.hl, hlByBlock.main, t, L.firstLineY - L.lineH / 2 - L.margin);
    mainInline.forEach((k, i) => {
      const node = main.inlineEls[i];
      node.style.left = `${L.codeX0 - L.margin + k.col * ADV - L.boxPad}px`;
      node.style.top = `${L.firstLineY - L.lineH / 2 - L.margin + (k.line - 1) * L.lineH}px`;
      node.style.width = `${k.len * ADV + L.boxPad * 2}px`;
      node.style.height = `${L.lineH}px`;
      node.style.opacity = Math.min(ease((t - k.at) / k.fadeIn), 1 - ease((t - k.until) / k.fadeOut));
    });

    // 终端
    const termOpen = tracks.terminal.length ? ease((t - tracks.terminal[0].at) / tracks.terminal[0].dur) : 0;
    termPanel.style.transform = `translateY(${(1 - termOpen) * (L.panelBottom - L.panelBottomOpen + 16)}px)`;
    codePanel.style.height = `${lerp(L.panelBottom - L.margin, L.panelBottomOpen - L.margin, termOpen)}px`;
    termLines.forEach((node, i) => {
      const k = tracks.terminal.find((e) => e.line === i);
      node.style.opacity = k ? ease((t - k.at) / k.dur) : 0;
    });
    const termHlKey = tracks.terminal.find((e) => e.highlight !== undefined);
    if (termHlKey) {
      termHl.style.top = `${L.lineH * termHlKey.highlight - L.lineH / 2}px`;
      termHl.style.height = `${L.lineH}px`;
      termHl.style.opacity = ease((t - termHlKey.at) / termHlKey.dur);
    } else {
      termHl.style.opacity = 0;
    }

    // 浮动卡片
    const k = trackOpacity(tracks.cardBox || [], t);
    for (const [name, p] of Object.entries(cardPanels)) {
      p.host.style.opacity = trackOpacity(tracks.card, t, name);
      applyHighlight(p.hl, hlByBlock[name], t, cardTop0);
    }
    scene.style.filter = k > 0 ? `blur(${T.blur * k}px) brightness(${lerp(1, 0.72, k)})` : "none";
    card.style.opacity = k;
    card.style.transform = `scale(${lerp(0.96, 1, k)})`;

    // 字幕：淡入淡出只作用在子元素上——容器一旦 opacity<1 就变成 backdrop root，
    // 里面 .sub-bg 的 backdrop-filter 就看不到框外内容，模糊会失效。
    tracks.subtitle.forEach((s, i) => {
      const o = Math.min(ease((t - s.from) / T.subIn), 1 - ease((t - (s.to - T.subOut)) / T.subOut));
      subEls[i].bg.style.opacity = o;
      subEls[i].text.style.opacity = o;
    });
  }

  window.renderAt = renderAt;
  window.FPS = TL.meta.fps;
  window.DURATION = TL.meta.duration;
  renderAt(0);
})();

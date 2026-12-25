// 读 window.__TIMELINE（由 scripts/render.mjs 注入），按轨道采样。
// 所有状态都是 t 的纯函数：页面里没有 CSS 动画/过渡，所以可以逐帧确定性截图。
(() => {
  const TL = window.__TIMELINE;
  const { style, blocks, tracks } = TL;
  const L = style.layout;
  const T = style.timing;

  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const lerp = (a, b, k) => a + (b - a) * k;
  // 与 scripts/build-timeline.mjs 的曲线保持一致。
  const EASING = {
    easeInOutSine: (x) => (1 - Math.cos(Math.PI * x)) / 2,
    easeInOutCubic: (x) => x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2,
    easeOutCubic: (x) => 1 - (1 - x) ** 3,
    linear: (x) => x,
  };
  const easeByName = (name) => Object.hasOwn(EASING, name) ? EASING[name] : EASING.easeInOutSine;
  const progress = (elapsed, dur) => dur > 0 ? clamp01(elapsed / dur) : Number(elapsed >= 0);
  const fade = (elapsed, dur) => EASING.easeInOutSine(progress(elapsed, dur));
  const validClass = (name) => typeof name === "string" && /^[a-zA-Z][a-zA-Z0-9-]*$/.test(name);
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // ---- 样式变量 -----------------------------------------------------------
  const root = document.documentElement.style;
  const px = (v) => `${v}px`;
  for (const [k, v] of Object.entries(style.palette)) {
    if (validClass(k)) root.setProperty(`--${k}`, v);
  }
  root.setProperty("--stage-w", px(L.stageW));
  root.setProperty("--stage-h", px(L.stageH));
  root.setProperty("--margin", px(L.margin));
  root.setProperty("--radius", px(L.radius));
  root.setProperty("--code-fs", px(L.codeFs));
  root.setProperty("--line-h", px(L.lineH));
  root.setProperty("--code-x0", px(L.codeX0));
  root.setProperty("--box-pad", px(L.boxPad));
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
  root.setProperty("--sub-y", px(L.subY));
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
    .filter((k) => validClass(k) && !NOT_CLASS.has(k))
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
      const text = esc(line.slice(start, end));
      out += validClass(cls) ? `<span class="${cls}">${text}</span>` : text;
      pos = end;
    }
    return out + esc(line.slice(pos));
  }

  function buildPanel(block, container, { top0, lineH = L.lineH, gutter = false }) {
    const hl = el("div", "hl", container);
    el("div", "hl-fill", hl);
    el("div", "hl-bar", hl);
    block.lines.forEach((raw, i) => {
      const line = el("div", "line", container, { top: `${top0 + i * lineH}px` });
      const html = segmentsToHTML(raw, block.segments[i]);
      line.innerHTML = gutter
        ? `<span class="gut">${i + 1}</span><span class="code-viewport"><span class="code">${html}</span></span>`
        : `<span class="code">${html}</span>`;
    });
    return { hl, top0, lineH };
  }

  const main = buildPanel(blocks.main, codeInner, {
    top0: L.firstLineY - L.lineH / 2 - L.margin,
    gutter: true,
  });
  // 卡片：每个代码块一个宿主层，各自淡入淡出（换卡片时旧内容先淡完、新内容再淡入）
  const textUnits = (text) => Array.from(text).reduce((n, ch) => n + (ch.codePointAt(0) <= 0x7f ? 0.6 : 1), 0);
  function legacyCardLayout(block) {
    const available = L.cardBox[2] - L.cardX0 - 16;
    const width = Math.max(0, ...block.lines.map(textUnits));
    const fs = width * L.cardFs > available ? Math.max(12, available / (width * 1.02)) : L.cardFs;
    return { fs, lineH: L.lineH, top0: L.cardFirstY - L.cardBox[1] - L.lineH / 2 };
  }

  const cardPanels = Object.create(null);
  for (const name of new Set(tracks.card.map((k) => k.block))) {
    const host = el("div", "", card, { position: "absolute", inset: "0", opacity: 0 });
    const inner = el("div", "", host, { position: "absolute", inset: "0" });
    const block = blocks[name];
    const layout = block.cardLayout ?? legacyCardLayout(block);
    host.style.setProperty("--code-fs", px(layout.fs));
    host.style.setProperty("--line-h", px(layout.lineH));
    cardPanels[name] = { host, inner, ...buildPanel(block, inner, layout) };
  }

  // 每个 terminal 段落一个独立内容组（连续 terminal 段落可切换内容，不残留上一段）
  const termSpace = Math.min(L.panelBottom, L.stageH - L.margin - L.subH) - L.termTop;
  const groups = TL.terminal?.groups ?? [TL.terminal?.lines ?? []];
  const termGroups = groups.map((lines) => {
    const host = el("div", "", termPanel, { position: "absolute", width: "100%", overflow: "hidden", opacity: 0 });
    const inner = el("div", "", host, { position: "relative" });
    const hl = el("div", "hl", inner);
    el("div", "hl-fill", hl);
    el("div", "hl-bar", hl);
    const lineNodes = lines.map((text) => {
      const line = el("div", "line", inner, { opacity: 0 });
      line.textContent = text;
      return line;
    });
    return { host, inner, hl, lineNodes, lineKeys: [] };
  });
  const termControls = [];
  for (const [i, key] of tracks.terminal.entries()) {
    const k = TL.terminal?.groups ? key : { ...key, group: 0, open: i === 0 };
    if (k.line !== undefined) termGroups[k.group].lineKeys[k.line] = k;
    else if (k.highlight !== undefined) termGroups[k.group].highlight = k;
    else termControls.push(k);
  }

  function layoutTerminal(g) {
    const lines = g.lineNodes.map((node) => node.getBoundingClientRect());
    const rows = Math.max(1, Math.floor(termSpace / L.lineH));
    const height = Math.min(g.inner.getBoundingClientRect().height, rows * L.lineH);
    g.host.style.height = px(height);
    g.host.style.top = px(Math.min(L.lineH / 2, Math.max(0, (termSpace - height) / 2)));

    const scroll = [];
    const events = [...g.lineKeys, g.highlight].filter(Boolean).sort((a, b) => a.at - b.at);
    for (const [i, k] of events.entries()) {
      const line = lines[k.line ?? (k.highlight - 1)];
      if (!line) continue;
      const top = line.top - lines[0].top;
      if (k.highlight !== undefined) {
        g.hl.style.top = px(top);
        g.hl.style.height = px(line.height);
      }
      const prev = scroll.at(-1)?.to ?? 0;
      const to = Math.max(top + line.height - height, Math.min(top, prev));
      if (to === prev) continue;
      const dur = k.dur || 1 / TL.meta.fps;
      let at = k.at;
      if (line.height > height && k.line !== undefined) {
        if (top !== prev) scroll.push({ at, from: scrollAt(scroll, at), to: top, dur });
        at = Math.min(at + dur, events[i + 1]?.at ?? Infinity);
      }
      scroll.push({ at, from: scrollAt(scroll, at), to, dur });
    }
    return scroll;
  }

  document.fonts.addEventListener("loadingdone", () => {
    for (const group of termGroups) group.scroll = null;
    panKeys = null;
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
    return { cue: s, node, bg, text };
  });

  const codeNodes = codeInner.querySelectorAll(".code");
  const mainInline = tracks.inline.map((key, i) => {
    const code = codeNodes[key.line - 1];
    const sub = subEls.find(({ cue }) => cue.from === key.at);
    const label = `inline[${i}] (${sub?.cue.id ?? key.at}) 第 ${key.line} 行`;
    if (key.block !== "main" || !code) throw new Error(`${label}: 主面板行不存在`);
    const caption = sub?.cue.plain.trim() ? sub.node : null;
    return { key, label, code, caption, box: el("span", "inline", code) };
  });

  // ---- 轨道采样 -----------------------------------------------------------
  const hlByBlock = Object.create(null);
  for (const k of tracks.highlight) (hlByBlock[k.block] ??= []).push(k);

  function highlightState(entries, t) {
    let state = null;
    for (let i = 0; i < (entries?.length ?? 0); i++) {
      const k = entries[i];
      if (t < k.at) break;
      // 在下一次打断时冻结当前状态，兼容没有 startFrom/startTo 的时间轴。
      const elapsed = Math.min(t, entries[i + 1]?.at ?? t) - k.at;
      if (k.fadeOut !== undefined) {
        if (state) state.opacity *= 1 - fade(elapsed, k.fadeOut);
      } else if (k.fadeIn !== undefined) {
        state = { from: k.from, to: k.to, opacity: fade(elapsed, k.fadeIn) };
      } else if (k.morph !== undefined) {
        const u = fade(elapsed, k.morph);
        state = {
          from: lerp(k.startFrom ?? state?.from ?? k.from, k.from, u),
          to: lerp(k.startTo ?? state?.to ?? k.to, k.to, u),
          opacity: 1,
        };
      }
    }
    return state;
  }

  function applyHighlight({ hl: node, top0, lineH }, entries, t) {
    const s = highlightState(entries, t);
    if (!s) {
      node.style.opacity = 0;
      return;
    }
    node.style.top = `${top0 + (s.from - 1) * lineH}px`;
    node.style.height = `${(s.to - s.from + 1) * lineH}px`;
    node.style.opacity = s.opacity;
  }

  function scrollAt(keys, t, block) {
    const k = keys?.findLast((k) => k.block === block && k.at <= t);
    return k ? lerp(k.from, k.to, easeByName(k.ease)(progress(t - k.at, k.dur))) : 0;
  }

  // 浮动卡片：内容按每张卡片自己的 in / out 关键帧取值；框只看 cardBox 轨道（换卡片时框不闪）
  function trackOpacity(list, t, block) {
    let o = 0;
    let prev;
    const sample = (k, time) => {
      const u = fade(time - k.at, k.dur);
      return k.out ? o * (1 - u) : u;
    };
    for (const k of list) {
      if (block !== undefined && k.block !== block) continue;
      if (t < k.at) break;
      if (prev) o = sample(prev, k.at);
      prev = k;
    }
    return prev ? sample(prev, t) : 0;
  }

  function inlineRange({ key, label, code }) {
    const raw = blocks.main.lines[key.line - 1];
    let start = key.col;
    let end = start + key.len;
    if (key.text === undefined) {
      const oldOffset = (col) => {
        let i = 0;
        while (col > 0 && i < raw.length) col -= raw[i++] === "\t" ? L.tabSize : 1;
        return col === 0 ? i : -1;
      };
      start = oldOffset(start);
      end = oldOffset(end);
    }
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const range = new Range();
    let offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const next = offset + node.length;
      if (start >= offset && start < next) range.setStart(node, start - offset);
      if (end > offset && end <= next) {
        range.setEnd(node, end - offset);
        if (range.toString() === (key.text ?? raw.slice(start, end)) && !range.collapsed) return range;
        break;
      }
      offset = next;
    }
    throw new Error(`${label}: 目标文本与框选范围不匹配，请重新构建时间轴`);
  }

  let panKeys;
  function layoutInline() {
    const keys = [];
    for (const item of mainInline) {
      const { key, code, box, label } = item;
      item.range = inlineRange(item);
      const rect = item.range.getBoundingClientRect();
      const left = rect.left - code.getBoundingClientRect().left;
      const width = rect.width + 2 * L.boxPad;
      const viewport = code.parentElement.getBoundingClientRect();
      const available = viewport.width;
      if (width > available) {
        throw new Error(`${label}: 内联框宽 ${Math.ceil(width)}px，超过可用宽度 ${available}px，请缩短选区`);
      }
      box.style.left = px(left - L.boxPad);
      box.style.width = px(width);
      const right = left + width;
      const to = right <= available ? 0 : Math.min(left, right - available + 16);
      const x = viewport.left + left - to;
      const sub = item.caption?.getBoundingClientRect();
      item.avoidSubtitle = sub && x < sub.right && x + width > sub.left;
      const dur = Math.min(key.fadeIn, (key.until - key.at) / 2);
      const from = key.at === 0 || !dur ? to : scrollAt(keys, key.at);
      keys.push({ at: key.at, from, to, dur: dur || 1 / TL.meta.fps });
      if (to) keys.push({ at: key.until, from: to, to: 0, dur: key.fadeOut || 1 / TL.meta.fps });
    }
    return keys;
  }

  function renderAt(t) {
    let termOpen = 0;
    let activeGroup = -1;
    for (const k of termControls) {
      if (t < k.at) break;
      if (k.open || k.out) {
        const u = fade(t - k.at, k.dur);
        termOpen = k.open ? u : 1 - u;
      }
      if (k.group !== undefined) activeGroup = k.group;
    }
    const bottom = lerp(L.panelBottom, L.panelBottomOpen, termOpen);
    const limit = Math.max(0, L.firstLineY - L.lineH / 2 + blocks.main.lines.length * L.lineH - bottom);
    codePanel.style.height = `${bottom - L.margin}px`;
    const y = Math.min(limit, scrollAt(tracks.scroll, t));

    // 主面板高亮 + 内联框
    applyHighlight(main, hlByBlock.main, t);
    panKeys ??= layoutInline();
    codeInner.style.setProperty("--pan-x", px(scrollAt(panKeys, t)));
    const safeBottom = Math.min(L.stageH - L.subH - 2 * L.margin, L.subY - L.subH / 2 - L.margin);
    let lift = 0;
    for (const { key: k, box, avoidSubtitle } of mainInline) {
      const opacity = Math.min(fade(t - k.at, k.fadeIn), 1 - fade(t - k.until, k.fadeOut));
      box.style.opacity = opacity;
      if (avoidSubtitle && opacity > 0 && bottom > safeBottom) {
        const boxBottom = L.firstLineY + (k.line - 0.5) * L.lineH - y;
        const overlap = Math.min(boxBottom, bottom) - safeBottom;
        lift = Math.max(lift, opacity * overlap);
      }
    }
    codeInner.style.top = px(-y - lift);

    termPanel.style.transform = `translateY(${(1 - termOpen) * (L.panelBottom - L.panelBottomOpen + 16)}px)`;
    termGroups.forEach((g, gi) => {
      const visible = gi === activeGroup && termOpen > 0;
      g.host.style.opacity = visible ? 1 : 0;
      if (!visible) return;
      g.scroll ??= layoutTerminal(g);
      g.inner.style.transform = `translateY(${-scrollAt(g.scroll, t)}px)`;
      g.lineNodes.forEach((node, i) => {
        const key = g.lineKeys[i];
        node.style.opacity = key ? fade(t - key.at, key.dur) : 0;
      });
      const hk = g.highlight;
      g.hl.style.opacity = hk ? fade(t - hk.at, hk.dur) : 0;
    });

    // 浮动卡片
    const k = trackOpacity(tracks.cardBox || [], t);
    for (const [name, p] of Object.entries(cardPanels)) {
      p.host.style.opacity = trackOpacity(tracks.card, t, name);
      p.inner.style.transform = `translateY(${-scrollAt(tracks.cardScroll, t, name)}px)`;
      applyHighlight(p, hlByBlock[name], t);
    }
    scene.style.filter = k > 0 ? `blur(${T.blur * k}px) brightness(${lerp(1, 0.72, k)})` : "none";
    card.style.opacity = k;
    card.style.transform = `scale(${lerp(0.96, 1, k)})`;

    // 字幕：淡入淡出只作用在子元素上——容器一旦 opacity<1 就变成 backdrop root，
    // 里面 .sub-bg 的 backdrop-filter 就看不到框外内容，模糊会失效。
    tracks.subtitle.forEach((s, i) => {
      const o = Math.min(fade(t - s.from, T.subIn), 1 - fade(t - (s.to - T.subOut), T.subOut));
      subEls[i].bg.style.opacity = o;
      subEls[i].text.style.opacity = o;
    });
  }

  window.checkLayout = () => {
    const errors = [];
    const available = L.stageW - 2 * L.margin;
    subEls.forEach(({ cue, text }, i) => {
      const width = text.getBoundingClientRect().width + 2 * L.subPadX;
      if (width > available || /[\r\n]/.test(cue.text)) {
        errors.push(`subtitle[${i}] (${cue.id}): 单句字幕过长或含换行（${Math.ceil(width)}px，可用 ${available}px），请拆分段落`);
      }
    });
    panKeys = layoutInline();
    const vertical = [...tracks.scroll, ...termControls.filter((k) => k.open || k.out)];
    for (const item of mainInline) {
      const { key, box, code, label, range } = item;
      const last = Math.max(key.at, key.until - 1 / TL.meta.fps);
      const fadeEnd = Math.min(key.at + key.fadeIn, last);
      const samples = new Set([last]);
      // 记录每次移动的结束点。横移和纵滚各自稳定后再查对应方向的裁剪。
      function sampleTransitions(keys) {
        let settled = key.at;
        for (const k of keys) {
          if (k.at >= last || k.at + k.dur < key.at) continue;
          const end = Math.min(k.at + k.dur, last);
          samples.add(end);
          if (k.at <= key.at && (k.open || k.out || k.from !== k.to)) settled = Math.max(settled, end);
        }
        return settled;
      }
      const ySettled = sampleTransitions(vertical);
      const xSettled = sampleTransitions(panKeys);
      const initialEnd = Math.max(fadeEnd, ySettled, xSettled);
      samples.add(initialEnd);
      if (ySettled === key.at) samples.add(fadeEnd);
      for (const t of samples) {
        renderAt(t);
        const b = box.getBoundingClientRect();
        const text = range.getBoundingClientRect();
        const panel = codePanel.getBoundingClientRect();
        const viewport = code.parentElement.getBoundingClientRect();
        if (Math.abs(b.left + L.boxPad - text.left) > 0.5 || Math.abs(b.right - L.boxPad - text.right) > 0.5 ||
            b.top > text.top + 0.5 || b.bottom < text.bottom - 0.5) {
          errors.push(`${label}: 内联框没有贴合目标文本`);
          break;
        }
        const clippedX = t >= xSettled && (b.left < viewport.left - 0.5 || b.right > viewport.right + 0.5);
        const clippedY = t >= ySettled && (b.top < panel.top - 0.5 || b.bottom > panel.bottom + 0.5);
        if (clippedX || clippedY) {
          errors.push(`${label}: ${t.toFixed(2)}s 内联框超出可见区域，请检查 focus`);
          break;
        }
        const sub = item.caption?.getBoundingClientRect();
        if (t >= initialEnd && sub && b.bottom > sub.top && b.top < sub.bottom && b.left < sub.right && b.right > sub.left) {
          errors.push(`${label}: ${t.toFixed(2)}s 内联框被字幕遮挡`);
          break;
        }
      }
    }
    renderAt(0);
    return errors;
  };

  window.renderAt = renderAt;
  window.FPS = TL.meta.fps;
  window.DURATION = TL.meta.duration;
  if (!mainInline.length) renderAt(0);
})();

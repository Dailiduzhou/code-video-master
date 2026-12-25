import { expect, test } from "bun:test";
import { buildTimeline } from "../scripts/build-timeline.mjs";
import { checkLayout, closePage, openPage } from "../scripts/scene-page.mjs";

function timeline(lines, segments, style = {}) {
  const main = { lines, segments: lines.map((line) => [[0, 2, "kw"], [2, line.length, "str"]]) };
  return buildTimeline({
    highlight: { blocks: { main } },
    script: {
      style: { ...style, layout: { tabSize: 8, ...style.layout } },
      segments: segments.map((s, i) => ({ id: `s${i}`, duration: 2, text: "检查 {inline} 的位置", ...s })),
    },
  });
}

test("inline 不回退到别的行或同一行的第一个匹配", () => {
  const build = (inline) => timeline(["one", "foo + foo"], [{ inline }]);
  expect(() => build({ line: 1, text: "foo" })).toThrow("不在第 1 行");
  expect(() => build("foo")).toThrow("occurrence");
  expect(build({ line: 2, text: "foo", occurrence: 2 }).tracks.inline[0].col).toBe(6);
});

test("跨着色节点和 Tab 的选区跟随横滚，行号固定，倒序取帧一致", async () => {
  const lines = ["ab\t中文🚀 结果", "ab\t" + "列名_".repeat(35) + "right()"];
  const tl = timeline(lines, [{ inline: "ab\t中文" }, { inline: "right()" }, {}]);
  const handle = await openPage(tl);
  try {
    const frames = await handle.page.evaluate(() => [1, 2.2, 3, 5, 3].map((t) => {
      window.renderAt(t);
      return {
        x: document.querySelector(".code").getBoundingClientRect().x,
        gutter: document.querySelector(".gut").getBoundingClientRect().right,
        right: document.querySelectorAll(".inline")[1].getBoundingClientRect().right,
      };
    }));
    const [start, mid, end, reset, seek] = frames;
    expect(start.x).toBeGreaterThan(mid.x);
    expect(mid.x).toBeGreaterThan(end.x);
    expect(end.gutter).toBe(start.gutter);
    expect(end.right).toBeLessThanOrEqual(tl.style.layout.stageW - tl.style.layout.margin);
    expect(reset).toEqual(start);
    expect(seek).toEqual(end);
    await handle.page.addStyleTag({ content: ".inline { margin-left: 8px }" });
    const errors = await handle.page.evaluate(() => window.checkLayout());
    expect(errors.join("\n")).toContain("内联框没有贴合目标文本");
  } finally {
    await closePage(handle);
  }
}, 15000);

test("末行选区避开字幕，终端长行保持原字号并整条高亮", async () => {
  const lines = [...Array(20).fill("//"), " ".repeat(25) + "bottom()"];
  const tl = timeline(lines, [
    { inline: "bottom()" },
    { terminal: { lines: ["$ run", "x".repeat(100), "done"], highlight: 2 } },
  ]);
  const handle = await openPage(tl);
  try {
    const metrics = await handle.page.evaluate(() => {
      window.renderAt(1);
      const bottom = document.querySelector(".inline").getBoundingClientRect().bottom;
      const top = document.querySelector(".sub").getBoundingClientRect().top;
      window.renderAt(3.9);
      const line = document.querySelectorAll("#termPanel .line")[1];
      const hl = document.querySelector("#termPanel .hl").getBoundingClientRect();
      return [bottom < top, getComputedStyle(line).fontSize, line.offsetHeight, hl.height, hl.top === line.getBoundingClientRect().top];
    });
    const { codeFs, lineH } = tl.style.layout;
    expect(metrics).toEqual([true, `${codeFs}px`, 2 * lineH, 2 * lineH, true]);
  } finally {
    await closePage(handle);
  }
}, 15000);

test("实际排版拒绝超宽字幕、超宽选区和不可见的内联框", async () => {
  const sub = timeline(["ok"], [{ text: "测".repeat(50) }, { text: "{abcdefgh}".repeat(9) }]);
  await expect(checkLayout(sub)).rejects.toThrow(/s0[\s\S]*s1/);
  const text = "x".repeat(100);
  await expect(checkLayout(timeline([text], [{ inline: text }]))).rejects.toThrow("内联框宽");
  const hidden = timeline([...Array(30).fill("//"), "target"], [{ focus: { from: 1 }, inline: "target" }]);
  await expect(checkLayout(hidden)).rejects.toThrow("超出可见区域");
}, 15000);

test("终端先滑入时等纵滚完成再检查，延迟聚焦不能掩盖初始裁剪", async () => {
  const lines = [...Array(30).fill("//"), "target"];
  const tl = timeline(lines, [{}, { terminal: { lines: ["ok"] }, inline: "target" }], {
    timing: { termSlide: 0.2 },
  });
  expect(tl.tracks.scroll[0].dur).toBeGreaterThan(tl.tracks.terminal[0].dur);
  await checkLayout(tl);
  const delayed = timeline(lines, [{ focus: { at: 0.8, from: 31 }, inline: "target" }]);
  await expect(checkLayout(delayed)).rejects.toThrow(/inline.*超出可见区域/);
}, 15000);

test("字幕中心跟随 subY，线性滚动在四分之一处走过四分之一距离", async () => {
  const tl = timeline(Array(50).fill("code"), [{ focus: { from: 25, at: 0.5 } }], {
    layout: { subY: 580 }, focus: { ease: "linear" },
  });
  const handle = await openPage(tl);
  try {
    const [key] = tl.tracks.scroll;
    const metrics = await handle.page.evaluate((t) => {
      window.renderAt(t);
      const sub = document.querySelector("#subtitle").getBoundingClientRect();
      return {
        center: sub.top + sub.height / 2,
        scroll: -parseFloat(getComputedStyle(document.querySelector("#codeInner")).top),
      };
    }, key.at + key.dur / 4);
    expect(metrics.center).toBe(tl.style.layout.subY);
    expect(metrics.scroll).toBeCloseTo(key.from + (key.to - key.from) / 4, 1);
  } finally {
    await closePage(handle);
  }
}, 15000);

test("非法 palette 键和 token 类名不注入样式或属性，未着色代码继承 --id", async () => {
  const key = "bad {} #stage { --injected: yes } .bad";
  const tl = timeline(["plain text"], [{}], { palette: { [key]: "red" } });
  tl.blocks.main.segments = [[[0, 5, 'kw" data-injected="yes']]];
  const handle = await openPage(tl);
  try {
    const result = await handle.page.evaluate(() => {
      const code = document.querySelector("#codeInner .line .code");
      const probe = document.createElement("span");
      probe.style.color = "var(--id)";
      document.body.appendChild(probe);
      return {
        text: code.textContent,
        children: code.childElementCount,
        injected: !!document.querySelector("[data-injected]"),
        css: getComputedStyle(document.querySelector("#stage")).getPropertyValue("--injected"),
        color: getComputedStyle(code).color,
        id: getComputedStyle(probe).color,
      };
    });
    expect(result.text).toBe("plain text");
    expect(result.children).toBe(0);
    expect(result.injected).toBe(false);
    expect(result.css).toBe("");
    expect(result.color).toBe(result.id);
    expect(result.color).not.toBe("rgb(0, 0, 0)");
  } finally {
    await closePage(handle);
  }
}, 15000);

test("短段落结束后内联框从实际透明度单调淡出，倒序取帧一致", async () => {
  const text = 'foo("</script> # % 中文")';
  const tl = timeline([text], [{ duration: 0.1 }, { duration: 0.1, inline: "foo" }, {}]);
  const handle = await openPage(tl);
  try {
    const { source, opacity } = await handle.page.evaluate(() => {
      const box = document.querySelector(".inline");
      const opacity = [0, 0.1, 0.2, 0.21, 0.25, 0.35, 0.5, 0.2].map((t) => {
        window.renderAt(t);
        return Number(box.style.opacity);
      });
      return { source: document.querySelector(".code").textContent, opacity };
    });
    expect(source).toBe(text);
    expect(opacity.slice(0, 2)).toEqual([0, 0]);
    const fadeOut = opacity.slice(2, -1);
    expect(fadeOut[0]).toBeCloseTo((1 - Math.cos(Math.PI / 4)) / 2);
    for (let i = 1; i < fadeOut.length; i++) expect(fadeOut[i]).toBeLessThan(fadeOut[i - 1]);
    expect(fadeOut.at(-1)).toBe(0);
    expect(opacity.at(-1)).toBe(fadeOut[0]);
  } finally {
    await closePage(handle);
  }
}, 15000);

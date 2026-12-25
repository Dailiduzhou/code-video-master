import { expect, test } from "bun:test";
import { buildTimeline } from "../scripts/build-timeline.mjs";
import { checkLayout, closePage, openPage } from "../scripts/scene-page.mjs";

function timeline(lines, segments) {
  const main = { lines, segments: lines.map((line) => [[0, 2, "kw"], [2, line.length, "str"]]) };
  return buildTimeline({
    highlight: { blocks: { main } },
    script: {
      style: { layout: { tabSize: 8 } },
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
    expect(end.right).toBeLessThanOrEqual(1272);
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
  const handle = await openPage(timeline(lines, [
    { inline: "bottom()" },
    { terminal: { lines: ["$ run", "x".repeat(100), "done"], highlight: 2 } },
  ]));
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
    expect(metrics).toEqual([true, "27.75px", 84, 84, true]);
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

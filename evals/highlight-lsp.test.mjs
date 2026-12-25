import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { Language, Parser } from "web-tree-sitter";
import { highlightBlock, readBlock } from "../scripts/build-highlight.mjs";
import { requestTokens } from "../scripts/lsp.mjs";

function frame(message) {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}
const legend = { tokenTypes: ["变量🚀", "method"], tokenModifiers: ["readonly", "定义"] };
const init = { id: 1, result: { capabilities: { semanticTokensProvider: { legend } } } };

async function request(onMessage, timeoutMs = 1000) {
  let root;
  function spawnFn(server, args, { cwd }) {
    root = cwd;
    expect(existsSync(join(cwd, "main.cpp"))).toBe(true);
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { proc.emit("close", 0); },
    });
    proc.stdin.on("data", (chunk) => {
      const [header, body] = chunk.toString().split("\r\n\r\n");
      expect(header).toBe("Content-Length: " + Buffer.byteLength(body));
      onMessage(JSON.parse(body), proc);
    });
    return proc;
  }
  try {
    return await requestTokens({ lang: "cpp", code: "你好.run();\nrun();", server: "mock", spawnFn, timeoutMs });
  } finally {
    expect(basename(root)).toStartWith("cvm-");
    expect(existsSync(root)).toBe(false);
  }
}

test("逐字节 UTF-8 和合并消息，服务端同 ID 请求不抢 initialize 响应", async () => {
  const replies = [];
  const tokens = await request((msg, proc) => {
    if (msg.method === "initialize") {
      proc.stdout.write(frame({ id: 1, method: "workspace/configuration", params: {} }));
      for (const byte of frame(init)) proc.stdout.write(Buffer.from([byte]));
    } else if (msg.error) {
      replies.push([msg.id, msg.error.code]);
    } else if (msg.method === "textDocument/semanticTokens/full") {
      proc.stdout.write(Buffer.concat([
        frame({ method: "window/logMessage", params: { message: "准备完成" } }),
        frame({ id: msg.id, result: { data: [0, 0, 2, 0, 3, 0, 3, 3, 1, 0, 1, 0, 3, 1, 2] } }),
      ]));
    }
  });
  expect(replies).toEqual([[1, -32601]]);
  expect(tokens).toEqual([
    { line: 1, col: 0, len: 2, type: "变量🚀", mods: ["readonly", "定义"] },
    { line: 1, col: 3, len: 3, type: "method", mods: [] },
    { line: 2, col: 0, len: 3, type: "method", mods: ["定义"] },
  ]);
});

test("stdin EPIPE 拒绝等待中的请求，无未捕获的流错误", async () => {
  await expect(request((msg, proc) => {
    setImmediate(() => proc.stdin.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" })));
  })).rejects.toThrow("EPIPE");
});

test("spawn ENOENT 仍清理临时项目", async () => {
  let root;
  const spawnFn = (_, args, { cwd }) => {
    root = cwd;
    throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  };
  await expect(requestTokens({ server: "mock", lang: "go", code: "package main", spawnFn }))
    .rejects.toThrow("ENOENT");
  expect(basename(root)).toStartWith("cvm-");
  expect(existsSync(root)).toBe(false);
});

test("initialize 无响应时遵守 timeoutMs", async () => {
  const start = performance.now();
  await expect(request(() => {}, 60)).rejects.toThrow("initialize 超时");
  expect(performance.now() - start).toBeLessThan(300);
});

test("初始化与空结果轮询共享截止时间", async () => {
  let polls = 0;
  const start = performance.now();
  const tokens = await request((msg, proc) => {
    if (msg.method === "initialize") setTimeout(() => proc.stdout.write(frame(init)), 150);
    if (msg.method === "textDocument/semanticTokens/full") {
      polls++;
      proc.stdout.write(frame({ id: msg.id, result: { data: [] } }));
    }
  }, 300);
  const elapsed = performance.now() - start;
  expect(polls).toBe(1);
  expect(tokens).toEqual([]);
  expect(elapsed).toBeGreaterThanOrEqual(290);
  expect(elapsed).toBeLessThan(425);
});

test("项目边界按真实路径检查，显式授权可读外部文件", () => {
  const root = mkdtempSync(join(tmpdir(), "blocks-"));
  try {
    const project = join(root, "project");
    mkdirSync(project);
    writeFileSync(join(root, "outside.cpp"), "int x;");
    symlinkSync("../outside.cpp", join(project, "link.cpp"));
    for (const file of ["../outside.cpp", "link.cpp"]) {
      const decl = { lang: "cpp", file };
      expect(() => readBlock(project, decl, "main")).toThrow("超出项目目录");
      expect(readBlock(project, decl, "main", { allowExternal: true }).code).toBe("int x;");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function classes(code, lang) {
  const block = await highlightBlock(code, lang, { semantic: false });
  expect(block.semantic).toBe(false);
  const colors = Array(code.length).fill(null);
  for (const [start, end, cls] of block.segments[0]) colors.fill(cls, start, end);
  return (text) => {
    const i = code.indexOf(text);
    expect(i).toBeGreaterThanOrEqual(0);
    return [...new Set(colors.slice(i, i + text.length))];
  };
}

test("C++ 字段、普通方法和模板方法", async () => {
  const color = await classes("int f(A a) { return a.value + a.run(); }", "cpp");
  expect(color("value")).toEqual(["field"]);
  expect(color("run")).toEqual(["fn"]);
  const template = await classes("int f(A a) { return a.get<int>(); }", "cpp");
  expect(template("get")).toEqual(["fn"]);
});

test("Rust 范围不是字段，宏参数中的字段与方法分别着色", async () => {
  const range = await classes("let x = 0..n;", "rust");
  expect(range("n")).not.toContain("field");
  const color = await classes('println!("{}", self.foo.bar());', "rust");
  expect(color("foo")).toEqual(["field"]);
  expect(color("bar")).toEqual(["fn"]);
});

test("YAML 字符串与注释保持完整颜色", async () => {
  const color = await classes('msg: "value 123 true" # 456 false', "yaml");
  expect(color('"value 123 true"')).toEqual(["str"]);
  expect(color("# 456 false")).toEqual(["com"]);
});

test("Dockerfile FROM 识别构建选项、完整镜像和阶段名", async () => {
  const color = await classes("FROM --platform=linux/amd64 alpine:3.20 AS build", "dockerfile");
  expect(color("FROM")).toEqual(["kw"]);
  expect(color("--platform")).toEqual(["attr"]);
  expect(color("alpine:3.20")).toEqual(["type"]);
  expect(color("AS")).toEqual(["kw"]);
  expect(color("build")).toEqual(["label"]);
});

test("Go 示例使用真实 Tab，语法树无 ERROR", async () => {
  const code = readFileSync(join(import.meta.dir, "fixtures/go-defer/main.go"), "utf8");
  expect(code).toContain("\t");
  expect(code).not.toContain("\\t");
  await Parser.init();
  const lang = await Language.load(join(import.meta.dir, "../node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-go.wasm"));
  const parser = new Parser();
  parser.setLanguage(lang);
  const tree = parser.parse(code);
  try {
    expect(tree.rootNode.descendantsOfType("ERROR")).toHaveLength(0);
    expect(tree.rootNode.hasError).toBe(false);
  } finally {
    tree.delete();
    parser.delete();
  }
});

// 最小 LSP 客户端：向语言服务器要 semanticTokens。
//   rust-analyzer（Rust） / clangd（C++） / gopls（Go）
// 服务器不存在、超时、崩溃或消息解析失败都返回空数组，调用方据此降级到纯 tree-sitter。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TOKEN_TYPES = [
  "namespace", "type", "class", "enum", "interface", "struct", "typeParameter",
  "parameter", "variable", "property", "enumMember", "event", "function", "method",
  "macro", "keyword", "modifier", "comment", "string", "number", "regexp", "operator",
  "decorator",
];
const TOKEN_MODIFIERS = [
  "declaration", "definition", "readonly", "static", "deprecated", "abstract",
  "async", "modification", "documentation", "defaultLibrary",
];
// 语言服务器可能带自己的扩展 token 类型，先声明一份全集，避免被服务端拒绝
const EXTRA_TYPES = [
  "attributeBracket", "generic", "lifetime", "selfKeyword", "const", "mutable",
  "unresolvedReference", "intrusiveLifetime", "angle",
];

const SERVER = { rust: "rust-analyzer", cpp: "clangd", go: "gopls" };
const REL_PATH = { rust: "src/main.rs", cpp: "main.cpp", go: "main.go" };
const LANGUAGE_ID = { rust: "rust", cpp: "cpp", go: "go" };
const REQUEST_TIMEOUT_MS = 15000;

// 把代码落成一个临时工程，服务器才有项目上下文
function makeProject(lang, code) {
  const dir = mkdtempSync(path.join(tmpdir(), "cvm-"));
  if (lang === "rust") {
    mkdirSync(path.join(dir, "src"));
    writeFileSync(
      path.join(dir, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
    );
  }
  const rel = REL_PATH[lang];
  if (!rel) throw new Error(`没有 ${lang} 的工程模板`);
  if (rel.includes("/")) mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), code);
  return { root: dir, relPath: rel };
}

async function requestTokens({ server, lang, code, timeoutMs }) {
  const { root, relPath } = makeProject(lang, code);
  const proc = spawn(server, [], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  const spawned = await new Promise((resolve) => {
    proc.on("error", () => resolve(false));
    proc.on("spawn", () => resolve(true));
  });
  if (!spawned) throw new Error("服务器不可用");

  let buf = Buffer.alloc(0);
  const waiters = new Map();
  let dead = null;
  const fail = (why) => {
    dead = new Error(why);
    for (const [, resolve] of waiters) resolve({ error: dead });
    waiters.clear();
  };
  proc.on("exit", (code) => fail(`进程退出（${code}）`));
  proc.on("error", (e) => fail(`进程错误（${e.message}）`));

  proc.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const header = /Content-Length: (\d+)/i.exec(buf.slice(0, idx).toString());
      if (!header) {
        buf = buf.slice(idx + 4);
        continue;
      }
      const len = Number(header[1]);
      // 消息体可能分片到齐，没收全就等下一块
      if (buf.length < idx + 4 + len) return;
      const body = buf.slice(idx + 4, idx + 4 + len).toString();
      buf = buf.slice(idx + 4 + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      if (msg.id !== undefined && waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      }
    }
  });
  proc.stderr.on("data", () => {});

  let nextId = 1;
  const send = (method, params) => {
    if (dead) return Promise.resolve({ error: dead });
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    proc.stdin.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        resolve({ error: new Error(`${method} 超时`) });
      }, REQUEST_TIMEOUT_MS);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };
  const notify = (method, params) => {
    if (dead) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    proc.stdin.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
  };

  try {
    const init = await send("initialize", {
      processId: process.pid,
      rootUri: `file://${root}`,
      capabilities: {
        textDocument: {
          semanticTokens: {
            requests: { full: true },
            tokenTypes: [...TOKEN_TYPES, ...EXTRA_TYPES],
            tokenModifiers: TOKEN_MODIFIERS,
            formats: ["relative"],
          },
        },
      },
    });
    if (init.error) throw init.error;
    const legend = init.result?.capabilities?.semanticTokensProvider?.legend;
    if (!legend) return [];

    notify("initialized", {});
    const uri = `file://${path.join(root, relPath)}`;
    notify("textDocument/didOpen", {
      textDocument: { uri, languageId: LANGUAGE_ID[lang], version: 1, text: code },
    });

    const deadline = Date.now() + timeoutMs;
    let data = null;
    while (Date.now() < deadline) {
      const res = await send("textDocument/semanticTokens/full", { textDocument: { uri } });
      if (res.error) throw res.error;
      if (res.result?.data?.length) {
        data = res.result.data;
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!data) return [];

    // 相对编码 -> 绝对位置（行列都是 UTF-16 码元，和 JS 字符串下标一致）
    const out = [];
    let line = 0;
    let start = 0;
    for (let i = 0; i < data.length; i += 5) {
      const [dl, ds, len, typeIdx, modMask] = data.slice(i, i + 5);
      line += dl;
      start = dl === 0 ? start + ds : ds;
      out.push({
        line: line + 1,
        col: start,
        len,
        type: legend.tokenTypes[typeIdx],
        mods: legend.tokenModifiers.filter((_, b) => modMask & (1 << b)),
      });
    }
    return out;
  } finally {
    proc.kill();
  }
}

export async function semanticTokens({ lang, code, timeoutMs = 60000 }) {
  const server = SERVER[lang];
  if (!server) return [];
  try {
    return await requestTokens({ server, lang, code, timeoutMs });
  } catch (e) {
    console.error(`[lsp] ${server} 不可用（${e.message}），${lang} 降级为纯 tree-sitter`);
    return [];
  }
}

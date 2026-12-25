// 最小 LSP 客户端：向语言服务器要 semanticTokens。
//   rust-analyzer（Rust） / clangd（C++） / gopls（Go）
// 服务器不存在、超时、崩溃或消息解析失败都返回空数组，调用方据此降级到纯 tree-sitter。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
const MAX_HEADER_BYTES = 8192;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

// 把代码落成一个临时工程，服务器才有项目上下文
function makeProject(dir, lang, code) {
  if (lang === "rust") {
    writeFileSync(
      path.join(dir, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
    );
  }
  const rel = REL_PATH[lang];
  if (!rel) throw new Error(`没有 ${lang} 的工程模板`);
  if (rel.includes("/")) mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), code);
  return rel;
}

function createClient(proc, deadline) {
  let buf = Buffer.alloc(0);
  const waiters = new Map();
  let dead = null;
  const fail = (error) => {
    if (dead) return;
    dead = error;
    for (const resolve of waiters.values()) resolve({ error: dead });
    waiters.clear();
  };
  proc.on("error", fail);
  proc.once("close", (code) => fail(new Error(`进程退出（${code}）`)));
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) stream.on("error", fail);
  proc.stdout.once("end", () => fail(new Error("语言服务器输出流已关闭")));

  const write = (message) => {
    if (dead || proc.stdin.destroyed || !proc.stdin.writable) {
      // Bun 在 spawn 失败时先返回关闭的管道，下一轮才发出 ENOENT。
      if (!dead) setImmediate(() => fail(new Error("语言服务器输入流已关闭")));
      return;
    }
    try {
      const payload = JSON.stringify({ jsonrpc: "2.0", ...message });
      proc.stdin.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`, (err) => {
        if (err) fail(err);
      });
    } catch (err) {
      fail(err);
    }
  };

  proc.stdout.on("data", (chunk) => {
    if (dead) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      const idx = buf.indexOf("\r\n\r\n");
      if (idx > MAX_HEADER_BYTES || (idx < 0 && buf.length > MAX_HEADER_BYTES + 3)) {
        return fail(new Error("LSP 消息头过长"));
      }
      if (idx < 0) return;
      const headers = buf.subarray(0, idx).toString().split("\r\n");
      const lengths = headers.filter((h) => /^Content-Length:/i.test(h));
      const match = lengths.length === 1 && /^Content-Length:[ \t]*(\d+)[ \t]*$/i.exec(lengths[0]);
      const len = match ? Number(match[1]) : NaN;
      if (!Number.isSafeInteger(len) || len > MAX_BODY_BYTES) {
        return fail(new Error("LSP Content-Length 无效或超过 64 MiB"));
      }
      // 消息体可能分片到齐，没收全就等下一块
      if (buf.length < idx + 4 + len) return;
      const body = buf.subarray(idx + 4, idx + 4 + len).toString();
      buf = buf.subarray(idx + 4 + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== "object" || msg.id === undefined) continue;
      // 客户端和服务端各自分配请求 ID，两边可能同时使用同一个数字。
      if (msg.method !== undefined) {
        write({ id: msg.id, error: { code: -32601, message: "Method not supported" } });
      } else if ("result" in msg || "error" in msg) {
        waiters.get(msg.id)?.(msg);
        waiters.delete(msg.id);
      }
    }
  });
  proc.stderr.on("data", () => {});

  let nextId = 1;
  const send = (method, params) => {
    if (dead) return Promise.resolve({ error: dead });
    const remaining = deadline - Date.now();
    const timeout = () => ({ error: new Error(`${method} 超时`) });
    if (remaining <= 0) return Promise.resolve(timeout());
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        resolve(timeout());
      }, Math.min(REQUEST_TIMEOUT_MS, remaining));
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      write({ id, method, params });
    });
  };
  return { send, notify: (method, params) => write({ method, params }) };
}

async function stopServer(proc, closed) {
  for (const [signal, delay] of [["SIGTERM", 1500], ["SIGKILL", 500]]) {
    try {
      proc.kill(signal);
    } catch {
      // 进程可能已经退出，仍等 close 确认管道已关闭。
    }
    let timer;
    try {
      const timeout = new Promise((resolve) => { timer = setTimeout(resolve, delay, false); });
      if (await Promise.race([closed, timeout])) return;
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function requestTokens({ server, lang, code, timeoutMs = 60000, spawnFn = spawn }) {
  const deadline = Date.now() + timeoutMs;
  let root, proc, closed;
  try {
    root = mkdtempSync(path.join(tmpdir(), "cvm-"));
    const relPath = makeProject(root, lang, code);
    proc = spawnFn(server, [], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    closed = new Promise((resolve) => proc.once("close", () => {
      proc = null;
      resolve(true);
    }));
    const { send, notify } = createClient(proc, deadline);
    const init = await send("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(root).href,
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
    if (!Array.isArray(legend?.tokenTypes) || !Array.isArray(legend.tokenModifiers)) return [];

    notify("initialized", {});
    const uri = pathToFileURL(path.join(root, relPath)).href;
    notify("textDocument/didOpen", {
      textDocument: { uri, languageId: LANGUAGE_ID[lang], version: 1, text: code },
    });

    let data = null;
    while (Date.now() < deadline) {
      const res = await send("textDocument/semanticTokens/full", { textDocument: { uri } });
      if (res.error) throw res.error;
      if (res.result?.data != null && !Array.isArray(res.result.data)) return [];
      if (res.result?.data?.length) {
        data = res.result.data;
        break;
      }
      await new Promise((r) => setTimeout(r, Math.min(400, Math.max(0, deadline - Date.now()))));
    }
    if (!data) return [];

    // 相对编码 -> 绝对位置（行列都是 UTF-16 码元，和 JS 字符串下标一致）
    const out = [];
    let line = 0;
    let start = 0;
    for (let i = 0; i + 5 <= data.length; i += 5) {
      const [dl, ds, len, typeIdx, modMask] = data.slice(i, i + 5);
      if (!Number.isSafeInteger(dl) || dl < 0 || !Number.isSafeInteger(ds) || ds < 0) break;
      line += dl;
      start = dl === 0 ? start + ds : ds;
      const type = legend.tokenTypes[typeIdx];
      if (!Number.isInteger(typeIdx) || typeof type !== "string" || !Number.isSafeInteger(len) || len <= 0) continue;
      out.push({
        line: line + 1,
        col: start,
        len,
        type,
        mods: legend.tokenModifiers.filter((_, b) => modMask & (1 << b)),
      });
    }
    return out;
  } finally {
    try {
      if (proc) await stopServer(proc, closed);
    } finally {
      if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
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

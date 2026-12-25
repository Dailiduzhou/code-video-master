#!/usr/bin/env bun
// 读 <project>/script.yaml 里声明的代码块，用 tree-sitter（语法层）+ 语言服务器（语义层）
// 算出每行的着色分段。
//   bun scripts/build-highlight.mjs <project-dir> [--allow-external]
// 产物：<project>/build/highlight.json
import { Language, Parser, Query } from "web-tree-sitter";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticTokens } from "./lsp.mjs";
import { parseArgs, runCli } from "./cli.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.join(here, "..");
const QUERY_DIR = path.join(skillRoot, "assets", "queries");
const WASM_DIR = path.join(skillRoot, "node_modules/@vscode/tree-sitter-wasm/wasm");

// nvim-treesitter 的 `; inherits: c` —— 继承的查询先加载，子语言的模式靠后（优先级更高）
const QUERY_FILES = {
  rust: ["rust.scm"],
  cpp: ["c.scm", "cpp.scm"],
  go: ["go.scm"],
};
const GRAMMAR = {
  rust: "tree-sitter-rust.wasm",
  cpp: "tree-sitter-cpp.wasm",
  go: "tree-sitter-go.wasm",
};

// nvim-treesitter 捕获名 → 配色类（配色在 assets/template/index.html 里）
export const TS_CLASS = {
  keyword: "kw",
  "keyword.type": "kw-type",
  "keyword.modifier": "kw-modifier",
  "keyword.import": "kw-import",
  "keyword.coroutine": "kw-coroutine",
  "keyword.exception": "kw-exception",
  "keyword.directive": "kw-directive",
  "keyword.directive.define": "kw-directive",
  // 控制流关键字：查询里分成 conditional / repeat / return / debug，映射漏了它们就整段不上色
  "keyword.conditional": "kw",
  "keyword.conditional.ternary": "kw",
  "keyword.repeat": "kw",
  "keyword.return": "kw",
  "keyword.debug": "kw",
  "keyword.operator": "op",
  "keyword.function": "kw",
  type: "type",
  "type.builtin": "type-builtin",
  "type.definition": "type",
  constructor: "type",
  variable: "var",
  "variable.member": "field",
  "variable.parameter": "param",
  "variable.builtin": "self",
  property: "field",
  constant: "const",
  "constant.builtin": "const",
  "constant.macro": "macro",
  boolean: "const",
  function: "fn",
  "function.call": "fn",
  "function.method": "fn",
  "function.method.call": "fn",
  "function.builtin": "fn",
  "function.macro": "macro",
  macro: "macro",
  string: "str",
  "string.special": "str",
  "string.special.symbol": "str",
  "string.regex": "str",
  "string.regexp": "str",
  "string.escape": "str",
  character: "str",
  "character.special": "str",
  escape: "str",
  number: "num",
  float: "num",
  "number.float": "num",
  comment: "com",
  "comment.documentation": "com",
  "punctuation.delimiter": "pun",
  "punctuation.bracket": "pun",
  "punctuation.special": "pun",
  operator: "op",
  attribute: "attr",
  "attribute.builtin": "attr",
  label: "label",
  module: "module",
  namespace: "namespace",
};

// 语言服务器语义 token 类型 → 配色类
export const SEM_CLASS = {
  namespace: "module",
  type: "type",
  class: "type",
  enum: "type",
  interface: "type",
  struct: "type",
  typeParameter: "type",
  generic: "type",
  parameter: "param",
  variable: "var",
  property: "field",
  field: "field",
  enumMember: "const",
  event: "fn",
  function: "fn",
  method: "fn",
  macro: "macro",
  keyword: "kw",
  modifier: "kw-modifier",
  comment: "com",
  string: "str",
  number: "num",
  regexp: "str",
  operator: "op",
  decorator: "attr",
  attributeBracket: "attr",
  lifetime: "lifetime",
  selfKeyword: "self",
  const: "var", // rust-analyzer 的 const 是「不可变绑定」，不是 const 关键字
  mutable: "kw-modifier",
};

// 语义层不覆盖关键字：@keyword.type / @keyword.modifier 这种细粒度分类只有语法层有，
// 而语言服务器把 pub / struct / fn / let 全标成 keyword。
const KEEP_SYNTAX_TYPE = new Set(["keyword", "modifier"]);
// 语法层已经给出更具体分类的位置，语义层不覆盖：
// 内建类型（rust-analyzer 把 usize/str 也标成 namespace）、self（表达式位置被标成 const）、
// 常量、字面量、注释、生命周期。
const KEEP_SYNTAX_CLASS = new Set([
  "type-builtin", "self", "str", "num", "com", "lifetime",
]);
// 语法层的函数调用 / 宏 / 字段 / 常量比语义层「解析不出来」的结果更可信：
// 节选代码里 rust-analyzer 会把方法调用和字段访问报成 namespace / variable，这时别把 fn / field 降级；
// 真正的常量（MAX_SIZE）语义层只报 const → var，也要保住语法层的 const
const STRONG_SYNTAX_CLASS = new Set(["fn", "macro", "field", "const"]);
const WEAK_SEM_CLASS = new Set(["module", "var", "param", "const", "field"]);

// web-tree-sitter 已处理 match?、eq? 等内置谓词，剩下的结构检查要按整条匹配执行。
function matchesContext(captures, { operator, operands }) {
  const kind = /^(not-)?has-(parent|ancestor)\?$/.exec(operator);
  if (!kind) return true;
  const [target, ...types] = operands;
  const capture = captures.find((c) => c.name === target.name);
  if (!capture) return false;
  const negative = Boolean(kind[1]);
  for (let p = capture.node.parent; p; p = p.parent) {
    if (types.some((t) => t.value === p.type)) return !negative;
    if (kind[2] === "parent") break;
  }
  return negative;
}

let parserReady;
const languages = new Map();

async function loadLanguage(lang) {
  if (!Object.hasOwn(GRAMMAR, lang)) throw new Error(`没有 ${lang} 的 tree-sitter 语法`);
  parserReady ??= Parser.init();
  await parserReady;
  if (!languages.has(lang)) {
    // 并行请求共享加载过程；加载失败时允许下一次重试。
    const loading = Language.load(path.join(WASM_DIR, GRAMMAR[lang])).catch((err) => {
      languages.delete(lang);
      throw err;
    });
    languages.set(lang, loading);
  }
  return languages.get(lang);
}

async function tsCaptures(code, lang) {
  const language = await loadLanguage(lang);
  let src = QUERY_FILES[lang]
    .map((f) => readFileSync(path.join(QUERY_DIR, f), "utf8"))
    .join("\n");
  if (lang === "rust") src += "\n(macro_invocation (token_tree) @_macroArgs)";
  const parser = new Parser();
  let tree, query;
  try {
    parser.setLanguage(language);
    tree = parser.parse(code);
    query = new Query(language, src);
    const caps = [];
    for (const { patternIndex, captures } of query.matches(tree.rootNode)) {
      const predicates = query.predicatesForPattern(patternIndex);
      if (predicates.every((p) => matchesContext(captures, p))) caps.push(...captures);
    }
    // 同一位置被多个模式命中时，查询文件里靠后的模式优先（nvim-treesitter 的行为）
    caps.sort((a, b) => a.node.startIndex - b.node.startIndex || a.patternIndex - b.patternIndex);
    return caps.map((c) => ({ name: c.name, start: c.node.startPosition, end: c.node.endPosition }));
  } finally {
    query?.delete();
    tree?.delete();
    parser.delete();
  }
}

function fill(chars, start, end, cls) {
  for (let row = start.row; row <= end.row; row += 1) {
    const line = chars[row];
    if (!line) continue;
    const from = row === start.row ? start.column : 0;
    const to = row === end.row ? end.column : line.length;
    for (let i = from; i < to && i < line.length; i += 1) line[i] = cls;
  }
}

function toSegments(chars) {
  return chars.map((line) => {
    const segs = [];
    let i = 0;
    while (i < line.length) {
      const cls = line[i];
      let j = i;
      while (j < line.length && line[j] === cls) j += 1;
      if (cls) segs.push([i, j, cls]);
      i = j;
    }
    return segs;
  });
}

// Dockerfile / YAML 没有 tree-sitter 语法，文件又小到只需要给几类 token 上色。
// 只用于展示，不追求完整词法。
const MINI_LEXERS = new Set(["dockerfile", "yaml"]);

function miniCaptures(code, lang) {
  const caps = [];
  const push = (row, col, len, name) => {
    if (len > 0) caps.push({ name, start: { row, column: col }, end: { row, column: col + len } });
  };
  code.split("\n").forEach((source, row) => {
    // 先消费引号内的 # 和转义符；等长遮罩保留列号，带引号的选项值仍算一个单词。
    const line = source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|''|[^'\\])*'|#.*/g, (text, col) => {
      const comment = text.startsWith("#");
      push(row, col, text.length, comment ? "comment" : "string");
      return (comment ? " " : "\0").repeat(text.length);
    });
    if (lang === "dockerfile") {
      const inst = /^(\s*)([A-Za-z][A-Za-z0-9_]*)(\s|$)/.exec(line);
      if (inst) push(row, inst[1].length, inst[2].length, "keyword");
      // ENV / ARG 的键是环境变量名；COPY --from= 指向的是构建阶段名
      if (/^\s*(?:ENV|ARG)\s/.test(line)) {
        for (const m of line.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=/g)) push(row, m.index, m[1].length, "constant");
      }
      for (const m of line.matchAll(/--from=([\w.-]+)/g)) push(row, m.index + 7, m[1].length, "label");
      for (const m of line.matchAll(/(?<![\w-])--?[A-Za-z][\w-]*/g)) push(row, m.index, m[0].length, "attribute");
      for (const m of line.matchAll(/\$\{[^}\0]*\}|\$[A-Za-z_]\w*/g)) push(row, m.index, m[0].length, "constant");
      for (const m of line.matchAll(/(?<![\w.-])\d+(?![\w.-])/g)) push(row, m.index, m[0].length, "number");
      for (const m of line.matchAll(/=(?!=)/g)) push(row, m.index, 1, "operator");
      // FROM [--选项=值 ...] <镜像> [AS <阶段名>]：版本号也属于镜像名。
      const from = /^\s*FROM\s+(?:--[\w.-]+=\S+\s+)*([^\s\0]+)(?:\s+(AS)\s+([^\s\0]+))?/id.exec(line);
      if (from) {
        push(row, from.indices[1][0], from[1].length, "type");
        if (from[2]) {
          push(row, from.indices[2][0], from[2].length, "keyword");
          push(row, from.indices[3][0], from[3].length, "label");
        }
      }
    } else {
      const key = /^(\s*-?\s*)([\w.$-]+)(:)/.exec(line);
      if (key) push(row, key[1].length, key[2].length, "property");
      for (const m of line.matchAll(/(?<=[:\s])(?:true|false)\b/g)) push(row, m.index, m[0].length, "constant.builtin");
      for (const m of line.matchAll(/(?<=[:\s])\d+(?:\.\d+)*\b/g)) push(row, m.index, m[0].length, "number");
    }
  });
  return caps;
}

// 属性宏内部：rust-analyzer 只给 namespace / generic / string / operator 再加一个 attribute 修饰符。
// 整段涂成一个颜色会把字段、参数、字符串全糊掉，这里按上下文还原成有意义的分类。
function attributeClass(t, text) {
  if (t.type === "attributeBracket") return "attr"; // #[ 和 ]
  if (t.type === "namespace") return "attr"; // 属性路径：tracing::instrument / derive / tokio::main
  if (t.type === "string" || t.type === "number" || t.type === "regexp") return SEM_CLASS[t.type];
  if (t.type === "operator") return "op";
  if (/^\s*#\[derive\b/.test(text)) return "macro"; // derive 的参数是 derive 宏
  const after = text.slice(t.col + t.len).trimStart();
  const before = text.slice(0, t.col).trimEnd();
  if (after.startsWith("=")) return "field"; // name = … / subscriber_email = …
  if (before.endsWith(".")) return "field"; // %form.email 里的 email
  if (after.startsWith("(")) return "attr"; // skip( / fields(
  return "var"; // form / pool 这类值
}

// 宏参数里 tree-sitter 只把 self.foo / a.b / a.b() 当普通标识符，补成字段和方法调用
const NOT_FIELD = new Set(["await", "self", "super", "crate", "Self", "true", "false"]);
function promoteMacroTokens(chars, lines, { start, end }) {
  for (let row = start.row; row <= end.row; row += 1) {
    const line = chars[row];
    const offset = row === start.row ? start.column : 0;
    const text = lines[row].slice(offset, row === end.row ? end.column : undefined);
    // 注意不能把「后面跟括号」写进正则的前瞻：贪婪匹配会回退成更短的标识符，把方法调用也补成字段
    for (const m of text.matchAll(/(?<!\.)\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (NOT_FIELD.has(m[1])) continue;
      const isCall = /^\s*\(/.test(text.slice(m.index + 1 + m[1].length));
      const cls = isCall ? "fn" : "field";
      const col = offset + m.index + 1;
      for (let i = col; i < col + m[1].length; i += 1) {
        if (line[i] === null || line[i] === "var") line[i] = cls;
      }
    }
  }
}

const normalizeLines = (code) => code.replace(/\r\n?/g, "\n");

export async function highlightBlock(code, lang, { semantic = true } = {}) {
  code = normalizeLines(code);
  const lines = code.split("\n");
  const chars = lines.map((l) => new Array(l.length).fill(null));
  const mini = MINI_LEXERS.has(lang);
  const macroArgs = [];
  for (const c of mini ? miniCaptures(code, lang) : await tsCaptures(code, lang)) {
    if (c.name === "_macroArgs") macroArgs.push(c);
    const cls = TS_CLASS[c.name];
    if (cls) fill(chars, c.start, c.end, cls);
  }
  for (const range of macroArgs) promoteMacroTokens(chars, lines, range);

  let tokenCount = 0;
  if (semantic && !mini) {
    const tokens = await semanticTokens({ lang, code });
    tokenCount = tokens.length;
    for (const t of tokens) {
      const text = lines[t.line - 1] ?? "";
      const cls = t.mods.includes("attribute") ? attributeClass(t, text) : SEM_CLASS[t.type];
      if (typeof cls !== "string") continue;
      const line = chars[t.line - 1];
      if (!line) continue;
      const keepType = KEEP_SYNTAX_TYPE.has(t.type);
      for (let i = t.col; i < t.col + t.len && i < line.length; i += 1) {
        const cur = line[i];
        if (cur === null) {
          line[i] = cls; // 语法层没上色的位置直接补（查询漏掉的关键字靠这一层兜底）
        } else if (keepType) {
          // 关键字：语法层有颜色就不动，保住 kw-type / kw-modifier 的区分
        } else if (KEEP_SYNTAX_CLASS.has(cur)) {
          // 语法层给的内建类型 / self / 字面量 / 注释更准
        } else if (lang === "cpp" && cls === "field" && cur === "fn") {
          // clangd 能识别作为可调用对象使用的成员字段。
          line[i] = cls;
        } else if (STRONG_SYNTAX_CLASS.has(cur) && WEAK_SEM_CLASS.has(cls)) {
          // 节选代码里语义层解析不出类型，会把方法调用 / 字段访问报成 namespace / variable
        } else {
          line[i] = cls;
        }
      }
    }
  }
  return { lang, lines, segments: toSegments(chars), semantic: tokenCount > 0, tokenCount };
}

// ---- CLI -----------------------------------------------------------------
export function readBlock(projectDir, decl, name, { allowExternal = false } = {}) {
  if (!decl) throw new Error(`script.yaml 缺少代码块 ${name}`);
  const lang = decl.lang;
  if (typeof lang !== "string" || !lang.trim()) throw new Error(`代码块 ${name} 的 lang 必须是非空字符串`);
  if (decl.source !== undefined) {
    if (typeof decl.source !== "string") throw new Error(`代码块 ${name} 的 source 必须是字符串`);
    return { lang, code: normalizeLines(decl.source) };
  }
  if (typeof decl.file !== "string" || !decl.file.trim()) throw new Error(`代码块 ${name} 的 file 必须是非空字符串`);
  const rootReal = realpathSync(projectDir);
  const targetPath = path.resolve(projectDir, decl.file);
  const targetReal = realpathSync(targetPath);
  const relative = path.relative(rootReal, targetReal);
  if (allowExternal !== true && (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))) {
    throw new Error(`代码块 ${name} 的文件 ${decl.file} 超出项目目录，请用 highlight.allowExternalFiles: true 或 --allow-external 显式允许`);
  }
  if (!statSync(targetReal).isFile()) throw new Error(`代码块 ${name} 的 file ${decl.file} 必须是普通文件`);
  return { lang, code: normalizeLines(readFileSync(targetReal, "utf8")) };
}

async function main() {
  const { projectDir, flags } = parseArgs(process.argv.slice(2), { switches: ["--allow-external"] });
  const script = Bun.YAML.parse(readFileSync(path.join(projectDir, "script.yaml"), "utf8"));
  const allowExternal = script.highlight?.allowExternalFiles === true || flags.has("--allow-external");
  const decls = { main: script.code, ...(script.blocks || {}) };

  const out = { blocks: Object.create(null) };
  for (const [name, decl] of Object.entries(decls)) {
    const { lang, code } = readBlock(projectDir, decl, name, { allowExternal });
    const started = Date.now();
    const block = await highlightBlock(code, lang, { semantic: script.highlight?.semantic !== false });
    out.blocks[name] = block;
    console.log(
      `${name}: ${lang}, ${block.lines.length} 行, ${
        block.semantic ? `${block.tokenCount} 个语义 token` : "仅语法层"
      }, ${Date.now() - started} ms`,
    );
  }

  const buildDir = path.join(projectDir, "build");
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(path.join(buildDir, "highlight.json"), JSON.stringify(out, null, 1));
  console.log(`→ ${path.join(buildDir, "highlight.json")}`);
}

if (import.meta.main) await runCli(main);

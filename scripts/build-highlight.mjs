#!/usr/bin/env bun
// 读 <project>/script.yaml 里声明的代码块，用 tree-sitter（语法层）+ 语言服务器（语义层）
// 算出每行的着色分段。
//   bun scripts/build-highlight.mjs <project-dir>
// 产物：<project>/build/highlight.json
import { Language, Parser, Query } from "web-tree-sitter";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticTokens } from "./lsp.mjs";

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
  "type-builtin", "self", "const", "str", "num", "com", "lifetime",
]);

let parserReady = null;
async function tsCaptures(code, lang) {
  parserReady ??= Parser.init();
  await parserReady;
  const grammar = GRAMMAR[lang];
  if (!grammar) throw new Error(`没有 ${lang} 的 tree-sitter 语法`);
  const language = await Language.load(path.join(WASM_DIR, grammar));
  const parser = new Parser();
  parser.setLanguage(language);
  const tree = parser.parse(code);
  const src = QUERY_FILES[lang]
    .map((f) => readFileSync(path.join(QUERY_DIR, f), "utf8"))
    .join("\n");
  const query = new Query(language, src);
  const caps = query.captures(tree.rootNode);
  // 同一位置被多个模式命中时，查询文件里靠后的模式优先（nvim-treesitter 的行为）
  caps.sort((a, b) => a.node.startIndex - b.node.startIndex || a.patternIndex - b.patternIndex);
  return caps.map((c) => ({ name: c.name, start: c.node.startPosition, end: c.node.endPosition }));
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
  code.split("\n").forEach((line, row) => {
    const comment = /^(\s*)(#.*)$/.exec(line);
    if (comment) {
      push(row, comment[1].length, comment[2].length, "comment");
      return;
    }
    if (lang === "dockerfile") {
      const inst = /^(\s*)([A-Za-z][A-Za-z0-9_]*)(\s|$)/.exec(line);
      if (inst) push(row, inst[1].length, inst[2].length, "keyword");
      for (const m of line.matchAll(/(?<![\w-])--?[A-Za-z][\w-]*/g)) push(row, m.index, m[0].length, "attribute");
      for (const m of line.matchAll(/"[^"]*"/g)) push(row, m.index, m[0].length, "string");
      for (const m of line.matchAll(/\$\{[^}]*\}|\$[A-Za-z_]\w*/g)) push(row, m.index, m[0].length, "constant");
    } else {
      const key = /^(\s*-?\s*)([\w.$-]+)(:)/.exec(line);
      if (key) push(row, key[1].length, key[2].length, "property");
      for (const m of line.matchAll(/"[^"]*"/g)) push(row, m.index, m[0].length, "string");
      for (const m of line.matchAll(/(?<=[:\s])(?:true|false)\b/g)) push(row, m.index, m[0].length, "constant.builtin");
      for (const m of line.matchAll(/(?<=[:\s])\d+(?:\.\d+)*\b/g)) push(row, m.index, m[0].length, "number");
    }
  });
  return caps;
}

export async function highlightBlock(code, lang, { semantic = true } = {}) {
  const chars = code.split("\n").map((l) => new Array(l.length).fill(null));
  const mini = MINI_LEXERS.has(lang);
  for (const c of mini ? miniCaptures(code, lang) : await tsCaptures(code, lang)) {
    const cls = TS_CLASS[c.name];
    if (cls) fill(chars, c.start, c.end, cls);
  }

  let tokenCount = 0;
  if (semantic && !mini) {
    const tokens = await semanticTokens({ lang, code });
    tokenCount = tokens.length;
    for (const t of tokens) {
      let cls = SEM_CLASS[t.type];
      if (t.mods.includes("attribute")) cls = "attr"; // #[derive(...)] 里的 derive
      if (!cls) continue;
      const line = chars[t.line - 1];
      if (!line) continue;
      // 语法层没上色的位置直接补（查询漏掉的关键字靠这一层兜底）；
      // 语法层上过的位置只有非关键字 token 才允许覆盖，保住 kw-type / kw-modifier 的区分
      const keepType = KEEP_SYNTAX_TYPE.has(t.type);
      for (let i = t.col; i < t.col + t.len && i < line.length; i += 1) {
        const cur = line[i];
        if (cur === null || (!keepType && !KEEP_SYNTAX_CLASS.has(cur))) line[i] = cls;
      }
    }
  }
  return { lang, lines: code.split("\n"), segments: toSegments(chars), semantic: tokenCount > 0, tokenCount };
}

// ---- CLI -----------------------------------------------------------------
function readBlock(projectDir, decl, name) {
  if (!decl) throw new Error(`script.yaml 缺少代码块 ${name}`);
  const lang = decl.lang;
  if (!lang) throw new Error(`代码块 ${name} 缺 lang`);
  if (decl.source !== undefined) return { lang, code: decl.source };
  if (!decl.file) throw new Error(`代码块 ${name} 缺 file 或 source`);
  return { lang, code: readFileSync(path.join(projectDir, decl.file), "utf8") };
}

async function main() {
  const projectDir = path.resolve(process.argv[2] || ".");
  const script = Bun.YAML.parse(readFileSync(path.join(projectDir, "script.yaml"), "utf8"));
  const decls = { main: script.code, ...(script.blocks || {}) };

  const out = { blocks: {} };
  for (const [name, decl] of Object.entries(decls)) {
    const { lang, code } = readBlock(projectDir, decl, name);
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

if (import.meta.main) await main();

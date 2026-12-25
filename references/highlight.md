# 语法高亮

两层管线：**语法层**用 tree-sitter 跑 nvim-treesitter 的查询，**语义层**用语言服务器的
`semanticTokens`。两者在 `scripts/build-highlight.mjs` 里合并成每行的 `[start, end, cls]` 分段。

## 为什么是两层

- 语法层能分出细粒度关键字类：`pub` → `@keyword.modifier`，`struct` → `@keyword.type`，
  `impl`/`let` → `@keyword`。**rust-analyzer 把它们全标成 `keyword`**，光靠语义层分不开。
- 语义层能分出语法层猜不出的东西：`self.counts` 里的 `counts` 是字段、`self` 是 selfKeyword、
  `'a` 是生命周期、`#[derive(...)]` 里的 `derive` 是属性。
- 语义层不覆盖标点，语法层兜底。

## 合并规则

1. 语法层先填满（同一位置多个模式命中时，**查询文件里靠后的模式优先**——nvim-treesitter 的行为）
2. 语义层覆盖，但**跳过**：
   - 语义类型是 `keyword` / `modifier` 的（保留语法层的细粒度分类）
   - 语法层已经给出更具体分类的位置：`type-builtin`、`self`、`const`、`str`、`num`、`com`、`lifetime`
     （rust-analyzer 把 `usize`/`str` 标成 `namespace`、把表达式位置的 `self` 标成 `const`，直接覆盖会变差）
3. 语义 token 带 `attribute` modifier 时归为 `attr`（`#[derive(...)]` 里的 `derive`）

## 语言服务器

| 语言 | 服务器 | 备注 |
|---|---|---|
| rust | `rust-analyzer` | 自定义 token 类型：`selfKeyword` `lifetime` `attributeBracket` `generic` `const` `mutable` |
| cpp | `clangd` | |
| go | `gopls` | |

服务器不存在或超时 → `build-highlight` 自动降级成纯 tree-sitter，输出里 `semantic: false`。
**不要因为缺服务器就跳过高亮**，语法层已经比手写正则强得多。

## nvim-treesitter 查询的适配

`assets/queries/*.scm` 取自 nvim-treesitter，改了三处：

- `#lua-match?` → `#match?`，Lua 字符类 `%d` → `\d`、`%a` → `[a-zA-Z]`
- `#contains?` → `#match?`
- `; inherits: c`（cpp）→ 加载时把 `c.scm` 拼在 `cpp.scm` **前面**；漏了的话块注释没人管

`#has-ancestor?` / `#has-parent?` / `#not-has-parent?` web-tree-sitter 不支持，会被静默忽略
（相关模式会匹配得更宽）。cpp 的 4 处、go 的 1 处属于这种情况。

## 跨行结构

块注释、原始字符串跨行，**必须整段高亮再按行切**。`build-highlight` 用 per-character 数组处理，
列号是 UTF-16 码元，和 JS 字符串下标、LSP 的列号一致——中文注释不会错位。

## 内联高亮框的列号

`inline` 按源码原文匹配。`col` 和 `len` 是原始字符串的 UTF-16 下标和长度，不是屏幕列数。Chrome 加载字体后用 DOM Range 量取实际文字范围，包括 Tab、中英文混排和跨多个着色节点的文字。

多行出现相同文本时用 `line` 指定行号。同一行有多个匹配时用 `occurrence` 指定第几次，均从 1 开始。指定位置没有匹配时构建失败，不会退回到别处。

```yaml
inline: { text: "value", line: 12, occurrence: 2 }
```

## 加一门语言

1. `assets/queries/<lang>.scm`（从 nvim-treesitter 取，按上面的规则适配）
2. `build-highlight.mjs` 的 `GRAMMAR` / `QUERY_FILES` / `TS_CLASS` 加条目
3. `lsp.mjs` 的 `SERVER` / `REL_PATH` / `LANGUAGE_ID` 加条目
4. WASM 语法从 `@vscode/tree-sitter-wasm/wasm/` 取；没有的话用 `tree-sitter build --wasm`

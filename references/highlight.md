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

1. 语法捕获按起点、模式顺序填色，同一起点后面的模式优先。Rust 的 `promoteMacroTokens` 只在宏参数 `token_tree` 中补色，把未着色或 `var` 的 `.foo` 提升为 `field`、`.bar()` 提升为 `fn`，跳过范围运算符 `..` 和 `await` 等保留字。
2. 带 `attribute` 修饰符的语义 token 由 `attributeClass` 按上下文分类。属性括号和路径用 `attr`，字符串、正则、数字、运算符保留各自类别。其余标识符在 `#[derive(...)]` 中用 `macro`，赋值键和点后的成员用 `field`，后接括号的子属性用 `attr`，其余值用 `var`。
3. 语义层先补空白。已有颜色时，语义类型 `keyword` / `modifier` 不覆盖，`KEEP_SYNTAX_CLASS`（`type-builtin`、`self`、`str`、`num`、`com`、`lifetime`）也始终保留。
4. `STRONG_SYNTAX_CLASS`（`fn`、`macro`、`field`、`const`）优先于 `WEAK_SEM_CLASS`（`module`、`var`、`param`、`const`、`field`）。例外是 C++ 中 clangd 可把语法层的 `fn` 改判为可调用的 `field`。其余冲突采用语义层结果。

## 轻量词法器

`dockerfile` 和 `yaml` 只做逐行语法着色，不调用 LSP。两者先识别并遮罩单、双引号字符串（`str`）和引号外的 `#` 注释（`com`），避免内部的数字、布尔值等被重复着色。

- Dockerfile 识别指令、选项、`ENV` / `ARG` 赋值键、变量引用、整数、等号和 `--from=` 阶段名。`FROM [--flag=...] <image> [AS <stage>]` 中，`FROM` 和 `AS` 为 `kw`，选项名为 `attr`，镜像连同版本为 `type`，阶段名为 `label`。
- YAML 识别行首键（含列表项，`field`）、`true` / `false`（`const`）和数字（含点分数字，`num`）。

## 源文件范围

主面板和卡片的 `decl.file` 解析符号链接后的真实路径必须位于 `projectDir` 内。需要读取外部文件时，在脚本中设置 `highlight: { allowExternalFiles: true }`（即 `highlight.allowExternalFiles`），或运行 `build-highlight.mjs` 时传 `--allow-external`。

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

`web-tree-sitter` 处理 `#match?`、`#eq?` 等内置谓词。`build-highlight.mjs` 在 JS 中遍历 `query.matches()`，对每条匹配检查 `#has-parent?`、`#not-has-parent?`、`#has-ancestor?`、`#not-has-ancestor?`，全部通过才采用该组捕获。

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

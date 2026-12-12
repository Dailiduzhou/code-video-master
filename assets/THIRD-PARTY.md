# 第三方资产

| 路径 | 来源 | 许可 |
|---|---|---|
| `assets/queries/*.scm` | [nvim-treesitter](https://github.com/nvim-treesitter/nvim-treesitter) 的 `queries/<lang>/highlights.scm` | Apache-2.0 |
| `assets/fonts/JetBrainsMono-Regular.ttf` | [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) | SIL OFL 1.1（全文见 `assets/fonts/OFL.txt`） |

查询文件做过适配：`#lua-match?` → `#match?`、`#contains?` → `#match?`、Lua 字符类 → JS 正则；
`#has-ancestor?` / `#has-parent?` / `#not-has-parent?` 在 web-tree-sitter 里不被支持，会被静默忽略。

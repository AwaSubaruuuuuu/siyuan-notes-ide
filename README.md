# SiYuan Notes for IDE

在 **Antigravity / VS Code / Cursor / Windsurf** 等 VS Code 系编辑器内直接浏览全部思源笔记目录树、渲染富文本思源页面（含 KaTeX 数学公式、本地图片与任务清单）、按块无损编辑，并深度打通 **AI Agent 三层实时上下文与免 MCP 写回能力**。

Browse, render, and block-edit your local **SiYuan Notes** directly inside Antigravity / VS Code, with live KaTeX math, local image rendering, Dynamic Island quoting, real-time `@`-searchable notes index, and a zero-MCP Agent action inbox.

---

## 核心特性 / Features

- **完整目录树与全量搜索**：基于 `/api/filetree/listDocsByPath` 与 `/api/filetree/searchDocs`，彻底突破 SQL 64 条上限，保留思源原生目录层级与排序。
- **原生官方 API 富文本渲染（无 iframe、零跨站报错）**：通过 `/api/filetree/getDoc` 获取完整 Protyle DOM，后端自动直连本机内核加载 `assets/` 图片与本地 KaTeX 公式引擎（绕开 Windows 系统代理对 `127.0.0.1` 的干扰）。
- **页内无损块级编辑**：双击任意块或悬停点击「编辑」即可就地修改 Markdown（`Ctrl+Enter` 保存，完整保留块 ID 与反链）；支持 `+ 块` 插入、删除、任务复选框点击勾选与标题就地重命名。
- **内部链接跳转与历史导航**：点击块引用 `((id))`、`siyuan://blocks/...`、本机思源 URL 等均在 IDE 内直接打开，支持顶栏 `←` / `→` 后退前进、`Ctrl+点击` 新标签页打开与子块高亮定位。
- **三层实时 AI Agent 上下文（`SiyuanExtensionLocal/`）**：
  1. **选中文本 / 块 / 图片（`ACTIVE_CONTEXT.md`）**：划选文字点「✨ 引用给 Agent」（`Ctrl+L`）或在任意块/图片块悬停点「✨ 引用」，顶栏绿点展开为**灵动岛胶囊**，自动落盘块内图片供 Agent 读图，并监听单块镜像实现 Agent 直接 `edit_file` 自动写回思源。
  2. **当前打开的思源整页（`CURRENT_PAGE.md`）**：打开、切换页签或在思源客户端修改时，自动实时同步整页 Markdown。
  3. **`@` 模糊引用其他思源页面（`SiyuanExtensionLocal/notes/`）**：后台每 3 秒轻量增量同步纯文本 Markdown（不复制图片/PDF 和原数据库），在 Agent 输入框打 **`@文档名`** 即可同时引用多篇最新思源笔记。
- **免终端 / 免 MCP 动作收件箱（`SiyuanExtensionLocal/actions/`）**：Agent 写入任务 JSON 即可在当前页下新建子页面（自动刷新笔记树并在**新标签页**打开）、追加/插入/修改/删除内容块与重命名文档。
- **智能缓存治理（LRU）**：自动滚动保留最近 20 个单块镜像、30 张本地图片与 20 条动作回执，并提供一键清理命令。

---

## 快速开始 / Quick Start

1. 启动本地 **SiYuan Notes（思源笔记）**（默认伺服地址 `http://127.0.0.1:6806`）。
2. 安装本扩展后，点击左侧活动栏 **思源笔记** 图标即可浏览并打开文档。
3. **开启 AI Agent 联动（推荐）**：
   - 在打开工作区时点击弹窗中的「**一键配置**」，或按 `Ctrl+Shift+P` 执行 **`思源笔记：为当前工作区初始化 AGENTS.md 规则`**。
   - 若在 Git 仓库中使用，建议将 `SiyuanExtensionLocal/` 加入 `.gitignore`。

---

## 常用配置 / Configuration

| 设置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `siyuanNotes.serverUrl` | `http://127.0.0.1:6806` | 思源内核地址（末尾不要带 `/`） |
| `siyuanNotes.token` | `""` | API token（本机默认可留空；开启鉴权时填思源 设置 → 鉴权 → API token） |
| `siyuanNotes.openMode` | `"page"` | 点击文档默认打开方式：`page`（富文本思源页面）或 `markdown`（Markdown 源码） |
| `siyuanNotes.reusePageTab` | `true` | 是否复用单个页面标签页（新建子页与 `Ctrl+点击` 始终使用新标签页） |
| `siyuanNotes.syncNotesIndex` | `true` | 是否实时增量同步纯文本 Markdown 索引到 `SiyuanExtensionLocal/notes/` 供 `@` 搜索 |
| `siyuanNotes.markdownFormat` | `"clean"` | Markdown 源码模式格式：`clean`（标准 Markdown）或 `kramdown`（带块属性） |
| `siyuanNotes.writeMode` | `"update"` | Markdown 源码模式保存方式：`update`（写回原文档）或 `copy`（另存草稿） |
| `siyuanNotes.agentCommand` | `""` | 可选：自定义发送引用给 Agent 面板的 IDE 命令 ID |

---

## 常用命令 / Commands

- `思源笔记：为当前工作区初始化 AGENTS.md 规则`
- `思源笔记：立即同步 @ 笔记索引`
- `思源笔记：清理 SiyuanExtensionLocal 缓存`
- `思源笔记：探测并绑定 Toggle Agent 命令`
- `检查思源连接`

---

## 本地构建与发布 / Build & Publish

```bash
npm install
npm run compile
npx @vscode/vsce package --no-dependencies

# 发布到 Open VSX（Antigravity / Cursor / Windsurf / VSCodium）
npx ovsx publish siyuan-notes-1.0.0.vsix -p <OPEN_VSX_TOKEN>

# 发布到 Visual Studio Marketplace（VS Code）
npx @vscode/vsce publish --no-dependencies
```

## License

MIT © [AwaSubaruuuuuu](https://github.com/AwaSubaruuuuuu)

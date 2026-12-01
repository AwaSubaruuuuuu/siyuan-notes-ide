# Changelog

All notable changes to **SiYuan Notes for IDE** will be documented in this file.

## [1.0.0] - 2026-12-02

### Added
- **Native Rich SiYuan Page View**: Renders full SiYuan Protyle DOM via official HTTP API (`/api/filetree/getDoc`) with local `assets/` image loading, KaTeX math rendering, interactive task checkboxes, and zero cross-site iframe errors.
- **In-Page Block Editing**: Double-click or hover any block to edit Markdown in place (`/api/block/updateBlock`), insert new blocks (`+ 块`), delete blocks, or rename documents inline while preserving all block IDs and backlinks.
- **Complete Document Tree & Search**: Uses `/api/filetree/listDocsByPath` and `/api/filetree/searchDocs` with no 64-row SQL truncation limit.
- **Internal Link Navigation**: Intercepts `block-ref`, `siyuan://blocks/...`, local SiYuan URLs, and Notion-imported links inside the IDE with `←`/`→` history navigation, `Ctrl+Click` new tab support, and block highlight scrolling.
- **Dynamic Island AI Quoting**: Select text or hover any block/image and click `✨ 引用` (`Ctrl+L`) to expand the toolbar green dot into a Dynamic Island pill (`引用 "..."`), automatically syncing `ACTIVE_CONTEXT.md`, local images, and a two-way block mirror file.
- **Three-Layer Real-Time Agent Context (`SiyuanExtensionLocal/`)**:
  - `ACTIVE_CONTEXT.md`: Active quoted text, block, or image + live writable block mirror.
  - `CURRENT_PAGE.md`: Automatically synced full Markdown of the currently open SiYuan tab.
  - `notes/`: 3-second real-time incremental plain-Markdown index (`refMode: 3`) enabling native `@<doc name>` search in AI Agent chat.
- **Agent Action Inbox (`SiyuanExtensionLocal/actions/`)**: Allows AI Agents to create subpages (auto-opened in a new tab), append/insert/update/delete blocks, and rename docs via plain file writes with zero terminal commands or MCP setup.
- **One-Click Workspace `AGENTS.md` Initializer**: Command `思源笔记：为当前工作区初始化 AGENTS.md 规则` (plus first-run prompt) writes portable relative-path rules for any workspace.
- **LRU Cache Pruning & Cleanup**: Automatically retains the latest 20 block mirrors, 30 local images, and 20 action results, plus one-click `思源笔记：清理 SiyuanExtensionLocal 缓存`.

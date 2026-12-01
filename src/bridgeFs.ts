import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SiYuanClient } from './api';

export interface MirrorRecord {
  filePath: string;
  docId: string;
  docTitle: string;
  blockId: string;
  lastSyncedContent: string;
}

export interface LocalImageAsset {
  alt: string;
  assetPath: string;
  localPath: string;
}

export interface ActiveContextInput {
  mode: 'ask' | 'edit';
  docId: string;
  docTitle: string;
  hPath: string;
  blockId?: string;
  blockIds: string[];
  selectedText: string;
  blockMarkdown?: string;
  mirrorPath?: string;
}

export interface ActiveContextResult {
  contextFile: string;
  localImages: LocalImageAsset[];
}

function sanitizePart(text: string, maxLen = 40): string {
  const cleaned = text
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'siyuan').slice(0, maxLen).trim();
}

function extractImageRefs(markdown: string): Array<{ alt: string; assetPath: string }> {
  const results: Array<{ alt: string; assetPath: string }> = [];
  const seen = new Set<string>();

  const mdRe = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(markdown)) !== null) {
    const alt = (m[1] || '').trim();
    const rawPath = (m[2] || '').trim().replace(/^\.\//, '');
    if (rawPath && !/^https?:\/\//i.test(rawPath) && !rawPath.startsWith('data:') && !seen.has(rawPath)) {
      seen.add(rawPath);
      results.push({ alt, assetPath: rawPath });
    }
  }

  const htmlRe = /<img[^>]+src="([^"]+)"[^>]*>/gi;
  while ((m = htmlRe.exec(markdown)) !== null) {
    const rawPath = (m[1] || '').trim().replace(/^\.\//, '');
    if (rawPath && !/^https?:\/\//i.test(rawPath) && !rawPath.startsWith('data:') && !seen.has(rawPath)) {
      seen.add(rawPath);
      results.push({ alt: path.basename(rawPath), assetPath: rawPath });
    }
  }

  return results;
}

/**
 * 真实磁盘文件镜像桥（SiyuanExtensionLocal/）：
 * 1. 让 Antigravity IDE 原生识别 file:// 文档与选区（支持原生 Ctrl+L / Ctrl+I 与自动上下文注入）
 * 2. 双向实时监听文件改动：无论用户按 Ctrl+S 还是 Toggle Agent 直接调用 edit_file 修改该文件，
 *    都会自动通过思源官方 /api/block/updateBlock 写回原块，并实时刷新思源渲染页面。
 * 3. 自动落盘 ACTIVE_CONTEXT.md 与该块引用的本地图片（SiyuanExtensionLocal/images/），
 *    配合工作区 AGENTS.md 规则，让 Toggle Agent 免粘贴直接读取选中文本与图片内容。
 */
const MAX_BLOCK_MIRRORS = 20;
const MAX_LOCAL_IMAGES = 30;
const BLOCK_MIRROR_RE = /__\d{14}-[a-z0-9]{7}\.md$/i;
const RULES_START_MARKER = '<!-- SIYUAN_NOTES_RULES_START -->';
const RULES_END_MARKER = '<!-- SIYUAN_NOTES_RULES_END -->';

export const PORTABLE_AGENTS_RULES_BLOCK = `${RULES_START_MARKER}
# SiYuan Notes Active, Full-Page & Action Inbox Rule

This workspace uses the **SiYuan Notes** IDE extension, which maintains real-time context layers and an action inbox inside \`SiyuanExtensionLocal/\` at the workspace root:

1. **Selected Text / Block / Image (\`SiyuanExtensionLocal/ACTIVE_CONTEXT.md\`)**: Updated whenever the user clicks \`✨ 引用\` / \`✨ 引用给 Agent\` on a text selection, block, or image in the SiYuan page (the green Dynamic Island expands). Cleared when the user closes the island (\`×\`).
2. **Currently Open SiYuan Page (\`SiyuanExtensionLocal/CURRENT_PAGE.md\`)**: Automatically updated whenever the user opens, switches to, or edits a SiYuan page in the IDE main window (includes \`docTitle\`, \`hPath\`, \`docId\`, \`box\`, and full clean Markdown of the entire page).
3. **Other \`@\`-Referenced SiYuan Pages (\`SiyuanExtensionLocal/notes/**/*.md\`)**: Real-time incremental read-only Markdown mirrors of all open SiYuan notebooks, allowing the user to type \`@<note title>\` in Toggle Agent to attach any additional SiYuan pages directly.
4. **Action Inbox (\`SiyuanExtensionLocal/actions/*.json\`)**: Watched live by the SiYuan Notes extension so the Agent can create subpages, append/insert/update/delete blocks, and rename docs using plain file writes (no terminal commands or SiYuan MCP required).

## Mandatory Reading Procedure

- Whenever the user refers to a **quoted selection, block, or image** (e.g. "选中的文本", "引用的图片", "这个块", "这段话", "上下文", "帮我改这个块", "解释这张图", "quoted text", "this block", "this image"):
  1. Immediately read \`SiyuanExtensionLocal/ACTIVE_CONTEXT.md\`.
  2. If \`Local Images\` lists any paths under \`SiyuanExtensionLocal/images/\`, immediately read those image files to inspect them visually before answering.
  3. Also check \`SiyuanExtensionLocal/CURRENT_PAGE.md\` if broader page context is helpful.
- Whenever the user refers to **the page they are currently viewing** (e.g. "当前页面", "我现在看的这一页", "这一页", "这篇笔记", "总结一下当前笔记", "在当前页面下创建子页面", "current page"):
  1. Immediately read \`SiyuanExtensionLocal/CURRENT_PAGE.md\`.

## Mandatory Writing & Creation Procedure

- **To edit a quoted SiYuan block**:
  - Directly edit the \`mirrorFile\` path listed in \`SiyuanExtensionLocal/ACTIVE_CONTEXT.md\`. The extension watches \`mirrorFile\` and automatically syncs changes back to SiYuan via \`/api/block/updateBlock\`.
- **To create a subpage, create a doc, append/insert/update/delete blocks, or rename a doc**:
  1. Write a unique JSON file into \`SiyuanExtensionLocal/actions/<task_name>.json\` (e.g. \`task_<timestamp>.json\`).
  2. Supported payloads:
     - Create subpage (auto-refreshes sidebar tree & opens in a **new IDE tab** by default):
       \`\`\`json
       { "action": "createSubDoc", "parentDocId": "<docId from CURRENT_PAGE.md>", "title": "子页面标题", "markdown": "# 正文...", "openInNewTab": true }
       \`\`\`
     - Create top-level/path doc:
       \`\`\`json
       { "action": "createDoc", "notebook": "<box>", "path": "/路径/标题", "markdown": "...", "openInNewTab": true }
       \`\`\`
     - Append Markdown block to a page:
       \`\`\`json
       { "action": "appendBlock", "docId": "<docId>", "markdown": "..." }
       \`\`\`
     - Insert Markdown block after a block:
       \`\`\`json
       { "action": "insertBlockAfter", "previousId": "<blockId>", "docId": "<docId>", "markdown": "..." }
       \`\`\`
     - Update or delete a block by ID:
       \`\`\`json
       { "action": "updateBlock", "blockId": "<blockId>", "docId": "<docId>", "markdown": "..." }
       { "action": "deleteBlock", "blockId": "<blockId>", "docId": "<docId>" }
       \`\`\`
     - Rename a doc:
       \`\`\`json
       { "action": "renameDoc", "docId": "<docId>", "title": "新标题" }
       \`\`\`
  3. After ~1–2 seconds, read \`SiyuanExtensionLocal/actions/<task_name>.result.json\` to verify \`{ "ok": true, "docId": "..." }\`.
  4. Never treat files under \`SiyuanExtensionLocal/notes/\` as writable targets — those are read-only \`@Files\` reference mirrors.
${RULES_END_MARKER}`;

export function hasWorkspaceAgentRules(wsFolder: string): boolean {
  const agentsPath = path.join(wsFolder, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) {
    return false;
  }
  try {
    const content = fs.readFileSync(agentsPath, 'utf8');
    return content.includes(RULES_START_MARKER) || content.includes('SiyuanExtensionLocal/ACTIVE_CONTEXT.md');
  } catch {
    return false;
  }
}

export function writeWorkspaceAgentRules(wsFolder: string): { filePath: string; action: 'created' | 'updated' | 'appended' } {
  const agentsPath = path.join(wsFolder, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) {
    fs.writeFileSync(agentsPath, PORTABLE_AGENTS_RULES_BLOCK + '\n', 'utf8');
    return { filePath: agentsPath, action: 'created' };
  }

  const existing = fs.readFileSync(agentsPath, 'utf8');
  const startIdx = existing.indexOf(RULES_START_MARKER);
  const endIdx = existing.indexOf(RULES_END_MARKER);
  if (startIdx >= 0 && endIdx > startIdx) {
    const updated =
      existing.slice(0, startIdx) +
      PORTABLE_AGENTS_RULES_BLOCK +
      existing.slice(endIdx + RULES_END_MARKER.length);
    fs.writeFileSync(agentsPath, updated, 'utf8');
    return { filePath: agentsPath, action: 'updated' };
  }

  const sep = existing.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(agentsPath, existing + sep + PORTABLE_AGENTS_RULES_BLOCK + '\n', 'utf8');
  return { filePath: agentsPath, action: 'appended' };
}

export interface CacheClearStats {
  mirrorsRemoved: number;
  imagesRemoved: number;
  actionResultsRemoved: number;
}

export class SiYuanMirrorBridge implements vscode.Disposable {
  private readonly recordsByPath = new Map<string, MirrorRecord>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly fsWatchers = new Map<string, fs.FSWatcher>();
  private readonly disposables: vscode.Disposable[] = [];
  private activeMirrorPath?: string;
  private activeImagePaths = new Set<string>();

  constructor(
    private readonly client: SiYuanClient,
    private readonly onBlockSynced: (docId: string, blockId: string, docTitle: string) => void,
    private readonly onError: (error: unknown) => void,
  ) {
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme !== 'file') {
          return;
        }
        const key = this.normalizeKey(doc.uri.fsPath);
        if (this.recordsByPath.has(key)) {
          void this.syncFileToSiYuan(key, doc.getText());
        }
      }),
    );
  }

  getBridgeDir(): string {
    const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const base = wsFolder
      ? path.join(wsFolder, 'SiyuanExtensionLocal')
      : path.join(os.tmpdir(), 'SiyuanExtensionLocal');
    fs.mkdirSync(base, { recursive: true });
    return base;
  }

  getActiveContextFilePath(): string {
    return path.join(this.getBridgeDir(), 'ACTIVE_CONTEXT.md');
  }

  getCurrentPageFilePath(): string {
    return path.join(this.getBridgeDir(), 'CURRENT_PAGE.md');
  }

  async writeCurrentPage(params: {
    docId: string;
    docTitle: string;
    hPath: string;
    box: string;
    updated?: string;
  }): Promise<string> {
    const exported = await this.client.exportMarkdown(params.docId);
    const fullMarkdown = exported.content || '';
    const pageFile = this.getCurrentPageFilePath();

    const lines: string[] = [
      '# SiYuan Currently Open Page',
      '',
      '- status: open',
      `- syncedAt: ${new Date().toISOString()}`,
      `- docTitle: ${params.docTitle}`,
      `- hPath: ${exported.hPath || params.hPath}`,
      `- docId: ${params.docId}`,
      `- box: ${params.box}`,
      `- updated: ${params.updated || ''}`,
      '',
      '## Full Page Markdown',
      '',
      fullMarkdown,
    ];

    fs.writeFileSync(pageFile, lines.join('\n') + '\n', 'utf8');
    return pageFile;
  }

  clearCurrentPage(): void {
    try {
      const pageFile = this.getCurrentPageFilePath();
      const content = `# SiYuan Currently Open Page\n\n- status: closed\n- syncedAt: ${new Date().toISOString()}\n`;
      fs.writeFileSync(pageFile, content, 'utf8');
    } catch {
      // ignore
    }
  }

  async writeBlockMirror(
    docId: string,
    docTitle: string,
    blockId: string,
    markdown?: string,
  ): Promise<MirrorRecord> {
    const content = markdown !== undefined ? markdown : await this.client.getBlockMarkdown(blockId);
    const dir = this.getBridgeDir();
    const safeTitle = sanitizePart(docTitle || docId, 32);
    const fileName = `${safeTitle}__${blockId}.md`;
    const filePath = path.join(dir, fileName);
    const key = this.normalizeKey(filePath);

    const record: MirrorRecord = {
      filePath,
      docId,
      docTitle: docTitle || docId,
      blockId,
      lastSyncedContent: content,
    };
    this.recordsByPath.set(key, record);
    this.activeMirrorPath = filePath;

    fs.writeFileSync(filePath, content, 'utf8');
    this.ensureWatchingDir(dir);
    this.pruneBlockMirrors();
    return record;
  }

  async downloadBlockImages(markdown: string): Promise<LocalImageAsset[]> {
    const refs = extractImageRefs(markdown);
    if (refs.length === 0) {
      return [];
    }
    const imgDir = path.join(this.getBridgeDir(), 'images');
    fs.mkdirSync(imgDir, { recursive: true });

    const downloaded: LocalImageAsset[] = [];
    for (const ref of refs) {
      try {
        const bin = await this.client.fetchBinary(ref.assetPath);
        const ext = path.extname(ref.assetPath) || extFromContentType(bin.contentType);
        const rawBase = path.basename(ref.assetPath, path.extname(ref.assetPath));
        const safeName = `${sanitizePart(ref.alt || rawBase, 24)}_${rawBase.slice(-10)}${ext}`;
        const localPath = path.join(imgDir, safeName);
        if (!fs.existsSync(localPath)) {
          fs.writeFileSync(localPath, bin.data);
        } else {
          // 刷新时间戳以实现 LRU 淘汰
          const now = new Date();
          try {
            fs.utimesSync(localPath, now, now);
          } catch {
            // ignore
          }
        }
        downloaded.push({
          alt: ref.alt || path.basename(localPath),
          assetPath: ref.assetPath,
          localPath,
        });
      } catch {
        // 单张图片失败不影响主上下文写入
      }
    }
    this.activeImagePaths = new Set(downloaded.map((img) => this.normalizeKey(img.localPath)));
    this.pruneLocalImages();
    return downloaded;
  }

  async writeActiveContext(input: ActiveContextInput): Promise<ActiveContextResult> {
    const combinedMd = [input.selectedText, input.blockMarkdown].filter(Boolean).join('\n');
    const localImages = await this.downloadBlockImages(combinedMd);
    const contextFile = this.getActiveContextFilePath();

    const lines: string[] = [
      '# SiYuan Active Quote Context',
      '',
      `- status: active`,
      `- updatedAt: ${new Date().toISOString()}`,
      `- mode: ${input.mode}`,
      `- docTitle: ${input.docTitle}`,
      `- hPath: ${input.hPath}`,
      `- docId: ${input.docId}`,
      `- blockId: ${input.blockId || ''}`,
      `- blockIds: ${input.blockIds.join(', ')}`,
    ];

    if (input.mirrorPath) {
      lines.push(`- mirrorFile: ${input.mirrorPath}`);
    }

    if (localImages.length > 0) {
      lines.push('', '## Local Images (use read_file to inspect)');
      for (const img of localImages) {
        lines.push(`- ${img.alt}: ${img.localPath}`);
      }
    }

    lines.push('', '## Selected Text', '', input.selectedText || '(empty)');

    if (input.blockMarkdown) {
      lines.push('', '## Full Block Markdown', '', '```markdown', input.blockMarkdown, '```');
    }

    lines.push(
      '',
      '## How to Edit This Block',
      '',
      input.mirrorPath
        ? `Directly edit \`${input.mirrorPath}\` using edit_file. The SiYuan Notes extension watches this file and automatically syncs changes back to SiYuan block \`${input.blockId || ''}\`.`
        : 'No mirror file available for this selection.',
    );

    fs.writeFileSync(contextFile, lines.join('\n') + '\n', 'utf8');
    return { contextFile, localImages };
  }

  clearActiveContext(): void {
    this.activeMirrorPath = undefined;
    this.activeImagePaths.clear();
    try {
      const contextFile = this.getActiveContextFilePath();
      const content = `# SiYuan Active Quote Context\n\n- status: cleared\n- updatedAt: ${new Date().toISOString()}\n`;
      fs.writeFileSync(contextFile, content, 'utf8');
    } catch {
      // ignore
    }
  }

  /**
   * 自动滚动淘汰超出上限的单块镜像（保留最近 20 个）与本地图片缓存（保留最近 30 张）。
   */
  pruneCaches(): { mirrorsRemoved: number; imagesRemoved: number } {
    return {
      mirrorsRemoved: this.pruneBlockMirrors(),
      imagesRemoved: this.pruneLocalImages(),
    };
  }

  /**
   * 手动一键清理临时缓存（单块镜像、本地图片、动作历史回执），默认保留 notes/ 索引与 CURRENT_PAGE.md。
   */
  clearTemporaryCaches(): CacheClearStats {
    const dir = this.getBridgeDir();
    let mirrorsRemoved = 0;
    let imagesRemoved = 0;
    let actionResultsRemoved = 0;

    try {
      for (const entry of fs.readdirSync(dir)) {
        if (BLOCK_MIRROR_RE.test(entry)) {
          const full = path.join(dir, entry);
          try {
            fs.unlinkSync(full);
            this.recordsByPath.delete(this.normalizeKey(full));
            mirrorsRemoved += 1;
          } catch {
            // ignore locked file
          }
        }
      }
    } catch {
      // ignore
    }

    const imgDir = path.join(dir, 'images');
    if (fs.existsSync(imgDir)) {
      try {
        for (const entry of fs.readdirSync(imgDir)) {
          const full = path.join(imgDir, entry);
          try {
            if (fs.statSync(full).isFile()) {
              fs.unlinkSync(full);
              imagesRemoved += 1;
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }

    const actionsDir = path.join(dir, 'actions');
    if (fs.existsSync(actionsDir)) {
      try {
        for (const entry of fs.readdirSync(actionsDir)) {
          if (entry.toLowerCase().endsWith('.result.json')) {
            try {
              fs.unlinkSync(path.join(actionsDir, entry));
              actionResultsRemoved += 1;
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
    }

    this.clearActiveContext();
    return { mirrorsRemoved, imagesRemoved, actionResultsRemoved };
  }

  private pruneBlockMirrors(maxKeep = MAX_BLOCK_MIRRORS): number {
    const dir = this.getBridgeDir();
    let removed = 0;
    try {
      const protectedKey = this.activeMirrorPath ? this.normalizeKey(this.activeMirrorPath) : '';
      const files = fs
        .readdirSync(dir)
        .filter((f) => BLOCK_MIRROR_RE.test(f))
        .map((f) => {
          const full = path.join(dir, f);
          return { full, key: this.normalizeKey(full), mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);

      let kept = 0;
      for (const item of files) {
        if (item.key === protectedKey || kept < maxKeep) {
          kept += 1;
          continue;
        }
        try {
          fs.unlinkSync(item.full);
          this.recordsByPath.delete(item.key);
          removed += 1;
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    return removed;
  }

  private pruneLocalImages(maxKeep = MAX_LOCAL_IMAGES): number {
    const imgDir = path.join(this.getBridgeDir(), 'images');
    if (!fs.existsSync(imgDir)) {
      return 0;
    }
    let removed = 0;
    try {
      const files = fs
        .readdirSync(imgDir)
        .map((f) => {
          const full = path.join(imgDir, f);
          const stat = fs.statSync(full);
          return stat.isFile() ? { full, key: this.normalizeKey(full), mtime: stat.mtimeMs } : null;
        })
        .filter((x): x is { full: string; key: string; mtime: number } => Boolean(x))
        .sort((a, b) => b.mtime - a.mtime);

      let kept = 0;
      for (const item of files) {
        if (this.activeImagePaths.has(item.key) || kept < maxKeep) {
          kept += 1;
          continue;
        }
        try {
          fs.unlinkSync(item.full);
          removed += 1;
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    return removed;
  }

  findRecordByPath(filePath: string): MirrorRecord | undefined {
    return this.recordsByPath.get(this.normalizeKey(filePath));
  }

  dispose(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const watcher of this.fsWatchers.values()) {
      watcher.close();
    }
    this.fsWatchers.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }

  private normalizeKey(filePath: string): string {
    return path.resolve(filePath).toLowerCase();
  }

  private ensureWatchingDir(dir: string): void {
    const dirKey = this.normalizeKey(dir);
    if (this.fsWatchers.has(dirKey)) {
      return;
    }
    try {
      const watcher = fs.watch(dir, (_eventType, filename) => {
        if (!filename) {
          return;
        }
        const fullPath = path.join(dir, filename.toString());
        const key = this.normalizeKey(fullPath);
        if (!this.recordsByPath.has(key)) {
          return;
        }
        const prev = this.debounceTimers.get(key);
        if (prev) {
          clearTimeout(prev);
        }
        this.debounceTimers.set(
          key,
          setTimeout(() => {
            this.debounceTimers.delete(key);
            void this.syncFileToSiYuan(key);
          }, 350),
        );
      });
      this.fsWatchers.set(dirKey, watcher);
    } catch {
      // onDidSaveTextDocument 依然作为兜底
    }
  }

  private async syncFileToSiYuan(key: string, explicitContent?: string): Promise<void> {
    const record = this.recordsByPath.get(key);
    if (!record) {
      return;
    }

    let content: string;
    try {
      content = explicitContent !== undefined ? explicitContent : fs.readFileSync(record.filePath, 'utf8');
    } catch {
      return;
    }

    if (content === record.lastSyncedContent) {
      return;
    }

    try {
      await this.client.updateBlock(record.blockId, content);
      record.lastSyncedContent = content;
      this.onBlockSynced(record.docId, record.blockId, record.docTitle);
    } catch (error) {
      this.onError(error);
    }
  }
}

function extFromContentType(ct: string): string {
  const lower = ct.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('gif')) return '.gif';
  if (lower.includes('svg')) return '.svg';
  return '.bin';
}

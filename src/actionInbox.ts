import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SiYuanClient } from './api';

export interface SiYuanActionRequest {
  action:
  | 'createSubDoc'
  | 'createDoc'
  | 'appendBlock'
  | 'insertBlockAfter'
  | 'updateBlock'
  | 'deleteBlock'
  | 'renameDoc';
  // createSubDoc / createDoc
  title?: string;
  notebook?: string;
  path?: string;
  parentDocId?: string;
  parentHPath?: string;
  markdown?: string;
  openInNewTab?: boolean;
  // block / doc ops
  docId?: string;
  blockId?: string;
  previousId?: string;
}

export interface SiYuanActionResult {
  ok: boolean;
  action?: string;
  docId?: string;
  blockId?: string;
  title?: string;
  notebook?: string;
  hPath?: string;
  error?: string;
  processedAt: string;
}

export interface ActionInboxCallbacks {
  onDocCreated: (params: {
    docId: string;
    title: string;
    notebook: string;
    openInNewTab: boolean;
  }) => Promise<void>;
  onDocMutated: (docId: string, highlightBlockId?: string, banner?: string) => void;
  onTreeChanged: (notebookId?: string) => void;
  onIndexNeedsPoll: () => void;
}

/**
 * 本地动作收件箱（SiyuanExtensionLocal/actions/*.json）：
 * Agent 在沙箱内用普通 write_file 投递任务 JSON，插件自动调用思源内核 API 执行，
 * 写回 *.result.json，刷新左侧笔记树与 @ 索引，并可在新标签页中自动打开新建子页。
 */
export class SiYuanActionInbox implements vscode.Disposable {
  private watcher?: fs.FSWatcher;
  private pollTimer?: NodeJS.Timeout;
  private readonly processing = new Set<string>();

  constructor(
    private readonly client: SiYuanClient,
    private readonly getBridgeDir: () => string,
    private readonly callbacks: ActionInboxCallbacks,
  ) { }

  getActionsDir(): string {
    const dir = path.join(this.getBridgeDir(), 'actions');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  start(): void {
    this.stop();
    const dir = this.getActionsDir();
    try {
      this.watcher = fs.watch(dir, (_eventType, filename) => {
        if (!filename) {
          return;
        }
        const name = filename.toString();
        if (this.isRequestFile(name)) {
          const full = path.join(dir, name);
          setTimeout(() => {
            void this.processFile(full);
          }, 80);
        }
      });
    } catch {
      // 轮询兜底
    }

    // 轻量轮询兜底（800ms），避免 Windows fs.watch 漏事件
    this.pollTimer = setInterval(() => {
      void this.scanDir();
    }, 800);

    void this.scanDir();
  }

  stop(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  dispose(): void {
    this.stop();
  }

  async scanDir(): Promise<void> {
    const dir = this.getActionsDir();
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (this.isRequestFile(name)) {
        await this.processFile(path.join(dir, name));
      }
    }
  }

  private isRequestFile(name: string): boolean {
    const lower = name.toLowerCase();
    return lower.endsWith('.json') && !lower.endsWith('.result.json') && !lower.startsWith('.');
  }

  private async processFile(filePath: string): Promise<void> {
    const key = path.resolve(filePath).toLowerCase();
    if (this.processing.has(key) || !fs.existsSync(filePath)) {
      return;
    }
    this.processing.add(key);

    const baseName = path.basename(filePath, '.json');
    const resultPath = path.join(path.dirname(filePath), `${baseName}.result.json`);

    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) {
        return;
      }

      let req: SiYuanActionRequest;
      try {
        req = JSON.parse(raw) as SiYuanActionRequest;
      } catch {
        // 文件可能仍在写入中，等下一次轮询再读；若已存在超过 3 秒仍损坏则报错退出
        const stat = fs.statSync(filePath);
        if (Date.now() - stat.mtimeMs < 3000) {
          return;
        }
        throw new Error('JSON 格式解析失败');
      }

      const result = await this.executeAction(req);
      fs.writeFileSync(resultPath, JSON.stringify(result, null, 2), 'utf8');
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      this.pruneOldResults(path.dirname(filePath));
    } catch (error) {
      const result: SiYuanActionResult = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        processedAt: new Date().toISOString(),
      };
      try {
        fs.writeFileSync(resultPath, JSON.stringify(result, null, 2), 'utf8');
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch {
        // ignore
      }
    } finally {
      this.processing.delete(key);
    }
  }

  private async executeAction(req: SiYuanActionRequest): Promise<SiYuanActionResult> {
    const processedAt = new Date().toISOString();

    switch (req.action) {
      case 'createSubDoc': {
        const cleanTitle = String(req.title ?? '').trim().replace(/\//g, '／');
        if (!cleanTitle) {
          throw new Error('createSubDoc 缺少 title');
        }
        let notebook = String(req.notebook ?? '').trim();
        let parentHPath = String(req.parentHPath ?? '').trim();
        const parentDocId = String(req.parentDocId ?? '').trim();

        if (parentDocId) {
          if (!notebook) {
            const pInfo = await this.client.pathByID(parentDocId);
            notebook = pInfo.notebook;
          }
          if (!parentHPath) {
            parentHPath = await this.client.hPathByID(parentDocId);
          }
        }
        if (!notebook) {
          throw new Error('createSubDoc 需要提供 parentDocId 或 notebook');
        }

        const normalizedParent = parentHPath ? `/${parentHPath.replace(/^\/+|\/+$/g, '')}` : '';
        const fullHPath = `${normalizedParent}/${cleanTitle}`;
        const newDocId = await this.client.createDoc(notebook, fullHPath, req.markdown ?? '');

        this.callbacks.onTreeChanged(notebook);
        this.callbacks.onIndexNeedsPoll();
        await this.callbacks.onDocCreated({
          docId: newDocId,
          title: cleanTitle,
          notebook,
          openInNewTab: req.openInNewTab !== false,
        });

        return {
          ok: true,
          action: req.action,
          docId: newDocId,
          title: cleanTitle,
          notebook,
          hPath: fullHPath,
          processedAt,
        };
      }

      case 'createDoc': {
        const notebook = String(req.notebook ?? '').trim();
        const rawPath = String(req.path ?? '').trim();
        if (!notebook || !rawPath) {
          throw new Error('createDoc 需要提供 notebook 与 path');
        }
        const normalizedPath = `/${rawPath.replace(/^\/+/, '')}`;
        const title =
          String(req.title ?? '').trim() ||
          normalizedPath.split('/').filter(Boolean).pop() ||
          '未命名文档';
        const newDocId = await this.client.createDoc(notebook, normalizedPath, req.markdown ?? '');

        this.callbacks.onTreeChanged(notebook);
        this.callbacks.onIndexNeedsPoll();
        await this.callbacks.onDocCreated({
          docId: newDocId,
          title,
          notebook,
          openInNewTab: req.openInNewTab !== false,
        });

        return {
          ok: true,
          action: req.action,
          docId: newDocId,
          title,
          notebook,
          hPath: normalizedPath,
          processedAt,
        };
      }

      case 'appendBlock': {
        const docId = String(req.docId ?? '').trim();
        const markdown = String(req.markdown ?? '');
        if (!docId || !markdown.trim()) {
          throw new Error('appendBlock 需要提供 docId 与 markdown');
        }
        await this.client.appendBlock(docId, markdown);
        this.callbacks.onDocMutated(docId, undefined, '✓ Agent 已追加新内容');
        this.callbacks.onIndexNeedsPoll();
        return { ok: true, action: req.action, docId, processedAt };
      }

      case 'insertBlockAfter': {
        const previousId = String(req.previousId ?? '').trim();
        const markdown = String(req.markdown ?? '');
        if (!previousId || !markdown.trim()) {
          throw new Error('insertBlockAfter 需要提供 previousId 与 markdown');
        }
        await this.client.insertBlockAfter(previousId, markdown);
        const docId = String(req.docId ?? '').trim() || (await this.client.blockRootId(previousId)) || '';
        if (docId) {
          this.callbacks.onDocMutated(docId, previousId, '✓ Agent 已插入新块');
        }
        this.callbacks.onIndexNeedsPoll();
        return { ok: true, action: req.action, docId, blockId: previousId, processedAt };
      }

      case 'updateBlock': {
        const blockId = String(req.blockId ?? '').trim();
        const markdown = String(req.markdown ?? '');
        if (!blockId) {
          throw new Error('updateBlock 需要提供 blockId');
        }
        await this.client.updateBlock(blockId, markdown);
        const docId = String(req.docId ?? '').trim() || (await this.client.blockRootId(blockId)) || '';
        if (docId) {
          this.callbacks.onDocMutated(docId, blockId, '✓ Agent 已更新内容块');
        }
        this.callbacks.onIndexNeedsPoll();
        return { ok: true, action: req.action, docId, blockId, processedAt };
      }

      case 'deleteBlock': {
        const blockId = String(req.blockId ?? '').trim();
        if (!blockId) {
          throw new Error('deleteBlock 需要提供 blockId');
        }
        const docId = String(req.docId ?? '').trim() || (await this.client.blockRootId(blockId)) || '';
        await this.client.deleteBlock(blockId);
        if (docId) {
          this.callbacks.onDocMutated(docId, undefined, '✓ Agent 已删除内容块');
        }
        this.callbacks.onIndexNeedsPoll();
        return { ok: true, action: req.action, docId, blockId, processedAt };
      }

      case 'renameDoc': {
        const docId = String(req.docId ?? '').trim();
        const title = String(req.title ?? '').trim();
        if (!docId || !title) {
          throw new Error('renameDoc 需要提供 docId 与 title');
        }
        const pInfo = await this.client.pathByID(docId);
        await this.client.renameDoc(pInfo.notebook, pInfo.path, title);
        this.callbacks.onTreeChanged(pInfo.notebook);
        this.callbacks.onDocMutated(docId, undefined, `✓ 已重命名为「${title}」`);
        this.callbacks.onIndexNeedsPoll();
        return {
          ok: true,
          action: req.action,
          docId,
          title,
          notebook: pInfo.notebook,
          processedAt,
        };
      }

      default:
        throw new Error(`不支持的动作类型：${String((req as { action?: unknown }).action)}`);
    }
  }

  private pruneOldResults(dir: string): void {
    try {
      const results = fs
        .readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith('.result.json'))
        .map((f) => {
          const full = path.join(dir, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);

      for (const stale of results.slice(20)) {
        fs.unlinkSync(stale.full);
      }
    } catch {
      // ignore
    }
  }
}

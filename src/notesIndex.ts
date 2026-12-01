import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SiYuanClient } from './api';
import { readConfig } from './config';

interface ManifestItem {
  relPath: string;
  mtime: number;
  updated?: string;
}

interface ManifestData {
  version: number;
  lastUpdated: string;
  docs: Record<string, ManifestItem>;
}

function sanitizeSegment(seg: string, fallback: string): string {
  const cleaned = seg
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\.+$/g, '')
    .trim();
  return (cleaned || fallback).slice(0, 80).trim() || fallback;
}

function buildRelPath(notebookName: string, hPath: string, docId: string): string {
  const nbSeg = sanitizeSegment(notebookName, 'notebook');
  const rawSegs = hPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawSegs.length === 0) {
    rawSegs.push(docId);
  }
  const safeSegs = rawSegs.map((s, idx) =>
    sanitizeSegment(s, idx === rawSegs.length - 1 ? docId : 'folder'),
  );
  const last = safeSegs.pop() || docId;
  return path.join(nbSeg, ...safeSegs, `${last}.md`);
}

function removeEmptyParentDirs(filePath: string, stopRoot: string): void {
  let current = path.dirname(filePath);
  const resolvedRoot = path.resolve(stopRoot).toLowerCase();
  while (path.resolve(current).toLowerCase() !== resolvedRoot) {
    try {
      const entries = fs.readdirSync(current);
      if (entries.length > 0) {
        break;
      }
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

/**
 * 实时增量思源笔记索引（SiyuanExtensionLocal/notes/）：
 * - 只导出纯文本 Markdown（不复制 assets 图片/PDF 和思源数据库本体）
 * - 首次基于 listDocsByPath 递归扫描全部打开笔记本，后续每 3 秒仅查 updated > lastUpdated
 * - 用户在思源软件里改了或新建了哪篇，3 秒内仅增量更新那一篇 .md，
 *   让 Antigravity 原生 @Files 随时搜索并引用最新思源页面。
 */
export class SiYuanNotesIndex implements vscode.Disposable {
  private pollTimer?: NodeJS.Timeout;
  private syncingFull = false;
  private polling = false;
  private manifest: ManifestData = { version: 1, lastUpdated: '', docs: {} };
  private notebookNameMap = new Map<string, string>();
  private lastStats = { total: 0, updatedCount: 0 };

  constructor(
    private readonly client: SiYuanClient,
    private readonly getBridgeDir: () => string,
  ) { }

  getNotesDir(): string {
    const dir = path.join(this.getBridgeDir(), 'notes');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getStats(): { total: number; updatedCount: number } {
    return { ...this.lastStats };
  }

  start(): void {
    this.stop();
    if (!readConfig().syncNotesIndex) {
      return;
    }
    this.loadManifest();
    // 启动后立即后台增量同步一次
    void this.syncFullIncremental();
    // 每 3 秒轻量检查在思源客户端中的改动
    this.pollTimer = setInterval(() => {
      if (readConfig().syncNotesIndex) {
        void this.pollChanges();
      }
    }, 3000);
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  dispose(): void {
    this.stop();
  }

  clearAll(): void {
    const notesDir = this.getNotesDir();
    try {
      fs.rmSync(notesDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    this.manifest = { version: 1, lastUpdated: '', docs: {} };
    this.lastStats = { total: 0, updatedCount: 0 };
  }

  async syncFullIncremental(): Promise<{ total: number; updated: number; removed: number }> {
    if (this.syncingFull) {
      return { total: this.lastStats.total, updated: 0, removed: 0 };
    }
    this.syncingFull = true;
    try {
      const notesDir = this.getNotesDir();
      this.loadManifest();

      const notebooks = (await this.client.notebooks()).filter((nb) => !nb.closed);
      this.notebookNameMap.clear();
      for (const nb of notebooks) {
        this.notebookNameMap.set(nb.id, nb.name);
      }

      const seenIds = new Set<string>();
      let updatedCount = 0;
      const usedPaths = new Set<string>();

      for (const nb of notebooks) {
        const docs = await this.client.listAllDocsOfNotebook(nb.id, nb.name);
        for (const doc of docs) {
          seenIds.add(doc.id);
          let relPath = buildRelPath(nb.name, doc.hPath, doc.id);
          const lowerRel = relPath.toLowerCase();
          if (usedPaths.has(lowerRel)) {
            const parsed = path.parse(relPath);
            relPath = path.join(parsed.dir, `${parsed.name}_${doc.id.slice(-7)}${parsed.ext}`);
          }
          usedPaths.add(relPath.toLowerCase());

          const prev = this.manifest.docs[doc.id];
          const absPath = path.join(notesDir, relPath);
          const needExport =
            !prev ||
            prev.mtime !== doc.mtime ||
            prev.relPath !== relPath ||
            !fs.existsSync(absPath);

          if (needExport) {
            if (prev && prev.relPath !== relPath) {
              const oldAbs = path.join(notesDir, prev.relPath);
              if (fs.existsSync(oldAbs)) {
                fs.unlinkSync(oldAbs);
                removeEmptyParentDirs(oldAbs, notesDir);
              }
            }
            await this.exportOneDoc(doc.id, nb.name, doc.hPath, absPath);
            this.manifest.docs[doc.id] = {
              relPath,
              mtime: doc.mtime,
            };
            updatedCount += 1;
          }
        }
      }

      // 清理思源里已删除或所在笔记本已关闭的旧索引文件
      let removedCount = 0;
      for (const id of Object.keys(this.manifest.docs)) {
        if (!seenIds.has(id)) {
          const oldAbs = path.join(notesDir, this.manifest.docs[id].relPath);
          if (fs.existsSync(oldAbs)) {
            fs.unlinkSync(oldAbs);
            removeEmptyParentDirs(oldAbs, notesDir);
          }
          delete this.manifest.docs[id];
          removedCount += 1;
        }
      }

      const latest = await this.client.latestDocUpdated().catch(() => '');
      if (latest) {
        this.manifest.lastUpdated = latest;
      }
      this.saveManifest();
      this.lastStats = { total: seenIds.size, updatedCount };
      return { total: seenIds.size, updated: updatedCount, removed: removedCount };
    } catch {
      return { total: this.lastStats.total, updated: 0, removed: 0 };
    } finally {
      this.syncingFull = false;
    }
  }

  async pollChanges(): Promise<number> {
    if (this.syncingFull || this.polling) {
      return 0;
    }
    this.polling = true;
    try {
      if (!this.manifest.lastUpdated) {
        await this.syncFullIncremental();
        return 0;
      }

      const changed = await this.client.listChangedDocsSince(this.manifest.lastUpdated);
      if (changed.length === 0) {
        return 0;
      }

      if (this.notebookNameMap.size === 0) {
        const notebooks = (await this.client.notebooks()).filter((nb) => !nb.closed);
        for (const nb of notebooks) {
          this.notebookNameMap.set(nb.id, nb.name);
        }
      }

      const notesDir = this.getNotesDir();
      let synced = 0;
      let maxUpdated = this.manifest.lastUpdated;

      for (const row of changed) {
        if (row.updated > maxUpdated) {
          maxUpdated = row.updated;
        }
        const nbName = this.notebookNameMap.get(row.box);
        if (!nbName) {
          continue; // 忽略已关闭笔记本
        }
        const hPath =
          row.hpath && !row.hpath.endsWith('/')
            ? row.hpath
            : `${(row.hpath || '').replace(/\/+$/, '')}/${row.content || row.id}`;
        const relPath = buildRelPath(nbName, hPath, row.id);
        const prev = this.manifest.docs[row.id];
        if (prev && prev.relPath !== relPath) {
          const oldAbs = path.join(notesDir, prev.relPath);
          if (fs.existsSync(oldAbs)) {
            fs.unlinkSync(oldAbs);
            removeEmptyParentDirs(oldAbs, notesDir);
          }
        }
        const absPath = path.join(notesDir, relPath);
        await this.exportOneDoc(row.id, nbName, hPath, absPath);
        this.manifest.docs[row.id] = {
          relPath,
          mtime: prev?.mtime ?? Math.floor(Date.now() / 1000),
          updated: row.updated,
        };
        synced += 1;
      }

      this.manifest.lastUpdated = maxUpdated;
      this.lastStats = { total: Object.keys(this.manifest.docs).length, updatedCount: synced };
      this.saveManifest();
      return synced;
    } catch {
      return 0;
    } finally {
      this.polling = false;
    }
  }

  private async exportOneDoc(
    docId: string,
    notebookName: string,
    hPath: string,
    absPath: string,
  ): Promise<void> {
    const exported = await this.client.exportMarkdown(docId);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const header = [
      `<!-- siyuan-note-mirror | docId: ${docId} | notebook: ${notebookName} | hPath: ${exported.hPath || hPath} -->`,
      '',
    ].join('\n');
    fs.writeFileSync(absPath, header + (exported.content || ''), 'utf8');
  }

  private manifestPath(): string {
    return path.join(this.getNotesDir(), '.manifest.json');
  }

  private loadManifest(): void {
    try {
      const p = this.manifestPath();
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as ManifestData;
        if (parsed && typeof parsed === 'object' && parsed.docs) {
          this.manifest = parsed;
          this.lastStats.total = Object.keys(parsed.docs).length;
        }
      }
    } catch {
      this.manifest = { version: 1, lastUpdated: '', docs: {} };
    }
  }

  private saveManifest(): void {
    try {
      fs.writeFileSync(this.manifestPath(), JSON.stringify(this.manifest, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }
}

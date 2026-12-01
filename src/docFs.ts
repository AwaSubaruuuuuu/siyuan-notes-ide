import * as vscode from 'vscode';
import { SiYuanClient } from './api';
import { readConfig } from './config';

export const SCHEME = 'siyuan-doc';

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim();
  return cleaned || 'untitled';
}

export function docUri(id: string, title?: string): vscode.Uri {
  const filename = sanitizeFilename(title || id);
  return vscode.Uri.from({
    scheme: SCHEME,
    path: `/${filename}.md`,
    query: `id=${encodeURIComponent(id)}`,
  });
}

export function docIdOf(uri: vscode.Uri): string {
  const params = new URLSearchParams(uri.query);
  const fromQuery = params.get('id');
  if (fromQuery) {
    return fromQuery;
  }
  return uri.path.replace(/^\//, '').replace(/\.md$/i, '');
}

export function docTitleOf(uri: vscode.Uri): string {
  return uri.path.replace(/^\//, '').replace(/\.md$/i, '') || docIdOf(uri);
}

function stripLeadingFrontmatter(markdown: string): string {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/);
  return match ? markdown.slice(match[0].length) : markdown;
}

interface CacheEntry {
  data: Uint8Array;
  mtime: number;
}

export class SiYuanDocFs implements vscode.FileSystemProvider {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly client: SiYuanClient) {}

  clearCache(): void {
    this.cache.clear();
  }

  /** 让已打开的编辑器重新从内核拉取内容 */
  invalidate(uri: vscode.Uri): void {
    this.cache.delete(docIdOf(uri));
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const id = docIdOf(uri);
    const entry = this.cache.get(id);
    if (entry) {
      return {
        type: vscode.FileType.File,
        ctime: 0,
        mtime: entry.mtime,
        size: entry.data.byteLength,
      };
    }
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: 1,
      size: 0,
    };
  }

  async readDirectory(): Promise<[string, vscode.FileType][]> {
    return [];
  }

  async createDirectory(): Promise<void> {
    throw vscode.FileSystemError.NoPermissions('思源文档不支持在此创建目录');
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const id = docIdOf(uri);
    const cached = this.cache.get(id);
    if (cached) {
      return cached.data;
    }

    const conf = readConfig();
    let markdown: string;
    if (conf.markdownFormat === 'kramdown') {
      markdown = await this.client.kramdown(id);
    } else {
      const exported = await this.client.exportMarkdown(id);
      markdown = exported.content;
    }

    const data = new TextEncoder().encode(markdown);
    this.cache.set(id, { data, mtime: Date.now() });
    return data;
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const id = docIdOf(uri);
    const rawMarkdown = new TextDecoder().decode(content);
    const conf = readConfig();
    const markdown =
      conf.markdownFormat === 'clean' ? stripLeadingFrontmatter(rawMarkdown) : rawMarkdown;

    if (conf.writeMode === 'copy') {
      const info = await this.client.pathByID(id);
      const row = await this.client.docRow(id);
      const title = (row?.content || docTitleOf(uri) || id).replace(/[/\\]/g, '／');
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const basePath = `/${conf.copyPath.replace(/^\/+|\/+$/g, '')}`;
      const newId = await this.client.createDoc(
        info.notebook,
        `${basePath}/${title}-${stamp}`,
        markdown,
      );
      this.cache.set(id, { data: content, mtime: Date.now() });
      void vscode.window.showInformationMessage(`已另存为新的思源文档：${newId}`);
      return;
    }

    await this.client.updateDocMarkdown(id, markdown);
    this.cache.set(id, { data: content, mtime: Date.now() });
  }

  async delete(): Promise<void> {
    throw vscode.FileSystemError.NoPermissions('思源文档不支持在此删除');
  }

  async rename(): Promise<void> {
    throw vscode.FileSystemError.NoPermissions('思源文档不支持在此重命名');
  }
}

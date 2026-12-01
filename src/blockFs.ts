import * as vscode from 'vscode';
import { SiYuanClient } from './api';

export const BLOCK_SCHEME = 'siyuan-block';

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim();
  return cleaned || 'block';
}

export function blockUri(blockId: string, docId: string, docTitle?: string): vscode.Uri {
  const shortId = blockId.slice(-7);
  const base = sanitizeFilename(docTitle || docId);
  return vscode.Uri.from({
    scheme: BLOCK_SCHEME,
    path: `/${base} [${shortId}].md`,
    query: `blockId=${encodeURIComponent(blockId)}&docId=${encodeURIComponent(docId)}`,
  });
}

export function parseBlockUri(uri: vscode.Uri): { blockId: string; docId: string } {
  const params = new URLSearchParams(uri.query);
  return {
    blockId: params.get('blockId') || '',
    docId: params.get('docId') || '',
  };
}

interface BlockCacheEntry {
  data: Uint8Array;
  mtime: number;
}

export class SiYuanBlockFs implements vscode.FileSystemProvider {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;
  private readonly cache = new Map<string, BlockCacheEntry>();

  constructor(
    private readonly client: SiYuanClient,
    private readonly onBlockSaved: (docId: string, blockId: string) => void,
  ) {}

  clearCache(): void {
    this.cache.clear();
  }

  invalidateBlock(uri: vscode.Uri): void {
    const { blockId } = parseBlockUri(uri);
    if (blockId) {
      this.cache.delete(blockId);
    }
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { blockId } = parseBlockUri(uri);
    const entry = this.cache.get(blockId);
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: entry ? entry.mtime : 1,
      size: entry ? entry.data.byteLength : 0,
    };
  }

  async readDirectory(): Promise<[string, vscode.FileType][]> {
    return [];
  }

  async createDirectory(): Promise<void> {
    throw vscode.FileSystemError.NoPermissions('思源内容块不支持创建目录');
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { blockId } = parseBlockUri(uri);
    if (!blockId) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const cached = this.cache.get(blockId);
    if (cached) {
      return cached.data;
    }
    const markdown = await this.client.getBlockMarkdown(blockId);
    const data = new TextEncoder().encode(markdown);
    this.cache.set(blockId, { data, mtime: Date.now() });
    return data;
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const { blockId, docId } = parseBlockUri(uri);
    if (!blockId) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const markdown = new TextDecoder().decode(content);
    await this.client.updateBlock(blockId, markdown);
    this.cache.set(blockId, { data: content, mtime: Date.now() });
    if (docId) {
      this.onBlockSaved(docId, blockId);
    }
  }

  async delete(): Promise<void> {
    throw vscode.FileSystemError.NoPermissions('请回到思源页面删除内容块');
  }

  async rename(): Promise<void> {
    throw vscode.FileSystemError.NoPermissions('思源内容块不支持重命名文件');
  }
}

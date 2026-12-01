import * as vscode from 'vscode';
import { DocFile, NotebookInfo, SiYuanClient } from './api';

export type SiYuanNode =
  | { kind: 'notebook'; notebook: NotebookInfo }
  | { kind: 'doc'; notebookId: string; notebookName: string; doc: DocFile };

export class SiYuanTree implements vscode.TreeDataProvider<SiYuanNode> {
  private readonly changed = new vscode.EventEmitter<SiYuanNode | undefined | void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly dirCache = new Map<string, DocFile[]>();
  private lastError = '';

  constructor(
    private readonly client: SiYuanClient,
    private readonly onError: (error: unknown) => void,
  ) {}

  refresh(notebookId?: string): void {
    if (notebookId) {
      const prefix = `${notebookId}:`;
      for (const key of this.dirCache.keys()) {
        if (key.startsWith(prefix)) {
          this.dirCache.delete(key);
        }
      }
    } else {
      this.dirCache.clear();
    }
    this.lastError = '';
    this.changed.fire();
  }

  getTreeItem(node: SiYuanNode): vscode.TreeItem {
    if (node.kind === 'notebook') {
      const item = new vscode.TreeItem(node.notebook.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `nb:${node.notebook.id}`;
      item.iconPath = new vscode.ThemeIcon('notebook');
      item.contextValue = 'siyuanNotebook';
      item.tooltip = `${node.notebook.name}\nID: ${node.notebook.id}`;
      return item;
    }

    const { doc, notebookName } = node;
    const hasChildren = doc.subFileCount > 0;
    const title = doc.name || doc.id;
    const item = new vscode.TreeItem(
      title,
      hasChildren ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    );
    item.id = `doc:${doc.id}`;
    item.iconPath = new vscode.ThemeIcon(hasChildren ? 'book' : 'file-text');
    if (hasChildren) {
      item.description = `${doc.subFileCount}`;
    }
    item.tooltip = `${title}\n笔记本: ${notebookName}\nID: ${doc.id}`;
    item.contextValue = 'siyuanDoc';
    item.command = {
      command: 'siyuanNotes.openDoc',
      title: '打开文档',
      arguments: [doc.id, title],
    };
    return item;
  }

  async getChildren(node?: SiYuanNode): Promise<SiYuanNode[]> {
    try {
      if (!node) {
        const notebooks = await this.client.notebooks();
        this.lastError = '';
        return notebooks
          .filter((notebook) => !notebook.closed)
          .map((notebook) => ({ kind: 'notebook', notebook }) as SiYuanNode);
      }

      if (node.kind === 'notebook') {
        const files = await this.loadDir(node.notebook.id, '/');
        return files.map((doc) => ({
          kind: 'doc',
          notebookId: node.notebook.id,
          notebookName: node.notebook.name,
          doc,
        }));
      }

      const files = await this.loadDir(node.notebookId, node.doc.path);
      return files.map((doc) => ({
        kind: 'doc',
        notebookId: node.notebookId,
        notebookName: node.notebookName,
        doc,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.lastError) {
        this.lastError = message;
        this.onError(error);
      }
      return [];
    }
  }

  private async loadDir(notebookId: string, path: string): Promise<DocFile[]> {
    const key = `${notebookId}:${path}`;
    const cached = this.dirCache.get(key);
    if (cached) {
      return cached;
    }
    const files = await this.client.listDocsByPath(notebookId, path);
    this.dirCache.set(key, files);
    this.lastError = '';
    return files;
  }
}

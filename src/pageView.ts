import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { DocDomResult, SiYuanClient } from './api';
import { readConfig } from './config';

interface HistoryEntry {
  docId: string;
  title: string;
}

interface PanelSession {
  panel: vscode.WebviewPanel;
  docId: string;
  title: string;
  box: string;
  path: string;
  hPath: string;
  updated: string;
  fingerprint: string;
  autoSync: boolean;
  isEditing: boolean;
  ready: boolean;
  isShared: boolean;
  pendingHighlightId?: string;
  backStack: HistoryEntry[];
  forwardStack: HistoryEntry[];
  syncTimer?: NodeJS.Timeout;
  syncing: boolean;
}

export interface AgentContextPayload {
  mode: 'ask' | 'edit';
  docId: string;
  docTitle: string;
  hPath: string;
  blockId?: string;
  blockIds: string[];
  selectedText: string;
  blockMarkdown?: string;
}

export interface OpenBlockEditorPayload {
  docId: string;
  docTitle: string;
  blockId: string;
  selectedText?: string;
  triggerInlineAi?: boolean;
}

export interface AgentDispatchResult {
  autoInjected: boolean;
  mirrorPath?: string;
}

export interface ActivePageSnapshot {
  docId: string;
  docTitle: string;
  hPath: string;
  box: string;
  updated?: string;
}

interface PageCallbacks {
  onOpenMarkdown: (docId: string, title: string) => Promise<void>;
  onOpenExternal: (docId?: string) => Promise<void>;
  onDocRenamed: (notebookId?: string) => void;
  onSendToAgent: (payload: AgentContextPayload) => Promise<AgentDispatchResult>;
  onOpenBlockInEditor: (payload: OpenBlockEditorPayload) => Promise<void>;
  onClearIsland?: () => void;
  onActivePageChanged?: (page: ActivePageSnapshot | null) => void;
}

interface KaTeXBundle {
  js: string;
  css: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripFontFaces(css: string): string {
  return css.replace(/@font-face\s*\{[^}]*\}/g, '');
}

const SIYUAN_ID_RE = /\b(\d{14}-[a-z0-9]{7})\b/i;

function extractInternalSiYuanId(href: string, baseUrl: string): string | undefined {
  const trimmed = href.trim();
  if (!trimmed) {
    return undefined;
  }

  // 1. siyuan://blocks/<id>
  const syProto = trimmed.match(/^siyuan:\/\/blocks\/(\d{14}-[a-z0-9]{7})/i);
  if (syProto) {
    return syProto[1];
  }

  // 2. 裸块 ID 或 .sy 路径
  if (/^\d{14}-[a-z0-9]{7}$/i.test(trimmed)) {
    return trimmed;
  }
  const syPath = trimmed.match(/\/(\d{14}-[a-z0-9]{7})\.sy(?:[?#]|$)/i);
  if (syPath) {
    return syPath[1];
  }

  // 3. 本地 / 当前配置的思源 Web URL（含 ?id=<id> 或 #id）
  try {
    const u = new URL(trimmed);
    let baseOrigin = '';
    try {
      baseOrigin = new URL(baseUrl).origin;
    } catch {
      baseOrigin = '';
    }
    const isLocalSiYuan =
      (baseOrigin && u.origin === baseOrigin) ||
      ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
        (u.pathname.includes('/stage/build/') || u.searchParams.has('id')));
    if (isLocalSiYuan) {
      const idParam = u.searchParams.get('id');
      if (idParam && SIYUAN_ID_RE.test(idParam)) {
        return idParam.match(SIYUAN_ID_RE)?.[1];
      }
      const urlParam = u.searchParams.get('url');
      if (urlParam) {
        const inner = urlParam.match(SIYUAN_ID_RE);
        if (inner) {
          return inner[1];
        }
      }
      const hashMatch = u.hash.match(SIYUAN_ID_RE);
      if (hashMatch) {
        return hashMatch[1];
      }
    }
  } catch {
    // 非标准 URL，跳过
  }

  return undefined;
}

function isNotionUrl(href: string): boolean {
  try {
    const u = new URL(href);
    return u.hostname === 'notion.so' || u.hostname.endsWith('.notion.so') || u.hostname.endsWith('.notion.site');
  } catch {
    return false;
  }
}

function extractNotionSlugTitle(href: string): string | undefined {
  try {
    const u = new URL(href);
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    const stripped = seg.replace(/-[0-9a-f]{32}$/i, '').replace(/^[0-9a-f]{32}$/i, '').trim();
    if (!stripped) {
      return undefined;
    }
    return stripped.replace(/-/g, ' ').trim();
  } catch {
    return undefined;
  }
}

export class SiYuanPageManager implements vscode.Disposable {
  private sharedSession?: PanelSession;
  private readonly docSessions = new Map<string, PanelSession>();
  private katexCache?: KaTeXBundle | null;

  constructor(
    private readonly client: SiYuanClient,
    private readonly callbacks: PageCallbacks,
  ) { }

  async openDoc(
    docId: string,
    title: string,
    options: { forceNewTab?: boolean; viewColumn?: vscode.ViewColumn; highlightBlockId?: string } = {},
  ): Promise<void> {
    const conf = readConfig();

    if (!options.forceNewTab && conf.reusePageTab) {
      if (this.sharedSession) {
        if (this.sharedSession.docId && this.sharedSession.docId !== docId) {
          this.sharedSession.backStack.push({
            docId: this.sharedSession.docId,
            title: this.sharedSession.title,
          });
          this.sharedSession.forwardStack.length = 0;
        }
        this.sharedSession.docId = docId;
        this.sharedSession.title = title || docId;
        this.sharedSession.isEditing = false;
        this.sharedSession.pendingHighlightId = options.highlightBlockId;
        this.sharedSession.panel.reveal(options.viewColumn ?? this.sharedSession.panel.viewColumn);
        if (this.sharedSession.ready) {
          await this.loadDocIntoSession(this.sharedSession, false);
        }
        return;
      }
      const session = this.createSession(docId, title, true, options.viewColumn, options.highlightBlockId);
      this.sharedSession = session;
      session.panel.onDidDispose(() => {
        this.stopSync(session);
        if (this.sharedSession === session) {
          this.sharedSession = undefined;
        }
        this.notifyRemainingVisiblePage();
      });
      await this.initSessionHtml(session);
      return;
    }

    const existing = this.docSessions.get(docId);
    if (existing) {
      existing.pendingHighlightId = options.highlightBlockId;
      existing.panel.reveal(options.viewColumn ?? existing.panel.viewColumn);
      if (options.highlightBlockId && existing.ready) {
        await existing.panel.webview.postMessage({
          type: 'highlightBlock',
          blockId: options.highlightBlockId,
        });
      }
      return;
    }

    const session = this.createSession(docId, title, false, options.viewColumn, options.highlightBlockId);
    this.docSessions.set(docId, session);
    session.panel.onDidDispose(() => {
      this.stopSync(session);
      for (const [key, val] of this.docSessions.entries()) {
        if (val === session) {
          this.docSessions.delete(key);
        }
      }
      this.notifyRemainingVisiblePage();
    });
    await this.initSessionHtml(session);
  }

  refreshAll(): void {
    const sessions = new Set<PanelSession>();
    if (this.sharedSession) {
      sessions.add(this.sharedSession);
    }
    for (const s of this.docSessions.values()) {
      sessions.add(s);
    }
    for (const s of sessions) {
      void this.loadDocIntoSession(s, false);
    }
  }

  refreshDoc(docId: string, highlightBlockId?: string, islandBanner?: string): void {
    const sessions = new Set<PanelSession>();
    if (this.sharedSession && this.sharedSession.docId === docId) {
      sessions.add(this.sharedSession);
    }
    const dedicated = this.docSessions.get(docId);
    if (dedicated) {
      sessions.add(dedicated);
    }
    for (const s of sessions) {
      if (highlightBlockId) {
        s.pendingHighlightId = highlightBlockId;
      }
      void this.loadDocIntoSession(s, true).then(() => {
        if (islandBanner) {
          void s.panel.webview.postMessage({ type: 'islandStatus', text: islandBanner });
        }
      });
    }
  }

  dispose(): void {
    if (this.sharedSession) {
      this.stopSync(this.sharedSession);
      this.sharedSession.panel.dispose();
    }
    for (const s of this.docSessions.values()) {
      this.stopSync(s);
      s.panel.dispose();
    }
    this.docSessions.clear();
  }

  private notifyRemainingVisiblePage(): void {
    const candidates: PanelSession[] = [];
    if (this.sharedSession) {
      candidates.push(this.sharedSession);
    }
    for (const s of this.docSessions.values()) {
      candidates.push(s);
    }
    const visible = candidates.find((s) => s.panel.visible);
    if (visible) {
      this.callbacks.onActivePageChanged?.({
        docId: visible.docId,
        docTitle: visible.title,
        hPath: visible.hPath || visible.title,
        box: visible.box,
        updated: visible.updated,
      });
    } else {
      this.callbacks.onActivePageChanged?.(null);
    }
  }

  private async loadKaTeX(): Promise<KaTeXBundle | undefined> {
    if (this.katexCache !== undefined) {
      return this.katexCache ?? undefined;
    }
    try {
      const [jsRes, cssRes] = await Promise.all([
        this.client.fetchBinary('stage/protyle/js/katex/katex.min.js'),
        this.client.fetchBinary('stage/protyle/js/katex/katex.min.css'),
      ]);
      this.katexCache = {
        js: jsRes.data.toString('utf8'),
        css: stripFontFaces(cssRes.data.toString('utf8')),
      };
      return this.katexCache;
    } catch {
      this.katexCache = null;
      return undefined;
    }
  }

  private createSession(
    docId: string,
    title: string,
    isShared: boolean,
    viewColumn?: vscode.ViewColumn,
    highlightBlockId?: string,
  ): PanelSession {
    const panel = vscode.window.createWebviewPanel(
      'siyuanNotes.page',
      title || docId,
      viewColumn ?? vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      },
    );
    panel.iconPath = new vscode.ThemeIcon('notebook');

    const session: PanelSession = {
      panel,
      docId,
      title: title || docId,
      box: '',
      path: '',
      hPath: '',
      updated: '',
      fingerprint: '',
      autoSync: true,
      isEditing: false,
      ready: false,
      isShared,
      pendingHighlightId: highlightBlockId,
      backStack: [],
      forwardStack: [],
      syncing: false,
    };

    panel.onDidChangeViewState(() => {
      if (panel.visible) {
        if (session.docId) {
          this.callbacks.onActivePageChanged?.({
            docId: session.docId,
            docTitle: session.title,
            hPath: session.hPath || session.title,
            box: session.box,
            updated: session.updated,
          });
        }
        if (session.autoSync) {
          void this.checkSync(session);
        }
      }
    });

    panel.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      await this.handleMessage(session, msg);
    });

    this.startSync(session);
    return session;
  }

  private startSync(session: PanelSession): void {
    this.stopSync(session);
    session.syncTimer = setInterval(() => {
      if (session.panel.visible && session.autoSync && !session.isEditing) {
        void this.checkSync(session);
      }
    }, 1500);
  }

  private stopSync(session: PanelSession): void {
    if (session.syncTimer) {
      clearInterval(session.syncTimer);
      session.syncTimer = undefined;
    }
  }

  private async checkSync(session: PanelSession): Promise<void> {
    if (!session.ready || session.syncing || session.isEditing) {
      return;
    }
    session.syncing = true;
    try {
      const fp = await this.client.getDocFingerprint(session.docId);
      if (session.fingerprint && fp !== session.fingerprint) {
        session.fingerprint = fp;
        await this.loadDocIntoSession(session, true);
      } else if (!session.fingerprint) {
        session.fingerprint = fp;
      }
    } catch {
      // 忽略单次轮询失败，下次自动重试
    } finally {
      session.syncing = false;
    }
  }

  private async loadDocIntoSession(session: PanelSession, isLiveSync: boolean): Promise<void> {
    try {
      const [doc, fp] = await Promise.all([
        this.client.getDocDom(session.docId),
        this.client.getDocFingerprint(session.docId).catch(() => ''),
      ]);
      session.title = doc.title || session.title;
      session.box = doc.box;
      session.path = doc.path;
      session.hPath = doc.hPath || session.title;
      session.updated = doc.updated || '';
      session.fingerprint = fp;
      session.panel.title = session.title;
      if (session.panel.visible) {
        this.callbacks.onActivePageChanged?.({
          docId: session.docId,
          docTitle: session.title,
          hPath: session.hPath,
          box: session.box,
          updated: session.updated,
        });
      }
      const highlightBlockId = session.pendingHighlightId;
      session.pendingHighlightId = undefined;
      await session.panel.webview.postMessage({
        type: 'renderDoc',
        doc,
        isLiveSync,
        autoSync: session.autoSync,
        canBack: session.backStack.length > 0,
        canForward: session.forwardStack.length > 0,
        highlightBlockId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await session.panel.webview.postMessage({
        type: 'renderError',
        message,
        serverUrl: this.client.baseUrl,
      });
    }
  }

  private async handleMessage(
    session: PanelSession,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const type = String(msg.type ?? '');
    try {
      switch (type) {
        case 'ready': {
          session.ready = true;
          await this.loadDocIntoSession(session, false);
          break;
        }
        case 'reload': {
          session.isEditing = false;
          await this.loadDocIntoSession(session, false);
          break;
        }
        case 'toggleAutoSync': {
          session.autoSync = !session.autoSync;
          await session.panel.webview.postMessage({
            type: 'autoSyncState',
            autoSync: session.autoSync,
          });
          if (session.autoSync) {
            void this.checkSync(session);
          }
          break;
        }
        case 'setEditing': {
          session.isEditing = Boolean(msg.editing);
          break;
        }
        case 'openMarkdown': {
          await this.callbacks.onOpenMarkdown(session.docId, session.title);
          break;
        }
        case 'openExternal': {
          await this.callbacks.onOpenExternal(session.docId);
          break;
        }
        case 'navBack': {
          const prev = session.backStack.pop();
          if (!prev) {
            break;
          }
          session.forwardStack.push({ docId: session.docId, title: session.title });
          await this.navigateSessionTo(session, prev.docId, prev.title);
          break;
        }
        case 'navForward': {
          const next = session.forwardStack.pop();
          if (!next) {
            break;
          }
          session.backStack.push({ docId: session.docId, title: session.title });
          await this.navigateSessionTo(session, next.docId, next.title);
          break;
        }
        case 'openHref': {
          const href = String(msg.href ?? '').trim();
          const linkText = String(msg.linkText ?? '').trim();
          const newTab = Boolean(msg.newTab);
          if (!href) {
            break;
          }
          await this.handleOpenHref(session, href, linkText, newTab);
          break;
        }
        case 'openSettings': {
          await vscode.commands.executeCommand('workbench.action.openSettings', 'siyuanNotes');
          break;
        }
        case 'openRef': {
          const targetId = String(msg.blockId ?? '').trim();
          const newTab = Boolean(msg.newTab);
          if (!targetId) {
            break;
          }
          await this.openTargetBlock(session, targetId, newTab);
          break;
        }
        case 'loadAsset': {
          const reqId = String(msg.reqId ?? '');
          const assetPath = String(msg.assetPath ?? '');
          if (!reqId || !assetPath) {
            break;
          }
          try {
            const bin = await this.client.fetchBinary(assetPath);
            const dataUrl = `data:${bin.contentType};base64,${bin.data.toString('base64')}`;
            await session.panel.webview.postMessage({ type: 'assetData', reqId, dataUrl });
          } catch {
            await session.panel.webview.postMessage({ type: 'assetError', reqId });
          }
          break;
        }
        case 'getBlockMarkdown': {
          const blockId = String(msg.blockId ?? '');
          if (!blockId) {
            break;
          }
          session.isEditing = true;
          const markdown = await this.client.getBlockMarkdown(blockId);
          await session.panel.webview.postMessage({
            type: 'blockMarkdown',
            blockId,
            markdown,
          });
          break;
        }
        case 'saveBlock': {
          const blockId = String(msg.blockId ?? '');
          const markdown = String(msg.markdown ?? '');
          if (!blockId) {
            break;
          }
          await this.client.updateBlock(blockId, markdown);
          session.isEditing = false;
          await this.loadDocIntoSession(session, true);
          await session.panel.webview.postMessage({ type: 'toast', text: '已保存修改' });
          break;
        }
        case 'insertBlockAfter': {
          const previousId = String(msg.previousId ?? '');
          const markdown = String(msg.markdown ?? '').trim();
          if (!markdown) {
            session.isEditing = false;
            break;
          }
          if (previousId) {
            await this.client.insertBlockAfter(previousId, markdown);
          } else {
            await this.client.appendBlock(session.docId, markdown);
          }
          session.isEditing = false;
          await this.loadDocIntoSession(session, true);
          await session.panel.webview.postMessage({ type: 'toast', text: '已新增内容块' });
          break;
        }
        case 'appendBlock': {
          const markdown = String(msg.markdown ?? '').trim();
          if (!markdown) {
            session.isEditing = false;
            break;
          }
          await this.client.appendBlock(session.docId, markdown);
          session.isEditing = false;
          await this.loadDocIntoSession(session, true);
          await session.panel.webview.postMessage({ type: 'toast', text: '已追加到文档末尾' });
          break;
        }
        case 'deleteBlock': {
          const blockId = String(msg.blockId ?? '');
          if (!blockId) {
            break;
          }
          await this.client.deleteBlock(blockId);
          session.isEditing = false;
          await this.loadDocIntoSession(session, true);
          await session.panel.webview.postMessage({ type: 'toast', text: '已删除内容块' });
          break;
        }
        case 'toggleTask': {
          const blockId = String(msg.blockId ?? '');
          if (!blockId) {
            break;
          }
          const md = await this.client.getBlockMarkdown(blockId);
          let updated: string;
          if (/^(\s*(?:[-*+]|\d+\.)\s+)\[ \]/.test(md)) {
            updated = md.replace(/^(\s*(?:[-*+]|\d+\.)\s+)\[ \]/, '$1[x]');
          } else if (/^(\s*(?:[-*+]|\d+\.)\s+)\[[xX]\]/.test(md)) {
            updated = md.replace(/^(\s*(?:[-*+]|\d+\.)\s+)\[[xX]\]/, '$1[ ]');
          } else {
            break;
          }
          await this.client.updateBlock(blockId, updated);
          await this.loadDocIntoSession(session, true);
          break;
        }
        case 'askAgent':
        case 'editBlockWithAgent': {
          const mode = type === 'editBlockWithAgent' ? 'edit' : 'ask';
          const selectedText = String(msg.selectedText ?? '').trim();
          const rawIds = Array.isArray(msg.blockIds)
            ? msg.blockIds.map((x) => String(x)).filter(Boolean)
            : [];
          const singleId = String(msg.blockId ?? '').trim();
          const blockIds = rawIds.length > 0 ? rawIds : singleId ? [singleId] : [];
          const primaryBlockId = singleId || blockIds[0];

          let blockMarkdown: string | undefined;
          if (primaryBlockId) {
            try {
              blockMarkdown = await this.client.getBlockMarkdown(primaryBlockId);
            } catch {
              blockMarkdown = undefined;
            }
          }
          const hPath = (await this.client.hPathByID(session.docId).catch(() => '')) || session.title;
          const quoteDisplay = selectedText || blockMarkdown || session.title;
          const result = await this.callbacks.onSendToAgent({
            mode,
            docId: session.docId,
            docTitle: session.title,
            hPath,
            blockId: primaryBlockId,
            blockIds,
            selectedText: quoteDisplay,
            blockMarkdown,
          });
          await session.panel.webview.postMessage({
            type: 'islandQuote',
            quote: quoteDisplay,
            mode,
            blockId: primaryBlockId || '',
            autoInjected: result.autoInjected,
            mirrorPath: result.mirrorPath || '',
          });
          break;
        }
        case 'clearIsland': {
          this.callbacks.onClearIsland?.();
          break;
        }
        case 'openBlockInEditor': {
          const blockId = String(msg.blockId ?? '').trim();
          if (!blockId) {
            await session.panel.webview.postMessage({
              type: 'toast',
              text: '未能定位到具体内容块',
              isError: true,
            });
            break;
          }
          await this.callbacks.onOpenBlockInEditor({
            docId: session.docId,
            docTitle: session.title,
            blockId,
            selectedText: String(msg.selectedText ?? '').trim() || undefined,
            triggerInlineAi: Boolean(msg.triggerInlineAi),
          });
          break;
        }
        case 'renameDoc': {
          const newTitle = String(msg.title ?? '').trim();
          if (!newTitle || newTitle === session.title || !session.box || !session.path) {
            session.isEditing = false;
            break;
          }
          await this.client.renameDoc(session.box, session.path, newTitle);
          session.title = newTitle;
          session.panel.title = newTitle;
          session.isEditing = false;
          this.callbacks.onDocRenamed(session.box);
          await this.loadDocIntoSession(session, true);
          await session.panel.webview.postMessage({ type: 'toast', text: '已重命名文档' });
          break;
        }
        default:
          break;
      }
    } catch (error) {
      session.isEditing = false;
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`思源笔记：${message}`);
      await session.panel.webview.postMessage({ type: 'toast', text: `操作失败：${message}`, isError: true });
    }
  }

  private async navigateSessionTo(
    session: PanelSession,
    docId: string,
    title: string,
    highlightBlockId?: string,
  ): Promise<void> {
    if (!session.isShared) {
      for (const [key, val] of this.docSessions.entries()) {
        if (val === session) {
          this.docSessions.delete(key);
        }
      }
      this.docSessions.set(docId, session);
    }
    session.docId = docId;
    session.title = title || docId;
    session.isEditing = false;
    session.pendingHighlightId = highlightBlockId;
    await this.loadDocIntoSession(session, false);
  }

  private async openTargetBlock(
    session: PanelSession,
    targetId: string,
    openInNewTab: boolean,
  ): Promise<void> {
    const rootId = (await this.client.blockRootId(targetId)) || targetId;
    const row = await this.client.docRow(rootId);
    const title = row?.content || rootId;
    const highlightBlockId = rootId !== targetId ? targetId : undefined;

    if (openInNewTab) {
      await this.openDoc(rootId, title, { forceNewTab: true, highlightBlockId });
      return;
    }

    if (session.docId === rootId) {
      if (highlightBlockId) {
        await session.panel.webview.postMessage({
          type: 'highlightBlock',
          blockId: highlightBlockId,
        });
      }
      return;
    }

    if (session.docId) {
      session.backStack.push({ docId: session.docId, title: session.title });
      session.forwardStack.length = 0;
    }
    await this.navigateSessionTo(session, rootId, title, highlightBlockId);
  }

  private async findDocByTitle(candidate: string): Promise<{ id: string; title: string } | undefined> {
    const cleaned = candidate.trim();
    if (!cleaned || cleaned.length < 2 || /^\[?\d+\]?$/.test(cleaned) || /^https?:\/\//i.test(cleaned)) {
      return undefined;
    }
    const hits = await this.client.searchDocs(cleaned);
    const lower = cleaned.toLowerCase();
    const exact = hits.find((item) => item.title.trim().toLowerCase() === lower);
    if (exact) {
      return { id: exact.id, title: exact.title };
    }
    if (hits.length === 1) {
      return { id: hits[0].id, title: hits[0].title };
    }
    return undefined;
  }

  private async handleOpenHref(
    session: PanelSession,
    href: string,
    linkText: string,
    newTab: boolean,
  ): Promise<void> {
    // 1. 思源内部链接（siyuan://blocks/id、本机 6806 URL、裸 ID、.sy 路径）
    const internalId = extractInternalSiYuanId(href, this.client.baseUrl);
    if (internalId) {
      await this.openTargetBlock(session, internalId, newTab);
      return;
    }

    // 2. 从 Notion 导入后残留的 notion.so / notion.site 页面链接：尝试按标题/Slug 匹配本地思源笔记
    if (isNotionUrl(href)) {
      const byText = await this.findDocByTitle(linkText);
      if (byText) {
        await this.openTargetBlock(session, byText.id, newTab);
        return;
      }
      const slug = extractNotionSlugTitle(href);
      if (slug) {
        const bySlug = await this.findDocByTitle(slug);
        if (bySlug) {
          await this.openTargetBlock(session, bySlug.id, newTab);
          return;
        }
      }
    }

    // 3. 相对路径的思源本地资源（如 assets/xxx.pdf）
    if (/^(?:\.\/)?assets\//i.test(href)) {
      const cleanPath = href.replace(/^\.\//, '');
      const fullUrl = `${this.client.baseUrl}/${cleanPath}`;
      await vscode.env.openExternal(vscode.Uri.parse(fullUrl));
      return;
    }

    // 4. 真正的外部链接（http/https/mailto 等）
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      await vscode.env.openExternal(vscode.Uri.parse(href));
      return;
    }

    // 5. 其他相对/无协议文本链接：尝试匹配本地思源文档名
    const fallbackMatch = await this.findDocByTitle(linkText || href.replace(/\.md$/i, ''));
    if (fallbackMatch) {
      await this.openTargetBlock(session, fallbackMatch.id, newTab);
      return;
    }

    await session.panel.webview.postMessage({
      type: 'toast',
      text: `未找到对应的思源页面：${href}`,
      isError: true,
    });
  }

  private async initSessionHtml(session: PanelSession): Promise<void> {
    const nonce = crypto.randomBytes(16).toString('hex');
    const katex = await this.loadKaTeX();
    const katexCss = katex ? `<style>${katex.css.replace(/<\/style>/gi, '<\\/style>')}</style>` : '';
    const katexJs = katex
      ? `<script nonce="${nonce}">${katex.js.replace(/<\/script>/gi, '<\\/script>')}</script>`
      : '';

    session.panel.webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data: https:; font-src data:;" />
  <title>${escapeHtml(session.title)}</title>
  ${katexCss}
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--vscode-editor-background);
      color: var(--vscode-editor-foreground, var(--vscode-foreground));
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif);
      font-size: 14px;
      display: flex;
      flex-direction: column;
    }

    /* 顶部工具栏 */
    .toolbar {
      height: 36px;
      min-height: 36px;
      padding: 0 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      background: var(--vscode-editorGroupHeader-tabsBackground);
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
      user-select: none;
      font-size: 12px;
    }
    .toolbar-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      overflow: hidden;
    }
    /* 灵动岛状态点 */
    .island {
      display: inline-flex;
      align-items: center;
      height: 22px;
      min-width: 10px;
      max-width: 10px;
      padding: 0;
      border-radius: 999px;
      overflow: hidden;
      flex-shrink: 0;
      background: transparent;
      border: 1px solid transparent;
      transition:
        max-width 0.38s cubic-bezier(0.22, 1, 0.36, 1),
        padding 0.32s cubic-bezier(0.22, 1, 0.36, 1),
        background 0.25s ease,
        border-color 0.25s ease,
        box-shadow 0.3s ease;
    }
    .island.expanded {
      max-width: 400px;
      padding: 0 6px 0 8px;
      gap: 6px;
      background: rgba(46, 160, 67, 0.16);
      border-color: rgba(63, 185, 80, 0.48);
      box-shadow: 0 2px 10px rgba(46, 160, 67, 0.22);
    }
    .island.edit-mode.expanded {
      background: rgba(55, 148, 255, 0.16);
      border-color: rgba(55, 148, 255, 0.5);
      box-shadow: 0 2px 10px rgba(55, 148, 255, 0.22);
    }
    .island-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: #2ea043;
      flex-shrink: 0;
      transition: box-shadow 0.25s ease, background 0.25s ease;
    }
    .island.expanded .island-dot {
      box-shadow: 0 0 7px rgba(63, 185, 80, 0.9);
    }
    .island-dot.off {
      background: #888;
    }
    .island-text {
      opacity: 0;
      max-width: 320px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: 12px;
      font-weight: 500;
      color: #3fb950;
      cursor: pointer;
      transition: opacity 0.22s ease 0.08s;
    }
    .island.edit-mode .island-text {
      color: #6cb6ff;
    }
    .island.expanded .island-text {
      opacity: 1;
    }
    .island-close {
      opacity: 0;
      border: 0;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 13px;
      line-height: 1;
      width: 16px;
      height: 16px;
      padding: 0;
      border-radius: 50%;
      cursor: pointer;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: opacity 0.2s ease 0.08s, background 0.15s ease;
    }
    .island.expanded .island-close {
      opacity: 0.72;
    }
    .island-close:hover {
      opacity: 1 !important;
      background: rgba(128, 128, 128, 0.25);
    }
    .breadcrumb {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      opacity: 0.85;
    }
    .toast {
      padding: 1px 8px;
      border-radius: 10px;
      font-size: 11px;
      background: rgba(46, 160, 67, 0.18);
      color: #3fb950;
      opacity: 0;
      transition: opacity 0.2s;
      white-space: nowrap;
    }
    .toast.show { opacity: 1; }
    .toast.err {
      background: rgba(248, 81, 73, 0.2);
      color: #f85149;
    }
    .toolbar-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .tb-btn {
      border: 1px solid transparent;
      background: transparent;
      color: var(--vscode-foreground);
      padding: 2px 8px;
      height: 24px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 12px;
    }
    .tb-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.2));
    }
    .tb-btn:disabled {
      opacity: 0.35;
      cursor: default;
      pointer-events: none;
    }
    .sy-block-highlight {
      animation: syFlash 2.2s ease-out;
    }
    @keyframes syFlash {
      0% { background: rgba(55, 148, 255, 0.34); }
      100% { background: transparent; }
    }

    /* 主滚动区域 */
    .scroll-area {
      flex: 1;
      overflow-y: auto;
      padding: 24px 28px 80px;
    }
    .page {
      max-width: 880px;
      margin: 0 auto;
    }

    /* 文档标题 */
    .doc-title-row {
      margin-bottom: 18px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    }
    .doc-title {
      margin: 0;
      font-size: 28px;
      font-weight: 700;
      line-height: 1.3;
      cursor: text;
      border-radius: 4px;
      padding: 2px 4px;
    }
    .doc-title:hover {
      background: rgba(128,128,128,0.08);
    }
    .doc-title-input {
      width: 100%;
      font-size: 28px;
      font-weight: 700;
      line-height: 1.3;
      padding: 2px 6px;
      border: 1px solid var(--vscode-focusBorder, #007fd4);
      border-radius: 4px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      outline: none;
    }
    .doc-hint {
      margin-top: 6px;
      font-size: 12px;
      opacity: 0.55;
    }

    /* Protyle 块级渲染 */
    .protyle-attr {
      display: none !important;
    }
    .sy-block {
      position: relative;
      border-radius: 6px;
      padding: 4px 8px;
      margin: 4px -8px;
      transition: background 0.12s;
    }
    .sy-block:hover {
      background: rgba(128,128,128,0.07);
    }
    .sy-block-tools {
      position: absolute;
      top: 2px;
      right: 6px;
      display: none;
      gap: 3px;
      z-index: 10;
      background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
      border-radius: 5px;
      padding: 2px 3px;
      box-shadow: 0 2px 6px rgba(0,0,0,0.2);
    }
    .sy-block:hover > .sy-block-tools {
      display: flex;
    }
    .blk-btn {
      border: 0;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 11px;
      padding: 2px 6px;
      border-radius: 3px;
      cursor: pointer;
    }
    .blk-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.22));
    }
    .blk-btn.danger:hover {
      background: rgba(248, 81, 73, 0.22);
      color: #f85149;
    }

    /* 段落与标题 */
    .protyle-content .p {
      line-height: 1.75;
      margin: 4px 0;
      word-break: break-word;
    }
    .protyle-content [data-type="NodeHeading"] {
      font-weight: 700;
      line-height: 1.35;
      margin: 18px 0 8px;
    }
    .protyle-content .h1 { font-size: 1.85em; padding-bottom: 4px; border-bottom: 1px solid rgba(128,128,128,0.2); }
    .protyle-content .h2 { font-size: 1.5em; padding-bottom: 3px; border-bottom: 1px solid rgba(128,128,128,0.14); }
    .protyle-content .h3 { font-size: 1.28em; }
    .protyle-content .h4 { font-size: 1.12em; }
    .protyle-content .h5 { font-size: 1.02em; }
    .protyle-content .h6 { font-size: 0.95em; opacity: 0.85; }

    /* 列表与任务清单 */
    .protyle-content .list {
      margin: 4px 0;
      padding-left: 2px;
    }
    .protyle-content .li {
      position: relative;
      padding-left: 24px;
      margin: 3px 0;
    }
    .protyle-content .li > .protyle-action {
      position: absolute;
      left: 0;
      top: 3px;
      width: 20px;
      height: 22px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 12px;
      opacity: 0.72;
      user-select: none;
    }
    .protyle-content .li[data-subtype="u"] > .protyle-action::before {
      content: "•";
      font-size: 16px;
      line-height: 1;
    }
    .protyle-content .li[data-subtype="u"] > .protyle-action svg {
      display: none;
    }
    .protyle-content .li[data-subtype="t"] > .protyle-action {
      cursor: pointer;
      opacity: 1;
    }
    .protyle-content .li[data-subtype="t"] > .protyle-action svg {
      display: none;
    }
    .protyle-content .li[data-subtype="t"] > .protyle-action::before {
      content: "☐";
      font-size: 15px;
      color: var(--vscode-textLink-foreground, #3794ff);
    }
    .protyle-content .li[data-subtype="t"].protyle-task--done > .protyle-action::before {
      content: "☑";
      color: #3fb950;
    }
    .protyle-content .li[data-subtype="t"].protyle-task--done > .p {
      text-decoration: line-through;
      opacity: 0.65;
    }

    /* 引用与标注块 */
    .protyle-content .bq {
      margin: 8px 0;
      padding: 8px 14px;
      border-left: 3px solid var(--vscode-textLink-foreground, #3794ff);
      background: rgba(128,128,128,0.08);
      border-radius: 0 5px 5px 0;
    }
    .protyle-content .callout {
      margin: 10px 0;
      padding: 10px 14px;
      border-left: 4px solid var(--vscode-textLink-foreground, #3794ff);
      background: rgba(55, 148, 255, 0.08);
      border-radius: 6px;
    }
    .protyle-content .callout-info {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
      margin-bottom: 6px;
    }

    /* 代码块 */
    .protyle-content .code-block {
      margin: 10px 0;
      border-radius: 6px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.12));
      overflow: hidden;
    }
    .protyle-content .code-block > .protyle-action {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 4px 10px;
      font-size: 11px;
      opacity: 0.75;
      border-bottom: 1px solid rgba(128,128,128,0.15);
    }
    .protyle-content .code-block > .protyle-action .protyle-icon {
      display: none;
    }
    .protyle-content .code-block .hljs {
      padding: 12px 14px;
      font-family: var(--vscode-editor-font-family, Consolas, "Courier New", monospace);
      font-size: 13px;
      line-height: 1.55;
      white-space: pre;
      overflow-x: auto;
    }

    /* 表格 */
    .protyle-content .table {
      margin: 10px 0;
      overflow-x: auto;
    }
    .protyle-content .table table {
      border-collapse: collapse;
      width: auto;
      min-width: 40%;
    }
    .protyle-content .table th,
    .protyle-content .table td {
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));
      padding: 6px 10px;
      text-align: left;
      vertical-align: top;
    }
    .protyle-content .table thead th {
      background: rgba(128,128,128,0.12);
      font-weight: 600;
    }

    /* 分割线 & 超级块 */
    .protyle-content .hr {
      margin: 14px 0;
      border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));
      height: 1px;
    }
    .protyle-content .hr > div { display: none; }
    .protyle-content .sb[data-sb-layout="col"] {
      display: flex;
      gap: 14px;
      align-items: flex-start;
    }
    .protyle-content .sb[data-sb-layout="col"] > * {
      flex: 1;
      min-width: 0;
    }

    /* 图片 */
    .protyle-content .img {
      display: inline-block;
      max-width: 100%;
      margin: 4px 0;
    }
    .protyle-content .img img {
      max-width: 100%;
      height: auto;
      border-radius: 4px;
      display: block;
    }
    .protyle-content .img .protyle-action,
    .protyle-content .img .protyle-action__drag {
      display: none !important;
    }
    .protyle-content .img .protyle-action__title {
      display: block;
      text-align: center;
      font-size: 12px;
      opacity: 0.7;
      margin-top: 4px;
    }

    /* 行内样式 */
    .protyle-content span[data-type~="strong"] { font-weight: 700; }
    .protyle-content span[data-type~="em"] { font-style: italic; }
    .protyle-content span[data-type~="u"] { text-decoration: underline; }
    .protyle-content span[data-type~="s"] { text-decoration: line-through; opacity: 0.7; }
    .protyle-content span[data-type~="mark"] {
      background: rgba(255, 212, 59, 0.3);
      padding: 0 3px;
      border-radius: 3px;
    }
    .protyle-content span[data-type~="code"] {
      font-family: var(--vscode-editor-font-family, Consolas, monospace);
      font-size: 0.9em;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.18));
    }
    .protyle-content span[data-type~="kbd"] {
      font-family: var(--vscode-editor-font-family, Consolas, monospace);
      font-size: 0.85em;
      padding: 1px 5px;
      border: 1px solid rgba(128,128,128,0.4);
      border-radius: 4px;
    }
    .protyle-content span[data-type~="a"] {
      color: var(--vscode-textLink-foreground, #3794ff);
      text-decoration: underline;
      cursor: pointer;
    }
    .protyle-content span[data-type~="block-ref"] {
      color: var(--vscode-textLink-foreground, #3794ff);
      border-bottom: 1px dashed var(--vscode-textLink-foreground, #3794ff);
      cursor: pointer;
      padding: 0 2px;
    }
    .protyle-content span[data-type~="tag"] {
      color: var(--vscode-textLink-foreground, #3794ff);
      background: rgba(55, 148, 255, 0.14);
      padding: 1px 6px;
      border-radius: 10px;
      font-size: 0.88em;
    }
    .protyle-content span[data-type~="inline-math"] {
      padding: 0 2px;
    }
    .protyle-content .render-node[data-type="NodeMathBlock"] {
      margin: 12px 0;
      padding: 10px 14px;
      text-align: center;
      overflow-x: auto;
      background: rgba(128,128,128,0.05);
      border-radius: 6px;
    }
    .math-fallback {
      font-family: var(--vscode-editor-font-family, Consolas, monospace);
      font-size: 0.92em;
      background: rgba(128,128,128,0.14);
      padding: 2px 6px;
      border-radius: 4px;
    }

    /* 行内块编辑器 */
    .inline-editor {
      margin: 6px 0;
      padding: 10px;
      border-radius: 6px;
      border: 1px solid var(--vscode-focusBorder, #007fd4);
      background: var(--vscode-input-background);
    }
    .inline-editor textarea {
      width: 100%;
      min-height: 76px;
      resize: vertical;
      border: 0;
      outline: none;
      background: transparent;
      color: var(--vscode-input-foreground);
      font-family: var(--vscode-editor-font-family, Consolas, monospace);
      font-size: 13px;
      line-height: 1.6;
    }
    .inline-editor-bar {
      margin-top: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11px;
      opacity: 0.85;
    }
    .inline-editor-btns {
      display: flex;
      gap: 6px;
    }
    .btn-primary {
      border: 0;
      padding: 4px 12px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 12px;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .btn-secondary {
      border: 0;
      padding: 4px 12px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 12px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }

    /* 底部追加块 */
    .append-trigger {
      margin-top: 22px;
      padding: 10px 14px;
      border-radius: 6px;
      border: 1px dashed var(--vscode-panel-border, rgba(128,128,128,0.35));
      opacity: 0.65;
      cursor: pointer;
      text-align: center;
      font-size: 13px;
    }
    .append-trigger:hover {
      opacity: 1;
      background: rgba(128,128,128,0.08);
    }

    /* 加载/错误状态 */
    .state-box {
      max-width: 560px;
      margin: 60px auto;
      padding: 20px 24px;
      border-radius: 6px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      background: var(--vscode-sideBar-background);
    }
    .state-box h3 { margin: 0 0 10px; }
    .state-box p { line-height: 1.6; opacity: 0.9; word-break: break-all; }
    .state-box .btns { margin-top: 14px; display: flex; gap: 8px; }

    /* 划词悬浮 AI 工具栏 */
    .selection-bar {
      position: fixed;
      z-index: 999;
      display: none;
      align-items: center;
      gap: 4px;
      padding: 4px 6px;
      border-radius: 8px;
      background: var(--vscode-editorWidget-background, #252526);
      border: 1px solid var(--vscode-focusBorder, rgba(55, 148, 255, 0.55));
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
      user-select: none;
    }
    .selection-bar.show {
      display: flex;
    }
    .sel-btn {
      border: 0;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 12px;
      padding: 4px 8px;
      border-radius: 5px;
      cursor: pointer;
      white-space: nowrap;
    }
    .sel-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.25));
    }
    .sel-btn.primary {
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #fff);
    }
    .sel-btn.primary:hover {
      opacity: 0.92;
    }
    .sel-sep {
      width: 1px;
      height: 16px;
      background: var(--vscode-panel-border, rgba(128,128,128,0.3));
      margin: 0 2px;
    }
    .protyle-content {
      user-select: text;
      -webkit-user-select: text;
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div class="toolbar-left">
      <button class="tb-btn" id="btnBack" disabled title="返回上一篇文档">←</button>
      <button class="tb-btn" id="btnForward" disabled title="前进到下一篇文档">→</button>
      <div class="island" id="dynamicIsland" title="实时同步状态">
        <span class="island-dot" id="syncDot"></span>
        <span class="island-text" id="islandText"></span>
        <button class="island-close" id="islandClose" title="收起引用">×</button>
      </div>
      <span class="breadcrumb" id="breadcrumb">${escapeHtml(session.title)}</span>
      <span class="toast" id="toast"></span>
    </div>
    <div class="toolbar-actions">
      <button class="tb-btn" id="btnAutoSync" title="自动检测思源或 SiYuan MCP 更改并实时刷新">实时同步: 开</button>
      <button class="tb-btn" id="btnReload" title="立即重新拉取思源内容">刷新</button>
      <button class="tb-btn" id="btnExternal" title="在思源桌面客户端中打开">客户端</button>
    </div>
  </div>
  <div class="scroll-area" id="scrollArea">
    <div class="page" id="pageRoot">
      <div class="state-box"><p>正在从思源内核加载页面...</p></div>
    </div>
  </div>
  <div class="selection-bar" id="selectionBar">
    <button class="sel-btn primary" id="selAskAgent" title="引用选中内容给 Agent，支持直接提问或让其修改此块 (Ctrl+L)">✨ 引用给 Agent</button>
    <span class="sel-sep"></span>
    <button class="sel-btn" id="selCopy" title="复制纯文本">复制</button>
  </div>

  ${katexJs}
  <script nonce="${nonce}">
    window.addEventListener('error', (ev) => {
      const root = document.getElementById('pageRoot');
      if (root) {
        root.innerHTML = '<div class="state-box"><h3>页面脚本错误</h3><p>' + String(ev.message || ev.error || 'Unknown error') + '</p></div>';
      }
    });
    const vscode = acquireVsCodeApi();
    const scrollArea = document.getElementById('scrollArea');
    const pageRoot = document.getElementById('pageRoot');
    const breadcrumb = document.getElementById('breadcrumb');
    const dynamicIsland = document.getElementById('dynamicIsland');
    const islandText = document.getElementById('islandText');
    const islandClose = document.getElementById('islandClose');
    const syncDot = document.getElementById('syncDot');
    const btnAutoSync = document.getElementById('btnAutoSync');
    const btnBack = document.getElementById('btnBack');
    const btnForward = document.getElementById('btnForward');
    const toastEl = document.getElementById('toast');
    const selectionBar = document.getElementById('selectionBar');
    let lastSelectionInfo = null;
    let activeIslandPayload = null;

    let currentDoc = null;
    let activeEditorBlockId = null;
    let assetSeq = 0;
    const pendingAssets = new Map();
    let toastTimer = null;

    function expandIsland(label, tooltip, isEditMode) {
      islandText.textContent = label;
      dynamicIsland.title = tooltip || label;
      dynamicIsland.classList.toggle('edit-mode', Boolean(isEditMode));
      dynamicIsland.classList.add('expanded');
    }

    function collapseIsland() {
      dynamicIsland.classList.remove('expanded', 'edit-mode');
      dynamicIsland.title = '实时同步状态';
      activeIslandPayload = null;
    }

    islandClose.addEventListener('click', (e) => {
      e.stopPropagation();
      collapseIsland();
      vscode.postMessage({ type: 'clearIsland' });
    });

    islandText.addEventListener('click', () => {
      if (!activeIslandPayload) return;
      vscode.postMessage(activeIslandPayload);
    });

    function showToast(text, isError = false) {
      toastEl.textContent = text;
      toastEl.className = 'toast show' + (isError ? ' err' : '');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toastEl.className = 'toast'; }, 2400);
    }

    function updateAutoSyncUi(on) {
      btnAutoSync.textContent = on ? '实时同步: 开' : '实时同步: 关';
      syncDot.classList.toggle('off', !on);
    }

    btnBack.addEventListener('click', () => {
      vscode.postMessage({ type: 'navBack' });
    });
    btnForward.addEventListener('click', () => {
      vscode.postMessage({ type: 'navForward' });
    });
    document.getElementById('btnReload').addEventListener('click', () => {
      vscode.postMessage({ type: 'reload' });
    });
    btnAutoSync.addEventListener('click', () => {
      vscode.postMessage({ type: 'toggleAutoSync' });
    });
    document.getElementById('btnExternal').addEventListener('click', () => {
      vscode.postMessage({ type: 'openExternal' });
    });

    function autoSizeTextarea(ta) {
      ta.style.height = 'auto';
      ta.style.height = Math.max(76, Math.min(520, ta.scrollHeight + 4)) + 'px';
    }

    function buildInlineEditor(initialValue, hint, onSave, onCancel) {
      const box = document.createElement('div');
      box.className = 'inline-editor';
      const ta = document.createElement('textarea');
      ta.value = initialValue;
      const bar = document.createElement('div');
      bar.className = 'inline-editor-bar';
      const hintSpan = document.createElement('span');
      hintSpan.textContent = hint;
      const btns = document.createElement('div');
      btns.className = 'inline-editor-btns';
      const saveBtn = document.createElement('button');
      saveBtn.className = 'btn-primary';
      saveBtn.textContent = '保存';
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn-secondary';
      cancelBtn.textContent = '取消';
      btns.append(cancelBtn, saveBtn);
      bar.append(hintSpan, btns);
      box.append(ta, bar);

      ta.addEventListener('input', () => autoSizeTextarea(ta));
      ta.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          onSave(ta.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        } else if (e.key === 'Tab') {
          e.preventDefault();
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          ta.value = ta.value.slice(0, start) + '  ' + ta.value.slice(end);
          ta.selectionStart = ta.selectionEnd = start + 2;
        }
      });
      saveBtn.addEventListener('click', () => onSave(ta.value));
      cancelBtn.addEventListener('click', () => onCancel());

      setTimeout(() => {
        autoSizeTextarea(ta);
        ta.focus();
      }, 0);
      return box;
    }

    function renderMathElements(container) {
      const hasKaTeX = typeof window.katex !== 'undefined' && typeof window.katex.render === 'function';
      container.querySelectorAll('span[data-type~="inline-math"]').forEach((el) => {
        const latex = el.getAttribute('data-content') || el.textContent || '';
        if (!latex) return;
        if (hasKaTeX) {
          try {
            window.katex.render(latex, el, { displayMode: false, throwOnError: false });
            return;
          } catch {}
        }
        el.innerHTML = '';
        const span = document.createElement('span');
        span.className = 'math-fallback';
        span.textContent = '$' + latex + '$';
        el.appendChild(span);
      });

      container.querySelectorAll('[data-type="NodeMathBlock"]').forEach((el) => {
        const latex = el.getAttribute('data-content') || '';
        if (!latex) return;
        const target = document.createElement('div');
        if (hasKaTeX) {
          try {
            window.katex.render(latex, target, { displayMode: true, throwOnError: false });
            el.innerHTML = '';
            el.appendChild(target);
            return;
          } catch {}
        }
        target.className = 'math-fallback';
        target.textContent = '$$\\n' + latex + '\\n$$';
        el.innerHTML = '';
        el.appendChild(target);
      });
    }

    function hydrateImages(container) {
      container.querySelectorAll('img').forEach((img) => {
        const rawSrc = img.getAttribute('data-src') || img.getAttribute('src') || '';
        if (!rawSrc || rawSrc.startsWith('data:') || rawSrc.startsWith('http://') || rawSrc.startsWith('https://')) {
          return;
        }
        const reqId = 'a_' + (++assetSeq);
        img.removeAttribute('src');
        img.alt = img.alt || '加载图片中...';
        pendingAssets.set(reqId, img);
        const cleanSrc = rawSrc.startsWith('./') ? rawSrc.slice(2) : rawSrc;
        vscode.postMessage({ type: 'loadAsset', reqId, assetPath: cleanSrc });
      });
    }

    function wireInteractiveElements(container) {
      // 禁用原生 contenteditable，改用稳定的块级 Markdown 编辑器
      container.querySelectorAll('[contenteditable]').forEach((el) => {
        el.setAttribute('contenteditable', 'false');
      });

      // 给块引用补充悬停提示
      container.querySelectorAll('[data-type~="block-ref"], [data-type~="virtual-block-ref"]').forEach((el) => {
        el.setAttribute('title', '点击在 IDE 中打开对应页面（Ctrl+点击在新标签页打开）');
      });

      // 记录按下位置，区分“普通点击链接”和“拖拽划选文字”（>6px 且有选区才算划选）
      let downX = 0;
      let downY = 0;
      container.addEventListener('mousedown', (e) => {
        downX = e.clientX;
        downY = e.clientY;
      });

      // 统一事件委托处理所有链接与任务复选框，避免多重触发与遗漏原生 <a> 标签
      container.addEventListener('click', (e) => {
        const targetEl = e.target && e.target.nodeType === 1 ? e.target : e.target && e.target.parentElement;
        if (!targetEl || targetEl.closest('.inline-editor') || targetEl.closest('.sy-block-tools')) {
          return;
        }
        const dragDist = Math.hypot(e.clientX - downX, e.clientY - downY);
        const activeSel = window.getSelection();
        if (dragDist > 6 && activeSel && activeSel.toString().trim().length > 0) {
          return;
        }

        const taskAction = targetEl.closest('.li[data-subtype="t"] > .protyle-action');
        if (taskAction) {
          e.preventDefault();
          e.stopPropagation();
          const li = taskAction.closest('.li[data-node-id]');
          const blockId = li && li.getAttribute('data-node-id');
          if (blockId) {
            vscode.postMessage({ type: 'toggleTask', blockId });
          }
          return;
        }

        const refEl = targetEl.closest('[data-type~="block-ref"], [data-type~="virtual-block-ref"]');
        if (refEl) {
          e.preventDefault();
          e.stopPropagation();
          if (activeSel) {
            try { activeSel.removeAllRanges(); } catch {}
          }
          hideSelectionBar();
          const id = refEl.getAttribute('data-id');
          if (id) {
            vscode.postMessage({
              type: 'openRef',
              blockId: id,
              newTab: Boolean(e.ctrlKey || e.metaKey),
            });
          }
          return;
        }

        const linkEl = targetEl.closest('[data-type~="a"], a[href]');
        if (linkEl) {
          e.preventDefault();
          e.stopPropagation();
          if (activeSel) {
            try { activeSel.removeAllRanges(); } catch {}
          }
          hideSelectionBar();
          const href = linkEl.getAttribute('data-href') || linkEl.getAttribute('href') || '';
          const linkText = (linkEl.textContent || '').trim();
          if (href) {
            vscode.postMessage({
              type: 'openHref',
              href,
              linkText,
              newTab: Boolean(e.ctrlKey || e.metaKey),
            });
          }
        }
      });
    }

    function scrollToBlock(blockId) {
      if (!blockId) return;
      const target = pageRoot.querySelector('[data-node-id="' + CSS.escape(blockId) + '"]');
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.remove('sy-block-highlight');
      void target.offsetWidth;
      target.classList.add('sy-block-highlight');
    }

    function attachBlockControls(contentEl) {
      const blocks = Array.from(contentEl.children).filter((el) => el.hasAttribute('data-node-id'));
      blocks.forEach((blk) => {
        const blockId = blk.getAttribute('data-node-id');
        blk.classList.add('sy-block');

        const tools = document.createElement('div');
        tools.className = 'sy-block-tools';

        const editBtn = document.createElement('button');
        editBtn.className = 'blk-btn';
        editBtn.textContent = '编辑';
        editBtn.title = '就地编辑此块 Markdown';
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          requestEditBlock(blockId);
        });

        const quoteBlockBtn = document.createElement('button');
        quoteBlockBtn.className = 'blk-btn';
        quoteBlockBtn.textContent = '✨ 引用';
        quoteBlockBtn.title = '引用此块（含图片）给 Agent，支持提问或直接改块写回';
        quoteBlockBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({
            type: 'askAgent',
            blockId,
            blockIds: [blockId],
            selectedText: '',
          });
        });

        const addBtn = document.createElement('button');
        addBtn.className = 'blk-btn';
        addBtn.textContent = '+ 块';
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openInsertEditor(blk, blockId);
        });

        const delBtn = document.createElement('button');
        delBtn.className = 'blk-btn danger';
        delBtn.textContent = '删除';
        let armed = false;
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (!armed) {
            armed = true;
            delBtn.textContent = '确认删除?';
            setTimeout(() => { armed = false; delBtn.textContent = '删除'; }, 3000);
            return;
          }
          vscode.postMessage({ type: 'deleteBlock', blockId });
        });

        tools.append(editBtn, quoteBlockBtn, addBtn, delBtn);
        blk.appendChild(tools);

        blk.addEventListener('dblclick', (e) => {
          if (e.target.closest('.inline-editor') || e.target.closest('.sy-block-tools')) return;
          requestEditBlock(blockId);
        });
      });
    }

    function requestEditBlock(blockId) {
      activeEditorBlockId = blockId;
      vscode.postMessage({ type: 'getBlockMarkdown', blockId });
    }

    function openInsertEditor(afterEl, previousId) {
      document.querySelectorAll('.inline-editor').forEach((el) => el.remove());
      vscode.postMessage({ type: 'setEditing', editing: true });
      const editor = buildInlineEditor(
        '',
        '输入新块 Markdown（支持公式、列表、代码块）· Ctrl+Enter 插入 · Esc 取消',
        (val) => {
          editor.remove();
          vscode.postMessage({ type: 'insertBlockAfter', previousId, markdown: val });
        },
        () => {
          editor.remove();
          vscode.postMessage({ type: 'setEditing', editing: false });
        },
      );
      afterEl.insertAdjacentElement('afterend', editor);
    }

    function renderDocument(doc, isLiveSync) {
      const prevScroll = scrollArea.scrollTop;
      currentDoc = doc;
      activeEditorBlockId = null;
      pendingAssets.clear();

      breadcrumb.textContent = doc.hPath || doc.title || doc.id;
      pageRoot.innerHTML = '';

      // 标题区（点击可就地重命名）
      const titleRow = document.createElement('div');
      titleRow.className = 'doc-title-row';
      const titleH1 = document.createElement('h1');
      titleH1.className = 'doc-title';
      titleH1.textContent = doc.title || doc.id;
      titleH1.title = '点击重命名文档';
      titleH1.addEventListener('click', () => {
        vscode.postMessage({ type: 'setEditing', editing: true });
        const input = document.createElement('input');
        input.className = 'doc-title-input';
        input.value = doc.title || '';
        const commit = () => {
          const val = input.value.trim();
          if (val && val !== doc.title) {
            vscode.postMessage({ type: 'renameDoc', title: val });
          } else {
            input.replaceWith(titleH1);
            vscode.postMessage({ type: 'setEditing', editing: false });
          }
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); commit(); }
          if (e.key === 'Escape') {
            input.replaceWith(titleH1);
            vscode.postMessage({ type: 'setEditing', editing: false });
          }
        });
        input.addEventListener('blur', commit);
        titleH1.replaceWith(input);
        input.focus();
        input.select();
      });

      const hint = document.createElement('div');
      hint.className = 'doc-hint';
      hint.textContent = '划选文字或悬停点击「✨ 引用」即可引用给 Agent（支持提问与直接改块）；双击内容块可就地编辑';
      titleRow.append(titleH1, hint);

      // 正文 DOM
      const contentEl = document.createElement('div');
      contentEl.className = 'protyle-content';
      contentEl.innerHTML = doc.content || '';

      renderMathElements(contentEl);
      hydrateImages(contentEl);
      wireInteractiveElements(contentEl);
      attachBlockControls(contentEl);

      // 底部追加新块
      const appendTrigger = document.createElement('div');
      appendTrigger.className = 'append-trigger';
      appendTrigger.textContent = '+ 在文档末尾添加新内容块';
      appendTrigger.addEventListener('click', () => {
        vscode.postMessage({ type: 'setEditing', editing: true });
        const editor = buildInlineEditor(
          '',
          '追加新块 Markdown · Ctrl+Enter 保存 · Esc 取消',
          (val) => {
            editor.remove();
            appendTrigger.style.display = '';
            vscode.postMessage({ type: 'appendBlock', markdown: val });
          },
          () => {
            editor.remove();
            appendTrigger.style.display = '';
            vscode.postMessage({ type: 'setEditing', editing: false });
          },
        );
        appendTrigger.style.display = 'none';
        appendTrigger.insertAdjacentElement('afterend', editor);
      });

      pageRoot.append(titleRow, contentEl, appendTrigger);

      if (isLiveSync) {
        scrollArea.scrollTop = prevScroll;
        showToast('已同步最新更改');
      } else {
        scrollArea.scrollTop = 0;
      }
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;

      if (msg.type === 'renderDoc') {
        updateAutoSyncUi(Boolean(msg.autoSync));
        btnBack.disabled = !msg.canBack;
        btnForward.disabled = !msg.canForward;
        renderDocument(msg.doc, Boolean(msg.isLiveSync));
        if (msg.highlightBlockId) {
          setTimeout(() => scrollToBlock(msg.highlightBlockId), 60);
        }
      } else if (msg.type === 'highlightBlock') {
        scrollToBlock(msg.blockId);
      } else if (msg.type === 'autoSyncState') {
        updateAutoSyncUi(Boolean(msg.autoSync));
      } else if (msg.type === 'islandQuote') {
        const raw = String(msg.quote || '').split(String.fromCharCode(10)).join(' ').trim();
        let displayText = raw;
        if (raw.startsWith('![') && raw.indexOf('](') > 2) {
          const alt = raw.slice(2, raw.indexOf('](')).trim();
          displayText = '🖼️ ' + (alt || '图片');
        }
        const shortQuote = displayText.length > 26 ? displayText.slice(0, 26) + '…' : displayText;
        const isEdit = msg.mode === 'edit';
        const label = isEdit ? '改块引用 "' + shortQuote + '"' : '引用 "' + shortQuote + '"';
        const nl = String.fromCharCode(10);
        const tip =
          (isEdit ? '已准备改块镜像与上下文' : '已准备选中引用') +
          (msg.autoInjected ? '（已发送至 Agent）' : '（已复制到剪贴板，在 Agent 输入框按 Ctrl+V）') +
          (msg.mirrorPath ? nl + '镜像文件：' + msg.mirrorPath : '') +
          nl + '点击可重新发送/复制';
        activeIslandPayload = {
          type: isEdit ? 'editBlockWithAgent' : 'askAgent',
          selectedText: msg.quote || '',
          blockId: msg.blockId || '',
          blockIds: msg.blockId ? [msg.blockId] : [],
        };
        expandIsland(label, tip, isEdit);
      } else if (msg.type === 'islandStatus') {
        expandIsland(String(msg.text || '✓ 已同步修改'), '思源块已更新', false);
      } else if (msg.type === 'toast') {
        showToast(msg.text || '', Boolean(msg.isError));
      } else if (msg.type === 'assetData') {
        const img = pendingAssets.get(msg.reqId);
        if (img) {
          img.src = msg.dataUrl;
          pendingAssets.delete(msg.reqId);
        }
      } else if (msg.type === 'assetError') {
        const img = pendingAssets.get(msg.reqId);
        if (img) {
          img.alt = '图片加载失败';
          pendingAssets.delete(msg.reqId);
        }
      } else if (msg.type === 'blockMarkdown') {
        const blk = pageRoot.querySelector('.sy-block[data-node-id="' + CSS.escape(msg.blockId) + '"]');
        if (!blk || activeEditorBlockId !== msg.blockId) return;
        document.querySelectorAll('.inline-editor').forEach((el) => el.remove());
        const savedDisplay = blk.style.display;
        blk.style.display = 'none';
        const editor = buildInlineEditor(
          msg.markdown || '',
          '编辑此块 Markdown（保留原块 ID 与反链）· Ctrl+Enter 保存 · Esc 取消',
          (val) => {
            editor.remove();
            blk.style.display = savedDisplay;
            vscode.postMessage({ type: 'saveBlock', blockId: msg.blockId, markdown: val });
          },
          () => {
            editor.remove();
            blk.style.display = savedDisplay;
            activeEditorBlockId = null;
            vscode.postMessage({ type: 'setEditing', editing: false });
          },
        );
        blk.insertAdjacentElement('afterend', editor);
      } else if (msg.type === 'renderError') {
        pageRoot.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'state-box';
        box.innerHTML = '<h3>加载思源文档失败</h3><p></p><p></p>';
        const ps = box.querySelectorAll('p');
        ps[0].textContent = msg.message || '未知错误';
        ps[1].textContent = '当前内核地址：' + (msg.serverUrl || '');
        const btns = document.createElement('div');
        btns.className = 'btns';
        const retry = document.createElement('button');
        retry.className = 'btn-primary';
        retry.textContent = '重试';
        retry.addEventListener('click', () => vscode.postMessage({ type: 'reload' }));
        const cfg = document.createElement('button');
        cfg.className = 'btn-secondary';
        cfg.textContent = '打开设置';
        cfg.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
        btns.append(retry, cfg);
        box.appendChild(btns);
        pageRoot.appendChild(box);
      }
    });

    function hideSelectionBar() {
      selectionBar.classList.remove('show');
    }

    function collectSelectionInfo() {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        return null;
      }
      const text = sel.toString().trim();
      if (!text) {
        return null;
      }
      const range = sel.getRangeAt(0);
      const common = range.commonAncestorContainer;
      const commonEl = common.nodeType === 1 ? common : common.parentElement;
      if (!commonEl || commonEl.closest('.inline-editor') || commonEl.closest('.toolbar') || commonEl.closest('.selection-bar')) {
        return null;
      }
      if (!commonEl.closest('.protyle-content')) {
        return null;
      }
      const blocks = Array.from(pageRoot.querySelectorAll('.sy-block[data-node-id]'));
      const blockIds = [];
      for (const blk of blocks) {
        try {
          if (range.intersectsNode(blk)) {
            const id = blk.getAttribute('data-node-id');
            if (id) blockIds.push(id);
          }
        } catch {}
      }
      if (blockIds.length === 0) {
        const nearest = commonEl.closest('[data-node-id]');
        const id = nearest && nearest.getAttribute('data-node-id');
        if (id) blockIds.push(id);
      }
      const rect = range.getBoundingClientRect();
      return { text, blockIds, rect };
    }

    function showSelectionBarIfNeeded() {
      const info = collectSelectionInfo();
      if (!info || (info.rect.width === 0 && info.rect.height === 0)) {
        lastSelectionInfo = null;
        hideSelectionBar();
        return;
      }
      lastSelectionInfo = info;
      selectionBar.classList.add('show');
      const barRect = selectionBar.getBoundingClientRect();
      const top = Math.max(42, info.rect.top - barRect.height - 8);
      const left = Math.min(
        window.innerWidth - barRect.width - 12,
        Math.max(12, info.rect.left + info.rect.width / 2 - barRect.width / 2),
      );
      selectionBar.style.top = top + 'px';
      selectionBar.style.left = left + 'px';
    }

    selectionBar.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });

    document.getElementById('selAskAgent').addEventListener('click', () => {
      const info = collectSelectionInfo() || lastSelectionInfo;
      if (!info) return;
      hideSelectionBar();
      vscode.postMessage({
        type: 'askAgent',
        selectedText: info.text,
        blockId: info.blockIds[0] || '',
        blockIds: info.blockIds,
      });
    });

    document.getElementById('selCopy').addEventListener('click', () => {
      const info = collectSelectionInfo() || lastSelectionInfo;
      if (!info) return;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(info.text).catch(() => {});
      }
      hideSelectionBar();
      showToast('已复制选中内容');
    });

    document.addEventListener('mouseup', () => {
      setTimeout(showSelectionBarIfNeeded, 10);
    });
    document.addEventListener('keyup', (e) => {
      if (e.shiftKey || e.key === 'Shift') {
        setTimeout(showSelectionBarIfNeeded, 10);
      }
    });
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('#selectionBar')) {
        hideSelectionBar();
      }
    });
    scrollArea.addEventListener('scroll', hideSelectionBar);

    document.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key.toLowerCase() === 'l') {
        const info = collectSelectionInfo();
        if (info) {
          e.preventDefault();
          hideSelectionBar();
          vscode.postMessage({
            type: 'askAgent',
            selectedText: info.text,
            blockId: info.blockIds[0] || '',
            blockIds: info.blockIds,
          });
        }
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}

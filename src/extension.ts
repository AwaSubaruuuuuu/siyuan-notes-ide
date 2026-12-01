import * as vscode from 'vscode';
import { SiYuanActionInbox } from './actionInbox';
import { NotebookInfo, SiYuanClient, SiYuanError } from './api';
import { BLOCK_SCHEME, SiYuanBlockFs, parseBlockUri } from './blockFs';
import {
  SiYuanMirrorBridge,
  hasWorkspaceAgentRules,
  writeWorkspaceAgentRules,
} from './bridgeFs';
import { readConfig } from './config';
import { SCHEME, SiYuanDocFs, docIdOf, docTitleOf, docUri } from './docFs';
import { SiYuanNotesIndex } from './notesIndex';
import {
  AgentContextPayload,
  AgentDispatchResult,
  OpenBlockEditorPayload,
  SiYuanPageManager,
} from './pageView';
import { SiYuanNode, SiYuanTree } from './tree';

function extractDocTarget(
  arg: unknown,
  mirrorBridge: SiYuanMirrorBridge,
): { id: string; title: string } | undefined {
  if (typeof arg === 'string' && arg.trim()) {
    return { id: arg.trim(), title: arg.trim() };
  }
  if (arg && typeof arg === 'object') {
    const maybeNode = arg as Partial<SiYuanNode>;
    if (maybeNode.kind === 'doc' && maybeNode.doc) {
      return { id: maybeNode.doc.id, title: maybeNode.doc.name || maybeNode.doc.id };
    }
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return undefined;
  }
  if (editor.document.uri.scheme === SCHEME) {
    return {
      id: docIdOf(editor.document.uri),
      title: docTitleOf(editor.document.uri),
    };
  }
  if (editor.document.uri.scheme === BLOCK_SCHEME) {
    const parsed = parseBlockUri(editor.document.uri);
    if (parsed.docId) {
      return { id: parsed.docId, title: parsed.docId };
    }
  }
  if (editor.document.uri.scheme === 'file') {
    const rec = mirrorBridge.findRecordByPath(editor.document.uri.fsPath);
    if (rec) {
      return { id: rec.docId, title: rec.docTitle };
    }
  }
  return undefined;
}

function buildAgentPrompt(
  payload: AgentContextPayload,
  mirrorPath?: string,
  localImagePaths: string[] = [],
): string {
  const quoteLines = payload.selectedText
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  const blockList =
    payload.blockIds.length > 0 ? payload.blockIds.join(', ') : payload.blockId || '未知';

  if (payload.mode === 'edit') {
    const parts = [
      `请帮我修改思源笔记《${payload.docTitle}》中的内容块：`,
      `- 文档路径：\`${payload.hPath}\``,
      `- 文档 ID：\`${payload.docId}\``,
      `- 目标块 ID：\`${blockList}\``,
    ];
    if (mirrorPath) {
      parts.push(`- 实时双向镜像文件：\`${mirrorPath}\``);
    }
    if (localImagePaths.length > 0) {
      parts.push(`- 块内本地图片（可直接 read_file 查看）：${localImagePaths.map((p) => `\`${p}\``).join('、')}`);
    }
    if (payload.selectedText) {
      parts.push('', '选中片段：', quoteLines);
    }
    if (payload.blockMarkdown && payload.blockMarkdown.trim() !== payload.selectedText.trim()) {
      parts.push('', '目标块当前完整 Markdown：', '```markdown', payload.blockMarkdown, '```');
    }
    if (mirrorPath) {
      parts.push(
        '',
        '修改要求：（请在此输入修改要求；你可以直接用 edit_file 编辑上述镜像文件，插件会自动同步写回思源原块并实时刷新页面）',
      );
    } else if (payload.blockId) {
      parts.push(
        '',
        `修改要求：（修改后请通过 SiYuan MCP 的 updateBlock 写回块 ID \`${payload.blockId}\`）`,
      );
    }
    return parts.join('\n');
  }

  const lines = [
    `引用思源笔记《${payload.docTitle}》（路径：\`${payload.hPath}\`，文档 ID：\`${payload.docId}\`，块 ID：\`${blockList}\`）中的内容：`,
  ];
  if (mirrorPath) {
    lines.push(`- 对应块镜像文件：\`${mirrorPath}\``);
  }
  if (localImagePaths.length > 0) {
    lines.push(`- 块内本地图片（可直接 read_file 查看）：${localImagePaths.map((p) => `\`${p}\``).join('、')}`);
  }
  lines.push('', quoteLines, '', '我的问题：');
  return lines.join('\n');
}

async function dispatchToAgent(promptText: string): Promise<boolean> {
  // 始终先写入剪贴板作为 100% 兜底
  await vscode.env.clipboard.writeText(promptText);

  const allCommands = await vscode.commands.getCommands(true);
  const has = (cmd: string): boolean => allCommands.includes(cmd);
  const customCmd = readConfig().agentCommand;

  if (customCmd && has(customCmd)) {
    try {
      await vscode.commands.executeCommand(customCmd, promptText);
      return true;
    } catch {
      try {
        await vscode.commands.executeCommand(customCmd);
        return false;
      } catch {
        // fallback below
      }
    }
  }

  // 1. 优先探测 Antigravity / Jetski / Cascade 直接向输入框发送文本的命令
  const sendTextCmds = allCommands.filter((c) =>
    /^(antigravity|jetski|cascade|windsurf|codeium)\..*(send|insert|add|quote|paste|append).*(chat|agent|cascade|prompt|selection)/i.test(
      c,
    ),
  );
  for (const cmd of sendTextCmds) {
    try {
      await vscode.commands.executeCommand(cmd, promptText);
      return true;
    } catch {
      // try next
    }
  }

  // 2. 聚焦 Antigravity Toggle Agent 面板（不再被 VS Code 遗留的 workbench.action.chat.open 吞掉）
  const focusCandidates = [
    ...allCommands.filter((c) =>
      /^(antigravity|jetski|cascade)\..*(agent|chat|cascade).*(focus|open|toggle|show)/i.test(c),
    ),
    ...allCommands.filter((c) => /toggleAgent/i.test(c)),
    'workbench.action.focusAuxiliaryBar',
  ];

  for (const cmd of focusCandidates) {
    if (has(cmd)) {
      try {
        await vscode.commands.executeCommand(cmd);
        break;
      } catch {
        // try next
      }
    }
  }

  return false;
}

function findSelectionRange(doc: vscode.TextDocument, selectedText: string): vscode.Range | undefined {
  const full = doc.getText();
  if (!selectedText) {
    return undefined;
  }
  let idx = full.indexOf(selectedText);
  let len = selectedText.length;

  if (idx < 0) {
    const firstLine = selectedText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s.length >= 2);
    if (firstLine) {
      idx = full.indexOf(firstLine);
      len = firstLine.length;
    }
  }
  if (idx < 0) {
    return undefined;
  }
  return new vscode.Range(doc.positionAt(idx), doc.positionAt(idx + len));
}

export function activate(context: vscode.ExtensionContext): void {
  const client = new SiYuanClient(readConfig);

  const reportError = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    const isAuth =
      error instanceof SiYuanError && (error.statusCode === 401 || error.statusCode === 403);
    const actionLabel = isAuth ? '配置 Token' : '打开设置';
    void vscode.window.showErrorMessage(`思源笔记：${message}`, actionLabel).then((picked) => {
      if (picked) {
        void vscode.commands.executeCommand('workbench.action.openSettings', 'siyuanNotes');
      }
    });
  };

  const fs = new SiYuanDocFs(client);
  const tree = new SiYuanTree(client, reportError);

  const openDocMarkdown = async (
    id: string,
    title?: string,
    viewColumn?: vscode.ViewColumn,
  ): Promise<void> => {
    const uri = docUri(id, title);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, {
      preview: true,
      viewColumn: viewColumn ?? vscode.ViewColumn.Active,
    });
  };

  const openExternal = async (docId?: string): Promise<void> => {
    const target = docId ? `siyuan://blocks/${docId}` : client.baseUrl;
    await vscode.env.openExternal(vscode.Uri.parse(target));
  };

  let pagesRef: SiYuanPageManager | undefined;

  const mirrorBridge = new SiYuanMirrorBridge(
    client,
    (docId, blockId) => {
      pagesRef?.refreshDoc(docId, blockId, '✓ 已同步块修改到思源');
      void notesIndex.pollChanges();
    },
    reportError,
  );

  const notesIndex = new SiYuanNotesIndex(client, () => mirrorBridge.getBridgeDir());

  const actionInbox = new SiYuanActionInbox(client, () => mirrorBridge.getBridgeDir(), {
    onDocCreated: async ({ docId, title, openInNewTab }) => {
      if (readConfig().openMode === 'markdown') {
        await openDocMarkdown(docId, title);
      } else {
        await pagesRef?.openDoc(docId, title, { forceNewTab: openInNewTab });
      }
    },
    onDocMutated: (docId, highlightBlockId, banner) => {
      pagesRef?.refreshDoc(docId, highlightBlockId, banner);
    },
    onTreeChanged: (notebookId) => {
      tree.refresh(notebookId);
    },
    onIndexNeedsPoll: () => {
      void notesIndex.pollChanges();
    },
  });

  const blockFs = new SiYuanBlockFs(client, (docId, blockId) => {
    pagesRef?.refreshDoc(docId, blockId, '✓ 已同步块修改到思源');
  });

  const openBlockInRealEditor = async (payload: OpenBlockEditorPayload): Promise<void> => {
    const record = await mirrorBridge.writeBlockMirror(
      payload.docId,
      payload.docTitle,
      payload.blockId,
    );
    const fileUri = vscode.Uri.file(record.filePath);
    const document = await vscode.workspace.openTextDocument(fileUri);
    const editor = await vscode.window.showTextDocument(document, {
      preview: false,
      viewColumn: vscode.ViewColumn.Beside,
    });

    const range = payload.selectedText
      ? findSelectionRange(document, payload.selectedText)
      : new vscode.Range(
        document.positionAt(0),
        document.positionAt(document.getText().length),
      );
    if (range) {
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }

    if (payload.triggerInlineAi) {
      const allCommands = await vscode.commands.getCommands(true);
      const inlineCmd = [
        ...allCommands.filter((c) => /^(antigravity|jetski|cascade)\..*inline/i.test(c)),
        'inlineChat.start',
        'editor.action.inlineChat.start',
      ].find((c) => allCommands.includes(c));
      if (inlineCmd) {
        try {
          await vscode.commands.executeCommand(inlineCmd);
          return;
        } catch {
          // fall through
        }
      }
    }

    void vscode.window.showInformationMessage(
      '已打开真实镜像文件并定位选区：Antigravity 原生支持 Ctrl+L 引用给 Agent / Ctrl+I 原地 AI 改写，保存或 Agent 改完后自动写回思源',
    );
  };

  const handleSendToAgent = async (
    payload: AgentContextPayload,
  ): Promise<AgentDispatchResult> => {
    let mirrorPath: string | undefined;
    if (payload.blockId) {
      try {
        const record = await mirrorBridge.writeBlockMirror(
          payload.docId,
          payload.docTitle,
          payload.blockId,
          payload.blockMarkdown,
        );
        mirrorPath = record.filePath;
      } catch {
        mirrorPath = undefined;
      }
    }

    const activeCtx = await mirrorBridge.writeActiveContext({
      mode: payload.mode,
      docId: payload.docId,
      docTitle: payload.docTitle,
      hPath: payload.hPath,
      blockId: payload.blockId,
      blockIds: payload.blockIds,
      selectedText: payload.selectedText,
      blockMarkdown: payload.blockMarkdown,
      mirrorPath,
    });

    const prompt = buildAgentPrompt(
      payload,
      mirrorPath,
      activeCtx.localImages.map((img) => img.localPath),
    );
    const autoInjected = await dispatchToAgent(prompt);

    if (!autoInjected) {
      void vscode.window
        .showInformationMessage(
          '已展开灵动岛并写入引用上下文，可直接向 Agent 提问或让其修改此块（如需手动粘贴可按 Ctrl+V）',
          '绑定 Agent 命令',
        )
        .then((picked) => {
          if (picked === '绑定 Agent 命令') {
            void vscode.commands.executeCommand('siyuanNotes.inspectAgentCommands');
          }
        });
    }

    return { autoInjected, mirrorPath };
  };

  const pages = new SiYuanPageManager(client, {
    onOpenMarkdown: async (docId, title) => {
      await openDocMarkdown(docId, title, vscode.ViewColumn.Beside);
    },
    onOpenExternal: openExternal,
    onDocRenamed: (notebookId) => {
      tree.refresh(notebookId);
    },
    onSendToAgent: handleSendToAgent,
    onOpenBlockInEditor: openBlockInRealEditor,
    onClearIsland: () => {
      mirrorBridge.clearActiveContext();
    },
    onActivePageChanged: (page) => {
      if (page) {
        void mirrorBridge.writeCurrentPage(page).catch(() => { });
      } else {
        mirrorBridge.clearCurrentPage();
      }
    },
  });
  pagesRef = pages;

  context.subscriptions.push(
    pages,
    mirrorBridge,
    notesIndex,
    actionInbox,
    vscode.workspace.registerFileSystemProvider(SCHEME, fs, { isCaseSensitive: true }),
    vscode.workspace.registerFileSystemProvider(BLOCK_SCHEME, blockFs, { isCaseSensitive: true }),
    vscode.window.createTreeView('siyuanNotes.explorer', {
      treeDataProvider: tree,
      showCollapseAll: true,
    }),
  );

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = 'siyuanNotes.checkConnection';
  status.text = '$(sync~spin) 思源';
  status.tooltip = '点击检查思源内核连接';
  status.show();
  context.subscriptions.push(status);

  const updateStatus = async (): Promise<void> => {
    try {
      const version = await client.version();
      status.text = `$(notebook) 思源 ${version}`;
      status.tooltip = `${client.baseUrl}\n内核版本 ${version}\n点击检查连接`;
      status.backgroundColor = undefined;
    } catch (error) {
      status.text = '$(warning) 思源未连接';
      status.tooltip = error instanceof Error ? error.message : String(error);
      status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
  };

  const invalidateOpenCleanDocs = (): void => {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === SCHEME && !doc.isDirty) {
        fs.invalidate(doc.uri);
      } else if (doc.uri.scheme === BLOCK_SCHEME && !doc.isDirty) {
        blockFs.invalidateBlock(doc.uri);
      }
    }
  };

  const openByDefaultMode = async (id: string, title?: string): Promise<void> => {
    if (readConfig().openMode === 'markdown') {
      await openDocMarkdown(id, title);
    } else {
      await pages.openDoc(id, title || id);
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('siyuanNotes.initAgentRules', async () => {
      const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!wsFolder) {
        void vscode.window.showWarningMessage('请先打开一个工作区文件夹，再初始化 AGENTS.md 规则');
        return;
      }
      try {
        const res = writeWorkspaceAgentRules(wsFolder);
        const verb =
          res.action === 'created'
            ? '已创建'
            : res.action === 'updated'
              ? '已更新'
              : '已追加到现有';
        const picked = await vscode.window.showInformationMessage(
          `${verb}工作区 AGENTS.md 思源上下文规则（支持免粘贴引用、读图、直接改块与零终端建子页）`,
          '查看 AGENTS.md',
        );
        if (picked === '查看 AGENTS.md') {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(res.filePath));
          await vscode.window.showTextDocument(doc);
        }
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.clearLocalCache', async () => {
      const picked = await vscode.window.showQuickPick(
        [
          {
            label: '清理临时缓存（推荐）',
            description: '清理单块镜像、图片缓存与动作历史回执，保留 @ 笔记索引',
            mode: 'temp' as const,
          },
          {
            label: '全部清空并重建 @ 笔记索引',
            description: '同时清空 SiyuanExtensionLocal/notes/ 并立即重新导出',
            mode: 'all' as const,
          },
        ],
        { placeHolder: '选择 SiyuanExtensionLocal 缓存清理方式' },
      );
      if (!picked) {
        return;
      }
      client.clearAssetCache();
      fs.clearCache();
      blockFs.clearCache();
      const stats = mirrorBridge.clearTemporaryCaches();
      if (picked.mode === 'all') {
        notesIndex.clearAll();
        const res = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: '正在重建思源 @ 笔记索引...',
          },
          async () => notesIndex.syncFullIncremental(),
        );
        void vscode.window.showInformationMessage(
          `缓存已清空（清理 ${stats.mirrorsRemoved} 个单块镜像、${stats.imagesRemoved} 张图片、${stats.actionResultsRemoved} 条回执），并重建了 ${res.total} 篇 @ 索引`,
        );
      } else {
        void vscode.window.showInformationMessage(
          `已清理临时缓存：${stats.mirrorsRemoved} 个单块镜像、${stats.imagesRemoved} 张图片、${stats.actionResultsRemoved} 条动作回执`,
        );
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.syncNotesIndex', async () => {
      try {
        const res = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: '正在增量同步思源 @ 笔记索引...',
          },
          async () => notesIndex.syncFullIncremental(),
        );
        void vscode.window.showInformationMessage(
          `思源 @ 索引同步完成：共 ${res.total} 篇（更新 ${res.updated} 篇，清理 ${res.removed} 篇），可在 Agent 输入框打 @文档名 模糊引用`,
        );
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.inspectAgentCommands', async () => {
      const allCommands = await vscode.commands.getCommands(true);
      const matches = allCommands
        .filter((c) => /(antigravity|jetski|cascade|agent|chat)/i.test(c))
        .filter((c) => !c.startsWith('siyuanNotes.'))
        .sort();
      if (matches.length === 0) {
        void vscode.window.showInformationMessage('未探测到可用的 Agent / Chat 命令');
        return;
      }
      const picked = await vscode.window.showQuickPick(matches, {
        placeHolder: `探测到 ${matches.length} 个相关命令，选择后自动保存到 siyuanNotes.agentCommand`,
      });
      if (picked) {
        await vscode.workspace
          .getConfiguration('siyuanNotes')
          .update('agentCommand', picked, vscode.ConfigurationTarget.Global);
        void vscode.window.showInformationMessage(`已绑定 Toggle Agent 命令：${picked}`);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.openDoc', async (id: string, title?: string) => {
      try {
        await openByDefaultMode(id, title);
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.openDocPage', async (arg?: unknown) => {
      const target = extractDocTarget(arg, mirrorBridge);
      if (!target) {
        void vscode.window.showWarningMessage('请先选择或打开一篇思源文档');
        return;
      }
      try {
        await pages.openDoc(target.id, target.title);
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.openDocPageNewTab', async (arg?: unknown) => {
      const target = extractDocTarget(arg, mirrorBridge);
      if (!target) {
        void vscode.window.showWarningMessage('请先选择一篇思源文档');
        return;
      }
      try {
        await pages.openDoc(target.id, target.title, { forceNewTab: true });
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.openDocMarkdown', async (arg?: unknown) => {
      const target = extractDocTarget(arg, mirrorBridge);
      if (!target) {
        void vscode.window.showWarningMessage('请先选择一篇思源文档');
        return;
      }
      try {
        await openDocMarkdown(target.id, target.title);
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.openWebInBrowser', async () => {
      await vscode.env.openExternal(vscode.Uri.parse(client.baseUrl));
    }),

    vscode.commands.registerCommand('siyuanNotes.refresh', async (arg?: unknown) => {
      const maybeNode = arg as Partial<SiYuanNode> | undefined;
      const notebookId = maybeNode?.kind === 'notebook' ? maybeNode.notebook?.id : undefined;
      client.clearAssetCache();
      fs.clearCache();
      blockFs.clearCache();
      invalidateOpenCleanDocs();
      tree.refresh(notebookId);
      pages.refreshAll();
      if (readConfig().syncNotesIndex) {
        void notesIndex.syncFullIncremental();
      }
      await updateStatus();
    }),

    vscode.commands.registerCommand('siyuanNotes.checkConnection', async () => {
      await updateStatus();
      try {
        const [version, notebooks] = await Promise.all([client.version(), client.notebooks()]);
        const openCount = notebooks.filter((nb) => !nb.closed).length;
        const picked = await vscode.window.showInformationMessage(
          `已连接思源内核 ${version}（${client.baseUrl}，共 ${openCount} 个打开的笔记本）`,
          '刷新笔记树',
          '探测 Agent 命令',
          '在浏览器打开思源',
        );
        if (picked === '刷新笔记树') {
          tree.refresh();
        } else if (picked === '探测 Agent 命令') {
          await vscode.commands.executeCommand('siyuanNotes.inspectAgentCommands');
        } else if (picked === '在浏览器打开思源') {
          await vscode.env.openExternal(vscode.Uri.parse(client.baseUrl));
        }
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.openInSiYuan', async (arg?: unknown) => {
      const target = extractDocTarget(arg, mirrorBridge);
      if (!target) {
        void vscode.window.showWarningMessage('请先选择或打开一篇思源文档');
        return;
      }
      await openExternal(target.id);
    }),

    vscode.commands.registerCommand('siyuanNotes.search', async () => {
      const keyword = await vscode.window.showInputBox({
        prompt: '搜索思源文档（支持标题与路径全量搜索）',
        placeHolder: '输入关键词',
      });
      if (!keyword || !keyword.trim()) {
        return;
      }
      try {
        const items = await client.searchDocs(keyword.trim());
        if (items.length === 0) {
          void vscode.window.showInformationMessage('没有匹配的文档');
          return;
        }
        const picked = await vscode.window.showQuickPick(
          items.map((item) => ({
            label: item.title,
            description: item.hPath,
            detail: item.id,
            id: item.id,
          })),
          { placeHolder: `找到 ${items.length} 篇文档` },
        );
        if (picked) {
          await openByDefaultMode(picked.id, picked.label);
        }
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.newDoc', async (arg?: unknown) => {
      try {
        let notebook: NotebookInfo | undefined;
        const maybeNode = arg as Partial<SiYuanNode> | undefined;
        if (maybeNode?.kind === 'notebook' && maybeNode.notebook) {
          notebook = maybeNode.notebook;
        } else {
          const notebooks = (await client.notebooks()).filter((nb) => !nb.closed);
          if (notebooks.length === 0) {
            void vscode.window.showWarningMessage('没有打开的笔记本');
            return;
          }
          const picked = await vscode.window.showQuickPick(
            notebooks.map((nb) => ({
              label: nb.name,
              description: nb.id,
              notebook: nb,
            })),
            { placeHolder: '选择目标笔记本' },
          );
          notebook = picked?.notebook;
        }
        if (!notebook) {
          return;
        }
        const title = await vscode.window.showInputBox({
          prompt: `在「${notebook.name}」下新建文档`,
          value: '未命名文档',
          validateInput: (value) => (value.trim() ? undefined : '标题不能为空'),
        });
        if (!title) {
          return;
        }
        const cleanTitle = title.trim().replace(/\//g, '／');
        const id = await client.createDoc(notebook.id, `/${cleanTitle}`, '');
        tree.refresh(notebook.id);
        await openByDefaultMode(id, cleanTitle);
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.commands.registerCommand('siyuanNotes.newSubDoc', async (arg?: unknown) => {
      const maybeNode = arg as Partial<SiYuanNode> | undefined;
      if (maybeNode?.kind !== 'doc' || !maybeNode.doc || !maybeNode.notebookId) {
        void vscode.window.showWarningMessage('请在笔记树中右键选择一篇父文档');
        return;
      }
      try {
        const parentHPath = await client.hPathByID(maybeNode.doc.id);
        const title = await vscode.window.showInputBox({
          prompt: `在「${maybeNode.doc.name || maybeNode.doc.id}」下新建子文档`,
          value: '未命名子文档',
          validateInput: (value) => (value.trim() ? undefined : '标题不能为空'),
        });
        if (!title) {
          return;
        }
        const cleanTitle = title.trim().replace(/\//g, '／');
        const base = parentHPath.replace(/\/+$/, '');
        const id = await client.createDoc(maybeNode.notebookId, `${base}/${cleanTitle}`, '');
        tree.refresh(maybeNode.notebookId);
        void notesIndex.pollChanges();
        if (readConfig().openMode === 'markdown') {
          await openDocMarkdown(id, cleanTitle);
        } else {
          await pages.openDoc(id, cleanTitle, { forceNewTab: true });
        }
      } catch (error) {
        reportError(error);
      }
    }),

    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('siyuanNotes')) {
        client.clearAssetCache();
        fs.clearCache();
        blockFs.clearCache();
        invalidateOpenCleanDocs();
        tree.refresh();
        pages.refreshAll();
        notesIndex.start();
        void updateStatus();
      }
    }),
  );

  mirrorBridge.pruneCaches();
  notesIndex.start();
  actionInbox.start();
  void updateStatus();

  // 首次在新工作区激活时温和提示一键写入通用 AGENTS.md 规则（每个工作区仅提示一次）
  const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const promptedKey = 'siyuanNotes.agentRulesPrompted';
  if (wsFolder && !hasWorkspaceAgentRules(wsFolder) && !context.workspaceState.get<boolean>(promptedKey)) {
    void context.workspaceState.update(promptedKey, true);
    void vscode.window
      .showInformationMessage(
        '思源笔记：是否为当前工作区自动配置 AGENTS.md 规则，开启 Toggle Agent 免粘贴引用、读图与零终端建子页？',
        '一键配置',
        '稍后再说',
      )
      .then((picked) => {
        if (picked === '一键配置') {
          void vscode.commands.executeCommand('siyuanNotes.initAgentRules');
        }
      });
  }
}

export function deactivate(): void {
  // no-op
}

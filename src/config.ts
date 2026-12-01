import * as vscode from 'vscode';

export interface SiYuanConfig {
  serverUrl: string;
  token: string;
  openMode: 'page' | 'markdown';
  reusePageTab: boolean;
  markdownFormat: 'clean' | 'kramdown';
  writeMode: 'update' | 'copy';
  copyPath: string;
  agentCommand: string;
  syncNotesIndex: boolean;
}

export function readConfig(): SiYuanConfig {
  const conf = vscode.workspace.getConfiguration('siyuanNotes');
  return {
    serverUrl: conf.get<string>('serverUrl', 'http://127.0.0.1:6806').trim() || 'http://127.0.0.1:6806',
    token: conf.get<string>('token', '').trim(),
    openMode: conf.get<string>('openMode', 'page') === 'markdown' ? 'markdown' : 'page',
    reusePageTab: conf.get<boolean>('reusePageTab', true),
    markdownFormat: conf.get<string>('markdownFormat', 'clean') === 'kramdown' ? 'kramdown' : 'clean',
    writeMode: conf.get<string>('writeMode', 'update') === 'copy' ? 'copy' : 'update',
    copyPath: conf.get<string>('copyPath', '/IDE 草稿').trim() || '/IDE 草稿',
    agentCommand: conf.get<string>('agentCommand', '').trim(),
    syncNotesIndex: conf.get<boolean>('syncNotesIndex', true),
  };
}

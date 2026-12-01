import * as http from 'http';
import * as https from 'https';
import type { SiYuanConfig } from './config';

interface ApiResponse<T> {
  code: number;
  msg: string;
  data: T;
}

export interface NotebookInfo {
  id: string;
  name: string;
  icon?: string;
  closed?: boolean;
  sort?: number;
}

export interface DocFile {
  id: string;
  name: string;
  path: string;
  subFileCount: number;
  icon?: string;
  mtime?: number;
  ctime?: number;
}

export interface SearchDocItem {
  id: string;
  title: string;
  path: string;
  hPath: string;
  box: string;
}

export interface DocRow {
  id: string;
  content: string;
  path: string;
  hpath?: string;
}

export interface ChangedDocRow {
  id: string;
  box: string;
  hpath: string;
  content: string;
  updated: string;
}

export interface IndexedDocEntry {
  id: string;
  box: string;
  notebookName: string;
  name: string;
  path: string;
  hPath: string;
  mtime: number;
}

export interface DocDomResult {
  id: string;
  box: string;
  path: string;
  title: string;
  hPath: string;
  content: string;
  blockCount: number;
  updated: string;
}

export class SiYuanError extends Error {
  constructor(
    message: string,
    readonly endpoint: string,
    readonly statusCode?: number,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = 'SiYuanError';
  }
}

const escapeSql = (value: string): string => value.replace(/'/g, "''");

export function idFromSyPath(syPath: string): string {
  const clean = syPath.replace(/\.sy$/i, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/**
 * 去除单个块末尾的 Kramdown IAL 属性行（{: id="..." ...}），
 * 方便用户编辑纯 Markdown；写回 updateBlock 时思源会保留该块原 ID。
 */
export function stripTrailingBlockIAL(kramdown: string): string {
  return kramdown.replace(/\r?\n\{:[^\n}]+\}\s*$/, '').trimEnd();
}

export class SiYuanClient {
  private readonly binaryCache = new Map<string, { contentType: string; data: Buffer }>();

  constructor(private readonly readConfig: () => SiYuanConfig) {}

  get baseUrl(): string {
    return this.readConfig().serverUrl.replace(/\/+$/, '');
  }

  clearAssetCache(): void {
    this.binaryCache.clear();
  }

  private rawRequest(
    method: 'GET' | 'POST',
    endpoint: string,
    body?: Buffer,
  ): Promise<{ statusCode: number; statusMessage: string; contentType: string; data: Buffer }> {
    const { token } = this.readConfig();
    const normalizedPath = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    const fullUrl = `${this.baseUrl}${normalizedPath}`;
    let parsed: URL;
    try {
      parsed = new URL(fullUrl);
    } catch {
      return Promise.reject(new SiYuanError(`无效的思源内核地址：${this.baseUrl}`, endpoint));
    }

    const isHttps = parsed.protocol === 'https:';
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const transport = isHttps ? https : http;

    return new Promise<{
      statusCode: number;
      statusMessage: string;
      contentType: string;
      data: Buffer;
    }>((resolve, reject) => {
      const headers: http.OutgoingHttpHeaders = {};
      if (token) {
        headers.Authorization = `Token ${token}`;
      }
      if (body) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['Content-Length'] = body.byteLength;
      }

      const req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method,
          family: isLoopback ? 4 : undefined,
          headers,
          timeout: 20000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          });
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              statusMessage: res.statusMessage ?? '',
              contentType: String(res.headers['content-type'] ?? 'application/octet-stream'),
              data: Buffer.concat(chunks),
            });
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new Error('请求超时（20s）'));
      });
      req.on('error', (err) => {
        reject(err);
      });
      if (body) {
        req.write(body);
      }
      req.end();
    }).catch((err: unknown) => {
      if (err instanceof SiYuanError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ECONNREFUSED')) {
        throw new SiYuanError(
          `无法连接到 ${this.baseUrl}，请确认思源笔记已启动且伺服端口正确`,
          endpoint,
        );
      }
      throw new SiYuanError(`请求失败（${this.baseUrl}）：${msg}`, endpoint);
    });
  }

  /**
   * 直接使用 Node http/https 模块发起 JSON API 请求，绕开 Windows 系统代理对 127.0.0.1 的干扰。
   */
  async request<T>(endpoint: string, body: Record<string, unknown> = {}): Promise<T> {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const { statusCode, statusMessage, data } = await this.rawRequest('POST', endpoint, payload);

    if (statusCode === 401 || statusCode === 403) {
      throw new SiYuanError(
        `鉴权失败（HTTP ${statusCode}），请在设置中检查 siyuanNotes.token`,
        endpoint,
        statusCode,
      );
    }

    if (statusCode < 200 || statusCode >= 300) {
      throw new SiYuanError(`HTTP ${statusCode} ${statusMessage}`.trim(), endpoint, statusCode);
    }

    const rawBody = data.toString('utf8');
    let json: ApiResponse<T>;
    try {
      json = JSON.parse(rawBody) as ApiResponse<T>;
    } catch {
      throw new SiYuanError(`内核返回非 JSON 响应：${rawBody.slice(0, 120)}`, endpoint, statusCode);
    }

    if (json.code !== 0) {
      throw new SiYuanError(json.msg || `内核返回错误码 ${json.code}`, endpoint, statusCode, json);
    }

    return json.data;
  }

  /**
   * 通过 Extension Host 拉取思源静态文件或文档资源（如 assets/xxx.png、katex.min.js），
   * 完全避免 Webview 跨站拦截。
   */
  async fetchBinary(relPath: string): Promise<{ contentType: string; data: Buffer }> {
    const key = relPath.replace(/^\/+/, '');
    const cached = this.binaryCache.get(key);
    if (cached) {
      return cached;
    }
    const encodedPath = '/' + key.split('/').map((seg) => encodeURIComponent(decodeURIComponentSafe(seg))).join('/');
    const res = await this.rawRequest('GET', encodedPath);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new SiYuanError(`读取资源失败（HTTP ${res.statusCode}）：${key}`, encodedPath, res.statusCode);
    }
    const entry = { contentType: res.contentType.split(';')[0].trim(), data: res.data };
    if (this.binaryCache.size > 150) {
      const firstKey = this.binaryCache.keys().next().value;
      if (firstKey) {
        this.binaryCache.delete(firstKey);
      }
    }
    this.binaryCache.set(key, entry);
    return entry;
  }

  async version(): Promise<string> {
    return (await this.request<string>('/api/system/version')) ?? '';
  }

  async notebooks(): Promise<NotebookInfo[]> {
    const data = await this.request<{ notebooks: NotebookInfo[] }>('/api/notebook/lsNotebooks');
    return data?.notebooks ?? [];
  }

  /**
   * 按目录列出全部文档（无 SQL 64 条上限，保留思源原生排序与子文档数量）。
   */
  async listDocsByPath(notebook: string, path = '/'): Promise<DocFile[]> {
    const data = await this.request<{ files: DocFile[] }>('/api/filetree/listDocsByPath', {
      notebook,
      path,
    });
    return data?.files ?? [];
  }

  /**
   * 递归列出指定笔记本下的全部文档（基于 listDocsByPath，彻底无 64 条上限）。
   */
  async listAllDocsOfNotebook(notebookId: string, notebookName: string): Promise<IndexedDocEntry[]> {
    const result: IndexedDocEntry[] = [];
    const walk = async (dirPath: string, parentHPath: string): Promise<void> => {
      const files = await this.listDocsByPath(notebookId, dirPath);
      for (const file of files) {
        const title = file.name || file.id;
        const hPath = `${parentHPath}/${title}`;
        result.push({
          id: file.id,
          box: notebookId,
          notebookName,
          name: title,
          path: file.path,
          hPath,
          mtime: file.mtime ?? 0,
        });
        if (file.subFileCount > 0) {
          await walk(file.path, hPath);
        }
      }
    };
    await walk('/', '');
    return result;
  }

  /**
   * 查询自某个 updated 时间戳（YYYYMMDDHHmmss）之后在思源中被修改或新建的文档（极轻量，<2ms）。
   */
  async listChangedDocsSince(sinceUpdated: string): Promise<ChangedDocRow[]> {
    const stmt =
      `SELECT id, box, hpath, content, updated FROM blocks ` +
      `WHERE type = 'd' AND updated > '${escapeSql(sinceUpdated)}' ` +
      `ORDER BY updated ASC LIMIT 64`;
    return (await this.request<ChangedDocRow[]>('/api/query/sql', { stmt })) ?? [];
  }

  async latestDocUpdated(): Promise<string> {
    const stmt = `SELECT max(updated) AS u FROM blocks WHERE type = 'd'`;
    const rows = await this.request<Array<{ u?: string }>>('/api/query/sql', { stmt });
    return rows?.[0]?.u ?? '';
  }

  /**
   * 获取完整文档的思源原生 Protyle 渲染 DOM（长文档自动分页拼接）。
   */
  async getDocDom(id: string): Promise<DocDomResult> {
    interface GetDocResp {
      id: string;
      box: string;
      path: string;
      content: string;
      blockCount: number;
      eof: boolean;
    }

    const first = await this.request<GetDocResp>('/api/filetree/getDoc', {
      id,
      size: 102400,
    });

    let html = first?.content ?? '';
    let eof = first?.eof ?? true;
    let safety = 0;

    while (!eof && safety < 25) {
      safety += 1;
      const lastId = extractLastTopBlockId(html);
      if (!lastId) {
        break;
      }
      const next = await this.request<GetDocResp>('/api/filetree/getDoc', {
        id: lastId,
        mode: 2,
        size: 102400,
      });
      if (!next?.content) {
        break;
      }
      html += next.content;
      eof = next.eof ?? true;
    }

    const [attrs, hPath] = await Promise.all([
      this.getBlockAttrs(id).catch(() => ({} as Record<string, string>)),
      this.hPathByID(id).catch(() => ''),
    ]);

    return {
      id,
      box: first?.box ?? '',
      path: first?.path ?? '',
      title: attrs.title || hPath.split('/').filter(Boolean).pop() || id,
      hPath,
      content: html,
      blockCount: first?.blockCount ?? 0,
      updated: attrs.updated ?? '',
    };
  }

  /**
   * 轻量指纹，用于检测思源客户端或 SiYuan MCP 是否修改了当前文档。
   */
  async getDocFingerprint(id: string): Promise<string> {
    const stmt =
      `SELECT max(updated) AS u, count(*) AS c FROM blocks WHERE root_id = '${escapeSql(id)}'`;
    const [attrs, rows] = await Promise.all([
      this.getBlockAttrs(id).catch(() => ({} as Record<string, string>)),
      this.request<Array<{ u?: string; c?: number }>>('/api/query/sql', { stmt }).catch(() => []),
    ]);
    const row = rows?.[0];
    return `${attrs.title ?? ''}|${attrs.updated ?? ''}|${row?.u ?? ''}|${row?.c ?? 0}`;
  }

  async getBlockAttrs(id: string): Promise<Record<string, string>> {
    return (await this.request<Record<string, string>>('/api/attr/getBlockAttrs', { id })) ?? {};
  }

  async docRow(id: string): Promise<DocRow | undefined> {
    const stmt =
      `SELECT id, content, path, hpath FROM blocks ` +
      `WHERE type = 'd' AND id = '${escapeSql(id)}' LIMIT 1`;
    const rows = await this.request<DocRow[]>('/api/query/sql', { stmt });
    return rows?.[0];
  }

  async blockRootId(blockId: string): Promise<string | undefined> {
    const stmt = `SELECT root_id FROM blocks WHERE id = '${escapeSql(blockId)}' LIMIT 1`;
    const rows = await this.request<Array<{ root_id?: string }>>('/api/query/sql', { stmt });
    return rows?.[0]?.root_id;
  }

  async hPathByID(id: string): Promise<string> {
    return (await this.request<string>('/api/filetree/getHPathByID', { id })) ?? '';
  }

  async exportMarkdown(id: string): Promise<{ hPath: string; content: string }> {
    const data = await this.request<{ hPath?: string; content?: string }>(
      '/api/export/exportMdContent',
      { id, refMode: 3, embedMode: 0 },
    );
    return {
      hPath: data?.hPath ?? '',
      content: data?.content ?? '',
    };
  }

  async kramdown(id: string): Promise<string> {
    const data = await this.request<{ id: string; kramdown: string }>(
      '/api/block/getBlockKramdown',
      { id },
    );
    return data?.kramdown ?? '';
  }

  async getBlockMarkdown(id: string): Promise<string> {
    const raw = await this.kramdown(id);
    return stripTrailingBlockIAL(raw);
  }

  async updateDocMarkdown(id: string, markdown: string): Promise<void> {
    await this.request('/api/block/updateBlock', {
      id,
      dataType: 'markdown',
      data: markdown,
      lockType: false,
    });
  }

  async updateBlock(id: string, markdown: string): Promise<void> {
    await this.request('/api/block/updateBlock', {
      id,
      dataType: 'markdown',
      data: markdown,
    });
  }

  async insertBlockAfter(previousID: string, markdown: string): Promise<void> {
    await this.request('/api/block/insertBlock', {
      previousID,
      dataType: 'markdown',
      data: markdown,
    });
  }

  async appendBlock(parentID: string, markdown: string): Promise<void> {
    await this.request('/api/block/appendBlock', {
      parentID,
      dataType: 'markdown',
      data: markdown,
    });
  }

  async deleteBlock(id: string): Promise<void> {
    await this.request('/api/block/deleteBlock', { id });
  }

  async renameDoc(notebook: string, path: string, title: string): Promise<void> {
    await this.request('/api/filetree/renameDoc', { notebook, path, title });
  }

  async createDoc(notebook: string, path: string, markdown: string): Promise<string> {
    return await this.request<string>('/api/filetree/createDocWithMd', { notebook, path, markdown });
  }

  async pathByID(id: string): Promise<{ notebook: string; path: string }> {
    return await this.request<{ notebook: string; path: string }>('/api/filetree/getPathByID', {
      id,
    });
  }

  /**
   * 使用思源原生文档搜索接口（无 SQL 64 条上限，按标题/路径/别名全量搜索）。
   */
  async searchDocs(keyword: string): Promise<SearchDocItem[]> {
    const raw = await this.request<
      Array<{
        path: string;
        hPath?: string;
        title?: string;
        box: string;
      }>
    >('/api/filetree/searchDocs', { k: keyword });

    return (raw ?? []).map((item) => {
      const id = idFromSyPath(item.path);
      return {
        id,
        title: item.title || id,
        path: item.path,
        hPath: item.hPath || item.path,
        box: item.box,
      };
    });
  }
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractLastTopBlockId(html: string): string | undefined {
  const matches = html.match(/data-node-id="([^"]+)"/g);
  if (!matches || matches.length === 0) {
    return undefined;
  }
  const last = matches[matches.length - 1];
  const m = last.match(/data-node-id="([^"]+)"/);
  return m?.[1];
}

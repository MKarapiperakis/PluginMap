import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { GraphService } from './graphService';
import { emptyGraph, Graph } from './model';

/** Files the report page may load, by URL path. Nothing else on disk is served. */
const ASSETS: Record<string, { file: string[]; type: string }> = {
  '': { file: ['media', 'report', 'index.html'], type: 'text/html; charset=utf-8' },
  'report.js': { file: ['media', 'report', 'report.js'], type: 'text/javascript; charset=utf-8' },
  'report.css': { file: ['media', 'report', 'report.css'], type: 'text/css; charset=utf-8' },
  'explore.js': { file: ['media', 'explore.js'], type: 'text/javascript; charset=utf-8' },
  'explore.css': { file: ['media', 'explore.css'], type: 'text/css; charset=utf-8' },
  'lib/echarts.min.js': { file: ['node_modules', 'echarts', 'dist', 'echarts.min.js'], type: 'text/javascript; charset=utf-8' },
  'lib/3d-force-graph.min.js': { file: ['node_modules', '3d-force-graph', 'dist', '3d-force-graph.min.js'], type: 'text/javascript; charset=utf-8' },
  'lib/mermaid.tiny.js': { file: ['node_modules', '@mermaid-js', 'tiny', 'dist', 'mermaid.tiny.js'], type: 'text/javascript; charset=utf-8' },
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
].join('; ');

interface Session {
  id: string;
  root: string;
  graph: Graph;
  /** Files the page is allowed to open in the editor. */
  files: Set<string>;
  clients: Set<http.ServerResponse>;
}

/**
 * Serves the interactive report on 127.0.0.1. Every URL starts with a random
 * token, so other pages and programs cannot read the graph or open files.
 */
export class ReportServer implements vscode.Disposable {
  private server: http.Server | undefined;
  private starting: Promise<void> | undefined;
  private port = 0;
  private readonly token = crypto.randomBytes(18).toString('hex');
  private readonly sessions = new Map<string, Session>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly extensionPath: string, private readonly service: GraphService) {
    // The service's file watcher fires on any relevant change, so reuse it.
    this.disposables.push(service.onDidChange(() => { for (const s of this.sessions.values()) { this.rebuild(s); } }));
  }

  get running(): boolean { return !!this.server; }

  async open(root: string): Promise<void> {
    await this.start();
    const id = crypto.createHash('sha1').update(fileKey(root)).digest('hex').slice(0, 12);
    let session = this.sessions.get(id);
    if (!session) {
      session = { id, root, graph: emptyGraph(), files: new Set(), clients: new Set() };
      this.sessions.set(id, session);
    }
    this.rebuild(session);
    const local = vscode.Uri.parse(`http://127.0.0.1:${this.port}/${this.token}/${id}/`);
    const external = await vscode.env.asExternalUri(local);
    const opened = await vscode.env.openExternal(external);
    if (!opened) {
      const pick = await vscode.window.showInformationMessage(`PluginMap report: ${external.toString(true)}`, 'Copy link');
      if (pick) { await vscode.env.clipboard.writeText(external.toString(true)); }
    }
  }

  stop(): void {
    for (const s of this.sessions.values()) {
      for (const c of s.clients) { c.end(); }
    }
    this.sessions.clear();
    this.server?.close();
    this.server = undefined;
  }

  dispose(): void {
    this.stop();
    for (const d of this.disposables) { d.dispose(); }
  }

  private start(): Promise<void> {
    if (this.server) { return Promise.resolve(); }
    // Reports opened at the same time share one server.
    this.starting ??= this.listen().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch(err => {
          if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain' }); }
          res.end(err instanceof Error ? err.message : String(err));
        });
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
        resolve();
      });
    });
  }

  private rebuild(session: Session): void {
    try {
      session.graph = this.service.build([session.root]);
    } catch (e) {
      void vscode.window.showErrorMessage(`PluginMap could not scan ${session.root}: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    session.files = new Set();
    for (const n of session.graph.nodes) { if (n.file) { session.files.add(fileKey(n.file)); } }
    for (const e of session.graph.edges) { if (e.file) { session.files.add(fileKey(e.file)); } }
    for (const p of session.graph.problems) { if (p.file) { session.files.add(fileKey(p.file)); } }
    for (const c of session.clients) { c.write('event: graph\ndata: changed\n\n'); }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Block DNS-rebinding: a local report must be reached as 127.0.0.1 or localhost.
    const host = req.headers.host ?? '';
    if (!vscode.env.remoteName && host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
      return send(res, 403, 'Forbidden');
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/');
    // ['', token, sessionId, ...rest]
    if (parts[1] !== this.token) { return send(res, 404, 'Not found'); }
    const session = this.sessions.get(parts[2] ?? '');
    if (!session) { return send(res, 404, 'This report is no longer running. Open it again from VS Code.'); }
    if (parts.length === 3) {
      res.writeHead(302, { Location: `/${this.token}/${session.id}/` });
      res.end();
      return;
    }
    const rest = parts.slice(3).join('/');

    if (rest === 'graph.json' && req.method === 'GET') {
      return sendJson(res, { mode: 'served', root: session.root, uriScheme: vscode.env.uriScheme, graph: session.graph });
    }
    if (rest === 'events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      session.clients.add(res);
      req.on('close', () => session.clients.delete(res));
      return;
    }
    if (rest === 'open' && req.method === 'POST') {
      const body = await readBody(req, 64 * 1024);
      let msg: { file?: unknown; line?: unknown };
      try { msg = JSON.parse(body); } catch { return send(res, 400, 'Bad request'); }
      if (typeof msg.file !== 'string' || !session.files.has(fileKey(msg.file))) { return send(res, 403, 'Not part of this graph'); }
      const line = Math.max(0, typeof msg.line === 'number' ? msg.line : 0);
      // Unlike showTextDocument, vscode.open also handles images and other binary files.
      const options: vscode.TextDocumentShowOptions = { selection: new vscode.Range(line, 0, line, 0), preview: true };
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(msg.file), options);
      res.writeHead(204);
      res.end();
      return;
    }

    const asset = ASSETS[rest];
    if (!asset || req.method !== 'GET') { return send(res, 404, 'Not found'); }
    const file = path.join(this.extensionPath, ...asset.file);
    res.writeHead(200, {
      'Content-Type': asset.type,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(file).on('error', () => res.end()).pipe(res);
  }
}

function fileKey(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function send(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function sendJson(res: http.ServerResponse, value: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

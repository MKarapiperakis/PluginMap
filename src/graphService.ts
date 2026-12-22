import * as vscode from 'vscode';
import { buildGraph, DEFAULT_IGNORE } from './graphBuilder';
import { emptyGraph, Graph } from './model';

/** Owns the current graph and rebuilds it when relevant files change. */
export class GraphService implements vscode.Disposable {
  private graph: Graph = emptyGraph();
  private readonly emitter = new vscode.EventEmitter<Graph>();
  readonly onDidChange = this.emitter.event;
  private timer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const onFs = (uri: vscode.Uri) => {
      const p = uri.fsPath.replace(/\\/g, '/');
      if (/\/(node_modules|\.git)\//.test(p)) { return; }
      const ext = p.slice(p.lastIndexOf('/') + 1).includes('.') ? p.slice(p.lastIndexOf('.')).toLowerCase() : '';
      // Markdown, JSON and anything without an extension (folders, scripts) can change the graph.
      if (ext === '' || ext === '.md' || ext === '.json' || p.includes('/scripts/')) { this.scheduleRefresh(); }
    };
    this.disposables.push(
      watcher,
      watcher.onDidCreate(onFs),
      watcher.onDidChange(onFs),
      watcher.onDidDelete(onFs),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleRefresh()),
      vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('pluginmap')) { this.scheduleRefresh(); } }),
      this.emitter,
    );
  }

  get current(): Graph { return this.graph; }

  /** Builds a graph for the given folders using the user's settings. Throws on failure. */
  build(roots: string[]): Graph {
    const cfg = vscode.workspace.getConfiguration('pluginmap');
    return buildGraph({
      roots,
      includeUserConfig: cfg.get<boolean>('includeUserConfig', false),
      detectMentions: cfg.get<boolean>('detectMentions', true),
      reportOrphans: cfg.get<boolean>('reportOrphans', true),
      maxDepth: cfg.get<number>('maxDepth', 8),
      ignoreFolders: cfg.get<string[]>('ignoreFolders', DEFAULT_IGNORE),
    });
  }

  refresh(): Graph {
    const roots = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
    try {
      this.graph = this.build(roots);
    } catch (e) {
      void vscode.window.showErrorMessage(`PluginMap could not scan the workspace: ${e instanceof Error ? e.message : String(e)}`);
      this.graph = emptyGraph();
    }
    this.emitter.fire(this.graph);
    return this.graph;
  }

  scheduleRefresh(): void {
    if (this.timer) { clearTimeout(this.timer); }
    this.timer = setTimeout(() => { this.timer = undefined; this.refresh(); }, 400);
  }

  dispose(): void {
    if (this.timer) { clearTimeout(this.timer); }
    for (const d of this.disposables) { d.dispose(); }
  }
}

import * as os from 'os';
import * as path from 'path';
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
  private userWatcher: vscode.FileSystemWatcher | undefined;

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    // The scanner reads the content of Markdown and JSON files, and the names of workflow scripts.
    const onChange = (uri: vscode.Uri) => {
      if (/\.(md|json)$|[\\/]workflows[\\/].*\.js$/i.test(uri.fsPath) && !isInside(uri, ['node_modules', '.git'])) { this.scheduleRefresh(); }
    };
    // Any file or folder can be the target of a link, so one appearing or
    // disappearing matters, except build output and other ignored folders.
    const onCreateOrDelete = (uri: vscode.Uri) => {
      const ignored = vscode.workspace.getConfiguration('pluginmap').get<string[]>('ignoreFolders', DEFAULT_IGNORE);
      if (!isInside(uri, ['node_modules', '.git', ...ignored])) { this.scheduleRefresh(); }
      else { onChange(uri); }
    };
    this.watchUserConfig();
    this.disposables.push(
      watcher,
      watcher.onDidCreate(onCreateOrDelete),
      watcher.onDidChange(onChange),
      watcher.onDidDelete(onCreateOrDelete),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleRefresh()),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('pluginmap')) { return; }
        this.watchUserConfig();
        this.scheduleRefresh();
      }),
      this.emitter,
    );
  }

  /** Watches ~/.claude while it is part of the graph. It is usually outside the workspace. */
  private watchUserConfig(): void {
    this.userWatcher?.dispose();
    this.userWatcher = undefined;
    if (!vscode.workspace.getConfiguration('pluginmap').get<boolean>('includeUserConfig', false)) { return; }
    // Only the parts that are scanned: Claude Code writes logs and history to the other folders all the time.
    const pattern = '{CLAUDE.md,settings.json,settings.local.json,skills/**,agents/**,commands/**,rules/**,hooks/**}';
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.join(os.homedir(), '.claude')), pattern));
    // Disposing the watcher also ends these subscriptions.
    watcher.onDidCreate(() => this.scheduleRefresh());
    watcher.onDidChange(() => this.scheduleRefresh());
    watcher.onDidDelete(() => this.scheduleRefresh());
    this.userWatcher = watcher;
  }

  get current(): Graph { return this.graph; }

  /** Builds a graph for the given folders using the user's settings. Throws on failure. */
  build(roots: string[]): Graph {
    const cfg = vscode.workspace.getConfiguration('pluginmap');
    return buildGraph({
      roots,
      includeUserConfig: cfg.get<boolean>('includeUserConfig', false),
      detectMentions: cfg.get<boolean>('detectMentions', true),
      reportOrphans: cfg.get<boolean>('reportOrphans', false),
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
    this.userWatcher?.dispose();
    for (const d of this.disposables) { d.dispose(); }
  }
}

/** Whether a file is somewhere below one of the named folders, looking only at its path within the workspace. */
function isInside(uri: vscode.Uri, folders: string[]): boolean {
  const parents = vscode.workspace.asRelativePath(uri, false).split(/[\\/]/).slice(0, -1);
  return parents.some(p => folders.includes(p));
}

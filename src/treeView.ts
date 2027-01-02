import * as vscode from 'vscode';
import { Graph, GraphEdge, GraphNode, KIND_ORDER, NodeKind } from './model';

type Item =
  | { type: 'scope'; node: GraphNode }
  | { type: 'group'; scopeId: string; kind: NodeKind }
  | { type: 'node'; node: GraphNode }
  | { type: 'edges'; node: GraphNode; dir: 'out' | 'in' }
  | { type: 'edge'; edge: GraphEdge; other: GraphNode; dir: 'out' | 'in' };

const ICONS: Record<NodeKind, string> = {
  plugin: 'extensions', project: 'folder-library', skill: 'lightbulb', agent: 'hubot', command: 'terminal',
  hook: 'zap', mcp: 'plug', rule: 'law', lsp: 'symbol-misc', monitor: 'pulse',
  workflow: 'run-all', style: 'paintcan', file: 'file', tool: 'tools', external: 'link-external',
};
const PLURAL: Record<NodeKind, string> = {
  plugin: 'Plugins', project: 'Projects', skill: 'Skills', agent: 'Agents', command: 'Commands',
  hook: 'Hooks', mcp: 'MCP servers', rule: 'Rules & memory', lsp: 'LSP servers', monitor: 'Monitors',
  workflow: 'Workflows', style: 'Output styles', file: 'Files', tool: 'Tools', external: 'External',
};

/** Sidebar tree: plugin > kind > component > uses / used by. */
export class ComponentsTree implements vscode.TreeDataProvider<Item> {
  private readonly emitter = new vscode.EventEmitter<Item | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private graph: Graph | undefined;
  private byId = new Map<string, GraphNode>();
  private out = new Map<string, GraphEdge[]>();
  private in = new Map<string, GraphEdge[]>();

  setGraph(graph: Graph): void {
    this.graph = graph;
    this.byId = new Map(graph.nodes.map(n => [n.id, n]));
    this.out.clear();
    this.in.clear();
    for (const e of graph.edges) {
      if (e.kind === 'contains') { continue; }
      push(this.out, e.source, e);
      push(this.in, e.target, e);
    }
    this.emitter.fire(undefined);
  }

  getChildren(item?: Item): Item[] {
    const g = this.graph;
    if (!g) { return []; }
    if (!item) {
      return g.nodes
        .filter(n => n.kind === 'plugin' || n.kind === 'project')
        .filter(s => g.nodes.some(n => n.scopeId === s.scopeId && n !== s) || this.edgesOf(s).length)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(node => ({ type: 'scope', node }));
    }
    switch (item.type) {
      case 'scope': {
        const kinds = new Set(g.nodes.filter(n => n.scopeId === item.node.scopeId && this.isMember(n)).map(n => n.kind));
        return [
          ...KIND_ORDER.filter(k => kinds.has(k)).map((kind): Item => ({ type: 'group', scopeId: item.node.scopeId!, kind })),
          ...this.edgesOf(item.node), // plugins it depends on
        ];
      }
      case 'group':
        return g.nodes
          .filter(n => n.scopeId === item.scopeId && n.kind === item.kind && this.isMember(n))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(node => ({ type: 'node', node }));
      case 'node':
        return this.edgesOf(item.node);
      case 'edges': {
        const list = (item.dir === 'out' ? this.out : this.in).get(item.node.id) ?? [];
        return list
          .map(edge => ({ edge, other: this.byId.get(item.dir === 'out' ? edge.target : edge.source) }))
          .filter((x): x is { edge: GraphEdge; other: GraphNode } => !!x.other)
          .sort((a, b) => a.other.name.localeCompare(b.other.name))
          .map(x => ({ type: 'edge', edge: x.edge, other: x.other, dir: item.dir }));
      }
      default:
        return [];
    }
  }

  getTreeItem(item: Item): vscode.TreeItem {
    switch (item.type) {
      case 'scope': {
        const t = new vscode.TreeItem(item.node.name, vscode.TreeItemCollapsibleState.Expanded);
        t.iconPath = new vscode.ThemeIcon(ICONS[item.node.kind]);
        t.description = item.node.meta.version ? `v${item.node.meta.version}` : (item.node.kind === 'project' ? 'project' : undefined);
        t.tooltip = item.node.description;
        if (item.node.file) { t.command = openCommand(item.node.file, 0); }
        t.contextValue = 'pluginmapNode';
        t.id = `scope|${item.node.id}`;
        return t;
      }
      case 'group': {
        const count = this.graph!.nodes.filter(n => n.scopeId === item.scopeId && n.kind === item.kind && this.isMember(n)).length;
        const t = new vscode.TreeItem(PLURAL[item.kind], vscode.TreeItemCollapsibleState.Expanded);
        t.iconPath = new vscode.ThemeIcon(ICONS[item.kind]);
        t.description = String(count);
        t.id = `group|${item.scopeId}|${item.kind}`;
        return t;
      }
      case 'node': {
        const hasEdges = !!(this.out.get(item.node.id)?.length || this.in.get(item.node.id)?.length);
        const t = new vscode.TreeItem(item.node.name, hasEdges ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        t.iconPath = new vscode.ThemeIcon(ICONS[item.node.kind]);
        const problems = Number(item.node.meta.problems ?? 0);
        t.description = problems ? `${problems} problem${problems > 1 ? 's' : ''}` : undefined;
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**${item.node.name}** · ${item.node.kind}\n\n`);
        if (item.node.description) { md.appendText(item.node.description); }
        t.tooltip = md;
        if (item.node.file) { t.command = openCommand(item.node.file, item.node.line ?? 0); }
        t.contextValue = 'pluginmapNode';
        t.id = `node|${item.node.id}`;
        return t;
      }
      case 'edges': {
        const n = (item.dir === 'out' ? this.out : this.in).get(item.node.id)?.length ?? 0;
        const t = new vscode.TreeItem(item.dir === 'out' ? 'Uses' : 'Used by', vscode.TreeItemCollapsibleState.Collapsed);
        t.iconPath = new vscode.ThemeIcon(item.dir === 'out' ? 'arrow-right' : 'arrow-left');
        t.description = String(n);
        t.id = `edges|${item.node.id}|${item.dir}`;
        return t;
      }
      case 'edge': {
        const t = new vscode.TreeItem(item.other.name, vscode.TreeItemCollapsibleState.None);
        t.iconPath = new vscode.ThemeIcon(ICONS[item.other.kind]);
        t.description = `${item.edge.kind} · ${item.edge.confidence}`;
        t.tooltip = item.edge.evidence ? `${item.edge.kind} (${item.edge.confidence})\n\n${item.edge.evidence}` : undefined;
        // Open the place where the connection is written.
        const file = item.edge.file ?? item.other.file;
        if (file) { t.command = openCommand(file, item.edge.file ? item.edge.line ?? 0 : item.other.line ?? 0); }
        t.id = `edge|${item.edge.id}|${item.dir}`;
        return t;
      }
    }
  }

  /** The "Uses" and "Used by" lists that are not empty. */
  private edgesOf(node: GraphNode): Item[] {
    const result: Item[] = [];
    if (this.out.get(node.id)?.length) { result.push({ type: 'edges', node, dir: 'out' }); }
    if (this.in.get(node.id)?.length) { result.push({ type: 'edges', node, dir: 'in' }); }
    return result;
  }

  /** Nodes listed under a plugin: everything it contains, not shared tools or files. */
  private isMember(n: GraphNode): boolean {
    return n.kind !== 'plugin' && n.kind !== 'project' && n.kind !== 'tool' && n.kind !== 'file';
  }

  /** The graph node behind a tree item, for "Show in Graph". */
  static nodeOf(item: Item | undefined): GraphNode | undefined {
    if (!item) { return undefined; }
    if (item.type === 'scope' || item.type === 'node') { return item.node; }
    if (item.type === 'edge') { return item.other; }
    return undefined;
  }
}

export function openCommand(file: string, line: number): vscode.Command {
  return {
    command: 'vscode.open',
    title: 'Open',
    arguments: [vscode.Uri.file(file), { selection: new vscode.Range(line, 0, line, 0) } as vscode.TextDocumentShowOptions],
  };
}

function push<K, V>(map: Map<K, V[]>, k: K, v: V): void {
  const list = map.get(k);
  if (list) { list.push(v); } else { map.set(k, [v]); }
}

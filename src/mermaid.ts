import { Graph, GraphNode, NodeKind } from './model';

export interface MermaidOptions {
  includeTools?: boolean;
  includeFiles?: boolean;
  includeMentions?: boolean;
}

const COLORS: Record<NodeKind, string> = {
  plugin: '#8b5cf6', project: '#8b5cf6', skill: '#22c55e', agent: '#3b82f6', command: '#f59e0b',
  hook: '#ef4444', mcp: '#06b6d4', rule: '#a3a3a3', lsp: '#14b8a6', monitor: '#f97316',
  workflow: '#eab308', style: '#d946ef', file: '#78716c', tool: '#ec4899', external: '#64748b',
};

/** Builds a Mermaid flowchart with one subgraph per plugin or project. */
export function toMermaid(graph: Graph, options: MermaidOptions = {}): string {
  const { includeTools = false, includeFiles = true, includeMentions = true } = options;
  const keep = (n: GraphNode) =>
    n.kind !== 'plugin' && n.kind !== 'project' &&
    (includeTools || n.kind !== 'tool') && (includeFiles || n.kind !== 'file');

  const ids = new Map<string, string>();
  const mid = (id: string) => {
    let v = ids.get(id);
    if (!v) { v = `n${ids.size}`; ids.set(id, v); }
    return v;
  };
  const kept = graph.nodes.filter(keep);
  const keptIds = new Set(kept.map(n => n.id));

  // Plugins are drawn as boxes, which a dependency can point to. An empty box is drawn as a node.
  const dependencies = graph.edges.filter(e => e.kind === 'depends-on');
  const inDependency = new Set(dependencies.flatMap(e => [e.source, e.target]));

  const lines: string[] = ['flowchart LR'];
  const scopes = graph.nodes.filter(n => n.kind === 'plugin' || n.kind === 'project');
  const inScope = new Set<string>();
  for (const s of scopes) {
    const members = kept.filter(n => n.scopeId === s.scopeId && n.kind !== 'file' && n.kind !== 'tool');
    if (members.length === 0) {
      if (inDependency.has(s.id)) { lines.push(`  ${shape(mid(s.id), s)}`); }
      continue;
    }
    lines.push(`  subgraph ${mid(s.id)}["${esc(s.name)}"]`);
    for (const n of members) { lines.push(`    ${shape(mid(n.id), n)}`); inScope.add(n.id); }
    lines.push('  end');
  }
  for (const n of kept) {
    if (!inScope.has(n.id)) { lines.push(`  ${shape(mid(n.id), n)}`); }
  }
  for (const e of graph.edges) {
    if (e.kind === 'contains' || e.kind === 'depends-on' || !keptIds.has(e.source) || !keptIds.has(e.target)) { continue; }
    if (!includeMentions && e.confidence === 'mention') { continue; }
    const arrow = e.confidence === 'declared' ? '-->' : '-.->';
    const label = e.confidence === 'mention' ? `${e.kind}?` : e.kind;
    lines.push(`  ${mid(e.source)} ${arrow}|${label}| ${mid(e.target)}`);
  }

  for (const e of dependencies) { lines.push(`  ${mid(e.source)} -->|${e.kind}| ${mid(e.target)}`); }

  const used = new Set(kept.map(n => n.kind));
  for (const k of used) {
    // The prefix is needed because "style" is a Mermaid keyword.
    lines.push(`  classDef kind-${k} fill:${COLORS[k]}22,stroke:${COLORS[k]},stroke-width:2px${k === 'external' ? ',stroke-dasharray:4 3' : ''}`);
    const members = kept.filter(n => n.kind === k).map(n => mid(n.id));
    if (members.length) { lines.push(`  class ${members.join(',')} kind-${k}`); }
  }
  return lines.join('\n');
}

function shape(id: string, n: GraphNode): string {
  const label = `"${esc(n.name)}"`;
  switch (n.kind) {
    case 'skill': return `${id}([${label}])`;
    case 'agent': return `${id}((${label}))`;
    case 'command': return `${id}[/${label}/]`;
    case 'hook': return `${id}{${label}}`;
    case 'mcp':
    case 'lsp': return `${id}[(${label})]`;
    case 'tool': return `${id}>${label}]`;
    default: return `${id}[${label}]`;
  }
}

function esc(s: string): string {
  return s.replace(/"/g, '#quot;').replace(/[<>]/g, '');
}

/** The kinds of things PluginMap draws. */
export type NodeKind =
  | 'plugin'   // a plugin (folder with .claude-plugin/plugin.json)
  | 'project'  // a .claude folder, ~/.claude, or a loose folder of skills/agents
  | 'skill'
  | 'agent'
  | 'command'
  | 'hook'
  | 'mcp'
  | 'lsp'      // a language server
  | 'monitor'  // a background command whose output reaches Claude
  | 'workflow' // a script that runs several agents
  | 'style'    // an output style
  | 'rule'     // CLAUDE.md and .claude/rules/*.md
  | 'file'     // any other file a component points to (scripts, references, templates)
  | 'tool'     // a built-in tool such as Bash or Read
  | 'external'; // "plugin:name" from a plugin that is not in the workspace

export type EdgeKind =
  | 'contains'   // plugin/project -> component
  | 'uses-skill'
  | 'delegates'  // -> agent
  | 'invokes'    // -> slash command
  | 'uses-mcp'
  | 'uses-tool'
  | 'references' // -> file (link, @import, path)
  | 'runs'       // -> script
  | 'depends-on'; // plugin -> plugin

/**
 * How sure we are about a connection.
 * declared: written in frontmatter or JSON config.
 * link: an explicit path, link, @import, /command or subagent_type.
 * mention: the name appears in plain text.
 */
export type Confidence = 'declared' | 'link' | 'mention';

export type Severity = 'error' | 'warning' | 'info';

export type MetaValue = string | string[] | number | boolean | undefined;

export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  scopeId?: string;
  file?: string;
  /** 0-based line. */
  line?: number;
  description?: string;
  meta: Record<string, MetaValue>;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  confidence: Confidence;
  /** The text that produced the connection. */
  evidence?: string;
  file?: string;
  /** 0-based line. */
  line?: number;
}

export interface Problem {
  severity: Severity;
  code: string;
  message: string;
  file?: string;
  /** 0-based line. */
  line?: number;
  nodeId?: string;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  problems: Problem[];
  generatedAt: string;
}

export const CONFIDENCE_RANK: Record<Confidence, number> = { declared: 3, link: 2, mention: 1 };

export const KIND_ORDER: NodeKind[] = ['plugin', 'project', 'command', 'agent', 'skill', 'workflow', 'hook', 'monitor', 'mcp', 'lsp', 'rule', 'style', 'file', 'tool', 'external'];

export function emptyGraph(): Graph {
  return { nodes: [], edges: [], problems: [], generatedAt: new Date().toISOString() };
}

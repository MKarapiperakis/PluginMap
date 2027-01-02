import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { frontmatterKeyLine, lineLocator, parseMarkdown, ParsedMarkdown, splitList, stringField } from './frontmatter';
import {
  CONFIDENCE_RANK, Confidence, EdgeKind, Graph, GraphEdge, GraphNode, NodeKind, Problem, Severity,
} from './model';

export interface BuildOptions {
  /** Folders to scan, usually the workspace folders. */
  roots: string[];
  includeUserConfig?: boolean;
  homeDir?: string;
  maxDepth?: number;
  ignoreFolders?: string[];
  detectMentions?: boolean;
  reportOrphans?: boolean;
}

export const DEFAULT_IGNORE = ['node_modules', '.git', 'out', 'dist', '.vscode-test', '__pycache__', '.venv', 'venv'];

/** Agents that ship with Claude Code; referring to them is not an error. */
const BUILT_IN_AGENTS = new Set(['explore', 'plan', 'general-purpose', 'statusline-setup', 'claude-code-guide']);
/** "plugin:name". The last character is not punctuation, which would end the sentence instead. */
const PREFIXED = /^([a-z][\w-]*):((?:[\w-]+:)*[\w-]*\w)$/i;
/** Words that come before a colon in ordinary text and are not plugin names. */
const NOT_A_PLUGIN = new Set([
  'skill', 'skills', 'agent', 'agents', 'subagent', 'subagents', 'command', 'commands', 'plugin', 'tool', 'tools',
  'name', 'type', 'model', 'description', 'note', 'todo', 'example', 'http', 'https', 'file', 'node', 'npm', 'localhost',
]);
type ExternalType = 'skill' | 'agent' | 'command';
const EXTERNAL_EDGE: Record<ExternalType, EdgeKind> = { skill: 'uses-skill', agent: 'delegates', command: 'invokes' };
const SCRIPT_EXT = new Set(['.sh', '.bash', '.zsh', '.py', '.js', '.mjs', '.cjs', '.ts', '.ps1', '.rb', '.go']);

type ScopeKind = 'plugin' | 'project' | 'user' | 'folder';

interface Scope {
  id: string;
  name: string;
  kind: ScopeKind;
  /** The plugin folder or the .claude folder. */
  dir: string;
  nodeId: string;
}

interface MdComponent {
  node: GraphNode;
  parsed: ParsedMarkdown;
  scope: Scope;
  /** For a command written inside plugin.json: where its text starts, and the folder its paths start from. */
  inline?: { line: number; baseDir: string };
}

interface MentionPattern {
  kind: 'skill' | 'agent';
  lowerName: string;
  re: RegExp;
  needsContext: boolean;
}

interface PendingText {
  node: GraphNode;
  text: string;
  scope: Scope;
  /** Folder that relative paths in the text are resolved against. */
  baseDir: string;
  line?: number;
  /** All of the text is on one line of the file, as in a JSON string. */
  oneLine?: boolean;
}

export function buildGraph(options: BuildOptions): Graph {
  return new GraphBuilder(options).build();
}

class GraphBuilder {
  private readonly nodes = new Map<string, GraphNode>();
  private readonly edges = new Map<string, GraphEdge>();
  private readonly problems: Problem[] = [];
  private readonly reported = new Set<string>();
  private readonly md: MdComponent[] = [];
  private readonly commandTexts: PendingText[] = [];
  private readonly scopes: Scope[] = [];
  private readonly scopeById = new Map<string, Scope>();
  /** File path key -> node id, for every component that is a file. */
  private readonly fileToNode = new Map<string, string>();
  private readonly claimed = new Set<string>();
  /** "folder:name" of plugin agents in subfolders, by node id. Claude Code calls them "plugin:folder:name". */
  private readonly scopedNames = new Map<string, string>();
  /** Files in a default folder that the manifest replaces. The walk must not add them as loose files. */
  private readonly replaced = new Set<string>();
  /** Real paths of components reached through a symbolic link, so the walk does not add them again. */
  private readonly linked = new Set<string>();
  /** Hook and MCP files already read, per scope. A manifest may name the default file again. */
  private readonly configsRead = new Set<string>();
  /** Hook matchers, resolved once all MCP servers are known. */
  private readonly matchers: { node: GraphNode; matcher: string; scope: Scope }[] = [];
  private readonly dependencies: { scope: Scope; name: string; marketplace?: string; raw: string; line: number }[] = [];
  /** Monitors that start with a skill, resolved once all skills are known. */
  private readonly skillMonitors: { node: GraphNode; skill: string; scope: Scope }[] = [];
  private readonly folderScopes = new Map<string, Scope>();
  private readonly ignore: Set<string>;
  private readonly home: string;
  private readonly maxDepth: number;

  constructor(private readonly options: BuildOptions) {
    this.ignore = new Set(options.ignoreFolders ?? DEFAULT_IGNORE);
    this.home = options.homeDir ?? os.homedir();
    this.maxDepth = options.maxDepth ?? 8;
  }

  build(): Graph {
    for (const root of this.options.roots) {
      if (!isDir(root)) { continue; }
      if (path.basename(root) === '.claude') {
        this.addProjectScope(root, path.dirname(root), 'project');
      }
      this.walk(root, 0, root, undefined);
    }
    if (this.options.includeUserConfig) {
      const userDir = path.join(this.home, '.claude');
      if (isDir(userDir) && !this.claimed.has(key(userDir))) {
        this.addProjectScope(userDir, userDir, 'user');
      }
    }

    this.resolveDeclared();
    for (const c of this.md) {
      this.scanText({
        node: c.node, text: c.parsed.body, scope: c.scope, oneLine: !!c.inline,
        baseDir: c.inline?.baseDir ?? path.dirname(c.node.file!), line: c.inline?.line ?? c.parsed.bodyStartLine,
      }, true);
    }
    for (const t of this.commandTexts) { this.scanText(t, false); }
    if (this.options.reportOrphans ?? false) { this.findOrphans(); }

    const counts = new Map<string, number>();
    for (const p of this.problems) {
      // A note about another plugin is not something to fix, so it does not mark the component.
      if (p.nodeId && p.code !== 'external-reference') { counts.set(p.nodeId, (counts.get(p.nodeId) ?? 0) + 1); }
    }
    for (const n of this.nodes.values()) {
      const c = counts.get(n.id);
      if (c) { n.meta.problems = c; }
    }

    return {
      nodes: [...this.nodes.values()],
      edges: [...this.edges.values()],
      problems: this.problems,
      generatedAt: new Date().toISOString(),
    };
  }

  // ---------------------------------------------------------------- discovery

  private walk(dir: string, depth: number, root: string, ctx: Scope | undefined): void {
    if (depth > this.maxDepth) { return; }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

    const manifest = path.join(dir, '.claude-plugin', 'plugin.json');
    const isPlugin = isFile(manifest) && !this.claimed.has(key(dir));
    if (isPlugin) {
      ctx = this.addPluginScope(dir, manifest);
    }
    const dotClaude = path.join(dir, '.claude');
    if (isDir(dotClaude) && !this.claimed.has(key(dotClaude))) {
      const isHome = key(dir) === key(this.home);
      const s = this.addProjectScope(dotClaude, dir, isHome ? 'user' : 'project');
      // Loose files below belong to the nearest project. A plugin in this same folder comes first.
      if (!isPlugin) { ctx = s; }
    }

    // Loose files that no plugin or .claude folder claimed.
    const lower = new Map(entries.filter(e => e.isFile()).map(e => [e.name.toLowerCase(), e.name]));
    const skillFile = lower.get('skill.md');
    if (skillFile && !this.isClaimed(path.join(dir, skillFile))) {
      this.addSkill(ctx ?? this.folderScope(root), dir);
    }
    for (const memory of ['claude.md', 'claude.local.md']) {
      const actual = lower.get(memory);
      if (!actual) { continue; }
      const f = path.join(dir, actual);
      if (!this.claimed.has(key(f))) {
        this.addMarkdown(ctx ?? this.folderScope(root), 'rule', f, path.relative(root, f).replace(/\\/g, '/') || actual);
      }
    }
    const base = path.basename(dir);
    if (base === 'agents' || base === 'commands') {
      for (const e of entries) {
        if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) { continue; }
        const f = path.join(dir, e.name);
        if (this.isClaimed(f)) { continue; }
        const kind: NodeKind = base === 'agents' ? 'agent' : 'command';
        // Not in a place Claude Code loads from, so only count files that look the part.
        if (kind === 'agent' && !looksLikeAgent(f)) { continue; }
        if (kind === 'command' && !hasFrontmatter(f)) { continue; }
        this.addMarkdown(ctx ?? this.folderScope(root), kind, f);
      }
    }

    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.claude' || this.ignore.has(e.name)) { continue; }
      this.walk(path.join(dir, e.name), depth + 1, root, ctx);
    }
  }

  private newScope(kind: ScopeKind, name: string, dir: string, file: string | undefined, description?: string, meta: GraphNode['meta'] = {}): Scope {
    let id = name;
    for (let i = 2; this.scopeById.has(id); i++) { id = `${name}#${i}`; }
    const nodeKind: NodeKind = kind === 'plugin' ? 'plugin' : 'project';
    const node = this.addNode({
      id: `${nodeKind}:${id}`, kind: nodeKind, name, scopeId: id, file, line: 0, description,
      meta: { ...meta, scopeKind: kind, dir },
    });
    const scope: Scope = { id, name, kind, dir, nodeId: node.id };
    this.scopes.push(scope);
    this.scopeById.set(id, scope);
    this.claimed.add(key(dir));
    return scope;
  }

  private folderScope(root: string): Scope {
    const k = key(root);
    let s = this.folderScopes.get(k);
    if (!s) {
      s = this.newScope('folder', path.basename(root) || root, root, undefined, 'Files found outside a plugin or .claude folder');
      this.folderScopes.set(k, s);
    }
    return s;
  }

  private addPluginScope(dir: string, manifestFile: string): Scope {
    const text = readText(manifestFile) ?? '';
    let manifest: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(stripBom(text));
      if (parsed && typeof parsed === 'object') { manifest = parsed as Record<string, unknown>; }
    } catch (e) {
      this.problem('error', 'invalid-json', `plugin.json is not valid JSON: ${errMsg(e)}`, manifestFile, 0);
    }
    const name = typeof manifest.name === 'string' && manifest.name ? manifest.name : path.basename(dir);
    const author = manifest.author && typeof manifest.author === 'object' ? (manifest.author as Record<string, unknown>).name : manifest.author;
    const scope = this.newScope('plugin', name, dir, manifestFile, stringField(manifest, 'description'), {
      version: stringField(manifest, 'version'),
      author: typeof author === 'string' ? author : undefined,
    });
    this.claimed.add(key(manifestFile));
    if (!manifest.name) {
      this.problem('warning', 'missing-name', 'plugin.json has no "name"', manifestFile, 0, scope.nodeId);
    }

    const extra = (k: string) => splitPaths(manifest[k]).map(p => path.resolve(dir, p));
    const reportMissing = (k: string, value: unknown) => {
      for (const p of splitPaths(value)) {
        if (/^https?:/i.test(p) || exists(path.resolve(dir, p))) { continue; }
        this.problem('warning', 'broken-path', `"${p}" in "${k}" does not exist`, manifestFile, lineOf(text, JSON.stringify(p), k), scope.nodeId);
      }
    };
    for (const k of ['skills', 'agents', 'commands', 'outputStyles', 'workflows', 'hooks', 'mcpServers', 'lspServers']) { reportMissing(k, manifest[k]); }
    // These keys replace the default folder. "skills" adds to it, and hooks and servers are merged.
    const replacing = (k: string, folder: string) => (manifest[k] === undefined ? [path.join(dir, folder)] : extra(k));
    for (const d of [path.join(dir, 'skills'), ...extra('skills')]) { this.collectSkills(scope, d); }
    for (const d of replacing('agents', 'agents')) { this.collectMarkdown(scope, 'agent', d); }
    const inlineCommands = asObject(manifest.commands);
    if (inlineCommands) { this.collectInlineCommands(scope, inlineCommands, manifestFile, text, dir); }
    for (const d of replacing('commands', 'commands')) { this.collectMarkdown(scope, 'command', d); }
    for (const d of replacing('outputStyles', 'output-styles')) { this.collectMarkdown(scope, 'style', d); }
    for (const d of replacing('workflows', 'workflows')) { this.collectWorkflows(scope, d); }
    for (const [k, folder, ext] of [['agents', 'agents', '.md'], ['commands', 'commands', '.md'], ['outputStyles', 'output-styles', '.md'], ['workflows', 'workflows', '.js']]) {
      if (manifest[k] !== undefined) { this.noteReplaced(scope, k, folder, listFiles(path.join(dir, folder), ext), manifestFile, text); }
    }

    // Not loaded by Claude Code itself, but plugins keep rules here for their skills to read.
    for (const f of listMarkdown(path.join(dir, 'rules'))) {
      this.addMarkdown(scope, 'rule', f, path.relative(dir, f).replace(/\\/g, '/'));
    }

    this.collectHooksFile(scope, path.join(dir, 'hooks', 'hooks.json'), dir);
    for (const h of pathsAndObjects(manifest.hooks)) {
      if (typeof h === 'string') { this.collectHooksFile(scope, path.resolve(dir, h), dir); }
      else { this.collectHooks(scope, asObject(h.hooks) ?? h, manifestFile, text, dir); }
    }

    this.collectMcpFile(scope, path.join(dir, '.mcp.json'), dir);
    for (const s of pathsAndObjects(manifest.mcpServers)) {
      if (typeof s === 'string' && /^https?:|\.(mcpb|dxt)$/i.test(s)) { this.addBundle(scope, s, manifestFile, text); }
      else if (typeof s === 'string') { this.collectMcpFile(scope, path.resolve(dir, s), dir); }
      else { this.collectMcp(scope, s, manifestFile, text, dir, 'mcpServers'); }
    }

    this.collectLspFile(scope, path.join(dir, '.lsp.json'), dir);
    for (const s of pathsAndObjects(manifest.lspServers)) {
      if (typeof s === 'string') { this.collectLspFile(scope, path.resolve(dir, s), dir); }
      else { this.collectLsp(scope, s, manifestFile, text, dir, 'lspServers'); }
    }

    // Older plugins have "monitors" at the top level.
    const monitors = asObject(manifest.experimental)?.monitors ?? manifest.monitors;
    if (typeof monitors === 'string') { reportMissing('monitors', monitors); }
    const defaultMonitors = path.join(dir, 'monitors', 'monitors.json');
    if (monitors === undefined) { this.collectMonitorsFile(scope, defaultMonitors, dir); }
    else if (typeof monitors === 'string') { this.collectMonitorsFile(scope, path.resolve(dir, monitors), dir); }
    else if (Array.isArray(monitors)) { this.collectMonitors(scope, monitors, manifestFile, text, dir, 'monitors'); }
    if (monitors !== undefined && isFile(defaultMonitors)) { this.noteReplaced(scope, 'monitors', 'monitors', [defaultMonitors], manifestFile, text); }

    for (const d of Array.isArray(manifest.dependencies) ? manifest.dependencies as unknown[] : []) {
      const raw = typeof d === 'string' ? d : asObject(d)?.name;
      if (typeof raw !== 'string' || !raw) { continue; }
      const [depName, market] = raw.split('@');
      if (!depName) { continue; }
      const marketplace = market ?? asObject(d)?.marketplace;
      this.dependencies.push({
        scope, name: depName, marketplace: typeof marketplace === 'string' ? marketplace : undefined, raw,
        line: lineOf(text, JSON.stringify(raw), 'dependencies'),
      });
    }

    for (const memory of ['CLAUDE.md', 'CLAUDE.local.md']) {
      const f = path.join(dir, memory);
      const node = isFile(f) ? this.addMarkdown(scope, 'rule', f, memory) : undefined;
      // With a .claude folder next to it, the file may be for working on the repository itself.
      if (node && memory === 'CLAUDE.md' && !isDir(path.join(dir, '.claude'))) {
        this.problem('warning', 'plugin-claude-md', 'Claude Code does not load CLAUDE.md from a plugin. Put these instructions in a skill.', f, 0, node.id);
      }
    }
    return scope;
  }

  /** A .claude folder (project or ~/.claude). baseDir holds CLAUDE.md and .mcp.json for projects. */
  private addProjectScope(claudeDir: string, baseDir: string, kind: 'project' | 'user'): Scope {
    const name = kind === 'user' ? '~/.claude' : `${path.basename(baseDir)}/.claude`;
    const scope = this.newScope(kind, name, claudeDir, undefined, kind === 'user' ? 'Your personal Claude Code configuration' : 'Project configuration');

    this.collectSkills(scope, path.join(claudeDir, 'skills'));
    this.collectMarkdown(scope, 'agent', path.join(claudeDir, 'agents'));
    this.collectMarkdown(scope, 'command', path.join(claudeDir, 'commands'));
    for (const f of listMarkdown(path.join(claudeDir, 'rules'))) {
      this.addMarkdown(scope, 'rule', f, path.relative(claudeDir, f).replace(/\\/g, '/'));
    }
    const memories = kind === 'user'
      ? [path.join(claudeDir, 'CLAUDE.md')]
      : [path.join(baseDir, 'CLAUDE.md'), path.join(baseDir, 'CLAUDE.local.md'), path.join(claudeDir, 'CLAUDE.md')];
    for (const f of memories) {
      if (isFile(f)) { this.addMarkdown(scope, 'rule', f, path.relative(baseDir, f).replace(/\\/g, '/')); }
    }
    for (const s of ['settings.json', 'settings.local.json']) {
      const f = path.join(claudeDir, s);
      const text = readText(f);
      if (text === undefined) { continue; }
      const json = parseJson(text);
      if (!json) { this.problem('error', 'invalid-json', 'Settings file is not valid JSON', f, 0, scope.nodeId); }
      if (json && typeof json.hooks === 'object' && json.hooks) {
        this.collectHooks(scope, json.hooks as Record<string, unknown>, f, text, baseDir);
      }
    }
    if (kind === 'project') { this.collectMcpFile(scope, path.join(baseDir, '.mcp.json'), baseDir); }
    return scope;
  }

  private collectSkills(scope: Scope, dir: string): void {
    if (path.basename(dir).toLowerCase() === 'skill.md') { dir = path.dirname(dir); }
    if (!isDir(dir)) { return; }
    if (findSkillFile(dir)) { this.addSkill(scope, dir); return; }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const sub = path.join(dir, e.name);
      if (isDirEntry(e, sub) && findSkillFile(sub)) { this.addSkill(scope, sub); }
    }
  }

  private addSkill(scope: Scope, skillDir: string): void {
    const file = findSkillFile(skillDir);
    if (!file) { return; }
    const node = this.addMarkdown(scope, 'skill', file, path.basename(skillDir));
    if (!node) { return; }
    const declared = node.meta.declaredName;
    // A skill at the plugin's root has no folder of its own to match.
    const atRoot = scope.kind === 'plugin' && key(skillDir) === key(scope.dir);
    if (typeof declared === 'string' && declared !== path.basename(skillDir) && !atRoot) {
      const { parsed } = this.md[this.md.length - 1]; // just added by addMarkdown
      this.problem('warning', 'name-mismatch', `Skill name "${declared}" does not match its folder "${path.basename(skillDir)}"`, file, frontmatterKeyLine(parsed, 'name'), node.id);
    }
  }

  /** target is a folder, or a single .md file named in a manifest. */
  private collectMarkdown(scope: Scope, kind: 'agent' | 'command' | 'style', target: string): void {
    const files = target.toLowerCase().endsWith('.md') && isFile(target) ? [target] : listMarkdown(target);
    for (const f of files) {
      // Claude Code names commands/front/test.md "front:test".
      const name = kind === 'command' && f !== target
        ? path.relative(target, f).replace(/\.md$/i, '').replace(/[\\/]/g, ':')
        : undefined;
      const folders = kind === 'agent' && scope.kind === 'plugin' && f !== target ? path.relative(target, path.dirname(f)).split(path.sep).filter(Boolean) : [];
      this.addMarkdown(scope, kind, f, name, {}, folders);
    }
  }

  /** "commands" in plugin.json as an object: each name has a "source" file or its text in "content". */
  private collectInlineCommands(scope: Scope, commands: Record<string, unknown>, file: string, text: string, baseDir: string): void {
    for (const [name, value] of Object.entries(commands)) {
      const c = asObject(value);
      if (!c) { continue; }
      const line = lineOf(text, JSON.stringify(name), 'commands');
      const fields: Record<string, unknown> = {};
      for (const [from, to] of [['description', 'description'], ['argumentHint', 'argument-hint'], ['model', 'model'], ['allowedTools', 'allowed-tools']]) {
        if (c[from] !== undefined) { fields[to] = c[from]; }
      }
      if (typeof c.source === 'string') {
        const source = path.resolve(baseDir, c.source);
        const shared = this.claimed.has(key(source)) ? readText(source) : undefined;
        if (shared !== undefined) { // another command uses the same file
          const parsed = parseMarkdown(shared);
          this.addComponent(scope, 'command', source, name, { ...parsed, data: { ...parsed.data, ...fields } });
        } else if (isFile(source)) { this.addMarkdown(scope, 'command', source, name, fields); }
        else { this.problem('warning', 'broken-path', `"${c.source}" does not exist`, file, line, scope.nodeId); }
      } else if (typeof c.content === 'string') {
        const parsed = parseMarkdown(c.content);
        this.addComponent(scope, 'command', file, name, { ...parsed, data: { ...parsed.data, ...fields } }, { line, baseDir });
      }
    }
  }

  private collectWorkflows(scope: Scope, target: string): void {
    for (const file of isFile(target) ? [target] : listFiles(target, '.js')) {
      if (this.claimed.has(key(file))) { continue; }
      this.claimed.add(key(file));
      const text = readText(file);
      if (text === undefined) { continue; }
      // The file starts with "export const meta = { name: '…', description: '…' }", with literal values only.
      const start = text.search(/\bexport\s+const\s+meta\s*=/);
      const meta = start < 0 ? '' : text.slice(start).split(/^\}/m)[0];
      const field = (name: string) => new RegExp(`[{,\\s]["']?${name}["']?\\s*:\\s*(["'\`])((?:\\\\.|(?!\\1)[^\\\\])*)\\1`).exec(meta)?.[2].replace(/\\(.)/g, '$1');
      const name = field('name') || path.basename(file, path.extname(file));
      const node = this.addNode({
        id: this.freeId(`workflow:${scope.id}:${name}`), kind: 'workflow', name, scopeId: scope.id, file, line: 0,
        description: field('description'), meta: {},
      });
      this.fileToNode.set(key(file), node.id);
      this.addEdge(scope.nodeId, node.id, 'contains', 'declared');
    }
  }

  /** fields, from the manifest, replace the same ones in the file's frontmatter. */
  private addMarkdown(scope: Scope, kind: NodeKind, file: string, fallbackName?: string, fields: Record<string, unknown> = {}, folders: string[] = []): GraphNode | undefined {
    const k = key(file);
    if (this.claimed.has(k)) { return undefined; }
    this.claimed.add(k);
    const real = key(realPath(file));
    if (real !== k) { this.linked.add(real); }
    const text = readText(file);
    if (text === undefined) { return undefined; }
    const parsed = parseMarkdown(text);
    const node = this.addComponent(scope, kind, file, fallbackName, { ...parsed, data: { ...parsed.data, ...fields } }, undefined, folders);
    this.fileToNode.set(k, node.id);
    return node;
  }

  private addComponent(scope: Scope, kind: NodeKind, file: string, fallbackName: string | undefined, parsed: ParsedMarkdown, inline?: MdComponent['inline'], folders: string[] = []): GraphNode {
    const line = inline?.line ?? 0;
    const fm = parsed.data;
    const declaredName = stringField(fm, 'name');
    const fileName = path.basename(file, path.extname(file));

    let name: string;
    if (kind === 'skill' || kind === 'rule') { name = kind === 'skill' ? (declaredName ?? fallbackName ?? fileName) : (fallbackName ?? fileName); }
    else if (kind === 'agent' || kind === 'style') { name = declaredName ?? fileName; }
    else { name = fallbackName ?? fileName; }

    const id = this.freeId(`${kind}:${scope.id}:${name}`);
    const scoped = [...folders, name].join(':');
    const sameName = id === `${kind}:${scope.id}:${name}` ? [] : [...this.nodes.values()].filter(n => n.kind === kind && n.scopeId === scope.id && n.name === name);
    if (folders.length) { this.scopedNames.set(id, scoped); }
    if (sameName.some(n => (this.scopedNames.get(n.id) ?? n.name) === scoped)) {
      this.problem('warning', 'duplicate-name', `Another ${kind} in "${scope.name}" is already named "${name}"`, file, line);
    }

    const meta: GraphNode['meta'] = { declaredName };
    for (const field of ['model', 'tools', 'allowed-tools', 'skills', 'argument-hint', 'color', 'context', 'agent']) {
      const v = fm[field];
      if (v === undefined || v === null) { continue; }
      meta[field] = Array.isArray(v) ? splitList(v) : String(v);
    }
    const node = this.addNode({ id, kind, name, scopeId: scope.id, file, line, description: stringField(fm, 'description'), meta });
    this.addEdge(scope.nodeId, id, 'contains', 'declared');
    this.md.push({ node, parsed, scope, inline });

    if (parsed.error) {
      this.problem('error', 'invalid-frontmatter', `Frontmatter is not valid YAML: ${parsed.error}`, file, line, id);
      return node; // nothing could be read, so a missing name or description is not a second mistake
    }
    if (kind === 'skill' && !node.description) {
      this.problem('warning', 'missing-description', 'Skill has no "description"; Claude uses it to decide when to load the skill', file, 0, id);
    }
    if (kind === 'agent') {
      if (!declaredName) { this.problem('warning', 'missing-name', 'Agent has no "name" in its frontmatter', file, 0, id); }
      if (!node.description) { this.problem('warning', 'missing-description', 'Agent has no "description"; Claude uses it to decide when to delegate', file, 0, id); }
    }
    if (kind === 'command' && !node.description) {
      this.problem('info', 'missing-description', 'Command has no "description"', file, line, id);
    }
    return node;
  }

  /** Says which files in a default folder are not loaded because the manifest sets the key instead. */
  private noteReplaced(scope: Scope, manifestKey: string, folder: string, files: string[], manifestFile: string, text: string): void {
    const unused = files.filter(f => !this.isClaimed(f));
    if (!unused.length) { return; } // the manifest names the same files
    for (const f of unused) { this.replaced.add(key(f)).add(key(realPath(f))); }
    this.problem('info', 'default-folder-ignored',
      `Claude Code ignores ${unused.length} file${unused.length > 1 ? 's' : ''} in the default "${folder}/" folder, because plugin.json sets "${manifestKey}"`,
      manifestFile, lineOf(text, `"${manifestKey}"`), scope.nodeId);
  }

  private isClaimed(file: string): boolean {
    return this.claimed.has(key(file)) || this.replaced.has(key(file)) || this.linked.has(key(file));
  }

  /** True the first time a scope reads a config file. */
  private firstRead(scope: Scope, file: string): boolean {
    const k = `${scope.id}|${key(file)}`;
    if (this.configsRead.has(k)) { return false; }
    this.configsRead.add(k);
    return true;
  }

  private collectHooksFile(scope: Scope, file: string, baseDir: string): void {
    if (!this.firstRead(scope, file)) { return; }
    const text = readText(file);
    if (text === undefined) { return; }
    this.claimed.add(key(file));
    const json = parseJson(text);
    if (!json) {
      this.problem('error', 'invalid-json', 'Hooks file is not valid JSON', file, 0, scope.nodeId);
      return;
    }
    const hooks = json.hooks && typeof json.hooks === 'object' ? json.hooks as Record<string, unknown> : json;
    this.collectHooks(scope, hooks, file, text, baseDir);
  }

  private collectHooks(scope: Scope, hooks: Record<string, unknown>, file: string, text: string, baseDir: string): void {
    for (const [event, entries] of Object.entries(hooks)) {
      if (!Array.isArray(entries)) { continue; }
      entries.forEach((entry: unknown, i: number) => {
        if (!entry || typeof entry !== 'object') { return; }
        const e = entry as Record<string, unknown>;
        if (!Array.isArray(e.hooks)) { return; }
        const matcher = typeof e.matcher === 'string' ? e.matcher : '';
        const label = matcher && matcher !== '*' ? `${event} · ${matcher}` : event;
        const commands: string[] = [];
        for (const h of e.hooks as unknown[]) {
          if (!h || typeof h !== 'object') { continue; }
          const hh = h as Record<string, unknown>;
          const args = Array.isArray(hh.args) ? hh.args.filter(a => typeof a === 'string') : [];
          if (typeof hh.command === 'string') { commands.push([hh.command, ...args].join(' ')); }
          if (typeof hh.prompt === 'string') { commands.push(hh.prompt); }
        }
        const line = lineOf(text, `"${event}"`);
        const node = this.addNode({
          id: this.freeId(`hook:${scope.id}:${event}:${i}:${key(file)}`), kind: 'hook', name: label, scopeId: scope.id, file, line,
          description: commands.join('\n'), meta: { event, matcher, commands },
        });
        this.addEdge(scope.nodeId, node.id, 'contains', 'declared');

        if (matcher) { this.matchers.push({ node, matcher, scope }); }
        for (const c of commands) { this.commandTexts.push({ node, text: c, scope, baseDir, line }); }
      });
    }
  }

  private collectMcpFile(scope: Scope, file: string, baseDir: string): void {
    if (!this.firstRead(scope, file)) { return; }
    const text = readText(file);
    if (text === undefined) { return; }
    this.claimed.add(key(file));
    const json = parseJson(text);
    if (!json) {
      this.problem('error', 'invalid-json', 'MCP config is not valid JSON', file, 0, scope.nodeId);
      return;
    }
    const servers = json.mcpServers && typeof json.mcpServers === 'object' ? json.mcpServers as Record<string, unknown> : json;
    this.collectMcp(scope, servers, file, text, baseDir);
  }

  /** under is the key in the file that holds the servers, to find their lines. */
  private collectMcp(scope: Scope, servers: Record<string, unknown>, file: string, text: string, baseDir: string, under?: string): void {
    for (const [name, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== 'object') { continue; }
      const c = cfg as Record<string, unknown>;
      const args = Array.isArray(c.args) ? c.args.map(String) : [];
      const command = typeof c.command === 'string' ? c.command : undefined;
      const url = typeof c.url === 'string' ? c.url : undefined;
      const line = lineOf(text, JSON.stringify(name), under);
      this.dropTexts(`mcp:${scope.id}:${name}`);
      const node = this.addNode({
        id: `mcp:${scope.id}:${name}`, kind: 'mcp', name, scopeId: scope.id, file, line,
        description: url ?? [command, ...args].filter(Boolean).join(' '),
        meta: { transport: typeof c.type === 'string' ? c.type : (url ? 'http' : 'stdio'), command, url, args },
      });
      this.addEdge(scope.nodeId, node.id, 'contains', 'declared');
      const cmdText = [command, ...args].filter(Boolean).join(' ');
      if (cmdText) { this.commandTexts.push({ node, text: cmdText, scope, baseDir, line }); }
    }
  }

  /** An MCP server packed in one file, which cannot be read here. */
  private addBundle(scope: Scope, source: string, file: string, text: string): void {
    const name = path.posix.basename(source).replace(/\.(mcpb|dxt)$/i, '');
    const id = `mcp:${scope.id}:${name}`;
    if (this.nodes.has(id)) { return; }
    this.addNode({ id, kind: 'mcp', name, scopeId: scope.id, file, line: lineOf(text, JSON.stringify(source), 'mcpServers'), description: source, meta: { bundle: source } });
    this.addEdge(scope.nodeId, id, 'contains', 'declared');
  }

  /** A server declared later replaces an earlier one with the same name, so forget the earlier command. */
  private dropTexts(nodeId: string): void {
    for (let i = this.commandTexts.length - 1; i >= 0; i--) {
      if (this.commandTexts[i].node.id === nodeId) { this.commandTexts.splice(i, 1); }
    }
  }

  private collectLspFile(scope: Scope, file: string, baseDir: string): void {
    if (!this.firstRead(scope, file)) { return; }
    const text = readText(file);
    if (text === undefined) { return; }
    this.claimed.add(key(file));
    const json = parseJson(text);
    if (!json) {
      this.problem('error', 'invalid-json', 'LSP config is not valid JSON', file, 0, scope.nodeId);
      return;
    }
    this.collectLsp(scope, json, file, text, baseDir);
  }

  private collectLsp(scope: Scope, servers: Record<string, unknown>, file: string, text: string, baseDir: string, under?: string): void {
    for (const [name, cfg] of Object.entries(servers)) {
      const c = asObject(cfg);
      if (!c || typeof c.command !== 'string') { continue; } // the command is required
      const args = Array.isArray(c.args) ? c.args.map(String) : [];
      const line = lineOf(text, JSON.stringify(name), under);
      const command = [c.command, ...args].join(' ');
      this.dropTexts(`lsp:${scope.id}:${name}`);
      const node = this.addNode({
        id: `lsp:${scope.id}:${name}`, kind: 'lsp', name, scopeId: scope.id, file, line, description: command,
        meta: { command: c.command, args, extensions: Object.keys(asObject(c.extensionToLanguage) ?? {}) },
      });
      this.addEdge(scope.nodeId, node.id, 'contains', 'declared');
      this.commandTexts.push({ node, text: command, scope, baseDir, line });
    }
  }

  private collectMonitorsFile(scope: Scope, file: string, baseDir: string): void {
    if (!this.firstRead(scope, file)) { return; }
    const text = readText(file);
    if (text === undefined) { return; }
    this.claimed.add(key(file));
    let list: unknown;
    try { list = JSON.parse(stripBom(text)); } catch { /* reported below */ }
    if (!Array.isArray(list)) {
      this.problem('error', 'invalid-json', 'Monitors file is not a valid JSON array', file, 0, scope.nodeId);
      return;
    }
    this.collectMonitors(scope, list, file, text, baseDir);
  }

  private collectMonitors(scope: Scope, monitors: unknown[], file: string, text: string, baseDir: string, under?: string): void {
    for (const value of monitors) {
      const m = asObject(value);
      if (!m || typeof m.command !== 'string') { continue; }
      const name = typeof m.name === 'string' && m.name ? m.name : m.command;
      const when = typeof m.when === 'string' ? m.when : undefined;
      const line = lineOf(text, JSON.stringify(name), under);
      const node = this.addNode({
        id: this.freeId(`monitor:${scope.id}:${name}`), kind: 'monitor', name, scopeId: scope.id, file, line,
        description: stringField(m, 'description'), meta: { command: m.command, when },
      });
      this.addEdge(scope.nodeId, node.id, 'contains', 'declared');
      this.commandTexts.push({ node, text: m.command, scope, baseDir, line });
      const skill = /^on-skill-invoke:\s*(.+)$/.exec(when ?? '')?.[1].trim();
      if (skill) { this.skillMonitors.push({ node, skill, scope }); }
    }
  }

  // --------------------------------------------------------------- resolution

  private readonly index = new Map<string, GraphNode[]>();

  private buildIndex(): void {
    this.index.clear();
    for (const n of this.nodes.values()) {
      if (n.kind !== 'skill' && n.kind !== 'agent' && n.kind !== 'command' && n.kind !== 'mcp' && n.kind !== 'workflow') { continue; }
      const names = new Set([n.name.toLowerCase()]);
      const declared = n.meta.declaredName;
      if (typeof declared === 'string') { names.add(declared.toLowerCase()); }
      const scoped = this.scopedNames.get(n.id);
      if (scoped) { names.add(scoped.toLowerCase()); }
      for (const nm of names) {
        const k = `${n.kind}:${nm}`;
        const list = this.index.get(k) ?? [];
        list.push(n);
        this.index.set(k, list);
      }
    }
  }

  /**
   * Finds a component by name, preferring the same scope. Also accepts
   * "plugin:name". An unknown prefix is no match.
   */
  private resolve(kind: NodeKind, ref: string, from: Scope): GraphNode | undefined {
    const name = ref.trim().replace(/^["'`]|["'`]$/g, '');
    const named = (s: string) => this.index.get(`${kind}:${s.toLowerCase()}`) ?? [];
    // The full name first: commands in subfolders have a colon in their own name.
    const exact = named(name);
    if (exact.length) { return exact.find(n => n.scopeId === from.id) ?? exact[0]; }
    const colon = name.indexOf(':');
    if (colon <= 0) { return undefined; }
    return named(name.slice(colon + 1)).find(n => this.scopeName(n) === name.slice(0, colon));
  }

  /** A hint for a name that would work with a single colon. */
  private suggestion(kind: NodeKind, ref: string, from: Scope): string {
    const single = ref.replace(/::+/g, ':');
    return single !== ref && this.resolve(kind, single, from) ? `. Did you mean "${single}"?` : '';
  }

  /**
   * The node for "plugin:name" when that plugin is not in the workspace.
   * Undefined for names without a prefix, and when the prefix is known here:
   * then the name is more likely a mistake.
   */
  private externalNode(ref: string, type: ExternalType): GraphNode | undefined {
    const name = ref.trim().replace(/^["'`]|["'`]$/g, '');
    const m = PREFIXED.exec(name);
    if (!m) { return undefined; }
    const plugin = m[1].toLowerCase();
    if (NOT_A_PLUGIN.has(plugin) || this.localPrefixes().has(plugin)) { return undefined; }
    const id = `external:${name.toLowerCase()}`;
    return this.nodes.get(id) ?? this.addNode({
      id, kind: 'external', name, description: `From the plugin "${m[1]}", which is not in this workspace`,
      meta: { type, plugin: m[1] },
    });
  }

  private prefixes?: Set<string>;

  /** Plugins in the workspace, and folders of commands ("front" in "front:test"). */
  private localPrefixes(): Set<string> {
    if (!this.prefixes) {
      this.prefixes = new Set(this.scopes.map(s => s.name.toLowerCase()));
      for (const n of this.nodes.values()) {
        if (n.kind === 'command' && n.name.includes(':')) { this.prefixes.add(n.name.split(':')[0].toLowerCase()); }
      }
    }
    return this.prefixes;
  }

  /** Connects a component to something in another plugin. False when ref is not external. */
  private linkExternal(node: GraphNode, ref: string, type: ExternalType, confidence: Confidence, evidence: string, line?: number): boolean {
    const target = this.externalNode(ref, type);
    if (!target) { return false; }
    // Keep one type per component: "/plugin:name" can be a skill as well as a command.
    this.addEdge(node.id, target.id, EXTERNAL_EDGE[target.meta.type as ExternalType], confidence, evidence, node.file, line);
    return true;
  }

  /** The node for a plugin that is not in the workspace. */
  private externalPlugin(name: string, marketplace?: string): GraphNode {
    const id = `external:${name.toLowerCase()}`;
    return this.nodes.get(id) ?? this.addNode({
      id, kind: 'external', name, description: 'A plugin that is not in this workspace', meta: { type: 'plugin', plugin: name, marketplace },
    });
  }

  private externalNote(ref: string, node: GraphNode, line?: number): void {
    this.problem('info', 'external-reference', `"${ref}" is from a plugin that is not in this workspace, so it could not be checked`, node.file, line, node.id);
  }

  private scopeName(n: GraphNode): string | undefined {
    return this.scopeById.get(n.scopeId ?? '')?.name;
  }

  /** mcp__server__tool, including plugin servers named mcp__plugin_<plugin>_<server>__tool. */
  private resolveMcp(token: string, from: Scope): GraphNode | undefined {
    const m = /^mcp__(.+?)(?:__|$)/.exec(token);
    if (!m) { return undefined; }
    const server = m[1];
    const direct = this.resolve('mcp', server, from);
    if (direct) { return direct; }
    // Tool names only keep letters, digits, "_" and "-".
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    for (const n of this.nodes.values()) {
      if (n.kind === 'mcp' && norm(server) === norm(`plugin_${this.scopeName(n)}_${n.name}`)) { return n; }
    }
    return undefined;
  }

  private resolveDeclared(): void {
    this.buildIndex();
    for (const { node, matcher, scope } of this.matchers) {
      for (const token of matcher.split('|').map(t => t.trim())) {
        if (token.startsWith('mcp__')) {
          const server = this.resolveMcp(token, scope);
          if (server) { this.addEdge(node.id, server.id, 'uses-mcp', 'declared', `matcher: ${matcher}`, node.file, node.line); }
        } else if (/^[A-Z][A-Za-z]+$/.test(token)) {
          this.addEdge(node.id, this.toolNode(token).id, 'uses-tool', 'declared', `matcher: ${matcher}`, node.file, node.line);
        }
      }
    }
    for (const { node, skill, scope } of this.skillMonitors) {
      const evidence = `when: on-skill-invoke:${skill}`;
      const target = this.resolve('skill', skill, scope);
      if (target) { this.addEdge(node.id, target.id, 'uses-skill', 'declared', evidence, node.file, node.line); }
      else if (this.linkExternal(node, skill, 'skill', 'declared', evidence, node.line)) { this.externalNote(skill, node, node.line); }
      else { this.problem('error', 'unknown-skill', `Unknown skill "${skill}" in "when"${this.suggestion('skill', skill, scope)}`, node.file, node.line, node.id); }
    }
    for (const d of this.dependencies) {
      const local = this.scopes.find(s => s.kind === 'plugin' && s.name === d.name);
      const target = local?.nodeId ?? this.externalPlugin(d.name, d.marketplace).id;
      this.addEdge(d.scope.nodeId, target, 'depends-on', 'declared', `dependencies: ${d.raw}`, this.nodes.get(d.scope.nodeId)?.file, d.line);
    }
    for (const c of this.md) {
      const { node, parsed, scope } = c;
      const fieldLine = (field: string) => c.inline?.line ?? frontmatterKeyLine(parsed, field);
      const fm = parsed.data;
      const file = node.file!;

      for (const ref of splitList(fm.skills)) {
        const line = fieldLine('skills');
        const target = this.resolve('skill', ref, scope);
        if (target) { this.addEdge(node.id, target.id, 'uses-skill', 'declared', `skills: ${ref}`, file, line); }
        else if (this.linkExternal(node, ref, 'skill', 'declared', `skills: ${ref}`, line)) { this.externalNote(ref, node, line); }
        else { this.problem('error', 'unknown-skill', `Unknown skill "${ref}" in "skills"${this.suggestion('skill', ref, scope)}`, file, line, node.id); }
      }

      for (const field of ['tools', 'allowed-tools', 'allowedTools']) {
        const line = fieldLine(field);
        for (const token of splitList(fm[field])) {
          const base = token.replace(/\(.*$/, '').trim();
          if (base.startsWith('mcp__')) {
            const server = this.resolveMcp(base, scope);
            if (server) { this.addEdge(node.id, server.id, 'uses-mcp', 'declared', `${field}: ${token}`, file, line); }
            else { this.problem('warning', 'unknown-mcp', `No MCP server found for "${base}"`, file, line, node.id); }
          } else if (/^[A-Z][A-Za-z]+$/.test(base)) {
            this.addEdge(node.id, this.toolNode(base).id, 'uses-tool', 'declared', `${field}: ${token}`, file, line);
          }
        }
      }

      const agentRef = stringField(fm, 'agent');
      if (agentRef) {
        const line = fieldLine('agent');
        const target = this.resolve('agent', agentRef, scope);
        if (target) { this.addEdge(node.id, target.id, 'delegates', 'declared', `agent: ${agentRef}`, file, line); }
        else if (this.linkExternal(node, agentRef, 'agent', 'declared', `agent: ${agentRef}`, line)) { this.externalNote(agentRef, node, line); }
        else if (!BUILT_IN_AGENTS.has(agentRef.toLowerCase())) {
          this.problem('warning', 'unknown-agent', `Unknown agent "${agentRef}" in "agent"${this.suggestion('agent', agentRef, scope)}`, file, line, node.id);
        }
      }
    }
  }

  private mentionPatterns?: MentionPattern[];

  private scanText(t: PendingText, isMarkdown: boolean): void {
    const { node, text, scope, baseDir } = t;
    const file = node.file;
    const locate = lineLocator(text);
    const lineAt = (offset: number) => (isMarkdown && !t.oneLine ? (t.line ?? 0) + locate(offset) : t.line);
    const lineText = (offset: number) => {
      const start = text.lastIndexOf('\n', offset - 1) + 1;
      const end = text.indexOf('\n', offset);
      return text.slice(start, end < 0 ? undefined : end).trim().slice(0, 160);
    };
    const lowerText = text.toLowerCase();
    const inFence = fenceTester(text);
    const inInlineCode = inlineCodeTester(text);
    const inCode = (offset: number) => inFence(offset) || inInlineCode(offset);
    const seenPaths = new Set<string>();
    const linkFile = (target: string, offset: number, raw: string) => {
      const k = key(target);
      if (seenPaths.has(k) || (file && k === key(file))) { return; }
      seenPaths.add(k);
      const ext = path.extname(target).toLowerCase();
      const targetId = this.fileToNode.get(k) ?? this.fileNode(target, scope).id;
      const edgeKind: EdgeKind = SCRIPT_EXT.has(ext) ? 'runs' : this.kindOfEdgeTo(targetId);
      this.addEdge(node.id, targetId, edgeKind, 'link', raw, file, lineAt(offset));
    };

    // "scripts/run-<name>.sh" or "run-*.sh" stands for other files, so nothing is missing.
    const isPattern = (m: RegExpMatchArray) => /[<{[$*?%]/.test(text.charAt(m.index! + m[0].length));
    // ${CLAUDE_PLUGIN_ROOT}/path. Shell commands may quote just the variable: "$VAR"/path
    for (const m of text.matchAll(/\$\{?CLAUDE_PLUGIN_ROOT\}?["']?[\\/]([\w.\-\/\\]+)/g)) {
      const root = scope.kind === 'plugin' ? scope.dir : baseDir;
      const raw = m[0].replace(/["']/g, '').replace(/\.+$/, ''); // a final dot ends the sentence, not the path
      const target = path.resolve(root, m[1].replace(/\.+$/, ''));
      if (isFile(target)) { linkFile(target, m.index!, raw); }
      else if (!exists(target) && !isPattern(m) && !inFence(m.index!)) { this.problem('warning', 'broken-path', `"${raw}" does not exist`, file, lineAt(m.index!), node.id); }
    }
    // ${CLAUDE_SKILL_DIR}/path: the folder of the SKILL.md that uses it.
    const skillDir = node.kind === 'skill' && file ? path.dirname(file) : undefined;
    if (skillDir) {
      for (const m of text.matchAll(/\$\{?CLAUDE_SKILL_DIR\}?["']?[\\/]([\w.\-\/\\]+)/g)) {
        const raw = m[0].replace(/["']/g, '').replace(/\.+$/, '');
        const target = path.resolve(skillDir, m[1].replace(/\.+$/, ''));
        if (isFile(target)) { linkFile(target, m.index!, raw); }
        else if (!exists(target) && !isPattern(m) && !inFence(m.index!)) { this.problem('warning', 'broken-path', `"${raw}" does not exist`, file, lineAt(m.index!), node.id); }
      }
    }
    // $CLAUDE_PROJECT_DIR/path
    for (const m of text.matchAll(/\$\{?CLAUDE_PROJECT_DIR\}?["']?[\\/]([\w.\-\/\\]+)/g)) {
      const projectDir = scope.kind === 'project' ? path.dirname(scope.dir) : baseDir;
      const target = path.resolve(projectDir, m[1].replace(/\.+$/, ''));
      if (isFile(target)) { linkFile(target, m.index!, m[0].replace(/["']/g, '').replace(/\.+$/, '')); }
    }

    if (isMarkdown) {
      // [text](relative/path.md)
      for (const m of text.matchAll(/\[[^\]\n]*\]\(\s*(?:<([^<>\n]+)>|((?:[^()\s<>]|\([^()\s]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g)) {
        const written = m[1] ?? m[2];
        let target = written;
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) { continue; }
        // Paths that start with a variable are handled above. Others, such as ${user_config.x} and {url}, are only known later.
        if (/^\$(?:\{|[A-Z_])/.test(target) || /\{.*\}/.test(target)) { continue; }
        target = target.replace(/[#?].*$/, '');
        try { target = decodeURIComponent(target); } catch { /* keep as is */ }
        if (!target) { continue; }
        const abs = path.resolve(baseDir, target);
        if (exists(abs)) { if (isFile(abs)) { linkFile(abs, m.index!, m[0]); } }
        // One word in capitals, as in [Title](URL), is a placeholder in an example.
        else if (!/^[A-Z][A-Z0-9_-]*$/.test(target) && !inCode(m.index!)) { this.problem('warning', 'broken-link', `Link target "${written}" does not exist`, file, lineAt(m.index!), node.id); }
      }
      // @path imports (CLAUDE.md style). "@example.com" and "@types/node.js" look
      // the same, so only report a missing file when it is clearly meant as one.
      const meantAsFile = (ref: string) => /^[.~]/.test(ref) || /\.(md|mdx|markdown|txt|json|ya?ml|toml)$/i.test(ref);
      for (const m of text.matchAll(/(^|[\s(])@((?:~[\\/]|\.{1,2}[\\/]|\.?[\w-])[\w.\-\/\\]*\.[A-Za-z0-9]+)/gm)) {
        const ref = m[2];
        const abs = ref.startsWith('~') ? path.join(this.home, ref.slice(2)) : path.resolve(baseDir, ref);
        const offset = m.index! + m[1].length;
        if (isFile(abs)) { linkFile(abs, offset, '@' + ref); }
        else if (node.kind === 'rule' && meantAsFile(ref) && !inCode(offset)) { this.problem('warning', 'broken-import', `Imported file "@${ref}" does not exist`, file, lineAt(offset), node.id); }
      }
    }

    // Plain relative paths that exist: references/guide.md, ./run.sh, ../../a.md, .claude/hooks/b.js
    for (const m of text.matchAll(/(?<![\w\/\\.$@{}-])((?:\.{1,2}[\\/])*\.?[\w-]+(?:[\\/][\w.-]+)*\.[A-Za-z0-9]{1,5})(?![\w\/\\])/g)) {
      const ref = m[1];
      for (const dir of [baseDir, scopeRoot(scope)]) {
        const abs = path.resolve(dir, ref);
        if (isFile(abs)) { linkFile(abs, m.index!, ref); break; }
      }
    }

    // /command, /folder:command and /plugin:command. Skills can be called the same way.
    for (const m of text.matchAll(/(^|[\s(`"'*>])\/([a-z0-9][\w-]*(?::[\w-]+)*)(?![\w\/-]|\.\w)/gim)) {
      const target = this.resolve('command', m[2], scope) ?? this.resolve('skill', m[2], scope) ?? this.resolve('workflow', m[2], scope);
      if (target && target.id !== node.id) {
        this.addEdge(node.id, target.id, this.kindOfEdgeTo(target.id), 'link', `/${m[2]}`, file, lineAt(m.index! + m[1].length));
      } else if (!target && isMarkdown && !inFence(m.index!)) {
        // Shell code has similar text, such as "docker run -v /data:cached".
        this.linkExternal(node, m[2], 'command', 'link', `/${m[2]}`, lineAt(m.index! + m[1].length));
      }
    }

    // subagent_type: "name"
    for (const m of text.matchAll(/subagent_type["'\s]*[:=]\s*["']([\w:.-]+)["']/g)) {
      const target = this.resolve('agent', m[1], scope);
      if (target) { this.addEdge(node.id, target.id, 'delegates', 'link', m[0], file, lineAt(m.index!)); }
      else if (this.linkExternal(node, m[1], 'agent', 'link', m[0], lineAt(m.index!))) { this.externalNote(m[1], node, lineAt(m.index!)); }
      else if (!BUILT_IN_AGENTS.has(m[1].toLowerCase())) {
        this.problem('warning', 'unknown-agent', `Unknown agent "${m[1]}" in subagent_type${this.suggestion('agent', m[1], scope)}`, file, lineAt(m.index!), node.id);
      }
    }

    // mcp__server__tool
    for (const m of text.matchAll(/mcp__[\w-]+?__[\w-]+/g)) {
      const server = this.resolveMcp(m[0], scope);
      if (server) { this.addEdge(node.id, server.id, 'uses-mcp', 'mention', m[0], file, lineAt(m.index!)); }
    }

    // Skill and agent names in plain text.
    if (this.options.detectMentions ?? true) {
      for (const p of this.getMentionPatterns()) {
        // A plain search is much cheaper than the regex, and most files name few components.
        if (!lowerText.includes(p.lowerName)) { continue; }
        p.re.lastIndex = 0;
        for (const m of text.matchAll(p.re)) {
          const lt = lineText(m.index!);
          if (p.needsContext && !/\b(skills?|agents?|subagents?)\b/i.test(lt)) { continue; }
          const target = this.resolve(p.kind, m[1].replace(/^(skill|agent)s?:/i, ''), scope);
          if (!target || target.id === node.id) { continue; }
          this.addEdge(node.id, target.id, p.kind === 'skill' ? 'uses-skill' : 'delegates', 'mention', lt, file, lineAt(m.index!));
          break; // one mention per target is enough
        }
      }
      // plugin:name from another plugin. Plenty of ordinary text looks like
      // this, so the line must also say "skill" or "agent" outside the name.
      if (isMarkdown) {
        const prefixed = /(?<![\w\/\\.:@$-])[a-z][\w-]*(?::[\w-]+)*:[a-z][\w-]*\w(?![\w\/\\:-]|\.\w)/gi;
        for (const m of text.matchAll(prefixed)) {
          if (inFence(m.index!) || this.resolve('skill', m[0], scope) || this.resolve('agent', m[0], scope) || this.resolve('command', m[0], scope)) { continue; }
          const lt = lineText(m.index!);
          const words = lt.replace(prefixed, ' ');
          const agent = /\b(sub)?agents?\b/i.test(words);
          if (!agent && !/\bskills?\b/i.test(words)) { continue; }
          this.linkExternal(node, m[0], agent ? 'agent' : 'skill', 'mention', lt, lineAt(m.index!));
        }
      }
    }
  }

  private getMentionPatterns(): MentionPattern[] {
    if (this.mentionPatterns) { return this.mentionPatterns; }
    const seen = new Set<string>();
    const patterns: MentionPattern[] = [];
    this.mentionPatterns = patterns;
    for (const n of this.nodes.values()) {
      if (n.kind !== 'skill' && n.kind !== 'agent') { continue; }
      const k = `${n.kind}:${n.name.toLowerCase()}`;
      if (seen.has(k) || n.name.length < 3) { continue; }
      seen.add(k);
      // Names without a separator ("review") are common words, so they need
      // "skill" or "agent" on the same line to count.
      const needsContext = !/[-_:]/.test(n.name);
      const re = new RegExp(`(?<![\\w\\/.-])((?:[\\w-]+:)?${escapeRe(n.name)})(?![\\w-]|\\.\\w)`, needsContext ? 'g' : 'gi');
      patterns.push({ kind: n.kind, lowerName: n.name.toLowerCase(), re, needsContext });
    }
    return patterns;
  }

  private findOrphans(): void {
    const incoming = new Set<string>();
    for (const e of this.edges.values()) {
      if (e.kind !== 'contains') { incoming.add(e.target); }
    }
    for (const n of this.nodes.values()) {
      if ((n.kind === 'skill' || n.kind === 'agent') && !incoming.has(n.id)) {
        const how = n.kind === 'skill' ? 'Claude can still load it on its own from its description' : 'Claude can still delegate to it on its own from its description';
        this.problem('info', 'orphan', `No other component refers to this ${n.kind} (${how})`, n.file, 0, n.id);
      }
    }
  }

  // ------------------------------------------------------------------ helpers

  private kindOfEdgeTo(targetId: string): EdgeKind {
    const t = this.nodes.get(targetId);
    switch (t?.kind) {
      case 'skill': return 'uses-skill';
      case 'agent': return 'delegates';
      case 'command':
      case 'workflow': return 'invokes';
      default: return 'references';
    }
  }

  private addNode(n: GraphNode): GraphNode {
    this.nodes.set(n.id, n);
    return n;
  }

  /** The id, with a number when it is taken. */
  private freeId(id: string): string {
    let free = id;
    for (let i = 2; this.nodes.has(free); i++) { free = `${id}#${i}`; }
    return free;
  }

  private toolNode(name: string): GraphNode {
    const id = `tool:${name}`;
    return this.nodes.get(id) ?? this.addNode({ id, kind: 'tool', name, meta: {} });
  }

  private fileNode(file: string, scope: Scope): GraphNode {
    const id = `file:${key(file)}`;
    const existing = this.nodes.get(id);
    if (existing) { return existing; }
    const rel = path.relative(scopeRoot(scope), file).replace(/\\/g, '/');
    return this.addNode({ id, kind: 'file', name: path.basename(file), scopeId: scope.id, file, line: 0, description: rel, meta: { relPath: rel } });
  }

  private addEdge(source: string, target: string, kind: EdgeKind, confidence: Confidence, evidence?: string, file?: string, line?: number): void {
    if (source === target) { return; }
    const id = `${source}|${kind}|${target}`;
    const existing = this.edges.get(id);
    if (existing && CONFIDENCE_RANK[existing.confidence] >= CONFIDENCE_RANK[confidence]) { return; }
    this.edges.set(id, { id, source, target, kind, confidence, evidence, file, line });
  }

  private problem(severity: Severity, code: string, message: string, file?: string, line?: number, nodeId?: string): void {
    const k = JSON.stringify([code, message, file, line, nodeId]);
    if (this.reported.has(k)) { return; } // such as a link whose text is also its target
    this.reported.add(k);
    this.problems.push({ severity, code, message, file, line, nodeId });
  }
}

// -------------------------------------------------------------------- fs utils

function key(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function stat(p: string): fs.Stats | undefined {
  try { return fs.statSync(p); } catch { return undefined; }
}
function exists(p: string): boolean { return stat(p) !== undefined; }
function isFile(p: string): boolean { return stat(p)?.isFile() ?? false; }
function isDir(p: string): boolean { return stat(p)?.isDirectory() ?? false; }

function realPath(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}
/** Like Dirent.isDirectory, but also true for a link to a folder. */
function isDirEntry(e: fs.Dirent, p: string): boolean {
  return e.isDirectory() || (e.isSymbolicLink() && isDir(p));
}

/** The folder that paths such as "docs/guide.md" start from, besides the file's own folder. */
function scopeRoot(scope: Scope): string {
  return scope.kind === 'plugin' || scope.kind === 'folder' ? scope.dir : path.dirname(scope.dir);
}

function readText(p: string): string | undefined {
  try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; }
}

/** Some editors start a file with a byte order mark, which JSON.parse rejects. */
function stripBom(text: string): string { return text.replace(/^\uFEFF/, ''); }

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(stripBom(text));
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

function findSkillFile(dir: string): string | undefined {
  try {
    const f = fs.readdirSync(dir).find(n => n.toLowerCase() === 'skill.md');
    return f ? path.join(dir, f) : undefined;
  } catch { return undefined; }
}

function listMarkdown(dir: string): string[] { return listFiles(dir, '.md'); }

function listFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>(); // links can form a loop
  const visit = (d: string, depth: number) => {
    const real = key(realPath(d));
    if (depth > 4 || seen.has(real)) { return; }
    seen.add(real);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (isDirEntry(e, p)) { visit(p, depth + 1); }
      else if ((e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith(ext)) { out.push(p); }
    }
  };
  visit(dir, 0);
  return out;
}

function looksLikeAgent(file: string): boolean {
  const text = readText(file);
  if (!text) { return false; }
  const fm = parseMarkdown(text).data;
  return typeof fm.name === 'string' && typeof fm.description === 'string';
}

function hasFrontmatter(file: string): boolean {
  const text = readText(file);
  return !!text && parseMarkdown(text).rawFrontmatter.length > 0;
}

/** Returns a test for whether an offset is inside a ``` or ~~~ code block. */
function fenceTester(text: string): (offset: number) => boolean {
  const ranges: [number, number][] = [];
  const re = /^[ \t]*(`{3,}|~{3,})([^\n]*)/gm;
  let open: { at: number; marks: string } | undefined;
  for (const m of text.matchAll(re)) {
    const [, marks, rest] = m;
    if (!open) {
      // ```code``` on one line is a code span.
      if (marks[0] === '~' || !rest.includes('`')) { open = { at: m.index!, marks }; }
    } else if (marks[0] === open.marks[0] && marks.length >= open.marks.length && !rest.trim()) {
      // Only the same marks, at least as many, close a block. Others are part of an example.
      ranges.push([open.at, m.index!]);
      open = undefined;
    }
  }
  if (open) { ranges.push([open.at, text.length]); }
  return (offset: number) => ranges.some(([a, b]) => offset >= a && offset <= b);
}

/** Returns a test for whether an offset is inside a `code span` on one line. */
function inlineCodeTester(text: string): (offset: number) => boolean {
  const ranges = [...text.matchAll(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g)].map(m => [m.index!, m.index! + m[0].length]);
  return (offset: number) => ranges.some(([a, b]) => offset >= a && offset < b);
}

function splitPaths(v: unknown): string[] {
  if (typeof v === 'string') { return [v]; }
  if (Array.isArray(v)) { return v.filter((x): x is string => typeof x === 'string'); }
  return [];
}

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

/** A manifest value that is a path, an object, or an array of either. */
function pathsAndObjects(v: unknown): (string | Record<string, unknown>)[] {
  return (Array.isArray(v) ? v as unknown[] : [v])
    .map(x => (typeof x === 'string' ? x : asObject(x)))
    .filter(x => x !== undefined);
}

/** The line of the needle, looking first after the key it belongs to. */
function lineOf(text: string, needle: string, under?: string): number {
  const from = under ? text.indexOf(`"${under}"`) : -1;
  let i = from < 0 ? -1 : text.indexOf(needle, from + under!.length + 2);
  if (i < 0) { i = text.indexOf(needle); }
  if (i < 0) { return 0; }
  let n = 0;
  for (let j = 0; j < i; j++) { if (text.charCodeAt(j) === 10) { n++; } }
  return n;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { buildGraph } from '../src/graphBuilder';
import { Graph } from '../src/model';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pluginmap-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let count = 0;
/** Writes the files to a new folder. */
function project(files: Record<string, string>): string {
  const root = path.join(tmp, `case${++count}`, 'root');
  for (const [name, text] of Object.entries(files)) {
    const f = path.join(root, name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return root;
}
const scan = (root: string): Graph => buildGraph({ roots: [root], homeDir: path.join(tmp, 'no-home') });
const build = (files: Record<string, string>): Graph => scan(project(files));

const md = (name: string, body = '', extra = '') => `---\nname: ${name}\ndescription: d\n${extra}---\n${body}\n`;
const manifest = (extra: object = {}) => JSON.stringify({ name: 'plug', ...extra });
const PLUGIN = '.claude-plugin/plugin.json';
const names = (g: Graph, kind: string) => g.nodes.filter(n => n.kind === kind).map(n => n.name).sort();
const codes = (g: Graph, code: string) => g.problems.filter(p => p.code === code).map(p => p.message);
/** Edges as "source name > kind > target name (confidence)", without membership. */
const edges = (g: Graph) => {
  const name = (id: string) => g.nodes.find(n => n.id === id)?.name;
  return g.edges.filter(e => e.kind !== 'contains').map(e => `${name(e.source)} > ${e.kind} > ${name(e.target)} (${e.confidence})`);
};

test('hook matchers link to MCP servers', () => {
  const g = build({
    [PLUGIN]: manifest(),
    '.mcp.json': '{"mcpServers":{"mem":{"command":"x"}}}',
    'hooks/hooks.json': '{"hooks":{"PreToolUse":[{"matcher":"mcp__mem__.*","hooks":[]},{"matcher":"mcp__plugin_plug_mem__get","hooks":[]}]}}',
  });
  assert.equal(edges(g).filter(e => e.endsWith('> uses-mcp > mem (declared)')).length, 2);
});

test('manifest paths can name single files', () => {
  const g = build({
    [PLUGIN]: manifest({ agents: ['./custom/solo.md'], commands: './extra/one.md' }),
    'custom/solo.md': md('solo'), 'custom/other.md': md('other'),
    'extra/one.md': 'hello',
  });
  assert.deepEqual(names(g, 'agent'), ['solo']);
  assert.deepEqual(names(g, 'command'), ['one']);
});

test('plugin root paths may be folders or end a sentence', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'server/index.js': '', 'scripts/x.sh': '',
    'skills/a-skill/SKILL.md': md('a-skill',
      'Run ${CLAUDE_PLUGIN_ROOT}/scripts/x.sh. See ${CLAUDE_PLUGIN_ROOT}/server/ and ${CLAUDE_PLUGIN_ROOT}/gone.sh.'),
  });
  assert.deepEqual(codes(g, 'broken-path'), ['"${CLAUDE_PLUGIN_ROOT}/gone.sh" does not exist']);
  assert.ok(edges(g).includes('a-skill > runs > x.sh (link)'));
});

test('linked skill and agent folders are followed once', () => {
  const root = project({
    '.claude/skills/real/SKILL.md': md('real'),
    '.claude/agents/one.md': md('one'),
    'shared/linked/SKILL.md': md('linked'),
    '../outside/SKILL.md': md('outside'),
  });
  const link = (target: string, at: string) => fs.symlinkSync(path.join(root, target), path.join(root, at), 'junction');
  link('shared/linked', '.claude/skills/linked');
  link('../outside', '.claude/skills/outside');
  link('.claude/agents', '.claude/agents/loop');
  const g = scan(root);
  assert.deepEqual(names(g, 'skill'), ['linked', 'outside', 'real']);
  assert.deepEqual(names(g, 'agent'), ['one']);
  assert.deepEqual(names(g, 'project'), ['root/.claude']);
});

test('plain docs in a "commands" folder are not slash commands', () => {
  const g = build({
    '.claude/commands/real.md': 'no frontmatter needed here',
    'docs/commands/install.md': '# Install',
    'tools/commands/loose.md': '---\ndescription: d\n---\n',
  });
  assert.deepEqual(names(g, 'command'), ['loose', 'real']);
});

test('paths through dot folders and several parents are linked', () => {
  const g = build({
    '.claude/settings.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node .claude/hooks/h.js"}]}]}}',
    '.claude/hooks/h.js': '',
    '.claude/skills/a-skill/SKILL.md': md('a-skill', 'Read ../../notes.md first.'),
    '.claude/notes.md': '',
  });
  assert.ok(edges(g).includes('Stop > runs > h.js (link)'));
  assert.ok(edges(g).includes('a-skill > references > notes.md (link)'));
});

test('an unknown plugin prefix does not match another plugin', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'skills/other-skill/SKILL.md': md('other-skill'),
    'agents/good.md': md('good', 'Use skill:other-skill', 'skills: plug:other-skill\n'),
    'agents/bad.md': md('bad', 'Use ghost:other-skill', 'skills: ghost:other-skill\n'),
    'commands/front/test.md': '---\ndescription: d\n---\n',
    'commands/run.md': '---\ndescription: d\n---\nTry /front:test',
  });
  assert.deepEqual(codes(g, 'unknown-skill'), ['Unknown skill "ghost:other-skill" in "skills"']);
  assert.deepEqual(edges(g).sort(), ['good > uses-skill > other-skill (declared)', 'run > invokes > test (link)']);
});

test('a "skill:" label in text is not a plugin prefix', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'skills/other-skill/SKILL.md': md('other-skill'),
    'agents/one.md': md('one', 'Use skill:other-skill'),
  });
  assert.deepEqual(edges(g), ['one > uses-skill > other-skill (mention)']);
});

test('loose files resolve paths from the scanned folder', () => {
  const g = build({ 'sk/SKILL.md': md('sk', 'See shared/top.md'), 'shared/top.md': '' });
  assert.deepEqual(edges(g), ['sk > references > top.md (link)']);
  assert.equal(g.nodes.find(n => n.name === 'top.md')?.meta.relPath, 'shared/top.md');
});

test('a config file named in the manifest is only read once', () => {
  const g = build({
    [PLUGIN]: manifest({ hooks: './hooks/hooks.json', mcpServers: './.mcp.json' }),
    'hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"${CLAUDE_PLUGIN_ROOT}/a.sh"}]}]}}',
    '.mcp.json': '{"mcpServers":{"m":{"command":"${CLAUDE_PLUGIN_ROOT}/b.sh"}}}',
  });
  assert.equal(codes(g, 'broken-path').length, 2);
});

test('invalid settings.json is reported', () => {
  assert.equal(codes(build({ '.claude/settings.json': '{ nope' }), 'invalid-json').length, 1);
  assert.equal(codes(build({ '.claude/settings.json': '\uFEFF{}' }), 'invalid-json').length, 0);
});

test('/name links to a skill when no command has that name', () => {
  const g = build({
    '.claude/skills/my-skill/SKILL.md': md('my-skill'),
    '.claude/skills/both/SKILL.md': md('both'),
    '.claude/commands/both.md': '---\ndescription: d\n---\nThen /my-skill',
    '.claude/commands/go.md': '---\ndescription: d\n---\nThen /both',
  });
  assert.deepEqual(edges(g).sort(), ['both > uses-skill > my-skill (link)', 'go > invokes > both (link)']);
});

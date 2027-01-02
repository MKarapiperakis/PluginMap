import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { parseMarkdown } from '../src/frontmatter';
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
  assert.deepEqual(codes(g, 'unknown-skill'), []);
  assert.deepEqual(edges(g).sort(), ['bad > uses-skill > ghost:other-skill (declared)', 'good > uses-skill > other-skill (declared)', 'run > invokes > front:test (link)']);
});

test('names from a plugin outside the workspace become external nodes', () => {
  const g = build({
    '.claude/skills/audit/SKILL.md': md('audit', 'Hand over to the external agent `ecc:security-reviewer`.\nThen run /ecc:report.'),
    '.claude/skills/run-it/SKILL.md': md('run-it', 'subagent_type: "ecc:security-reviewer"', 'agent: ecc:planner\n'),
    '.claude/agents/helper.md': md('helper', '', 'skills: ecc:tdd\n'),
  });
  assert.deepEqual(names(g, 'external'), ['ecc:planner', 'ecc:report', 'ecc:security-reviewer', 'ecc:tdd']);
  assert.deepEqual(edges(g).sort(), [
    'audit > delegates > ecc:security-reviewer (mention)',
    'audit > invokes > ecc:report (link)',
    'helper > uses-skill > ecc:tdd (declared)',
    'run-it > delegates > ecc:planner (declared)',
    'run-it > delegates > ecc:security-reviewer (link)',
  ]);
  assert.equal(codes(g, 'external-reference').length, 3);
  assert.deepEqual(g.problems.filter(p => p.severity !== 'info'), []);
  assert.equal(g.nodes.find(n => n.name === 'helper')?.meta.problems, undefined, 'an external reference does not mark the component');
});

test('rules in a plugin are scanned, including names in a table', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'rules/ecc.md': [
      '| skill | ECC part | What for |', '|---|---|---|',
      '| `review-changes` | agent `ecc:security-reviewer` | when the diff touches auth |',
      '| `fix-bug`, `implement-task` | skill `ecc:tdd-workflow` | the order "failing test first" |',
    ].join('\n'),
    'skills/review-changes/SKILL.md': md('review-changes', 'Follow [the rules](../../rules/ecc.md).'),
  });
  assert.deepEqual(names(g, 'rule'), ['rules/ecc.md']);
  assert.deepEqual(edges(g).sort(), [
    'review-changes > references > rules/ecc.md (link)',
    'rules/ecc.md > delegates > ecc:security-reviewer (mention)',
    'rules/ecc.md > uses-skill > ecc:tdd-workflow (mention)',
    'rules/ecc.md > uses-skill > review-changes (mention)',
  ]);
});

test('an external name never links to a local component with the same name', () => {
  const g = build({
    '.claude/agents/security-reviewer.md': md('security-reviewer'),
    '.claude/skills/audit/SKILL.md': md('audit', 'Ask the agent ecc:security-reviewer.'),
  });
  assert.deepEqual(edges(g), ['audit > delegates > ecc:security-reviewer (mention)']);
});

test('an unknown name in a plugin or command folder of the workspace is still a mistake', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'commands/front/test.md': '---\ndescription: d\n---\n',
    'agents/one.md': md('one', 'subagent_type: "plug:gone"\nTry /front:tset with the agent plug:lost', 'skills: plug:nope, nope\n'),
  });
  assert.deepEqual(names(g, 'external'), []);
  assert.equal(codes(g, 'unknown-skill').length, 2);
  assert.equal(codes(g, 'unknown-agent').length, 1);
});

test('ordinary text with a colon is not an external name', () => {
  const g = build({
    '.claude/skills/audit/SKILL.md': md('audit', [
      'The agent calls localhost:3000, http://a.b/c:d and node:fs.', 'Use skill:gone or agent:gone here.',
      'Set ratio:high for this.', 'The agent opens src/a:b/c and x:y.md.',
      '```', 'docker run -v /data:cached # agent image:latest', '```',
    ].join('\n')),
    '.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'docker run -v /data:cached agent:x img:latest' }] }] } }),
  });
  assert.deepEqual(names(g, 'external'), []);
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

test('hook paths may have quotes around the variable only', () => {
  const hook = (command: string) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } });
  const g = build({ '.claude/settings.json': hook('"$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh'), '.claude/hooks/x.sh': '' });
  assert.deepEqual(edges(g), ['Stop > runs > x.sh (link)']);
  const p = build({ [PLUGIN]: manifest(), 'hooks/hooks.json': hook('"${CLAUDE_PLUGIN_ROOT}"/gone.sh') });
  assert.equal(codes(p, 'broken-path').length, 1);
});

test('/name links at the end of a sentence, but not in a file name', () => {
  const files = (body: string) => ({ '.claude/skills/ship-it/SKILL.md': md('ship-it'), 'CLAUDE.md': body });
  assert.deepEqual(edges(build(files('Then run /ship-it.'))), ['CLAUDE.md > uses-skill > ship-it (link)']);
  assert.deepEqual(edges(build(files('Open /ship-it.html or /ship-it/x'))), []);
});

test('MCP tools link to the plugin they name', () => {
  const mcp = '{"mcpServers":{"github":{"command":"x"}}}';
  const g = build({
    ['a/' + PLUGIN]: '{"name":"a"}', 'a/.mcp.json': mcp,
    ['my-b/' + PLUGIN]: '{"name":"my-b"}', 'my-b/.mcp.json': mcp,
    '.claude/agents/z.md': md('z', '', 'tools: mcp__plugin_my-b_github__get, mcp__plugin_c_github__get\n'),
  });
  assert.deepEqual(g.edges.filter(e => e.kind === 'uses-mcp').map(e => e.target), ['mcp:my-b:github']);
  assert.equal(codes(g, 'unknown-mcp').length, 1);
});

test('imports from dot folders are linked and checked', () => {
  const g = build({ 'CLAUDE.md': 'See @.claude/x.md and @.claude/gone.md', '.claude/x.md': '' });
  assert.deepEqual(edges(g), ['CLAUDE.md > references > x.md (link)']);
  assert.deepEqual(codes(g, 'broken-import'), ['Imported file "@.claude/gone.md" does not exist']);
});

test('domains, package names and inline code are not broken links', () => {
  const g = build({
    '.claude/settings.json': '{}',
    'CLAUDE.md': 'Mail @example.com, use @types/node.js. Write `[text](path.md)` or `see @foo.md`.\n[`code`](gone.md) @docs/gone.md',
  });
  assert.deepEqual(codes(g, 'broken-link'), ['Link target "gone.md" does not exist']);
  assert.deepEqual(codes(g, 'broken-import'), ['Imported file "@docs/gone.md" does not exist']);
});

test('plugin.json may start with a byte order mark', () => {
  const g = build({ [PLUGIN]: '\uFEFF' + manifest() });
  assert.deepEqual(names(g, 'plugin'), ['plug']);
  assert.equal(g.problems.length, 0);
});

test('loose files belong to the nearest project', () => {
  const g = build({
    '.claude/settings.json': '{}', 'pkg/.claude/settings.json': '{}',
    'pkg/sub/CLAUDE.md': '', 'other/CLAUDE.md': '',
    ['plug/' + PLUGIN]: manifest(), 'plug/.claude/settings.json': '{}', 'plug/sub/CLAUDE.md': '',
  });
  const scopes = Object.fromEntries(g.nodes.filter(n => n.kind === 'rule').map(n => [n.name, n.scopeId]));
  assert.deepEqual(scopes, { 'other/CLAUDE.md': 'root/.claude', 'pkg/sub/CLAUDE.md': 'pkg/.claude', 'plug/sub/CLAUDE.md': 'plug' });
});

test('commands in subfolders are named folder:command', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'commands/front/test.md': md('x'), 'commands/back/test.md': md('x'), 'commands/a/b/c.md': md('x'),
    'commands/go.md': md('x', 'Run /back:test then /plug:front:test and /a:b:c.'),
  });
  assert.deepEqual(names(g, 'command'), ['a:b:c', 'back:test', 'front:test', 'go']);
  assert.deepEqual(codes(g, 'duplicate-name'), []);
  assert.deepEqual(edges(g).sort(), ['a:b:c', 'back:test', 'front:test'].map(n => `go > invokes > ${n} (link)`));
});

test('a skill name mismatch points at the name line', () => {
  const g = build({ '.claude/skills/foo/SKILL.md': '---\ndescription: d\nmodel: opus\nname: bar\n---\n' });
  assert.equal(g.problems.find(p => p.code === 'name-mismatch')?.line, 3);
});

test('empty frontmatter keeps the whole body', () => {
  const p = parseMarkdown('---\n---\nkeep me\n---\nafter\n');
  assert.equal(p.body, 'keep me\n---\nafter\n');
  assert.equal(p.bodyStartLine, 2);
  assert.deepEqual(parseMarkdown('---\nname: a\n---\nb').data, { name: 'a' });
});

test('links that start with a path variable are resolved', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'scripts/run.sh': 'x',
    'skills/a/p.md': 'x',
    'skills/a/SKILL.md': md('a', '[p](${CLAUDE_SKILL_DIR}/p.md) [r](${CLAUDE_PLUGIN_ROOT}/scripts/run.sh) [d](${CLAUDE_PLUGIN_ROOT}/scripts) [u](${user_config.url}/x.md)'),
  });
  assert.deepEqual(g.problems.filter(p => p.code.startsWith('broken')), []);
  assert.equal(edges(g).length, 2);
});

test('a missing file behind a path variable is reported once', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'skills/a/SKILL.md': md('a', '[x](${CLAUDE_SKILL_DIR}/no.md)\n[y](${CLAUDE_PLUGIN_ROOT}/no.sh)'),
  });
  assert.equal(codes(g, 'broken-path').length, 2);
  assert.equal(codes(g, 'broken-link').length, 0);
});

test('unreferenced components are only reported when asked', () => {
  const root = project({ '.claude/skills/alone/SKILL.md': md('alone') });
  assert.deepEqual(scan(root).problems, []);
  const g = buildGraph({ roots: [root], homeDir: path.join(tmp, 'no-home'), reportOrphans: true });
  assert.equal(codes(g, 'orphan').length, 1);
});

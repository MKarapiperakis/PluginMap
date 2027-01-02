import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { parseMarkdown } from '../src/frontmatter';
import { buildGraph } from '../src/graphBuilder';
import { toMermaid } from '../src/mermaid';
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

/** The meta and place of one node. */
const nodeOf = (g: Graph, kind: string, name: string) => {
  const n = g.nodes.find(x => x.kind === kind && x.name === name);
  assert.ok(n, `expected ${kind} "${name}"`);
  return n;
};

test('LSP servers from .lsp.json and the manifest', () => {
  const g = build({
    [PLUGIN]: manifest({ lspServers: ['./more.json', { py: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/py.js'] }, go: { command: 'gopls-two' } }] }),
    '.lsp.json': '{"go":{"command":"${CLAUDE_PLUGIN_ROOT}/gone","extensionToLanguage":{".go":"go"}}}',
    'more.json': '{"rs":{"command":"rust-analyzer"}}',
    'py.js': '',
  });
  assert.deepEqual(names(g, 'lsp'), ['go', 'py', 'rs']);
  assert.deepEqual(edges(g), ['py > runs > py.js (link)']);
  assert.equal(nodeOf(g, 'lsp', 'go').description, 'gopls-two', 'a later server replaces an earlier one');
  assert.deepEqual(g.problems, []);
  assert.deepEqual(names(build({ [PLUGIN]: manifest({ lspServers: { a: { command: 'x' } } }) }), 'lsp'), ['a']);
  assert.equal(codes(build({ [PLUGIN]: manifest(), '.lsp.json': '[' }), 'invalid-json').length, 1);
});

test('output styles from the folder and the manifest', () => {
  const g = build({ [PLUGIN]: manifest(), 'output-styles/terse.md': md('terse', 'Use [x](x.md)'), 'output-styles/x.md': 'no frontmatter' });
  assert.deepEqual(names(g, 'style'), ['terse', 'x']);
  assert.deepEqual(edges(g), ['terse > references > x (link)']);
  assert.deepEqual(names(build({ [PLUGIN]: manifest({ outputStyles: ['./styles/', './one.md'] }), 'styles/a.md': md('a'), 'one.md': md('one') }), 'style'), ['a', 'one']);
});

test('workflows are named by their meta block', () => {
  const g = build({
    [PLUGIN]: manifest(),
    'workflows/file.js': "export const meta = {\n  name: 'audit-routes',\n  description: 'It\\'s an audit',\n}\nconst x = { name: 'no' }",
    'workflows/plain.js': "agent('x', { name: 'no' })",
    'commands/go.md': '---\ndescription: d\n---\nRun /plug:audit-routes',
  });
  assert.deepEqual(names(g, 'workflow'), ['audit-routes', 'plain']);
  assert.equal(nodeOf(g, 'workflow', 'audit-routes').description, "It's an audit");
  assert.deepEqual(edges(g), ['go > invokes > audit-routes (link)']);
  assert.deepEqual(names(build({ [PLUGIN]: manifest({ workflows: './w/one.js' }), 'w/one.js': '', 'w/two.js': '' }), 'workflow'), ['one']);
});

test('monitors run scripts and can start with a skill', () => {
  const list = [
    { name: 'log', command: '"${CLAUDE_PLUGIN_ROOT}"/poll.sh', description: 'd', when: 'on-skill-invoke:deploy' },
    { name: 'bad', command: 'x', description: 'd', when: 'on-skill-invoke:gone' },
    { name: 'far', command: 'x', description: 'd', when: 'on-skill-invoke:ecc:tdd' },
    { name: 'always', command: 'x', description: 'd', when: 'always' },
  ];
  const files = { 'poll.sh': '', 'skills/deploy/SKILL.md': md('deploy') };
  for (const g of [
    build({ ...files, [PLUGIN]: manifest(), 'monitors/monitors.json': JSON.stringify(list) }),
    build({ ...files, [PLUGIN]: manifest({ experimental: { monitors: list } }) }),
    build({ ...files, [PLUGIN]: manifest({ experimental: { monitors: './m.json' } }), 'm.json': JSON.stringify(list) }),
  ]) {
    assert.deepEqual(names(g, 'monitor'), ['always', 'bad', 'far', 'log']);
    assert.deepEqual(edges(g).sort(), ['far > uses-skill > ecc:tdd (declared)', 'log > runs > poll.sh (link)', 'log > uses-skill > deploy (declared)']);
    assert.deepEqual(codes(g, 'unknown-skill'), ['Unknown skill "gone" in "when"']);
  }
  assert.equal(codes(build({ [PLUGIN]: manifest(), 'monitors/monitors.json': '{}' }), 'invalid-json').length, 1);
});

test('commands written in the manifest', () => {
  const root = project({
    [PLUGIN]: JSON.stringify({
      name: 'plug',
      commands: {
        status: { source: './src/s.md', description: 'from the manifest' },
        about: { content: 'First line.\n\nRun /status and the big-skill skill, then ${CLAUDE_PLUGIN_ROOT}/gone.sh', description: 'd' },
        lost: { source: './no.md' },
      },
    }, null, 2),
    'src/s.md': 'Status',
    'skills/big-skill/SKILL.md': md('big-skill'),
  });
  const g = scan(root);
  assert.deepEqual(names(g, 'command'), ['about', 'status']);
  assert.equal(nodeOf(g, 'command', 'status').description, 'from the manifest');
  const about = nodeOf(g, 'command', 'about');
  assert.equal(about.file, path.join(root, PLUGIN));
  assert.deepEqual(edges(g).sort(), ['about > invokes > status (link)', 'about > uses-skill > big-skill (mention)']);
  assert.ok(about.line! > 0 && g.edges.filter(e => e.source === about.id).every(e => e.line === about.line), 'everything is on the line of the command');
  assert.deepEqual(codes(g, 'broken-path').sort(), ['"${CLAUDE_PLUGIN_ROOT}/gone.sh" does not exist', '"./no.md" does not exist'].sort());
});

test('dependencies connect plugins', () => {
  const g = build({
    ['a/' + PLUGIN]: JSON.stringify({ name: 'a', dependencies: ['b', 'c@market', { name: 'd', version: '1' }, 'a', 7] }),
    ['b/' + PLUGIN]: '{"name":"b"}',
  });
  assert.deepEqual(edges(g).sort(), ['a > depends-on > b (declared)', 'a > depends-on > c (declared)', 'a > depends-on > d (declared)']);
  assert.deepEqual(names(g, 'external'), ['c', 'd']);
  assert.deepEqual(g.problems, []);
  const m = toMermaid(g);
  assert.equal(m.split('-->|depends-on|').length, 4);
});

test('hooks and MCP servers may mix paths and objects', () => {
  const stop = (command: string) => ({ Stop: [{ hooks: [{ type: 'command', command }] }] });
  const g = build({
    [PLUGIN]: manifest({ hooks: ['./h.json', stop('echo one'), stop('echo two')], mcpServers: ['./m.json', { two: { command: 'x' } }] }),
    'h.json': JSON.stringify({ hooks: stop('echo file') }),
    'm.json': '{"mcpServers":{"one":{"command":"x"}}}',
  });
  assert.deepEqual(g.nodes.filter(n => n.kind === 'hook').map(n => n.description).sort(), ['echo file', 'echo one', 'echo two']);
  assert.deepEqual(names(g, 'mcp'), ['one', 'two']);
});

test('manifest paths replace the default folder, except for skills', () => {
  const meta = (name: string) => `export const meta = {\n  name: '${name}',\n}`;
  const monitor = (name: string) => [{ name, command: 'x', description: 'd' }];
  const g = build({
    [PLUGIN]: manifest({
      commands: ['./extra/'], agents: ['./more/new.md'], skills: './skills2/', outputStyles: './styles/', workflows: './flows/',
      experimental: { monitors: monitor('new') },
    }),
    'commands/old.md': md('old'), 'commands/sub/agents/old.md': md('old'), 'extra/new.md': md('new'),
    'agents/old.md': md('old'), 'more/new.md': md('new'),
    'skills/one/SKILL.md': md('one'), 'skills2/two/SKILL.md': md('two'),
    'output-styles/old.md': md('old'), 'styles/new.md': md('new'),
    'workflows/old.js': meta('old'), 'flows/new.js': meta('new'),
    'monitors/monitors.json': JSON.stringify(monitor('old')),
  });
  for (const kind of ['command', 'agent', 'style', 'workflow', 'monitor']) { assert.deepEqual(names(g, kind), ['new'], kind); }
  assert.deepEqual(names(g, 'skill'), ['one', 'two']);
  assert.equal(codes(g, 'default-folder-ignored').length, 5);
  assert.deepEqual(g.problems.filter(p => p.severity !== 'info'), []);
});

test('a manifest that names the default folder ignores nothing', () => {
  const g = build({ [PLUGIN]: manifest({ commands: ['./commands/', './extra/'] }), 'commands/a.md': md('a'), 'extra/b.md': md('b') });
  assert.deepEqual(names(g, 'command'), ['a', 'b']);
  assert.deepEqual(g.problems, []);
  const one = build({ [PLUGIN]: manifest({ commands: './commands/a.md' }), 'commands/a.md': md('a'), 'commands/b.md': md('b') });
  assert.deepEqual(names(one, 'command'), ['a']);
  assert.match(codes(one, 'default-folder-ignored')[0], /ignores 1 file in the default "commands\/" folder/);
});

test('CLAUDE.md in a plugin is not loaded', () => {
  const g = build({ [PLUGIN]: manifest(), 'CLAUDE.md': 'x', 'sub/CLAUDE.md': 'x' });
  assert.deepEqual(names(g, 'rule'), ['CLAUDE.md', 'sub/CLAUDE.md']);
  assert.equal(codes(g, 'plugin-claude-md').length, 1);
  assert.deepEqual(codes(build({ [PLUGIN]: manifest(), 'CLAUDE.md': 'x', '.claude/settings.json': '{}' }), 'plugin-claude-md'), []);
  assert.deepEqual(codes(build({ '.claude/settings.json': '{}', 'CLAUDE.md': 'x' }), 'plugin-claude-md'), []);
});

test('invalid frontmatter is the only problem reported for a file', () => {
  const bad = '---\nname: x\ndescription: a: b: c\n---\n';
  const g = build({ '.claude/agents/x.md': bad, '.claude/skills/x/SKILL.md': bad, '.claude/commands/x.md': bad });
  assert.deepEqual(g.problems.map(p => p.code), ['invalid-frontmatter', 'invalid-frontmatter', 'invalid-frontmatter']);
});

test('a double colon gets a suggestion when one colon would work', () => {
  const g = build({
    [PLUGIN]: manifest(), 'agents/one.md': md('one'),
    'commands/go.md': md('go', 'subagent_type: "plug::one"\nsubagent_type: "plug::two"'),
  });
  assert.deepEqual(codes(g, 'unknown-agent'), ['Unknown agent "plug::one" in subagent_type. Did you mean "plug:one"?', 'Unknown agent "plug::two" in subagent_type']);
});

test('placeholder links are not broken links', () => {
  const g = build({ '.claude/settings.json': '{}', 'CLAUDE.md': '[Title](URL) [a](YOUR_LINK) [b](README.md) [c](DOCS/x) [d](LICENSE)', LICENSE: '' });
  assert.equal(codes(g, 'broken-link').length, 2);
  assert.deepEqual(edges(g), ['CLAUDE.md > references > LICENSE (link)']);
});

test('Mermaid class names are not keywords', () => {
  const m = toMermaid(build({ [PLUGIN]: manifest(), 'output-styles/a.md': md('a') }));
  assert.ok(m.includes('classDef kind-style ') && !/(classDef|class \S+) style\b/.test(m));
});

test('hook arguments are scanned', () => {
  const g = build({
    [PLUGIN]: manifest(), 'a.js': '',
    'hooks/hooks.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/a.js', '${CLAUDE_PLUGIN_ROOT}/gone.js'] }] }] } }),
  });
  assert.deepEqual(edges(g), ['Stop > runs > a.js (link)']);
  assert.equal(codes(g, 'broken-path').length, 1);
});

test('MCP bundles are servers, not broken JSON', () => {
  const g = build({ [PLUGIN]: manifest({ mcpServers: ['./b.mcpb', 'https://x.y/z.mcpb'] }), 'b.mcpb': 'PK' });
  assert.deepEqual(names(g, 'mcp'), ['b', 'z']);
  assert.deepEqual(g.problems, []);
});

test('plugin agents in subfolders have a longer name', () => {
  const g = build({
    [PLUGIN]: manifest(), 'agents/review/a.md': md('audit'), 'agents/deploy/a.md': md('audit'),
    'commands/go.md': md('go', 'subagent_type: "plug:review:audit"\nsubagent_type: "plug:deploy:audit"'),
  });
  assert.deepEqual(g.problems, []);
  assert.equal(edges(g).length, 2);
  assert.equal(codes(build({ [PLUGIN]: manifest(), 'agents/a.md': md('x'), 'agents/b.md': md('x') }), 'duplicate-name').length, 1);
});

test('two manifest commands may share a file', () => {
  const g = build({ [PLUGIN]: manifest({ commands: { a: { source: './s.md', description: 'd' }, b: { source: './s.md', description: 'd' } } }), 's.md': 'x' });
  assert.deepEqual(names(g, 'command'), ['a', 'b']);
});

test('missing manifest paths are reported', () => {
  const g = build({ [PLUGIN]: manifest({ commands: './nope/', hooks: ['./no.json', {}], experimental: { monitors: './m.json' } }) });
  assert.deepEqual(codes(g, 'broken-path'), ['"./nope/" in "commands" does not exist', '"./no.json" in "hooks" does not exist', '"./m.json" in "monitors" does not exist']);
});

test('a skill at the root of a plugin has no folder to match', () => {
  assert.deepEqual(build({ [PLUGIN]: manifest(), 'SKILL.md': md('any') }).problems, []);
});

test('paths that stand for several files are not missing', () => {
  const r = '${CLAUDE_PLUGIN_ROOT}/s/f-';
  const g = build({ [PLUGIN]: manifest(), 'skills/a/SKILL.md': md('a', `${r}<name>.md ${r}{x}.md ${r}*.md ${r}$X.md\n[${r}1.md](${r}1.md)`) });
  assert.deepEqual(codes(g, 'broken-path'), ['"${CLAUDE_PLUGIN_ROOT}/s/f-1.md" does not exist']);
});

test('a code block is only closed by its own marks', () => {
  const g = build({ '.claude/skills/a/SKILL.md': md('a', '````md\n```\n[x](gone.md)\n```\n````\n~~~\n```\n~~~\n```x```\n[z](real.md)') });
  assert.deepEqual(codes(g, 'broken-link'), ['Link target "real.md" does not exist']);
});

test('links with brackets, spaces and single-quoted titles', () => {
  const g = build({
    '.claude/skills/a/b(1).md': '', '.claude/skills/a/my file.md': '',
    '.claude/skills/a/SKILL.md': md('a', "[x](b(1).md) [y](<my file.md>) [z](gone.md 'T') [t]({url(name)})"),
  });
  assert.deepEqual(codes(g, 'broken-link'), ['Link target "gone.md" does not exist']);
  assert.equal(edges(g).length, 2);
});

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { splitList } from '../src/frontmatter';
import { buildGraph } from '../src/graphBuilder';
import { toMermaid } from '../src/mermaid';

/** A small plugin with every kind of connection, written to a temporary folder. */
const FILES: Record<string, string> = {
  '.claude-plugin/plugin.json': `{
  "name": "demo-plugin",
  "version": "1.0.0",
  "description": "A small plugin that exercises every kind of connection PluginMap finds."
}
`,
  '.mcp.json': `{
  "mcpServers": {
    "github": { "type": "http", "url": "https://example.com/mcp" }
  }
}
`,
  'agents/code-reviewer.md': `---
name: code-reviewer
description: Reviews code changes.
tools: Read, Grep, mcp__github__get_pull_request
skills: changelog, deploy-helper
---
Review the change. Hand failing tests to test-runner.
`,
  'agents/test-runner.md': `---
name: test-runner
description: Runs the tests.
tools: Bash
---
Run the tests, then summarise them with pdf-report.
`,
  'CLAUDE.md': `# Demo plugin

Follow the project conventions: @docs/conventions.md
`,
  'commands/release.md': `---
description: Cut a release
---
# Release

Use the changelog skill to write the entry.
`,
  'commands/review.md': `---
description: Review the current branch
argument-hint: "[branch]"
---
# Review

Start a task with subagent_type: "code-reviewer".
When it passes, suggest /release to the user.
`,
  'docs/conventions.md': `# Conventions
`,
  'hooks/hooks.json': `{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Write|Edit",
        "hooks": [{ "type": "command", "command": "bash \\"\${CLAUDE_PLUGIN_ROOT}/scripts/format.sh\\"" }]
      }
    ]
  }
}
`,
  'scripts/format.sh': `#!/usr/bin/env bash
echo "formatted"
`,
  'skills/changelog/SKILL.md': `---
name: changelog
description: Writes changelog entries.
---
# Changelog

Check the entry against [the checklist](checklist.md).
`,
  'skills/pdf-report/references/format.md': `# Format
`,
  'skills/pdf-report/scripts/build.py': `print("built")
`,
  'skills/pdf-report/SKILL.md': `---
name: pdf-report
description: Builds a PDF report from test results.
---
# PDF report

Read [the format](references/format.md), then run \`scripts/build.py\`.
`,
  'skills/unused-skill/SKILL.md': `---
name: unused-skill
description: Nothing refers to this one, so it is reported as an orphan.
---
# Unused
`,
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginmap-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
for (const [name, text] of Object.entries(FILES)) {
  const f = path.join(root, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}
const graph = buildGraph({ roots: [root], homeDir: path.join(root, 'no-home'), reportOrphans: true });

const node = (kind: string, name: string) => {
  const n = graph.nodes.find(x => x.kind === kind && x.name === name);
  assert.ok(n, `expected ${kind} "${name}"`);
  return n;
};
const edge = (from: string, kind: string, to: string) =>
  graph.edges.find(e => e.source === from && e.kind === kind && e.target === to);
const problem = (code: string, text: string) =>
  graph.problems.find(p => p.code === code && p.message.includes(text));

test('splitList handles commas, spaces and parentheses', () => {
  assert.deepEqual(splitList('Read, Grep, Bash(git add:*, git commit:*)'), ['Read', 'Grep', 'Bash(git add:*, git commit:*)']);
  assert.deepEqual(splitList('Read Grep Bash(npm run test)'), ['Read', 'Grep', 'Bash(npm run test)']);
  assert.deepEqual(splitList(['a', 'b, c']), ['a', 'b', 'c']);
  assert.deepEqual(splitList(undefined), []);
});

test('finds the plugin and its components', () => {
  assert.equal(node('plugin', 'demo-plugin').meta.version, '1.0.0');
  for (const s of ['pdf-report', 'changelog', 'unused-skill']) { node('skill', s); }
  for (const a of ['code-reviewer', 'test-runner']) { node('agent', a); }
  for (const c of ['review', 'release']) { node('command', c); }
  node('mcp', 'github');
  node('rule', 'CLAUDE.md');
  assert.ok(graph.nodes.some(n => n.kind === 'hook' && n.name === 'PostToolUse · Write|Edit'));
});

test('declared connections from frontmatter', () => {
  const reviewer = node('agent', 'code-reviewer');
  assert.equal(edge(reviewer.id, 'uses-skill', node('skill', 'changelog').id)?.confidence, 'declared');
  assert.equal(edge(reviewer.id, 'uses-mcp', node('mcp', 'github').id)?.confidence, 'declared');
  assert.ok(edge(reviewer.id, 'uses-tool', 'tool:Grep'));
});

test('explicit links: subagent_type, /command, @import, plugin root, relative paths', () => {
  const review = node('command', 'review');
  assert.equal(edge(review.id, 'delegates', node('agent', 'code-reviewer').id)?.confidence, 'link');
  assert.equal(edge(review.id, 'invokes', node('command', 'release').id)?.confidence, 'link');

  const linksTo = (source: string, kind: string, end: string) =>
    graph.edges.some(e => e.source === source && e.kind === kind && e.target.endsWith(end));
  assert.ok(linksTo(node('rule', 'CLAUDE.md').id, 'references', 'conventions.md'));
  const hook = node('hook', 'PostToolUse · Write|Edit');
  assert.ok(linksTo(hook.id, 'runs', 'format.sh'));
  assert.ok(edge(hook.id, 'uses-tool', 'tool:Write'));
  const pdf = node('skill', 'pdf-report');
  assert.ok(linksTo(pdf.id, 'references', 'format.md'));
  assert.ok(linksTo(pdf.id, 'runs', 'build.py'));
});

test('mentions in plain text', () => {
  const runner = node('agent', 'test-runner');
  assert.equal(edge(node('agent', 'code-reviewer').id, 'delegates', runner.id)?.confidence, 'mention');
  assert.ok(edge(runner.id, 'uses-skill', node('skill', 'pdf-report').id));
  // "changelog" has no hyphen, so it needs the word "skill" on the same line.
  assert.ok(edge(node('command', 'release').id, 'uses-skill', node('skill', 'changelog').id));
});

test('problems', () => {
  assert.ok(problem('unknown-skill', 'deploy-helper'), 'unknown skill reported');
  assert.ok(problem('broken-link', 'checklist.md'), 'broken link reported');
  const orphans = graph.problems.filter(p => p.code === 'orphan');
  assert.equal(orphans.find(p => p.nodeId === node('skill', 'unused-skill').id)?.severity, 'info');
  assert.ok(!orphans.some(p => p.nodeId === node('skill', 'changelog').id));
});

test('line numbers point at the reference', () => {
  assert.equal(edge(node('command', 'review').id, 'invokes', node('command', 'release').id)?.line, 7);
  assert.equal(problem('unknown-skill', 'deploy-helper')?.line, 4);
});

test('mermaid export', () => {
  const m = toMermaid(graph);
  assert.ok(m.startsWith('flowchart LR'));
  assert.ok(m.includes('subgraph'));
  assert.ok(m.includes('"code-reviewer"'));
});

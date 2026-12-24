import assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import { buildGraph } from '../src/graphBuilder';

// Compiled to out/test, so go back up to the repository.
const demo = path.resolve(__dirname, '..', '..', 'examples', 'demo-workspace');
const graph = buildGraph({ roots: [demo], homeDir: path.join(demo, 'no-home') });

test('the demo project has no problems', () => {
  assert.deepEqual(graph.problems.map(p => `${p.file}: ${p.message}`), []);
});

test('the demo project has the components its README lists', () => {
  const count = (kind: string) => graph.nodes.filter(n => n.kind === kind).length;
  assert.deepEqual(
    ['skill', 'agent', 'command', 'hook', 'mcp', 'rule'].map(count),
    [4, 3, 3, 2, 1, 1]);
});

test('everything in the demo project is connected in one group', () => {
  // The graph hides tools at first, so they do not count as a connection.
  const links = graph.edges.filter(e => e.kind !== 'contains' && e.kind !== 'uses-tool');
  const reached = new Set([links[0].source]);
  for (let size = 0; size !== reached.size;) {
    size = reached.size;
    for (const e of links) {
      if (reached.has(e.source) || reached.has(e.target)) { reached.add(e.source).add(e.target); }
    }
  }
  assert.deepEqual(graph.nodes.filter(n => n.kind !== 'project' && n.kind !== 'tool' && !reached.has(n.id)).map(n => n.name), []);
});

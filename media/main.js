/* global acquireVsCodeApi, cytoscape */
(function () {
  'use strict';

  // @ts-ignore provided by VS Code
  const vscode = acquireVsCodeApi();
  const ownScript = /** @type {HTMLScriptElement} */ (document.currentScript);

  const KINDS = {
    plugin: { label: 'Plugins', color: '#8b5cf6', shape: 'round-hexagon', size: 46 },
    project: { label: 'Projects', color: '#a78bfa', shape: 'round-hexagon', size: 42 },
    command: { label: 'Commands', color: '#f59e0b', shape: 'round-tag', size: 32 },
    agent: { label: 'Agents', color: '#3b82f6', shape: 'ellipse', size: 36 },
    skill: { label: 'Skills', color: '#22c55e', shape: 'round-rectangle', size: 32 },
    workflow: { label: 'Workflows', color: '#eab308', shape: 'round-pentagon', size: 32 },
    hook: { label: 'Hooks', color: '#ef4444', shape: 'round-diamond', size: 32 },
    monitor: { label: 'Monitors', color: '#f97316', shape: 'diamond', size: 32 },
    mcp: { label: 'MCP servers', color: '#06b6d4', shape: 'barrel', size: 32 },
    lsp: { label: 'LSP servers', color: '#14b8a6', shape: 'barrel', size: 32 },
    rule: { label: 'Rules & memory', color: '#94a3b8', shape: 'rectangle', size: 28 },
    style: { label: 'Output styles', color: '#d946ef', shape: 'rectangle', size: 28 },
    file: { label: 'Files', color: '#a8a29e', shape: 'round-rectangle', size: 20 },
    tool: { label: 'Tools', color: '#ec4899', shape: 'round-triangle', size: 22 },
    external: { label: 'External', color: '#64748b', shape: 'ellipse', size: 28 },
  };
  const KIND_ORDER = Object.keys(KINDS);
  const EDGE_COLORS = {
    contains: '#8a8a8a', 'uses-skill': '#22c55e', delegates: '#3b82f6', invokes: '#f59e0b',
    'uses-mcp': '#06b6d4', 'uses-tool': '#ec4899', references: '#a8a29e', runs: '#ef4444', 'depends-on': '#8b5cf6',
  };
  const SCOPE_KINDS = new Set(['plugin', 'project']);
  const HIDDEN_META = new Set(['declaredName', 'problems', 'dir', 'scopeKind', 'relPath', 'commands']);

  const defaults = {
    view: 'network',
    kinds: { tool: false },
    conf: { declared: true, link: true, mention: true },
    contains: true,
    focusMode: false,
    depth: 1,
  };
  const saved = vscode.getState() || {};
  const state = {
    ...defaults, ...saved,
    kinds: { ...defaults.kinds, ...(saved.kinds || {}) },
    conf: { ...defaults.conf, ...(saved.conf || {}) },
  };

  /** @type {{nodes: any[], edges: any[], problems: any[]}} */
  let graph = { nodes: [], edges: [], problems: [] };
  /** @type {Map<string, any>} */
  let byId = new Map();
  /** @type {any} */
  let cy = null;
  /** @type {string | null} */
  let selected = null;
  /** @type {Map<string, number>} */
  let degree = new Map();
  /** The Explore view while it is open. @type {any} */
  let explore = null;
  const exploreState = { id: null, dir: 'both', depth: 1, query: '', back: [] };

  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

  /** Small DOM helper. */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) { continue; }
      if (k.startsWith('on')) { el.addEventListener(k.slice(2), v); }
      else if (k === 'style') { el.setAttribute('style', v); }
      else { el.setAttribute(k, v === true ? '' : String(v)); }
    }
    for (const c of children.flat(Infinity)) {
      if (c === undefined || c === null || c === false) { continue; }
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function save() {
    vscode.setState({ view: state.view, kinds: state.kinds, conf: state.conf, contains: state.contains, focusMode: state.focusMode, depth: state.depth });
  }

  function themeColors() {
    const css = getComputedStyle(document.body);
    const v = (/** @type {string} */ name, /** @type {string} */ fallback) => css.getPropertyValue(name).trim() || fallback;
    return {
      fg: v('--vscode-editor-foreground', '#cccccc'),
      bg: v('--vscode-editor-background', '#1e1e1e'),
      accent: v('--vscode-focusBorder', '#0078d4'),
      error: v('--vscode-editorError-foreground', '#f14c4c'),
      match: v('--vscode-editor-findMatchBorder', '#facc15'),
    };
  }

  // ------------------------------------------------------------------ filtering

  function visible() {
    const nodes = graph.nodes.filter(n => state.kinds[n.kind] !== false);
    const ids = new Set(nodes.map(n => n.id));
    let edges = graph.edges.filter(e =>
      ids.has(e.source) && ids.has(e.target) &&
      // Membership has its own switch, so the certainty filters leave it alone.
      (e.kind === 'contains' ? state.contains || state.view === 'clusters' : state.conf[e.confidence] !== false));

    // Explore follows connections itself.
    if (state.focusMode && state.view !== 'explore' && selected && ids.has(selected)) {
      const fromScope = SCOPE_KINDS.has(byId.get(selected)?.kind);
      const walk = edges.filter(e => fromScope || e.kind !== 'contains');
      const keep = new Set([selected]);
      let frontier = new Set([selected]);
      for (let d = 0; d < state.depth; d++) {
        const next = new Set();
        for (const e of walk) {
          if (frontier.has(e.source) && !keep.has(e.target)) { keep.add(e.target); next.add(e.target); }
          if (frontier.has(e.target) && !keep.has(e.source)) { keep.add(e.source); next.add(e.source); }
        }
        frontier = next;
      }
      // Keep the plugin boxes in the clusters view.
      if (state.view === 'clusters') {
        for (const id of [...keep]) {
          const n = byId.get(id);
          const scope = n && graph.nodes.find(s => SCOPE_KINDS.has(s.kind) && s.scopeId === n.scopeId);
          if (scope) { keep.add(scope.id); }
        }
      }
      return { nodes: nodes.filter(n => keep.has(n.id)), edges: edges.filter(e => keep.has(e.source) && keep.has(e.target)) };
    }
    return { nodes, edges };
  }

  // ---------------------------------------------------------------- cytoscape

  function elements(nodes, edges, compound) {
    const parentOf = new Map();
    if (compound) {
      for (const e of edges) { if (e.kind === 'contains') { parentOf.set(e.target, e.source); } }
    }
    const els = [];
    for (const n of nodes) {
      const k = KINDS[n.kind] || KINDS.file;
      /** @type {Record<string, any>} */
      const data = { id: n.id, label: n.name, kind: n.kind, color: k.color, shape: k.shape, size: k.size, problems: Number((n.meta && n.meta.problems) || 0) };
      const parent = parentOf.get(n.id);
      if (parent) { data.parent = parent; }
      els.push({ group: 'nodes', data });
    }
    for (const e of edges) {
      if (compound && e.kind === 'contains') { continue; }
      els.push({ group: 'edges', data: { id: e.id, source: e.source, target: e.target, kind: e.kind, confidence: e.confidence, color: EDGE_COLORS[e.kind] || '#8a8a8a' } });
    }
    return els;
  }

  function style() {
    const c = themeColors();
    return [
      {
        selector: 'node', style: {
          'background-color': 'data(color)', shape: 'data(shape)', width: 'data(size)', height: 'data(size)',
          label: 'data(label)', color: c.fg, 'font-size': 11, 'text-valign': 'bottom', 'text-halign': 'center',
          'text-margin-y': 4, 'text-wrap': 'ellipsis', 'text-max-width': '150px', 'min-zoomed-font-size': 7,
          'text-outline-color': c.bg, 'text-outline-width': 2, 'border-width': 0,
        },
      },
      { selector: 'node[kind = "external"]', style: { 'background-opacity': 0.25, 'border-width': 2, 'border-style': 'dashed', 'border-color': 'data(color)' } },
      { selector: 'node[problems > 0]', style: { 'border-width': 3, 'border-color': c.error } },
      {
        selector: 'node:parent', style: {
          shape: 'round-rectangle', 'background-color': 'data(color)', 'background-opacity': 0.07,
          'border-width': 1.5, 'border-color': 'data(color)', 'border-opacity': 0.6,
          'text-valign': 'top', 'text-margin-y': -6, 'font-weight': 'bold', 'font-size': 13, padding: '18px',
        },
      },
      {
        selector: 'edge', style: {
          width: 1.6, 'line-color': 'data(color)', 'target-arrow-color': 'data(color)', 'target-arrow-shape': 'triangle',
          'curve-style': 'bezier', 'arrow-scale': 0.9, opacity: 0.8,
        },
      },
      { selector: 'edge[confidence = "link"]', style: { 'line-style': 'dashed' } },
      { selector: 'edge[confidence = "mention"]', style: { 'line-style': 'dotted', width: 1.3 } },
      { selector: 'edge[kind = "contains"]', style: { 'target-arrow-shape': 'none', opacity: 0.28, width: 1 } },
      { selector: '.faded', style: { opacity: 0.1 } },
      { selector: 'node.hl', style: { opacity: 1 } },
      {
        selector: 'edge.hl', style: {
          opacity: 1, width: 2.6, label: 'data(kind)', 'font-size': 9, color: c.fg, 'text-rotation': 'autorotate',
          'text-background-color': c.bg, 'text-background-opacity': 0.85, 'text-background-padding': '2px',
        },
      },
      { selector: 'node.selected', style: { 'border-width': 4, 'border-color': c.accent } },
      { selector: 'node.match', style: { 'border-width': 4, 'border-color': c.match } },
    ];
  }

  function layout(view) {
    switch (view) {
      case 'hierarchy': {
        const roots = cy.nodes().filter(n => SCOPE_KINDS.has(n.data('kind')));
        return { name: 'breadthfirst', directed: true, roots: roots.length ? roots : undefined, spacingFactor: 1.2, padding: 30, animate: false };
      }
      case 'radial':
        return { name: 'concentric', concentric: n => n.degree(false), levelWidth: () => 2, minNodeSpacing: 26, padding: 30, animate: false };
      case 'lanes': {
        const present = KIND_ORDER.filter(k => cy.nodes().some(n => n.data('kind') === k));
        const positions = {};
        present.forEach((k, col) => {
          cy.nodes().filter(n => n.data('kind') === k)
            .sort((a, b) => String(a.data('label')).localeCompare(String(b.data('label'))))
            .forEach((n, row) => { positions[n.id()] = { x: col * 230, y: row * 74 }; });
        });
        return { name: 'preset', positions: n => positions[n.id()], padding: 40 };
      }
      default:
        return {
          name: 'cose', animate: false, randomize: true, padding: 30, componentSpacing: 90,
          nodeRepulsion: () => 9000, idealEdgeLength: () => 95, nestingFactor: 1.2, gravity: 0.3, numIter: 1500,
        };
    }
  }

  /**
   * Clusters view: rings inside each box, the boxes packed in rows.
   * A force layout (cose) is the wrong tool here: connections between plugins
   * pull boxes on top of each other, and components with no connections inside
   * a box (often most commands) collapse into a pile. Instead, each box puts its
   * most connected components in the middle and the rest on rings around them,
   * so lines run through open space rather than through other nodes. Each ring
   * is ordered by kind then name, and the picture is the same on every redraw.
   * Nodes in no box form one more group.
   */
  function layoutClusters() {
    const GAP = 80, PAD = 18, TITLE = 30;
    const byKindThenName = (a, b) =>
      KIND_ORDER.indexOf(a.data('kind')) - KIND_ORDER.indexOf(b.data('kind')) ||
      String(a.data('label')).localeCompare(String(b.data('label')));

    const groups = cy.nodes(':parent').map(p => p.children());
    const loose = cy.nodes().filter(n => n.isOrphan() && !n.isParent());
    if (loose.nonempty()) { groups.push(loose); }

    const items = groups.map(g => {
      const nodes = g.sort(byKindThenName);
      if (nodes.length === 1) {
        nodes.position({ x: 0, y: 0 });
      } else {
        // One circle: a straight line between two nodes on a circle never runs
        // through a third. A clear hub (4+ connections, twice any other) goes
        // in the middle, so the lines to it fan out like spokes.
        const [first, second] = nodes.map(n => n.degree(false)).sort((a, b) => b - a);
        const hub = first >= 4 && first >= 2 * second ? nodes.max(n => n.degree(false)).ele.id() : null;
        nodes.layout({
          name: 'concentric', fit: false, animate: false, avoidOverlap: true, nodeDimensionsIncludeLabels: true,
          minNodeSpacing: 24, startAngle: 1.5 * Math.PI, concentric: n => (n.id() === hub ? 2 : 1), levelWidth: () => 1,
        }).run();
      }
      const bb = nodes.boundingBox({ includeLabels: true });
      return { nodes, bb, w: bb.w + 2 * PAD, h: bb.h + 2 * PAD + TITLE };
    });

    // Pack the groups left to right in rows, tallest first.
    const area = items.reduce((sum, it) => sum + (it.w + GAP) * (it.h + GAP), 0);
    const rowWidth = Math.max(Math.sqrt(area) * 1.4, ...items.map(it => it.w));
    items.sort((a, b) => b.h - a.h);
    let x = 0, y = 0, rowHeight = 0;
    for (const it of items) {
      if (x > 0 && x + it.w > rowWidth) { x = 0; y += rowHeight + GAP; rowHeight = 0; }
      it.nodes.shift({ x: x + PAD - it.bb.x1, y: y + PAD + TITLE - it.bb.y1 });
      x += it.w + GAP;
      rowHeight = Math.max(rowHeight, it.h);
    }
    cy.fit(undefined, 30);
  }

  /** @param {{keepPositions?: boolean}} [opts] */
  function render(opts = {}) {
    updateToolbar();
    const { nodes, edges } = visible();
    const empty = graph.nodes.length === 0;
    $('empty').hidden = !empty;
    const isMatrix = state.view === 'matrix';
    const isExplore = state.view === 'explore';
    const noCanvas = isMatrix || isExplore;
    $('cy').hidden = noCanvas || empty;
    $('matrix').hidden = !isMatrix || empty;
    $('explore').hidden = !isExplore || empty;
    $('focusSection').hidden = isExplore;
    $('png').toggleAttribute('disabled', noCanvas);
    $('fit').toggleAttribute('disabled', noCanvas);

    if (noCanvas && cy) { cy.destroy(); cy = null; }
    if (!isExplore && explore) { explore.dispose(); explore = null; }
    if (isExplore) {
      renderExplore();
    } else if (isMatrix) {
      renderMatrix(nodes, edges);
    } else {
      renderGraph(nodes, edges, opts.keepPositions === true);
    }
    showDetails();
    updateStats(nodes, edges);
  }

  function renderGraph(nodes, edges, keepPositions) {
    /** @type {Record<string, {x:number,y:number}>} */
    const previous = {};
    if (cy && keepPositions) { cy.nodes().forEach(n => { previous[n.id()] = { ...n.position() }; }); }
    const pan = cy && keepPositions ? cy.pan() : null;
    const zoom = cy && keepPositions ? cy.zoom() : null;
    if (cy) { cy.destroy(); }

    // @ts-ignore global from cytoscape.min.js
    cy = cytoscape({
      container: $('cy'),
      elements: elements(nodes, edges, state.view === 'clusters'),
      style: style(),
      wheelSensitivity: 0.25,
      minZoom: 0.1,
      maxZoom: 3,
    });

    const reuse = keepPositions && nodes.length > 0 && nodes.every(n => previous[n.id]);
    if (reuse && state.view !== 'clusters') {
      cy.layout({ name: 'preset', positions: n => previous[n.id()], fit: false }).run();
      if (pan && zoom) { cy.zoom(zoom); cy.pan(pan); }
    } else if (state.view === 'clusters') {
      layoutClusters();
    } else {
      cy.layout(layout(state.view)).run();
    }

    // Focus mode redraws the graph on every selection. Redrawing on the first
    // tap would lose the second tap of a double-click, so wait for 'onetap'.
    cy.on('tap', 'node', evt => {
      if (!state.focusMode) { select(evt.target.id()); return; }
      selected = evt.target.id();
      highlight();
      showDetails();
    });
    cy.on('onetap', 'node', evt => { if (state.focusMode) { select(evt.target.id()); } });
    cy.on('tap', evt => { if (evt.target === cy) { select(null); } });
    cy.on('dbltap', 'node', evt => {
      const id = evt.target.id();
      openNode(id);
      if (state.focusMode) { select(id); }
    });
    highlight();
    applySearch();
  }

  function highlight() {
    if (!cy) { return; }
    cy.elements().removeClass('faded hl selected');
    if (!selected) { return; }
    const n = cy.getElementById(selected);
    if (n.empty()) { return; }
    const hood = n.closedNeighborhood();
    cy.elements().not(hood).not(':parent').addClass('faded');
    hood.addClass('hl');
    n.addClass('selected');
  }

  // ------------------------------------------------------------------- matrix

  function renderMatrix(nodes, edges) {
    const box = $('matrix');
    box.replaceChildren();
    const order = (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name);
    const real = edges.filter(e => e.kind !== 'contains');
    const sources = new Set(real.map(e => e.source));
    const targets = new Set(real.map(e => e.target));
    const rows = nodes.filter(n => sources.has(n.id)).sort(order).slice(0, 250);
    const cols = nodes.filter(n => targets.has(n.id)).sort(order).slice(0, 250);
    if (!rows.length || !cols.length) {
      box.append(h('p', { class: 'note' }, 'No connections to show with the current filters.'));
      return;
    }
    /** @type {Map<string, any[]>} */
    const cells = new Map();
    for (const e of real) {
      const k = e.source + '\u0000' + e.target;
      const list = cells.get(k);
      if (list) { list.push(e); } else { cells.set(k, [e]); }
    }

    const swatch = n => h('span', { class: 'swatch', style: `background:${(KINDS[n.kind] || KINDS.file).color}` });
    const head = h('tr', {},
      h('th', { class: 'corner' }, h('span', {}, 'from ↓ / to →')),
      cols.map(c => h('th', { class: 'col' + (c.id === selected ? ' sel' : ''), 'data-id': c.id, title: `${c.name} (${c.kind})` },
        h('button', { onclick: () => select(c.id) }, swatch(c), c.name))));
    const body = rows.map(r => h('tr', { class: r.id === selected ? 'sel' : '' },
      h('th', { class: 'row', 'data-id': r.id, title: `${r.name} (${r.kind})` }, h('button', { onclick: () => select(r.id) }, swatch(r), r.name)),
      cols.map(c => {
        const list = cells.get(r.id + '\u0000' + c.id);
        if (!list) { return h('td', { class: c.id === selected ? 'sel' : '' }); }
        const e = list[0];
        const title = list.map(x => `${r.name} → ${c.name}: ${x.kind} (${x.confidence})${x.evidence ? '\n' + x.evidence : ''}`).join('\n\n');
        return h('td', { class: 'hit' + (c.id === selected ? ' sel' : ''), title, onclick: () => openLocation(e.file || r.file, e.line) },
          h('span', { class: `dot ${e.confidence}`, style: `background:${EDGE_COLORS[e.kind] || '#888'}` }));
      })));
    box.append(h('table', {}, h('thead', {}, head), h('tbody', {}, body)));
  }

  // ------------------------------------------------------------------ explore

  /** @type {Promise<any> | undefined} */
  let mermaidLoading;
  /** Mermaid is large, so it is only loaded when Explore first draws something. */
  function loadMermaid() {
    mermaidLoading ??= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.nonce = ownScript.nonce;
      s.src = ownScript.dataset.mermaid || '';
      // @ts-ignore global from mermaid.tiny.js
      s.onload = () => resolve(window.mermaid);
      s.onerror = () => { mermaidLoading = undefined; reject(new Error('Mermaid did not load')); };
      document.head.append(s);
    });
    return mermaidLoading;
  }

  function renderExplore() {
    if (explore) { explore.refresh(); return; }
    // Arriving with a component already open in the details panel: start there.
    if (selected) { exploreState.id = selected; }
    // @ts-ignore global from explore.js
    explore = window.createExplore($('explore'), {
      h, kinds: KINDS, edgeColors: EDGE_COLORS, state: exploreState, visible, select,
      node: id => byId.get(id),
      degree: id => degree.get(id) || 0,
      path: file => file || '',
      selected: () => selected,
      dark: () => ['vscode-dark', 'vscode-high-contrast'].some(c => document.body.classList.contains(c)) && !document.body.classList.contains('vscode-high-contrast-light'),
      copy: text => vscode.postMessage({ type: 'copy', text }),
      library: loadMermaid,
    });
  }

  // ------------------------------------------------------------------ details

  function showDetails() {
    const panel = $('details');
    const n = selected ? byId.get(selected) : undefined;
    if (!n) { panel.hidden = true; panel.replaceChildren(); resizeSoon(); return; }
    const wasHidden = panel.hidden;
    panel.hidden = false;
    const kind = KINDS[n.kind] || KINDS.file;
    const out = graph.edges.filter(e => e.source === n.id && e.kind !== 'contains');
    const inc = graph.edges.filter(e => e.target === n.id && e.kind !== 'contains');
    const problems = graph.problems.filter(p => p.nodeId === n.id);
    const scope = n.scopeId ? graph.nodes.find(x => SCOPE_KINDS.has(x.kind) && x.scopeId === n.scopeId && x.id !== n.id) : undefined;

    const meta = Object.entries(n.meta || {}).filter(([k, v]) => !HIDDEN_META.has(k) && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length));
    const edgeList = (list, dir) => h('ul', { class: 'edges' }, list
      .map(e => ({ e, other: byId.get(dir === 'out' ? e.target : e.source) }))
      .filter(x => x.other)
      .sort((a, b) => a.other.name.localeCompare(b.other.name))
      .map(({ e, other }) => h('li', {},
        h('span', { class: 'swatch', style: `background:${(KINDS[other.kind] || KINDS.file).color}` }),
        h('button', { class: 'link', onclick: () => { select(other.id); centerOn(other.id); } }, other.name),
        h('span', { class: `tag ${e.confidence}`, title: e.evidence || '' }, e.kind),
        e.file ? h('button', { class: 'icon', title: `Go to where this is written${e.evidence ? ':\n' + e.evidence : ''}`, onclick: () => openLocation(e.file, e.line) }, '↗') : null)));

    // replaceChildren would print null as text, so drop the sections that do not apply.
    panel.replaceChildren(...[
      h('div', { class: 'head' },
        h('span', { class: 'badge', style: `background:${kind.color}` }, n.kind),
        h('button', { class: 'icon close', title: 'Close', onclick: () => select(null) }, '×')),
      h('h2', {}, n.name),
      scope ? h('p', { class: 'muted' }, 'in ', h('button', { class: 'link', onclick: () => { select(scope.id); centerOn(scope.id); } }, scope.name)) : null,
      n.description ? h('p', { class: 'desc' }, n.description) : null,
      h('div', { class: 'buttons' },
        n.file ? h('button', { onclick: () => openNode(n.id) }, 'Open file') : null,
        state.view === 'explore' ? null : h('button', { onclick: () => { state.focusMode = !state.focusMode; save(); render(); } }, state.focusMode ? 'Show everything' : 'Neighbours only')),
      meta.length ? h('dl', {}, meta.map(([k, v]) => [h('dt', {}, k), h('dd', {}, Array.isArray(v) ? v.join(', ') : String(v))])) : null,
      problems.length ? h('section', { class: 'problems' }, h('h3', {}, `Problems (${problems.length})`),
        h('ul', {}, problems.map(p => h('li', { class: p.severity },
          h('button', { class: 'link', onclick: () => openLocation(p.file, p.line) }, p.message))))) : null,
      h('section', {}, h('h3', {}, `Uses (${out.length})`), out.length ? edgeList(out, 'out') : h('p', { class: 'muted' }, 'Nothing.')),
      h('section', {}, h('h3', {}, `Used by (${inc.length})`), inc.length ? edgeList(inc, 'in') : h('p', { class: 'muted' }, 'Nothing refers to it.')),
    ].filter(Boolean));
    if (wasHidden) { resizeSoon(); }
  }

  function updateStats(nodes, edges) {
    const components = graph.nodes.filter(n => !SCOPE_KINDS.has(n.kind) && n.kind !== 'tool' && n.kind !== 'file' && n.kind !== 'external').length;
    const connections = graph.edges.filter(e => e.kind !== 'contains').length;
    const count = sev => graph.problems.filter(p => p.severity === sev).length;
    $('stats').replaceChildren(
      h('div', {}, `${components} components`),
      h('div', {}, `${connections} connections`),
      h('div', {}, `${nodes.length} nodes · ${edges.length} lines shown`),
      h('div', { class: count('error') ? 'err' : '' }, `${count('error')} errors · ${count('warning')} warnings · ${count('info')} notes`),
    );
  }

  // ------------------------------------------------------------------ actions

  function select(id) {
    selected = id;
    if (state.view === 'explore') { showDetails(); return; }
    if (state.focusMode || state.view === 'matrix') { render({ keepPositions: !state.focusMode }); return; }
    highlight();
    showDetails();
  }

  function centerOn(id) {
    if (explore) { explore.focus(id); return; }
    if (!cy) { return; }
    const n = cy.getElementById(id);
    if (n.nonempty()) { cy.animate({ center: { eles: n }, duration: 250 }); }
  }

  function openNode(id) {
    const n = byId.get(id);
    if (n && n.file) { openLocation(n.file, n.line); }
  }

  function openLocation(file, line) {
    if (file) { vscode.postMessage({ type: 'open', file, line: line || 0 }); }
  }

  function applySearch() {
    const q = /** @type {HTMLInputElement} */ ($('search')).value.trim().toLowerCase();
    if (cy) {
      cy.nodes().removeClass('match');
      if (q) { cy.nodes().filter(n => String(n.data('label')).toLowerCase().includes(q)).addClass('match'); }
    }
    document.querySelectorAll('#matrix th[data-id]').forEach(th => {
      const n = byId.get(th.getAttribute('data-id') || '');
      th.classList.toggle('match', !!q && !!n && n.name.toLowerCase().includes(q));
    });
  }

  function jumpToSearch() {
    const q = /** @type {HTMLInputElement} */ ($('search')).value.trim().toLowerCase();
    if (!q) { return; }
    const hit = graph.nodes.find(n => n.name.toLowerCase() === q) || graph.nodes.find(n => n.name.toLowerCase().includes(q));
    if (!hit) { return; }
    if (state.kinds[hit.kind] === false) { state.kinds[hit.kind] = true; save(); buildFilters(); render(); }
    // Explore shows the hit itself, so the details panel can stay closed.
    if (!explore) { select(hit.id); }
    centerOn(hit.id);
  }

  let resizeTimer = 0;
  function resizeSoon() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (cy) { cy.resize(); } }, 30);
  }

  // ------------------------------------------------------------------ toolbar

  function buildFilters() {
    const counts = {};
    for (const n of graph.nodes) { counts[n.kind] = (counts[n.kind] || 0) + 1; }
    $('kinds').replaceChildren(...KIND_ORDER.filter(k => counts[k]).map(k => {
      const box = h('input', { type: 'checkbox' });
      /** @type {HTMLInputElement} */ (box).checked = state.kinds[k] !== false;
      box.addEventListener('change', () => { state.kinds[k] = /** @type {HTMLInputElement} */ (box).checked; save(); render(); });
      return h('label', {}, box, h('span', { class: 'swatch', style: `background:${KINDS[k].color}` }), `${KINDS[k].label} `, h('span', { class: 'muted' }, String(counts[k])));
    }));
  }

  function updateToolbar() {
    document.querySelectorAll('[data-view]').forEach(b => {
      const on = b.getAttribute('data-view') === state.view;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('[data-conf]').forEach(el => {
      /** @type {HTMLInputElement} */ (el).checked = state.conf[el.getAttribute('data-conf') || ''] !== false;
    });
    /** @type {HTMLInputElement} */ ($('contains')).checked = state.contains;
    /** @type {HTMLInputElement} */ ($('focusMode')).checked = state.focusMode;
    /** @type {HTMLInputElement} */ ($('depth')).value = String(state.depth);
    $('depthValue').textContent = String(state.depth);
  }

  document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => {
    state.view = b.getAttribute('data-view') || 'network';
    save();
    render();
  }));
  document.querySelectorAll('[data-conf]').forEach(el => el.addEventListener('change', () => {
    state.conf[el.getAttribute('data-conf') || ''] = /** @type {HTMLInputElement} */ (el).checked;
    save();
    render();
  }));
  $('contains').addEventListener('change', e => { state.contains = /** @type {HTMLInputElement} */ (e.target).checked; save(); render(); });
  $('focusMode').addEventListener('change', e => { state.focusMode = /** @type {HTMLInputElement} */ (e.target).checked; save(); render(); });
  $('depth').addEventListener('input', e => { state.depth = Number(/** @type {HTMLInputElement} */ (e.target).value); save(); if (state.focusMode) { render(); } else { updateToolbar(); } });
  $('search').addEventListener('input', applySearch);
  $('search').addEventListener('keydown', e => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') { jumpToSearch(); } });
  $('fit').addEventListener('click', () => { if (cy) { cy.fit(undefined, 30); } });
  $('mermaid').addEventListener('click', () => vscode.postMessage({ type: 'exportMermaid' }));
  $('browser').addEventListener('click', () => vscode.postMessage({ type: 'openReport' }));
  $('png').addEventListener('click', () => {
    if (!cy) { return; }
    const data = cy.png({ full: true, scale: 2, bg: themeColors().bg });
    vscode.postMessage({ type: 'savePng', data });
  });

  new ResizeObserver(() => resizeSoon()).observe($('canvasWrap'));
  // VS Code changes the body class when the theme changes.
  new MutationObserver(() => {
    if (cy) { cy.style(style()); }
    if (explore) { explore.refresh(); }
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

  window.addEventListener('message', ev => {
    const m = ev.data;
    if (m.type === 'graph') {
      const first = graph.nodes.length === 0;
      graph = m.graph;
      byId = new Map(graph.nodes.map(n => [n.id, n]));
      degree = new Map();
      for (const e of graph.edges) {
        if (e.kind === 'contains') { continue; }
        degree.set(e.source, (degree.get(e.source) || 0) + 1);
        degree.set(e.target, (degree.get(e.target) || 0) + 1);
      }
      if (selected && !byId.has(selected)) { selected = null; }
      if (!byId.has(exploreState.id)) { exploreState.id = null; }
      exploreState.back = exploreState.back.filter(id => byId.has(id));
      buildFilters();
      render({ keepPositions: !first });
    } else if (m.type === 'focus') {
      const n = byId.get(m.id);
      if (!n) { return; }
      if (state.kinds[n.kind] === false) { state.kinds[n.kind] = true; save(); buildFilters(); }
      if (!explore) { selected = n.id; }
      render({ keepPositions: true });
      centerOn(n.id);
    }
  });

  updateToolbar();
  vscode.postMessage({ type: 'ready' });
})();

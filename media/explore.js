/**
 * The Explore view: pick one component and see only its connections. Shared by
 * the panel in VS Code (media/main.js) and the browser report.
 *
 * ctx: {
 *   h, kinds, edgeColors          the page's DOM helper and colours
 *   state                         { id, dir, depth, query, back }, kept by the page
 *   visible()                     { nodes, edges } after the page's filters
 *   node(id), degree(id), path(file)
 *   selected(), select(id)        the page's details panel
 *   dark(), copy(text), library() library() resolves to Mermaid
 * }
 */
window.createExplore = function (host, ctx) {
  'use strict';

  const { h, kinds: KINDS, edgeColors: EDGE_COLORS, state: x, visible, select } = ctx;
  const KIND_ORDER = Object.keys(KINDS);
  const kindOf = k => KINDS[k] || KINDS.file;
  const dot = k => h('span', { class: 'kind', style: `background:${kindOf(k).color}` });

  /** More connections than this make an unreadable diagram. */
  const MAX_EXPLORE_EDGES = 300;

  /**
   * The chosen component and what it reaches. Outgoing and incoming
   * connections are followed separately, so "uses" never turns back into the
   * other users of something it reached.
   */
  function neighbourhood(id, dir, depth) {
    // Which plugin something belongs to only matters when a plugin or project is chosen.
    const fromScope = ['plugin', 'project'].includes(ctx.node(id).kind);
    const edges = visible().edges.filter(e => fromScope || e.kind !== 'contains');
    const nodes = new Set([id]);
    const found = new Set();
    const walk = (from, to) => {
      const seen = new Set([id]);
      let frontier = new Set([id]);
      for (let step = 0; step < depth && frontier.size; step++) {
        const next = new Set();
        for (const e of edges) {
          if (!frontier.has(e[from])) { continue; }
          found.add(e);
          nodes.add(e[to]);
          if (!seen.has(e[to])) { seen.add(e[to]); next.add(e[to]); }
        }
        frontier = next;
      }
    };
    if (dir !== 'in') { walk('source', 'target'); }
    if (dir !== 'out') { walk('target', 'source'); }
    return { nodes: [...nodes].map(n => ctx.node(n)), edges: edges.filter(e => found.has(e)) };
  }

  /** Mermaid source for a neighbourhood. Node n0 is always the chosen component. */
  function exploreSource({ nodes, edges }) {
    const text = s => '"' + s.replace(/[#"<>&`\\]/g, c => `#${c.charCodeAt(0)};`) + '"';
    const shapes = {
      skill: ['(', ')'], agent: ['([', '])'], command: ['[/', '/]'], hook: ['{{', '}}'], mcp: ['[(', ')]'], lsp: ['[(', ')]'],
    };
    const ids = new Map(nodes.map((n, i) => [n.id, 'n' + i]));
    const lines = ['flowchart LR'];
    for (const n of nodes) {
      const [open, close] = shapes[n.kind] || ['[', ']'];
      lines.push(`  ${ids.get(n.id)}${open}${text(n.name)}${close}`);
    }
    for (const e of edges) {
      lines.push(`  ${ids.get(e.source)} ${e.confidence === 'declared' ? '-->' : '-.->'}|${e.kind}| ${ids.get(e.target)}`);
    }
    edges.forEach((e, i) => {
      const dash = { link: ',stroke-dasharray:7 4', mention: ',stroke-dasharray:2 5' }[e.confidence] || '';
      lines.push(`  linkStyle ${i} stroke:${EDGE_COLORS[e.kind] || '#888888'},stroke-width:2px${dash}`);
    });
    for (const k of new Set(nodes.map(n => n.kind))) {
      // The prefix is needed because "style" is a Mermaid keyword.
      lines.push(`  classDef kind-${k} fill:${kindOf(k).color}22,stroke:${kindOf(k).color},stroke-width:1.5px${k === 'external' ? ',stroke-dasharray:4 3' : ''}`);
      lines.push(`  class ${nodes.filter(n => n.kind === k).map(n => ids.get(n.id)).join(',')} kind-${k}`);
    }
    lines.push(`  style n0 fill:${kindOf(nodes[0].kind).color}55,stroke-width:4px`);
    return lines.join('\n');
  }

  let disposed = false;
  let run = 0;
  let source = '';

  const list = h('div', { class: 'picklist' });
  const filter = h('input', {
    type: 'search', placeholder: 'Find a skill, agent, command…', 'aria-label': 'Find a component to explore',
    oninput: () => { x.query = filter.value; drawList(); },
    onkeydown: e => {
      if (e.key !== 'Enter') { return; }
      const first = list.querySelector('button');
      if (first) { first.click(); }
    },
  });
  filter.value = x.query;
  const bar = h('div', { class: 'explorebar' });
  const canvas = h('div', { class: 'diagram' });
  // Mermaid measures text in the page, so it gets a hidden corner to do it in.
  const scratch = h('div', { class: 'scratch', 'aria-hidden': 'true' });
  const root = h('div', { class: 'explore-host' }, h('div', { class: 'explore' },
    h('div', { class: 'picker' }, filter, list),
    h('section', { class: 'stage' }, bar, canvas)), scratch);
  host.append(root);
  /** The box of the chosen component, kept in view when the space changes, such as when details open. */
  let chosenBox = null;
  const center = () => { if (chosenBox && chosenBox.isConnected) { chosenBox.scrollIntoView({ block: 'center', inline: 'center' }); } };
  const resized = new ResizeObserver(center);
  resized.observe(canvas);

  function go(id) {
    if (id === x.id) { return; }
    if (x.id) { x.back.push(x.id); }
    x.id = id;
    if (ctx.selected()) { select(id); }
    drawList();
    void draw();
  }

  function drawList() {
    const q = x.query.trim().toLowerCase();
    const nodes = visible().nodes.filter(n => n.name.toLowerCase().includes(q));
    list.replaceChildren(...KIND_ORDER.filter(k => nodes.some(n => n.kind === k)).map(k => h('div', {},
      h('h3', {}, KINDS[k].label),
      nodes.filter(n => n.kind === k).sort((a, b) => a.name.localeCompare(b.name)).map(n =>
        h('button', { class: 'pick', 'aria-current': n.id === x.id ? 'true' : undefined, title: ctx.path(n.file) || n.name, onclick: () => go(n.id) },
          dot(k), h('span', { class: 't' }, n.name), h('span', { class: 'count' }, ctx.degree(n.id)))))));
    if (!nodes.length) { list.append(h('p', {}, 'Nothing matches. Kinds that are switched off in the filters are not listed.')); }
  }

  function choices(label, key, options) {
    return h('div', { class: 'seg', role: 'group', 'aria-label': label }, options.map(([value, text]) =>
      h('button', { 'aria-pressed': String(x[key] === value), onclick: () => { x[key] = value; void draw(); } }, text)));
  }

  function drawBar(n, sub) {
    bar.replaceChildren(
      h('button', { class: 'ghost', disabled: !x.back.length, title: 'Previous component', 'aria-label': 'Previous component', onclick: () => {
        x.id = x.back.pop();
        if (ctx.selected()) { select(x.id); }
        drawList();
        void draw();
      } }, '←'),
      h('strong', { class: 'chosen' }, dot(n.kind), h('span', { class: 't' }, n.name)),
      choices('Direction', 'dir', [['both', 'Both'], ['out', 'Uses'], ['in', 'Used by']]),
      choices('Steps', 'depth', [[1, '1 step'], [2, '2 steps'], [3, '3 steps'], [Infinity, 'All']]),
      h('span', { class: 'muted' }, `${sub.edges.length} connection${sub.edges.length === 1 ? '' : 's'}`),
      h('span', { class: 'grow' }),
      h('button', { class: 'ghost', onclick: () => select(n.id) }, 'Details'),
      h('button', { class: 'ghost', title: 'Copy the diagram as Mermaid text, for a README or pull request', onclick: () => ctx.copy(source) }, 'Copy Mermaid'));
  }

  async function draw() {
    const mine = ++run;
    const n = ctx.node(x.id);
    const message = s => canvas.replaceChildren(h('p', { class: 'message' }, s));
    if (!n) {
      bar.replaceChildren();
      message('Choose a component on the left to see only its connections.');
      return;
    }
    const sub = neighbourhood(n.id, x.dir, x.depth);
    source = exploreSource(sub);
    drawBar(n, sub);
    if (sub.edges.length > MAX_EXPLORE_EDGES) {
      message(`${sub.edges.length} connections are too many for one diagram. Choose fewer steps or one direction.`);
      return;
    }
    let mermaid;
    try { mermaid = await ctx.library(); } catch (e) { console.error(e); }
    if (disposed || mine !== run) { return; }
    if (!mermaid) { message('The diagram library could not load.'); return; }
    let svg;
    try {
      mermaid.initialize({
        startOnLoad: false, securityLevel: 'strict', theme: ctx.dark() ? 'dark' : 'default',
        fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif',
        maxEdges: MAX_EXPLORE_EDGES, maxTextSize: 1e6, flowchart: { useMaxWidth: false },
      });
      ({ svg } = await mermaid.render('explore-' + mine, source, scratch));
    } catch (e) {
      console.error(e);
      if (!disposed && mine === run) { message('This diagram could not be drawn.'); }
      return;
    }
    // Another choice was made while this one was being drawn.
    if (disposed || mine !== run) { return; }
    canvas.innerHTML = svg;
    const el = canvas.querySelector('svg');
    // Shrink wide diagrams to fit, but keep the text readable and scroll instead.
    const width = el.viewBox.baseVal.width;
    el.removeAttribute('height');
    el.style.width = width + 'px';
    el.style.maxWidth = `max(100%, ${Math.round(width * 0.7)}px)`;
    canvas.querySelectorAll('g.node').forEach(g => {
      const m = /flowchart-n(\d+)-/.exec(g.id);
      const node = m && sub.nodes[Number(m[1])];
      if (node === n) { chosenBox = g; center(); }
      if (!node || node === n) { return; }
      g.classList.add('jump');
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      g.setAttribute('aria-label', `Explore ${node.name}`);
      g.addEventListener('click', () => go(node.id));
      g.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(node.id); } });
    });
    if (!sub.edges.length) {
      const which = { both: 'No connections', out: 'It uses nothing', in: 'Nothing uses it' }[x.dir];
      canvas.append(h('p', { class: 'none' }, which + ' with the current filters.'));
    }
  }

  drawList();
  void draw();
  return {
    /** Shows another component, as if it was picked from the list. */
    focus: go,
    /** Call after the graph, the filters or the theme changed. */
    refresh() { drawList(); void draw(); },
    dispose() { disposed = true; resized.disconnect(); root.remove(); },
  };
};

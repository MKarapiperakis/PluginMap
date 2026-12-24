/* global echarts, ForceGraph3D, mermaid */
(function () {
  'use strict';

  const KINDS = {
    plugin: { label: 'Plugins', color: '#8b5cf6', symbol: 'roundRect' },
    project: { label: 'Projects', color: '#a78bfa', symbol: 'roundRect' },
    command: { label: 'Commands', color: '#f59e0b', symbol: 'triangle' },
    agent: { label: 'Agents', color: '#3b82f6', symbol: 'circle' },
    skill: { label: 'Skills', color: '#22c55e', symbol: 'roundRect' },
    hook: { label: 'Hooks', color: '#ef4444', symbol: 'diamond' },
    mcp: { label: 'MCP servers', color: '#06b6d4', symbol: 'rect' },
    rule: { label: 'Rules & memory', color: '#94a3b8', symbol: 'rect' },
    file: { label: 'Files', color: '#a8a29e', symbol: 'circle' },
    tool: { label: 'Tools', color: '#ec4899', symbol: 'pin' },
  };
  const KIND_ORDER = Object.keys(KINDS);
  const EDGE_COLORS = {
    contains: '#8a8a8a', 'uses-skill': '#22c55e', delegates: '#3b82f6', invokes: '#f59e0b',
    'uses-mcp': '#06b6d4', 'uses-tool': '#ec4899', references: '#a8a29e', runs: '#ef4444',
  };
  const CONF_LABEL = { declared: 'Declared', link: 'Link', mention: 'Mention' };
  const SCOPE = new Set(['plugin', 'project']);
  const HIDDEN_META = new Set(['declaredName', 'problems', 'dir', 'scopeKind', 'relPath', 'commands']);
  /** Left-to-right order in the Flow view. */
  const RANK = { rule: 0, command: 1, hook: 1, agent: 2, skill: 3, mcp: 4, tool: 4, file: 4 };

  const state = {
    tab: location.hash.slice(1) || localStorage.getItem('pluginmap-tab') || 'overview',
    kinds: { tool: false },
    conf: { declared: true, link: true, mention: true },
    membership: false,
    selected: null,
    sort: { col: 'from', dir: 1 },
    /** The Explore tab: the chosen component, how far to follow it, and earlier choices. */
    explore: { id: null, dir: 'both', depth: 1, query: '', back: [] },
  };

  /** @type {{mode: string, root: string, uriScheme: string, graph: any} | null} */
  let data = null;
  let byId = new Map();
  let degree = new Map();
  let inDegree = new Map();
  /** The active view: { dispose(), focus?(id) } */
  let current = null;

  const $ = id => document.getElementById(id);

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) { continue; }
      if (k.startsWith('on')) { el.addEventListener(k.slice(2), v); }
      else { el.setAttribute(k, v === true ? '' : String(v)); }
    }
    for (const c of children.flat(Infinity)) {
      if (c === undefined || c === null || c === false) { continue; }
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const kindOf = k => KINDS[k] || KINDS.file;
  const dot = k => h('span', { class: 'dot', style: `background:${kindOf(k).color}` });

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 1800);
  }

  // -------------------------------------------------------------------- theme

  const isDark = () => document.documentElement.dataset.theme === 'dark';
  function applyTheme(t) { document.documentElement.dataset.theme = t; }
  applyTheme(localStorage.getItem('pluginmap-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  $('theme').addEventListener('click', () => {
    applyTheme(isDark() ? 'light' : 'dark');
    localStorage.setItem('pluginmap-theme', document.documentElement.dataset.theme);
    render();
  });

  // --------------------------------------------------------------------- data

  async function load() {
    if (window.PLUGINMAP_DATA) { setData(window.PLUGINMAP_DATA); return; }
    try {
      setData(await fetchGraph());
    } catch (e) {
      $('view').replaceChildren(h('p', { class: 'empty' }, 'Could not load the graph. Open the report again from VS Code.'));
      return;
    }
    const events = new EventSource('events');
    // Changes made while the page was not connected send no event, so check on every (re)connect.
    events.onopen = () => { $('live').hidden = false; void update(); };
    events.onerror = () => { $('live').hidden = true; };
    events.addEventListener('graph', update);
  }

  async function update() {
    try {
      const d = await fetchGraph();
      if (data && d.graph.generatedAt === data.graph.generatedAt) { return; }
      setData(d);
      toast('Updated from VS Code');
    } catch { /* try again on the next change */ }
  }

  async function fetchGraph() {
    const r = await fetch('graph.json', { cache: 'no-store' });
    if (!r.ok) { throw new Error(String(r.status)); }
    return r.json();
  }

  function setData(d) {
    data = d;
    byId = new Map(d.graph.nodes.map(n => [n.id, n]));
    degree = new Map();
    inDegree = new Map();
    for (const e of d.graph.edges) {
      if (e.kind === 'contains') { continue; }
      degree.set(e.source, (degree.get(e.source) || 0) + 1);
      degree.set(e.target, (degree.get(e.target) || 0) + 1);
      inDegree.set(e.target, (inDegree.get(e.target) || 0) + 1);
    }
    if (state.selected && !byId.has(state.selected)) { state.selected = null; }
    if (!byId.has(state.explore.id)) { state.explore.id = null; }
    state.explore.back = state.explore.back.filter(id => byId.has(id));
    $('root').textContent = d.root;
    $('root').title = d.root;
    document.title = `PluginMap · ${d.root.split(/[\\/]/).filter(Boolean).pop() || d.root}`;
    buildKindChips();
    render();
    showDetails();
  }

  function visible() {
    const nodes = data.graph.nodes.filter(n => state.kinds[n.kind] !== false);
    const ids = new Set(nodes.map(n => n.id));
    const edges = data.graph.edges.filter(e =>
      ids.has(e.source) && ids.has(e.target) &&
      // Membership has its own switch, so the certainty filters leave it alone.
      (e.kind === 'contains' ? state.membership : state.conf[e.confidence] !== false));
    return { nodes, edges };
  }

  function relPath(file) {
    if (!file || !data) { return file || ''; }
    const root = data.root.replace(/[\\/]+$/, '');
    const inside = file.toLowerCase().startsWith(root.toLowerCase()) && /[\\/]/.test(file.charAt(root.length));
    return inside ? file.slice(root.length + 1).replace(/\\/g, '/') : file;
  }

  async function openInEditor(file, line) {
    if (!file) { return; }
    if (data.mode === 'served') {
      try {
        const r = await fetch('open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file, line: line || 0 }) });
        toast(r.ok ? 'Opened in VS Code' : 'Could not open that file');
      } catch {
        toast('VS Code is not reachable. Is the report still running?');
      }
    } else {
      const p = file.replace(/\\/g, '/').replace(/^\/+/, '');
      const url = encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F');
      location.href = `${data.uriScheme || 'vscode'}://file/${url}:${(line || 0) + 1}`;
    }
  }

  // ------------------------------------------------------------------ filters

  function buildKindChips() {
    const counts = {};
    for (const n of data.graph.nodes) { counts[n.kind] = (counts[n.kind] || 0) + 1; }
    $('kindChips').replaceChildren(...KIND_ORDER.filter(k => counts[k]).map(k =>
      h('button', {
        class: 'chip' + (state.kinds[k] === false ? ' off' : ''),
        'aria-pressed': String(state.kinds[k] !== false),
        onclick: () => { state.kinds[k] = state.kinds[k] === false; buildKindChips(); render(); },
      }, dot(k), KINDS[k].label, h('span', { class: 'count' }, counts[k]))));
  }

  function syncChips() {
    document.querySelectorAll('[data-conf]').forEach(b => {
      const on = state.conf[b.dataset.conf] !== false;
      b.classList.toggle('off', !on);
      b.setAttribute('aria-pressed', String(on));
    });
    $('membership').classList.toggle('off', !state.membership);
    $('membership').setAttribute('aria-pressed', String(state.membership));
  }

  document.querySelectorAll('[data-conf]').forEach(b => b.addEventListener('click', () => {
    state.conf[b.dataset.conf] = state.conf[b.dataset.conf] === false;
    render();
  }));
  $('membership').addEventListener('click', () => { state.membership = !state.membership; render(); });

  // ------------------------------------------------------------------- render

  function render() {
    if (!data) { return; }
    syncChips();
    document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === state.tab)));
    if (current) { current.dispose(); current = null; }
    const view = $('view');
    view.replaceChildren();
    if (data.graph.nodes.length === 0) {
      view.append(h('p', { class: 'empty' }, 'No Claude plugins, skills, agents or commands were found in this folder.'));
      return;
    }
    const renderers = { overview: renderOverview, explore: renderExplore, network: renderNetwork, circle: renderCircle, flow: renderFlow, sunburst: renderSunburst, space: render3D, table: renderTable };
    current = (renderers[state.tab] || renderOverview)(view) || null;
  }

  document.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => {
    state.tab = b.dataset.tab;
    localStorage.setItem('pluginmap-tab', state.tab);
    history.replaceState(null, '', '#' + state.tab);
    render();
  }));
  window.addEventListener('hashchange', () => {
    const tab = location.hash.slice(1);
    if (tab && tab !== state.tab && document.querySelector(`[data-tab="${CSS.escape(tab)}"]`)) { state.tab = tab; render(); }
  });

  function makeChart(el) {
    const chart = echarts.init(el, isDark() ? 'dark' : null);
    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return { chart, dispose() { window.removeEventListener('resize', onResize); chart.dispose(); } };
  }

  const base = () => ({ backgroundColor: 'transparent', textStyle: { fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif' } });

  function hint(text) { return h('div', { class: 'hint' }, text); }

  // ----------------------------------------------------------------- overview

  function renderOverview(view) {
    const g = data.graph;
    const charts = [];
    const counts = {};
    for (const n of g.nodes) { counts[n.kind] = (counts[n.kind] || 0) + 1; }
    const conns = g.edges.filter(e => e.kind !== 'contains');
    const sev = s => g.problems.filter(p => p.severity === s).length;

    const stats = h('section', { class: 'stats' },
      KIND_ORDER.filter(k => counts[k] && k !== 'tool' && k !== 'file').map(k =>
        h('div', { class: 'stat' }, h('div', { class: 'n' }, counts[k]), h('div', { class: 'l' }, dot(k), KINDS[k].label))),
      h('div', { class: 'stat' }, h('div', { class: 'n' }, conns.length), h('div', { class: 'l' }, 'Connections')),
      h('div', { class: 'stat' }, h('div', { class: 'n', style: sev('error') ? `color:${cssVar('--error')}` : '' }, sev('error')), h('div', { class: 'l' }, 'Errors')),
      h('div', { class: 'stat' }, h('div', { class: 'n' }, sev('warning')), h('div', { class: 'l' }, 'Warnings')));

    const pieEl = h('div', { class: 'mini' });
    const barEl = h('div', { class: 'mini' });
    const ranked = (map, title, empty) => {
      const list = g.nodes.filter(n => !SCOPE.has(n.kind) && n.kind !== 'tool' && (map.get(n.id) || 0) > 0)
        .sort((a, b) => (map.get(b.id) || 0) - (map.get(a.id) || 0) || a.name.localeCompare(b.name)).slice(0, 10);
      const max = Math.max(1, ...list.map(n => map.get(n.id) || 0));
      return h('div', { class: 'card span6' }, h('h2', {}, title),
        list.length ? h('ul', { class: 'rank' }, list.map(n => h('li', {},
          h('button', { class: 'linkish', onclick: () => select(n.id), title: `${n.name} (${n.kind})` }, dot(n.kind), h('span', { class: 't' }, n.name)),
          h('div', { class: 'bar', style: `width:${Math.round(100 * (map.get(n.id) || 0) / max)}%` }),
          h('span', { class: 'num' }, map.get(n.id) || 0)))) : h('p', { class: 'muted' }, empty));
    };

    const order = { error: 0, warning: 1, info: 2 };
    const problems = [...g.problems].sort((a, b) => order[a.severity] - order[b.severity]);
    const problemCard = h('div', { class: 'card span12' }, h('h2', {}, `Problems (${problems.length})`),
      problems.length ? h('ul', { class: 'problems' }, problems.slice(0, 200).map(p => h('li', { class: p.severity },
        h('div', {}, p.message),
        p.file ? h('button', { class: 'linkish where', onclick: () => openInEditor(p.file, p.line) },
          h('span', { class: 't' }, `${relPath(p.file)}:${(p.line || 0) + 1}`)) : null))) : h('p', { class: 'muted' }, 'No problems found.'));

    view.append(h('div', { class: 'overview' },
      stats,
      h('div', { class: 'card span4' }, h('h2', {}, 'What is in here'), pieEl),
      h('div', { class: 'card span8' }, h('h2', {}, 'Connections by type'), barEl),
      ranked(degree, 'Most connected', 'Nothing is connected yet.'),
      ranked(inDegree, 'Most relied on', 'Nothing refers to anything yet.'),
      problemCard));

    const fg = cssVar('--fg');
    const pie = makeChart(pieEl);
    charts.push(pie);
    pie.chart.setOption({
      ...base(),
      tooltip: { trigger: 'item', formatter: p => `${esc(p.name)}: <b>${p.value}</b>` },
      series: [{
        type: 'pie', radius: ['48%', '75%'], itemStyle: { borderColor: cssVar('--panel'), borderWidth: 2, borderRadius: 4 },
        label: { color: fg, formatter: '{b}\n{c}' },
        data: KIND_ORDER.filter(k => counts[k] && !SCOPE.has(k)).map(k => ({ name: KINDS[k].label, value: counts[k], itemStyle: { color: KINDS[k].color } })),
      }],
    });

    const edgeKinds = Object.keys(EDGE_COLORS).filter(k => k !== 'contains' && conns.some(e => e.kind === k));
    const confColors = { declared: cssVar('--accent'), link: '#a99ffd', mention: isDark() ? '#4b4580' : '#d6d0fe' };
    const bar = makeChart(barEl);
    charts.push(bar);
    bar.chart.setOption({
      ...base(),
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: { top: 0, textStyle: { color: fg } },
      grid: { left: 40, right: 16, top: 36, bottom: 30 },
      xAxis: { type: 'category', data: edgeKinds, axisLabel: { color: fg } },
      yAxis: { type: 'value', minInterval: 1, axisLabel: { color: fg } },
      series: ['declared', 'link', 'mention'].map(c => ({
        name: CONF_LABEL[c], type: 'bar', stack: 'all', barMaxWidth: 46,
        itemStyle: { color: confColors[c], borderRadius: c === 'mention' ? [4, 4, 0, 0] : 0 },
        data: edgeKinds.map(k => conns.filter(e => e.kind === k && e.confidence === c).length),
      })),
    });

    return { dispose() { charts.forEach(c => c.dispose()); } };
  }

  // ------------------------------------------------------------------ explore

  /** More connections than this make an unreadable diagram. */
  const MAX_EXPLORE_EDGES = 300;

  /**
   * The chosen component and what it reaches. Outgoing and incoming
   * connections are followed separately, so "uses" never turns back into the
   * other users of something it reached.
   */
  function neighbourhood(id, dir, depth) {
    const { edges } = visible();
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
    return { nodes: [...nodes].map(n => byId.get(n)), edges: edges.filter(e => found.has(e)) };
  }

  /** Mermaid source for a neighbourhood. Node n0 is always the chosen component. */
  function exploreSource({ nodes, edges }) {
    const text = s => '"' + s.replace(/[#"<>&`\\]/g, c => `#${c.charCodeAt(0)};`) + '"';
    const shapes = {
      skill: ['(', ')'], agent: ['([', '])'], command: ['[/', '/]'], hook: ['{{', '}}'], mcp: ['[(', ')]'],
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
      lines.push(`  classDef ${k} fill:${kindOf(k).color}22,stroke:${kindOf(k).color},stroke-width:1.5px`);
      lines.push(`  class ${nodes.filter(n => n.kind === k).map(n => ids.get(n.id)).join(',')} ${k}`);
    }
    lines.push(`  style n0 fill:${kindOf(nodes[0].kind).color}55,stroke-width:4px`);
    return lines.join('\n');
  }

  function renderExplore(view) {
    const x = state.explore;
    // Arriving with a component already open in the details panel: start there.
    if (!x.id && state.selected) { x.id = state.selected; }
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
    view.append(h('div', { class: 'explore' },
      h('div', { class: 'picker' }, filter, list),
      h('section', { class: 'stage' }, bar, canvas)));

    function go(id) {
      if (id === x.id) { return; }
      if (x.id) { x.back.push(x.id); }
      x.id = id;
      if (state.selected) { select(id); }
      drawList();
      void draw();
    }

    function drawList() {
      const q = x.query.trim().toLowerCase();
      const nodes = visible().nodes.filter(n => n.name.toLowerCase().includes(q));
      list.replaceChildren(...KIND_ORDER.filter(k => nodes.some(n => n.kind === k)).map(k => h('div', {},
        h('h3', {}, KINDS[k].label),
        nodes.filter(n => n.kind === k).sort((a, b) => a.name.localeCompare(b.name)).map(n =>
          h('button', { class: 'pick', 'aria-current': n.id === x.id ? 'true' : undefined, title: relPath(n.file) || n.name, onclick: () => go(n.id) },
            dot(k), h('span', { class: 't' }, n.name), h('span', { class: 'count' }, degree.get(n.id) || 0))))));
      if (!nodes.length) { list.append(h('p', { class: 'muted' }, 'Nothing matches. Kinds that are switched off above are not listed.')); }
    }

    function choices(label, key, options) {
      return h('div', { class: 'seg', role: 'group', 'aria-label': label }, options.map(([value, text]) =>
        h('button', { 'aria-pressed': String(x[key] === value), onclick: () => { x[key] = value; void draw(); } }, text)));
    }

    function drawBar(n, sub) {
      bar.replaceChildren(
        h('button', { class: 'ghost', disabled: !x.back.length, title: 'Previous component', 'aria-label': 'Previous component', onclick: () => {
          x.id = x.back.pop();
          if (state.selected) { select(x.id); }
          drawList();
          void draw();
        } }, '←'),
        h('strong', { class: 'linkish' }, dot(n.kind), h('span', { class: 't' }, n.name)),
        choices('Direction', 'dir', [['both', 'Both'], ['out', 'Uses'], ['in', 'Used by']]),
        choices('Steps', 'depth', [[1, '1 step'], [2, '2 steps'], [3, '3 steps'], [Infinity, 'All']]),
        h('span', { class: 'muted' }, `${sub.edges.length} connection${sub.edges.length === 1 ? '' : 's'}`),
        h('span', { class: 'grow' }),
        h('button', { class: 'ghost', onclick: () => select(n.id) }, 'Details'),
        h('button', { class: 'ghost', title: 'Copy the diagram as Mermaid text, for a README or pull request', onclick: async () => {
          try { await navigator.clipboard.writeText(source); toast('Mermaid text copied'); } catch { toast('The browser did not allow copying'); }
        } }, 'Copy Mermaid'));
    }

    async function draw() {
      const mine = ++run;
      const n = byId.get(x.id);
      const message = s => canvas.replaceChildren(h('p', { class: 'empty' }, s));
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
      if (typeof mermaid === 'undefined') { message('The diagram library could not load.'); return; }
      let svg;
      try {
        mermaid.initialize({
          startOnLoad: false, securityLevel: 'strict', theme: isDark() ? 'dark' : 'default',
          fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif',
          maxEdges: MAX_EXPLORE_EDGES, maxTextSize: 1e6, flowchart: { useMaxWidth: false },
        });
        ({ svg } = await mermaid.render('explore-' + mine, source));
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
        if (node === n) { g.scrollIntoView({ block: 'center', inline: 'center' }); }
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
        canvas.append(h('p', { class: 'muted' }, which + ' with the current filters.'));
      }
    }

    drawList();
    void draw();
    return { dispose() { disposed = true; }, focus: go };
  }

  // ------------------------------------------------------ network and circle

  function graphData(nodes, edges, circular) {
    const kinds = KIND_ORDER.filter(k => nodes.some(n => n.kind === k));
    const cat = new Map(kinds.map((k, i) => [k, i]));
    const idx = new Map(nodes.map((n, i) => [n.id, i]));
    const error = cssVar('--error');
    return {
      categories: kinds.map(k => ({ name: KINDS[k].label, itemStyle: { color: KINDS[k].color } })),
      nodes: nodes.map(n => {
        const d = degree.get(n.id) || 0;
        return {
          id: n.id, name: n.name, category: cat.get(n.kind), value: d, symbol: kindOf(n.kind).symbol,
          symbolSize: SCOPE.has(n.kind) ? 34 : Math.min(46, 12 + Math.sqrt(d) * 7),
          itemStyle: n.meta && n.meta.problems ? { borderColor: error, borderWidth: 2 } : undefined,
          label: { show: circular || d > 0 || SCOPE.has(n.kind) || nodes.length < 60 },
        };
      }),
      links: edges.map(e => ({
        source: idx.get(e.source), target: idx.get(e.target), kind: e.kind, confidence: e.confidence,
        lineStyle: {
          color: EDGE_COLORS[e.kind] || '#888',
          type: e.confidence === 'declared' ? 'solid' : e.confidence === 'link' ? 'dashed' : 'dotted',
          width: e.kind === 'contains' ? 0.8 : e.confidence === 'mention' ? 1.2 : 1.8,
          opacity: e.kind === 'contains' ? 0.25 : 0.75,
          curveness: circular ? 0.3 : 0.08,
        },
      })),
    };
  }

  function graphTooltip(nodes) {
    return p => {
      if (p.dataType === 'node') {
        const n = nodes[p.dataIndex];
        const desc = n.description ? `<br><span style="opacity:.75">${esc(n.description.slice(0, 160))}${n.description.length > 160 ? '…' : ''}</span>` : '';
        return `<b>${esc(n.name)}</b> · ${esc(n.kind)}<br>${degree.get(n.id) || 0} connections${desc}`;
      }
      if (p.dataType === 'edge') {
        const s = nodes[p.data.source], t = nodes[p.data.target];
        return `${esc(s && s.name)} → ${esc(t && t.name)}<br><b>${esc(p.data.kind)}</b> (${esc(p.data.confidence)})`;
      }
      return '';
    };
  }

  function renderGraphView(view, circular) {
    let { nodes, edges } = visible();
    if (circular) {
      nodes = [...nodes].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name));
    }
    const el = h('div', { class: 'chart' });
    view.append(el, hint(circular
      ? 'Grouped by kind around the circle. Hover to trace connections, click for details.'
      : 'Drag nodes, scroll to zoom. Hover to trace connections, click for details. Use the legend to hide kinds.'));
    const c = makeChart(el);
    const gd = graphData(nodes, edges, circular);
    const fg = cssVar('--fg');
    c.chart.setOption({
      ...base(),
      // In the network the box would cover the graph; a click shows the same details.
      tooltip: { show: circular, confine: true, formatter: graphTooltip(nodes) },
      legend: [{ data: gd.categories.map(x => x.name), top: 10, textStyle: { color: fg } }],
      animationDurationUpdate: 500,
      series: [{
        type: 'graph',
        layout: circular ? 'circular' : 'force',
        ...(circular ? { top: 120, bottom: 130, left: 150, right: 150 } : { top: 50, bottom: 40, left: 40, right: 40 }),
        data: gd.nodes, links: gd.links, categories: gd.categories,
        roam: true, draggable: !circular,
        scaleLimit: { min: 0.2, max: 6 },
        force: { repulsion: 340, edgeLength: [70, 160], gravity: 0.07, friction: 0.15 },
        circular: { rotateLabel: true },
        edgeSymbol: ['none', 'arrow'], edgeSymbolSize: 7,
        label: { position: 'right', color: fg, fontSize: 11, formatter: '{b}' },
        labelLayout: { hideOverlap: !circular },
        emphasis: { focus: 'adjacency', lineStyle: { width: 3, opacity: 1 } },
      }],
    });
    c.chart.on('click', p => { if (p.dataType === 'node') { select(nodes[p.dataIndex].id); } });
    return {
      dispose: c.dispose,
      focus(id) {
        const i = nodes.findIndex(n => n.id === id);
        if (i < 0) { return; }
        c.chart.dispatchAction({ type: 'downplay', seriesIndex: 0 });
        c.chart.dispatchAction({ type: 'highlight', seriesIndex: 0, dataIndex: i });
        c.chart.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: i });
      },
    };
  }

  const renderNetwork = view => renderGraphView(view, false);
  const renderCircle = view => renderGraphView(view, true);

  // --------------------------------------------------------------------- flow

  function renderFlow(view) {
    const { nodes, edges } = visible();
    const ok = new Set(nodes.map(n => n.id));
    const forward = edges.filter(e => {
      if (e.kind === 'contains' || !ok.has(e.source) || !ok.has(e.target)) { return false; }
      const a = RANK[byId.get(e.source).kind], b = RANK[byId.get(e.target).kind];
      return a !== undefined && b !== undefined && a < b;
    });
    if (!forward.length) {
      view.append(h('p', { class: 'empty' }, 'No left-to-right connections to show with the current filters.'));
      return null;
    }
    const used = new Set(forward.flatMap(e => [e.source, e.target]));
    const el = h('div', { class: 'chart' });
    view.append(el, hint('Left to right: rules & commands → agents → skills → servers, tools & files. Connections that point backwards or sideways are left out here.'));
    const c = makeChart(el);
    const fg = cssVar('--fg');
    c.chart.setOption({
      ...base(),
      tooltip: {
        confine: true,
        formatter: p => p.dataType === 'edge'
          ? `${esc(byId.get(p.data.source).name)} → ${esc(byId.get(p.data.target).name)}<br><b>${esc(p.data.kind)}</b> (${esc(p.data.confidence)})`
          : `<b>${esc(byId.get(p.name).name)}</b> · ${esc(byId.get(p.name).kind)}`,
      },
      series: [{
        type: 'sankey', left: 20, right: 160, top: 24, bottom: 50, nodeGap: 10, nodeWidth: 14, nodeAlign: 'justify',
        draggable: true, layoutIterations: 64,
        emphasis: { focus: 'adjacency' },
        data: [...used].map(id => ({ name: id, itemStyle: { color: kindOf(byId.get(id).kind).color, borderWidth: 0 } })),
        links: forward.map(e => ({ source: e.source, target: e.target, value: 1, kind: e.kind, confidence: e.confidence })),
        lineStyle: { color: 'gradient', curveness: 0.5, opacity: 0.35 },
        label: { color: fg, fontSize: 11, formatter: p => byId.get(p.name).name },
      }],
    });
    c.chart.on('click', p => { if (p.dataType === 'node') { select(p.name); } });
    return { dispose: c.dispose };
  }

  // ----------------------------------------------------------------- sunburst

  function renderSunburst(view) {
    const { nodes } = visible();
    const scopes = data.graph.nodes.filter(n => SCOPE.has(n.kind));
    const tree = scopes.map(s => {
      const members = nodes.filter(n => n.scopeId === s.scopeId && !SCOPE.has(n.kind));
      const kinds = KIND_ORDER.filter(k => members.some(m => m.kind === k));
      return {
        name: s.name, id: s.id, itemStyle: { color: kindOf(s.kind).color },
        children: kinds.map(k => ({
          name: KINDS[k].label, itemStyle: { color: KINDS[k].color },
          children: members.filter(m => m.kind === k).sort((a, b) => a.name.localeCompare(b.name))
            .map(m => ({ name: m.name, id: m.id, value: 1 + (degree.get(m.id) || 0), itemStyle: { color: KINDS[k].color, opacity: 0.8 } })),
        })),
      };
    }).filter(s => s.children.length);
    if (!tree.length) {
      view.append(h('p', { class: 'empty' }, 'Nothing to show with the current filters.'));
      return null;
    }
    const el = h('div', { class: 'chart' });
    view.append(el, hint('Plugin → kind → component. Bigger slices are more connected. Click a slice to zoom in, the centre to zoom out.'));
    const c = makeChart(el);
    c.chart.setOption({
      ...base(),
      tooltip: { formatter: p => `<b>${esc(p.name)}</b>${p.data && p.data.id && !SCOPE.has(byId.get(p.data.id).kind) ? `<br>${(degree.get(p.data.id) || 0)} connections` : ''}` },
      series: [{
        type: 'sunburst', data: tree, radius: ['10%', '94%'], sort: undefined,
        emphasis: { focus: 'ancestor' },
        itemStyle: { borderColor: cssVar('--bg'), borderWidth: 2 },
        label: { color: '#fff', textBorderColor: 'rgba(0,0,0,.35)', textBorderWidth: 2, minAngle: 6 },
        levels: [
          {},
          { r0: '10%', r: '30%', label: { rotate: 'tangential', fontWeight: 'bold' } },
          { r0: '30%', r: '50%', label: { rotate: 'tangential', minAngle: 14 } },
          { r0: '50%', r: '94%', label: { rotate: 'radial', align: 'right', padding: 4 } },
        ],
      }],
    });
    c.chart.on('click', p => { if (p.data && p.data.id && byId.has(p.data.id)) { select(p.data.id); } });
    return { dispose: c.dispose };
  }

  // ----------------------------------------------------------------------- 3D

  function render3D(view) {
    if (typeof ForceGraph3D !== 'function') {
      view.append(h('p', { class: 'empty' }, 'The 3D view could not load.'));
      return null;
    }
    const { nodes, edges } = visible();
    const el = h('div', { class: 'chart' });
    view.append(el, hint('Drag to rotate, scroll to zoom, right-drag to pan. Click a node to fly to it.'));
    let g3;
    try {
      g3 = new ForceGraph3D(el, { controlType: 'orbit' });
    } catch (e) {
      el.replaceWith(h('p', { class: 'empty' }, 'The 3D view needs WebGL, which this browser has turned off.'));
      return null;
    }
    const fly = n => {
      const dist = 90;
      const r = 1 + dist / Math.max(1, Math.hypot(n.x || 0, n.y || 0, n.z || 0));
      g3.cameraPosition({ x: (n.x || 0) * r, y: (n.y || 0) * r, z: (n.z || 0) * r }, n, 1100);
    };
    g3.width(el.clientWidth).height(el.clientHeight)
      .backgroundColor(cssVar('--bg'))
      .showNavInfo(false)
      .graphData({
        nodes: nodes.map(n => ({ id: n.id, name: n.name, kind: n.kind, color: kindOf(n.kind).color, val: SCOPE.has(n.kind) ? 10 : 1 + (degree.get(n.id) || 0) })),
        links: edges.map(e => ({ source: e.source, target: e.target, kind: e.kind, confidence: e.confidence, color: EDGE_COLORS[e.kind] || '#888' })),
      })
      .nodeLabel(n => `<div style="padding:4px 8px"><b>${esc(n.name)}</b> · ${esc(n.kind)}</div>`)
      .nodeColor('color').nodeVal('val').nodeRelSize(4.5).nodeOpacity(0.95)
      .linkColor('color').linkOpacity(isDark() ? 0.45 : 0.6)
      .linkWidth(l => (l.kind === 'contains' ? 0 : l.confidence === 'declared' ? 1.1 : 0.4))
      .linkDirectionalArrowLength(l => (l.kind === 'contains' ? 0 : 3.5))
      .linkDirectionalArrowRelPos(1)
      .linkDirectionalParticles(l => (l.kind === 'contains' || l.confidence === 'mention' ? 0 : 2))
      .linkDirectionalParticleWidth(1.6)
      .linkDirectionalParticleSpeed(0.006)
      .cooldownTime(4000)
      .onNodeClick(n => { select(n.id); fly(n); });
    // The library's default camera suits big graphs; start closer, then frame
    // the graph once the layout settles.
    g3.cameraPosition({ x: 0, y: 0, z: Math.max(170, Math.cbrt(nodes.length) * 80) });
    let framed = false;
    g3.onEngineStop(() => { if (!framed) { framed = true; g3.zoomToFit(600, 40); } });
    const onResize = () => g3.width(el.clientWidth).height(el.clientHeight);
    window.addEventListener('resize', onResize);
    return {
      dispose() {
        window.removeEventListener('resize', onResize);
        try { g3.pauseAnimation(); if (g3._destructor) { g3._destructor(); } } catch { /* already gone */ }
      },
      focus(id) {
        const n = g3.graphData().nodes.find(x => x.id === id);
        if (n) { fly(n); }
      },
    };
  }

  // -------------------------------------------------------------------- table

  function renderTable(view) {
    const { edges } = visible();
    const q = $('search').value.trim().toLowerCase();
    let rows = edges.filter(e => e.kind !== 'contains').map(e => ({ e, from: byId.get(e.source), to: byId.get(e.target) }));
    if (q) {
      rows = rows.filter(r => [r.from.name, r.to.name, r.e.kind, r.e.confidence, r.e.evidence || '', relPath(r.e.file)]
        .some(s => s.toLowerCase().includes(q)));
    }
    const key = {
      from: r => r.from.name, kind: r => r.e.kind, to: r => r.to.name,
      confidence: r => ['declared', 'link', 'mention'].indexOf(r.e.confidence), where: r => relPath(r.e.file) + ':' + String(r.e.line || 0).padStart(6, '0'),
    };
    const k = key[state.sort.col] || key.from;
    rows.sort((a, b) => {
      const x = k(a), y = k(b);
      return (typeof x === 'number' ? x - y : String(x).localeCompare(String(y))) * state.sort.dir;
    });

    const th = (col, label) => h('th', {
      'aria-sort': state.sort.col === col ? (state.sort.dir > 0 ? 'ascending' : 'descending') : undefined,
      onclick: () => { state.sort = { col, dir: state.sort.col === col ? -state.sort.dir : 1 }; render(); },
    }, label);
    const nodeCell = n => h('td', {}, h('button', { class: 'linkish', onclick: () => select(n.id), title: n.kind }, dot(n.kind), h('span', { class: 't' }, n.name)));

    view.append(h('div', { class: 'tablewrap' },
      h('p', { class: 'muted' }, `${rows.length} connection${rows.length === 1 ? '' : 's'}${q ? ` matching “${q}”` : ''}. Click a column to sort.`),
      h('table', {},
        h('thead', {}, h('tr', {}, th('from', 'From'), th('kind', 'Connection'), th('to', 'To'), th('confidence', 'Certainty'), h('th', {}, 'Evidence'), th('where', 'Where'))),
        h('tbody', {}, rows.slice(0, 3000).map(r => h('tr', {},
          nodeCell(r.from),
          h('td', {}, h('span', { class: 'tag', style: `border-color:${EDGE_COLORS[r.e.kind] || ''}` }, r.e.kind)),
          nodeCell(r.to),
          h('td', {}, h('span', { class: `tag ${r.e.confidence}` }, CONF_LABEL[r.e.confidence])),
          h('td', { class: 'ev', title: r.e.evidence || '' }, r.e.evidence || ''),
          h('td', {}, r.e.file ? h('button', { class: 'linkish', onclick: () => openInEditor(r.e.file, r.e.line) },
            h('span', { class: 't' }, `${relPath(r.e.file)}:${(r.e.line || 0) + 1}`)) : '')))))));
    return null;
  }

  // ------------------------------------------------------------------ details

  function select(id) {
    state.selected = id;
    showDetails();
  }

  function showDetails() {
    const panel = $('details');
    const n = state.selected ? byId.get(state.selected) : undefined;
    if (!n || !data) { panel.hidden = true; panel.replaceChildren(); return; }
    const g = data.graph;
    const out = g.edges.filter(e => e.source === n.id && e.kind !== 'contains');
    const inc = g.edges.filter(e => e.target === n.id && e.kind !== 'contains');
    const problems = g.problems.filter(p => p.nodeId === n.id);
    const scope = n.scopeId ? g.nodes.find(x => SCOPE.has(x.kind) && x.scopeId === n.scopeId && x.id !== n.id) : undefined;
    const meta = Object.entries(n.meta || {}).filter(([k, v]) => !HIDDEN_META.has(k) && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length));
    const list = (edges, dir) => h('ul', {}, edges
      .map(e => ({ e, other: byId.get(dir === 'out' ? e.target : e.source) }))
      .filter(x => x.other)
      .sort((a, b) => a.other.name.localeCompare(b.other.name))
      .map(({ e, other }) => h('li', {},
        h('button', { class: 'linkish', onclick: () => { select(other.id); if (current && current.focus) { current.focus(other.id); } } }, dot(other.kind), h('span', { class: 't' }, other.name)),
        h('span', { class: `tag ${e.confidence}`, title: e.evidence || '' }, e.kind),
        e.file ? h('button', { class: 'go', title: `Open where this is written${e.evidence ? ':\n' + e.evidence : ''}`, onclick: () => openInEditor(e.file, e.line) }, '↗') : null)));

    panel.hidden = false;
    // replaceChildren would print null and arrays as text.
    panel.replaceChildren(...[
      h('div', { class: 'head' },
        h('span', { class: 'badge', style: `background:${kindOf(n.kind).color}` }, n.kind),
        h('button', { class: 'close', title: 'Close (Esc)', onclick: () => select(null) }, '×')),
      h('h2', {}, n.name),
      scope ? h('p', { class: 'muted' }, 'in ', h('button', { class: 'linkish', onclick: () => select(scope.id) }, h('span', { class: 't' }, scope.name))) : null,
      n.description ? h('p', { class: 'desc' }, n.description) : null,
      n.file ? h('p', {}, h('button', { class: 'primary', onclick: () => openInEditor(n.file, n.line) }, 'Open in VS Code'),
        ' ', h('span', { class: 'muted' }, relPath(n.file))) : null,
      meta.length ? h('dl', {}, meta.map(([k, v]) => [h('dt', {}, k), h('dd', {}, Array.isArray(v) ? v.join(', ') : String(v))])) : null,
      problems.length ? [h('h3', {}, `Problems (${problems.length})`), h('ul', { class: 'problems' }, problems.map(p => h('li', { class: p.severity }, p.message)))] : null,
      h('h3', {}, `Uses (${out.length})`), out.length ? list(out, 'out') : h('p', { class: 'muted' }, 'Nothing.'),
      h('h3', {}, `Used by (${inc.length})`), inc.length ? list(inc, 'in') : h('p', { class: 'muted' }, 'Nothing refers to it.'),
    ].flat().filter(Boolean));
  }

  // ------------------------------------------------------------------- search

  $('search').addEventListener('input', () => { if (state.tab === 'table') { render(); } });
  $('search').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !data) { return; }
    const q = $('search').value.trim().toLowerCase();
    if (!q) { return; }
    const hit = data.graph.nodes.find(n => n.name.toLowerCase() === q) || data.graph.nodes.find(n => n.name.toLowerCase().includes(q));
    if (!hit) { toast('No component matches'); return; }
    if (state.kinds[hit.kind] === false) { state.kinds[hit.kind] = true; buildKindChips(); render(); }
    // Explore shows the hit itself, so the panel need not cover the diagram.
    if (state.tab !== 'explore') { select(hit.id); }
    if (current && current.focus) { current.focus(hit.id); }
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { select(null); } });

  load();
})();

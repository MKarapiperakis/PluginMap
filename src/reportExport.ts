import * as fs from 'fs';
import * as path from 'path';
import { Graph } from './model';

/** The tags in index.html that a standalone export replaces with inline content. */
const TAGS = {
  exploreCss: '<link rel="stylesheet" href="explore.css">',
  css: '<link rel="stylesheet" href="report.css">',
  echarts: '<script src="lib/echarts.min.js"></script>',
  force3d: '<script src="lib/3d-force-graph.min.js"></script>',
  mermaid: '<script src="lib/mermaid.tiny.js"></script>',
  explore: '<script src="explore.js"></script>',
  app: '<script src="report.js"></script>',
};

/**
 * Builds a single HTML file with the libraries and the graph inlined, so it
 * can be opened from disk or shared without a server.
 */
export function buildStandaloneReport(extensionPath: string, graph: Graph, root: string, uriScheme: string): string {
  const read = (...p: string[]) => fs.readFileSync(path.join(extensionPath, ...p), 'utf8');
  let html = read('media', 'report', 'index.html');
  for (const [name, tag] of Object.entries(TAGS)) {
    if (!html.includes(tag)) { throw new Error(`report template is missing ${name}`); }
  }
  const data = { mode: 'standalone', root, uriScheme, graph };
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const script = (code: string) => `<script>${code.replace(/<\/script/gi, '<\\/script')}</script>`;

  // Use functions as replacements so "$" in the inlined code is left alone.
  html = html.replace(TAGS.exploreCss, () => `<style>${read('media', 'explore.css')}</style>`);
  html = html.replace(TAGS.css, () => `<style>${read('media', 'report', 'report.css')}</style>`);
  html = html.replace(TAGS.echarts, () => script(read('node_modules', 'echarts', 'dist', 'echarts.min.js')));
  html = html.replace(TAGS.force3d, () => script(read('node_modules', '3d-force-graph', 'dist', '3d-force-graph.min.js')));
  html = html.replace(TAGS.mermaid, () => script(read('node_modules', '@mermaid-js', 'tiny', 'dist', 'mermaid.tiny.js')));
  html = html.replace(TAGS.explore, () => script(read('media', 'explore.js')));
  html = html.replace(TAGS.app, () => `<script>window.PLUGINMAP_DATA = ${json};</script>\n` + script(read('media', 'report', 'report.js')));
  return html;
}

import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { GraphService } from './graphService';

type FromWebview =
  | { type: 'ready' }
  | { type: 'open'; file: string; line?: number }
  | { type: 'exportMermaid' }
  | { type: 'openReport' }
  | { type: 'copy'; text: string }
  | { type: 'savePng'; data: string };

/** The webview that draws the graph. One panel at a time. */
export class GraphPanel {
  private static current: GraphPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private pendingFocus: string | undefined;
  private ready = false;

  static show(extensionUri: vscode.Uri, service: GraphService, focusId?: string): void {
    if (GraphPanel.current) {
      GraphPanel.current.panel.reveal(undefined, false);
      if (focusId) { GraphPanel.current.focus(focusId); }
      return;
    }
    const panel = vscode.window.createWebviewPanel('pluginmap.graph', 'PluginMap', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(extensionUri, 'media'),
        vscode.Uri.joinPath(extensionUri, 'node_modules', 'cytoscape', 'dist'),
        vscode.Uri.joinPath(extensionUri, 'node_modules', '@mermaid-js', 'tiny', 'dist'),
      ],
    });
    GraphPanel.current = new GraphPanel(panel, extensionUri, service, focusId);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly service: GraphService,
    focusId: string | undefined,
  ) {
    this.pendingFocus = focusId;
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'activity.svg');
    panel.webview.html = this.html();
    this.disposables.push(
      panel.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m)),
      service.onDidChange(() => this.postGraph()),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  private focus(id: string): void {
    if (this.ready) { void this.panel.webview.postMessage({ type: 'focus', id }); }
    else { this.pendingFocus = id; }
  }

  private postGraph(): void {
    if (!this.ready) { return; }
    void this.panel.webview.postMessage({ type: 'graph', graph: this.service.current });
  }

  private async onMessage(m: FromWebview): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.ready = true;
        this.postGraph();
        if (this.pendingFocus) { this.focus(this.pendingFocus); this.pendingFocus = undefined; }
        break;
      case 'open': {
        const line = Math.max(0, m.line ?? 0);
        try {
          // Unlike showTextDocument, vscode.open also handles images and other binary files.
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(m.file), {
            selection: new vscode.Range(line, 0, line, 0),
            viewColumn: vscode.ViewColumn.Beside,
            preview: true,
          } satisfies vscode.TextDocumentShowOptions);
        } catch (e) {
          void vscode.window.showErrorMessage(`PluginMap could not open ${m.file}: ${e instanceof Error ? e.message : String(e)}`);
        }
        break;
      }
      case 'exportMermaid':
        await vscode.commands.executeCommand('pluginmap.exportMermaid');
        break;
      case 'openReport':
        await vscode.commands.executeCommand('pluginmap.openReport');
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage('PluginMap: Mermaid text copied', 3000);
        break;
      case 'savePng': {
        const target = await vscode.window.showSaveDialog({
          filters: { 'PNG image': ['png'] },
          defaultUri: vscode.workspace.workspaceFolders?.[0]
            ? vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'pluginmap.png')
            : undefined,
        });
        if (!target) { return; }
        const base64 = m.data.replace(/^data:image\/png;base64,/, '');
        await vscode.workspace.fs.writeFile(target, Buffer.from(base64, 'base64'));
        void vscode.window.showInformationMessage(`Saved ${target.fsPath}`);
        break;
      }
    }
  }

  private html(): string {
    const w = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    const media = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', f));
    const cytoscape = w.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'node_modules', 'cytoscape', 'dist', 'cytoscape.min.js'));
    const mermaid = w.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'node_modules', '@mermaid-js', 'tiny', 'dist', 'mermaid.tiny.js'));
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${w.cspSource} data:; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('explore.css')}">
<link rel="stylesheet" href="${media('main.css')}">
<title>PluginMap</title>
</head>
<body>
<header id="toolbar">
  <div class="views" role="tablist" aria-label="View">
    <button data-view="network" title="Force-directed network">Network</button>
    <button data-view="hierarchy" title="Top-down tree from each plugin">Hierarchy</button>
    <button data-view="lanes" title="One column per kind">Lanes</button>
    <button data-view="clusters" title="Components grouped inside their plugin">Clusters</button>
    <button data-view="radial" title="Most connected in the middle">Radial</button>
    <button data-view="matrix" title="Who refers to whom, as a grid">Matrix</button>
    <button data-view="explore" title="Pick one component and see only its connections">Explore</button>
  </div>
  <input id="search" type="search" placeholder="Search…" aria-label="Search components">
  <div class="actions">
    <button id="fit" title="Fit to screen">Fit</button>
    <button id="png" title="Save the current view as PNG">PNG</button>
    <button id="mermaid" title="Open as a Mermaid diagram">Mermaid</button>
    <button id="browser" title="Open the interactive report in your browser">Browser</button>
  </div>
</header>
<div id="main">
  <aside id="filters">
    <section>
      <h3>Show</h3>
      <div id="kinds"></div>
    </section>
    <section>
      <h3>Connections</h3>
      <label><input type="checkbox" data-conf="declared"> <span class="line solid"></span> Declared</label>
      <label><input type="checkbox" data-conf="link"> <span class="line dashed"></span> Explicit link</label>
      <label><input type="checkbox" data-conf="mention"> <span class="line dotted"></span> Mentioned in text</label>
      <label><input type="checkbox" id="contains"> Plugin membership</label>
    </section>
    <section id="focusSection">
      <h3>Focus</h3>
      <label><input type="checkbox" id="focusMode"> Only the selection's neighbours</label>
      <label>Depth <input type="range" id="depth" min="1" max="4" value="1"> <span id="depthValue">1</span></label>
    </section>
    <section id="statsSection">
      <h3>Workspace</h3>
      <div id="stats"></div>
    </section>
  </aside>
  <div id="canvasWrap">
    <div id="cy"></div>
    <div id="matrix" hidden></div>
    <div id="explore" hidden></div>
    <div id="empty" hidden>No Claude plugins, skills, agents or commands were found in this workspace.</div>
  </div>
  <aside id="details" hidden></aside>
</div>
<script nonce="${nonce}" src="${cytoscape}"></script>
<script nonce="${nonce}" src="${media('explore.js')}"></script>
<script nonce="${nonce}" src="${media('main.js')}" data-mermaid="${mermaid}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    GraphPanel.current = undefined;
    for (const d of this.disposables) { d.dispose(); }
  }
}

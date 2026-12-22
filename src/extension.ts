import * as vscode from 'vscode';
import { updateDiagnostics } from './diagnostics';
import { GraphPanel } from './graphPanel';
import { GraphService } from './graphService';
import { toMermaid } from './mermaid';
import { buildStandaloneReport } from './reportExport';
import { ReportServer } from './reportServer';
import { ComponentsTree } from './treeView';

export function activate(context: vscode.ExtensionContext): void {
  const service = new GraphService();
  const tree = new ComponentsTree();
  const diagnostics = vscode.languages.createDiagnosticCollection('pluginmap');
  const reports = new ReportServer(context.extensionPath, service);

  const treeView = vscode.window.createTreeView('pluginmap.components', { treeDataProvider: tree, showCollapseAll: true });

  /** The folder a command applies to: the one right-clicked, or a workspace folder. */
  async function pickFolder(uri: unknown): Promise<string | undefined> {
    if (uri instanceof vscode.Uri && uri.scheme === 'file') { return uri.fsPath; }
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
    if (folders.length === 0) {
      void vscode.window.showWarningMessage('Open a folder first.');
      return undefined;
    }
    if (folders.length === 1) { return folders[0].uri.fsPath; }
    const pick = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Which folder should the report cover?' });
    return pick?.uri.fsPath;
  }

  context.subscriptions.push(
    service,
    diagnostics,
    treeView,
    reports,
    service.onDidChange(graph => {
      tree.setGraph(graph);
      updateDiagnostics(diagnostics, graph);
      const components = graph.nodes.filter(n => n.kind !== 'plugin' && n.kind !== 'project' && n.kind !== 'tool' && n.kind !== 'file').length;
      treeView.message = components ? undefined : 'Nothing found yet.';
    }),

    vscode.commands.registerCommand('pluginmap.showGraph', () => GraphPanel.show(context.extensionUri, service)),
    vscode.commands.registerCommand('pluginmap.refresh', () => service.refresh()),
    vscode.commands.registerCommand('pluginmap.showNodeInGraph', (item: unknown) => {
      const node = ComponentsTree.nodeOf(item as Parameters<typeof ComponentsTree.nodeOf>[0]);
      GraphPanel.show(context.extensionUri, service, node?.id);
    }),
    vscode.commands.registerCommand('pluginmap.exportMermaid', async () => {
      const content = '# PluginMap graph\n\n```mermaid\n' + toMermaid(service.current) + '\n```\n';
      const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content });
      await vscode.window.showTextDocument(doc, { preview: false });
    }),
    vscode.commands.registerCommand('pluginmap.exportJson', async () => {
      const doc = await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(service.current, null, 2) });
      await vscode.window.showTextDocument(doc, { preview: false });
    }),

    vscode.commands.registerCommand('pluginmap.openReport', async (uri: unknown) => {
      const root = await pickFolder(uri);
      if (!root) { return; }
      try {
        await reports.open(root);
        await vscode.commands.executeCommand('setContext', 'pluginmap.reportRunning', true);
      } catch (e) {
        void vscode.window.showErrorMessage(`PluginMap could not start the report: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
    vscode.commands.registerCommand('pluginmap.stopReportServer', async () => {
      reports.stop();
      await vscode.commands.executeCommand('setContext', 'pluginmap.reportRunning', false);
      void vscode.window.showInformationMessage('PluginMap report server stopped.');
    }),
    vscode.commands.registerCommand('pluginmap.exportReport', async (uri: unknown) => {
      const root = await pickFolder(uri);
      if (!root) { return; }
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.joinPath(vscode.Uri.file(root), 'pluginmap-report.html'),
        filters: { 'HTML page': ['html'] },
      });
      if (!target) { return; }
      try {
        const html = buildStandaloneReport(context.extensionPath, service.build([root]), root, vscode.env.uriScheme);
        await vscode.workspace.fs.writeFile(target, Buffer.from(html, 'utf8'));
      } catch (e) {
        void vscode.window.showErrorMessage(`PluginMap could not export the report: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      const pick = await vscode.window.showInformationMessage(`Saved ${target.fsPath}`, 'Open in Browser');
      if (pick) { await vscode.env.openExternal(target); }
    }),
  );

  service.refresh();
}

export function deactivate(): void { /* disposables handle cleanup */ }

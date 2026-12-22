import * as vscode from 'vscode';
import { Graph, Severity } from './model';

const SEVERITY: Record<Severity, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};

/** Shows the graph's problems in the Problems panel. */
export function updateDiagnostics(collection: vscode.DiagnosticCollection, graph: Graph): void {
  const byFile = new Map<string, vscode.Diagnostic[]>();
  for (const p of graph.problems) {
    if (!p.file) { continue; }
    const line = Math.max(0, p.line ?? 0);
    const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER), p.message, SEVERITY[p.severity]);
    d.source = 'PluginMap';
    d.code = p.code;
    const list = byFile.get(p.file) ?? [];
    list.push(d);
    byFile.set(p.file, list);
  }
  collection.clear();
  for (const [file, list] of byFile) { collection.set(vscode.Uri.file(file), list); }
}

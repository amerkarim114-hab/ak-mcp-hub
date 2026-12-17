/** One webview that shows what every server actually offers. */

import * as vscode from 'vscode';
import { ServerDef } from '../mcp/config';
import { TestResult } from '../mcp/client';

export interface PanelEntry {
  def: ServerDef;
  result: TestResult;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function nonce(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let index = 0; index < 32; index += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function requiredParams(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const required = (schema as { required?: unknown }).required;
  return Array.isArray(required) ? required.filter((entry): entry is string => typeof entry === 'string') : [];
}

function renderEntry(entry: PanelEntry): string {
  const { def, result } = entry;
  const header = `
    <section class="server">
      <h2>${escapeHtml(def.name)} <span class="badge ${result.ok ? 'ok' : 'bad'}">${result.ok ? `${result.tools.length} tools` : 'failed'}</span></h2>
      <p class="meta">${escapeHtml(def.type)} · ${escapeHtml(def.scope)} · ${result.durationMs} ms${
        result.serverInfo?.name ? ` · ${escapeHtml(result.serverInfo.name)}${result.serverInfo.version ? ' ' + escapeHtml(result.serverInfo.version) : ''}` : ''
      }</p>
      ${result.error ? `<p class="error">${escapeHtml(result.error)}</p>` : ''}
      ${result.stderr ? `<pre class="stderr">${escapeHtml(result.stderr)}</pre>` : ''}
      ${
        result.tools.length
          ? `<table><thead><tr><th>Tool</th><th>Description</th><th>Required</th></tr></thead><tbody>${result.tools
              .map(
                (tool) =>
                  `<tr><td class="name">${escapeHtml(tool.name)}</td><td>${escapeHtml(tool.description ?? '')}</td><td class="req">${requiredParams(
                    tool.inputSchema
                  )
                    .map((param) => `<code>${escapeHtml(param)}</code>`)
                    .join(' ') || '<span class="none">none</span>'}</td></tr>`
              )
              .join('')}</tbody></table>`
          : result.ok
            ? '<p class="none">This server answered but lists no tools.</p>'
            : ''
      }
    </section>`;
  return header;
}

export function toolsHtml(entries: PanelEntry[], workspaceName: string): string {
  const styleNonce = nonce();
  const scriptNonce = nonce();
  const totalTools = entries.reduce((sum, entry) => sum + entry.result.tools.length, 0);
  const working = entries.filter((entry) => entry.result.ok).length;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${styleNonce}'; script-src 'nonce-${scriptNonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AK MCP Hub — tools</title>
<style nonce="${styleNonce}">
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 16px 20px 48px; }
  h1 { font-size: 1.25rem; margin: 0 0 4px; }
  .summary { color: var(--vscode-descriptionForeground); margin: 0 0 16px; }
  input[type=search] { width: 100%; max-width: 420px; padding: 6px 8px; margin-bottom: 18px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; }
  section.server { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 12px 14px; margin-bottom: 16px; }
  h2 { font-size: 1rem; margin: 0 0 4px; }
  .meta { color: var(--vscode-descriptionForeground); font-size: 0.85em; margin: 0 0 8px; }
  .badge { font-size: 0.75em; padding: 1px 8px; border-radius: 10px; margin-left: 8px; vertical-align: middle; }
  .badge.ok { background: var(--vscode-testing-iconPassed); color: #fff; }
  .badge.bad { background: var(--vscode-testing-iconFailed); color: #fff; }
  .error { color: var(--vscode-errorForeground); margin: 6px 0; }
  .stderr { background: var(--vscode-textCodeBlock-background); padding: 8px; border-radius: 4px; overflow: auto; max-height: 160px; font-size: 0.85em; }
  table { width: 100%; border-collapse: collapse; font-size: 0.9em; }
  th { text-align: left; font-weight: 600; border-bottom: 1px solid var(--vscode-panel-border); padding: 4px 6px; }
  td { padding: 4px 6px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; }
  td.name { font-family: var(--vscode-editor-font-family); white-space: nowrap; }
  code { background: var(--vscode-textCodeBlock-background); padding: 0 4px; border-radius: 3px; }
  .none { color: var(--vscode-descriptionForeground); }
  .hidden { display: none; }
</style>
</head>
<body>
  <h1>AK MCP Hub</h1>
  <p class="summary">${escapeHtml(workspaceName)} · ${working}/${entries.length} servers answered · ${totalTools} tools</p>
  <input type="search" id="filter" placeholder="Filter tools by name, description or parameter">
  ${entries.map(renderEntry).join('\n')}
<script nonce="${scriptNonce}">
  const input = document.getElementById('filter');
  const rows = Array.from(document.querySelectorAll('tbody tr'));
  const sections = Array.from(document.querySelectorAll('section.server'));
  input.addEventListener('input', () => {
    const needle = input.value.trim().toLowerCase();
    for (const row of rows) {
      const text = row.textContent.toLowerCase();
      row.classList.toggle('hidden', needle.length > 0 && !text.includes(needle));
    }
    for (const section of sections) {
      const visible = section.querySelectorAll('tbody tr:not(.hidden)').length;
      const hasTable = section.querySelector('tbody') !== null;
      section.classList.toggle('hidden', needle.length > 0 && hasTable && visible === 0);
    }
  });
</script>
</body>
</html>`;
}

export function showToolsPanel(entries: PanelEntry[], workspaceName: string, reuse?: vscode.WebviewPanel): vscode.WebviewPanel {
  const panel =
    reuse ??
    vscode.window.createWebviewPanel('akMcp.tools', 'AK MCP Hub — Tools', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
  panel.webview.html = toolsHtml(entries, workspaceName);
  return panel;
}

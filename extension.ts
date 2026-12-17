import * as vscode from 'vscode';
import { Issue, ServerDef, parseConfig, readForeignConfig, splitArgs, parseEnvInput, toConfigEntry } from './mcp/config';
import { testServer } from './mcp/client';
import { LoadedConfig, loadConfig, removeServer, renameServer, saveServer, workspaceUri, writeWorkspaceServers } from './mcp/store';
import { Node, ServerTree } from './mcp/tree';
import { PanelEntry, showToolsPanel } from './panels/toolsPanel';

let tree: ServerTree;
let diagnostics: vscode.DiagnosticCollection;
let panel: vscode.WebviewPanel | undefined;

function timeoutMs(): number {
  return vscode.workspace.getConfiguration('akMcp').get<number>('timeoutMs', 15000);
}

function protocolVersion(): string {
  return vscode.workspace.getConfiguration('akMcp').get<string>('protocolVersion', '2024-11-05');
}

/** Turn issues into editor diagnostics, pointing at the server's line when we can. */
function toDiagnostics(text: string, issues: Issue[]): vscode.Diagnostic[] {
  const lines = text.split(/\r?\n/);
  return issues.map((issue) => {
    let line = 0;
    const needle = issue.server ? `"${issue.server}"` : '';
    if (needle) {
      const found = lines.findIndex((candidate) => candidate.includes(needle));
      if (found >= 0) line = found;
    }
    const range = new vscode.Range(line, 0, line, Math.max(1, lines[line]?.length ?? 1));
    const diagnostic = new vscode.Diagnostic(
      range,
      issue.message,
      issue.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
    );
    diagnostic.source = 'AK MCP Hub';
    return diagnostic;
  });
}

async function validateFile(uri: vscode.Uri): Promise<number> {
  let text = '';
  try {
    text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
  } catch {
    diagnostics.delete(uri);
    return 0;
  }
  const parsed = parseConfig(text, 'workspace');
  const list = toDiagnostics(text, parsed.issues);
  diagnostics.set(uri, list);
  return list.filter((item) => item.severity === vscode.DiagnosticSeverity.Error).length;
}

async function refresh(): Promise<LoadedConfig> {
  const loaded = await loadConfig();
  tree.setConfig(loaded);
  await validateFile(loaded.workspaceUri);
  if (loaded.userUri && loaded.user) await validateFile(loaded.userUri);
  return loaded;
}

function describeServer(def: ServerDef): string {
  return def.type === 'stdio' ? [def.command, ...(def.args ?? [])].join(' ') : def.url ?? '';
}

async function pickServer(loaded: LoadedConfig, placeHolder = 'Pick an MCP server'): Promise<ServerDef | undefined> {
  if (!loaded.servers.length) {
    void vscode.window.showInformationMessage('No MCP servers configured yet. Use "AK MCP Hub: Add Server".');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    loaded.servers.map((def) => ({
      label: def.name,
      description: def.type,
      detail: `${describeServer(def)}  (${def.scope})`,
      def,
    })),
    { placeHolder, matchOnDetail: true }
  );
  return picked?.def;
}

async function runTest(def: ServerDef): Promise<void> {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `AK MCP Hub: testing ${def.name}`, cancellable: false },
    async () => {
      const result = await testServer(def, { timeoutMs: timeoutMs(), protocolVersion: protocolVersion() });
      tree.setResult(def.name, result);
      if (!result.ok) {
        const choice = await vscode.window.showErrorMessage(
          `${def.name} failed: ${result.error ?? 'unknown error'}`,
          'Show details'
        );
        if (choice === 'Show details') {
          panel = showToolsPanel([{ def, result }], workspaceLabel(), panel);
          panel.reveal(vscode.ViewColumn.Active);
        }
        return;
      }
      const choice = await vscode.window.showInformationMessage(
        `${def.name}: ${result.tools.length} tools in ${result.durationMs} ms`,
        'Show tools'
      );
      if (choice === 'Show tools') {
        panel = showToolsPanel([{ def, result }], workspaceLabel(), panel);
        panel.reveal(vscode.ViewColumn.Active);
      }
    }
  );
}

function workspaceLabel(): string {
  return vscode.workspace.workspaceFolders?.[0]?.name ?? 'no workspace folder';
}

async function addServer(): Promise<void> {
  const loaded = await refresh();
  const type = await vscode.window.showQuickPick(
    [
      { label: 'stdio', description: 'a local command the editor starts', value: 'stdio' as const },
      { label: 'http', description: 'a remote server reached by URL', value: 'http' as const },
    ],
    { placeHolder: 'How does this server run?' }
  );
  if (!type) return;

  const name = await vscode.window.showInputBox({
    title: 'Server name',
    prompt: 'A short name, unique in this file (for example filesystem)',
    validateInput: (value) => {
      if (!value.trim()) return 'A name is required';
      if (loaded.servers.some((server) => server.name === value.trim() && server.scope === 'workspace')) {
        return 'That name already exists in the workspace file';
      }
      return undefined;
    },
  });
  if (!name) return;

  const scopePick = loaded.user
    ? await vscode.window.showQuickPick(
        [
          { label: 'Workspace', description: '.vscode/mcp.json', value: 'workspace' as const },
          { label: 'User', description: 'the user-level mcp.json', value: 'user' as const },
        ],
        { placeHolder: 'Where should it be written?' }
      )
    : { label: 'Workspace', value: 'workspace' as const };
  if (!scopePick) return;

  let def: ServerDef;
  if (type.value === 'stdio') {
    const command = await vscode.window.showInputBox({
      title: 'Command',
      prompt: 'The executable to start, for example npx',
      value: 'npx',
      validateInput: (value) => (value.trim() ? undefined : 'A command is required'),
    });
    if (!command) return;
    const argsInput = await vscode.window.showInputBox({
      title: 'Arguments',
      prompt: 'Space separated; use quotes to keep an argument together',
      placeHolder: '-y @modelcontextprotocol/server-filesystem .',
    });
    if (argsInput === undefined) return;
    const envInput = await vscode.window.showInputBox({
      title: 'Environment variables (optional)',
      prompt: 'KEY=value, one per line or comma separated',
    });
    if (envInput === undefined) return;
    def = { name: name.trim(), type: 'stdio', command: command.trim(), scope: scopePick.value };
    const args = splitArgs(argsInput);
    if (args.length) def.args = args;
    const env = parseEnvInput(envInput);
    if (Object.keys(env).length) def.env = env;
  } else {
    const url = await vscode.window.showInputBox({
      title: 'URL',
      prompt: 'https://… (an ${input:…} reference is allowed)',
      validateInput: (value) => (value.trim() ? undefined : 'A URL is required'),
    });
    if (!url) return;
    const headersInput = await vscode.window.showInputBox({
      title: 'Headers (optional)',
      prompt: 'KEY=value, one per line or comma separated',
    });
    if (headersInput === undefined) return;
    def = { name: name.trim(), type: 'http', url: url.trim(), scope: scopePick.value };
    const headers = parseEnvInput(headersInput);
    if (Object.keys(headers).length) def.headers = headers;
  }

  try {
    await saveServer(def, scopePick.value);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return;
  }
  await refresh();
  const test = await vscode.window.showInformationMessage(`Added ${def.name}. Test it now?`, 'Test now');
  if (test === 'Test now') await runTest(def);
}

async function showAllTools(): Promise<void> {
  const loaded = await refresh();
  if (!loaded.servers.length) {
    void vscode.window.showInformationMessage('No MCP servers configured yet. Use "AK MCP Hub: Add Server".');
    return;
  }
  const entries: PanelEntry[] = [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'AK MCP Hub: testing every server', cancellable: false },
    async (progress) => {
      for (let index = 0; index < loaded.servers.length; index += 1) {
        const def = loaded.servers[index];
        progress.report({ message: def.name, increment: 100 / loaded.servers.length });
        const result = await testServer(def, { timeoutMs: timeoutMs(), protocolVersion: protocolVersion() });
        tree.setResult(def.name, result);
        entries.push({ def, result });
      }
    }
  );
  panel = showToolsPanel(entries, workspaceLabel(), panel);
  panel.reveal(vscode.ViewColumn.Active);
}

async function importConfig(): Promise<void> {
  const loaded = await refresh();
  const text = await vscode.window.showInputBox({
    title: 'Paste a Claude Desktop / Cursor configuration',
    prompt: 'The whole JSON, or just the "mcpServers" block',
    ignoreFocusOut: true,
  });
  if (!text) return;
  const read = readForeignConfig(text);
  const errors = read.issues.filter((issue) => issue.severity === 'error');
  if (errors.length) {
    void vscode.window.showErrorMessage(`That configuration has errors: ${errors[0].message}`);
    return;
  }
  const names = Object.keys(read.servers);
  if (!names.length) {
    void vscode.window.showWarningMessage('No servers found in that JSON.');
    return;
  }
  const clashes = names.filter((name) => loaded.servers.some((server) => server.name === name));
  const confirm = await vscode.window.showInformationMessage(
    `Import ${names.length} server(s) into the workspace file?${clashes.length ? ` These will be overwritten: ${clashes.join(', ')}` : ''}`,
    'Import'
  );
  if (confirm !== 'Import') return;
  const defs: ServerDef[] = names.map((name) => {
    const parsed = parseConfig(JSON.stringify({ servers: { [name]: read.servers[name] } }), 'workspace');
    return parsed.servers[0];
  }).filter((def): def is ServerDef => Boolean(def));
  await writeWorkspaceServers(defs, 'servers');
  await refresh();
  void vscode.window.showInformationMessage(`Imported ${defs.length} server(s).`);
}

export function activate(context: vscode.ExtensionContext): void {
  tree = new ServerTree();
  diagnostics = vscode.languages.createDiagnosticCollection('akMcp');
  context.subscriptions.push(diagnostics);

  const view = vscode.window.createTreeView('akMcp.servers', { treeDataProvider: tree, showCollapseAll: true });
  context.subscriptions.push(view);

  const register = (command: string, handler: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(command, handler));
  };

  register('akMcp.refresh', async () => {
    await refresh();
    tree.clearResults();
  });

  register('akMcp.addServer', async () => addServer());

  register('akMcp.testServer', async (node?: unknown) => {
    const loaded = await refresh();
    const def =
      node && typeof node === 'object' && (node as Node).kind === 'server'
        ? (node as { def: ServerDef }).def
        : await pickServer(loaded, 'Pick a server to test');
    if (def) await runTest(def);
  });

  register('akMcp.showTools', async () => showAllTools());

  register('akMcp.removeServer', async (node?: unknown) => {
    const loaded = await refresh();
    const def =
      node && typeof node === 'object' && (node as Node).kind === 'server'
        ? (node as { def: ServerDef }).def
        : await pickServer(loaded, 'Pick a server to remove');
    if (!def) return;
    const confirm = await vscode.window.showWarningMessage(
      `Remove ${def.name} from the ${def.scope} configuration?`,
      { modal: true },
      'Remove'
    );
    if (confirm !== 'Remove') return;
    await removeServer(def.name, def.scope);
    await refresh();
  });

  register('akMcp.duplicateServer', async (node?: unknown) => {
    const loaded = await refresh();
    const def =
      node && typeof node === 'object' && (node as Node).kind === 'server'
        ? (node as { def: ServerDef }).def
        : await pickServer(loaded, 'Pick a server to duplicate');
    if (!def) return;
    const name = await vscode.window.showInputBox({
      title: 'New name',
      value: `${def.name}-copy`,
      validateInput: (value) => (value.trim() ? undefined : 'A name is required'),
    });
    if (!name) return;
    try {
      await renameServer(def.name, name.trim(), def.scope);
      await saveServer({ ...def, name: name.trim() }, def.scope).catch(() => undefined);
      await refresh();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  });

  register('akMcp.copyServerJson', async (node?: unknown) => {
    const loaded = await refresh();
    const def =
      node && typeof node === 'object' && (node as Node).kind === 'server'
        ? (node as { def: ServerDef }).def
        : await pickServer(loaded, 'Pick a server to copy');
    if (!def) return;
    await vscode.env.clipboard.writeText(JSON.stringify({ [def.name]: toConfigEntry(def) }, null, 2));
    void vscode.window.showInformationMessage(`Copied ${def.name}.`);
  });

  register('akMcp.openConfig', async () => {
    const uri = workspaceUri();
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document);
    } catch {
      const create = await vscode.window.showInformationMessage('No mcp.json in this workspace yet. Create one?', 'Create');
      if (create === 'Create') {
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
        await vscode.workspace.fs.writeFile(uri, Buffer.from('{\n  "servers": {}\n}\n', 'utf8'));
        const document = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(document);
      }
    }
  });

  register('akMcp.validateConfig', async () => {
    const loaded = await refresh();
    const errors = await validateFile(loaded.workspaceUri);
    const problems = loaded.issues.length;
    if (!problems) void vscode.window.showInformationMessage('The MCP configuration is valid.');
    else
      void vscode.window.showWarningMessage(
        `${problems} problem(s) in the configuration, ${errors} of them errors. See the Problems panel.`
      );
  });

  register('akMcp.importConfig', async () => importConfig());

  const watcher = vscode.workspace.createFileSystemWatcher('**/{mcp.json,.vscode/mcp.json}');
  context.subscriptions.push(
    watcher,
    watcher.onDidChange(() => void refresh()),
    watcher.onDidCreate(() => void refresh()),
    watcher.onDidDelete(() => void refresh()),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.uri.fsPath.endsWith('mcp.json')) {
        diagnostics.set(document.uri, toDiagnostics(document.getText(), parseConfig(document.getText(), 'workspace').issues));
        void refresh();
      }
    })
  );

  void refresh();
}

export function deactivate(): void {
  panel?.dispose();
  panel = undefined;
}

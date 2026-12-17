/** Reading and writing the two mcp.json files, through the VS Code API. */

import * as vscode from 'vscode';
import {
  Issue,
  ParsedConfig,
  ServerDef,
  mergeServers,
  parseConfig,
  serializeConfig,
  toConfigEntry,
} from './config';

export interface LoadedConfig {
  workspaceUri: vscode.Uri;
  userUri?: vscode.Uri;
  workspace: ParsedConfig;
  user?: ParsedConfig;
  servers: ServerDef[];
  conflicts: string[];
  issues: Issue[];
}

export function workspaceUri(): vscode.Uri {
  const relative = vscode.workspace.getConfiguration('akMcp').get<string>('workspaceConfigPath', '.vscode/mcp.json');
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) return vscode.Uri.joinPath(folder.uri, relative);
  return vscode.Uri.joinPath(vscode.Uri.file(require('node:os').homedir()), relative);
}

export function userUri(): vscode.Uri | undefined {
  const configured = vscode.workspace.getConfiguration('akMcp').get<string>('userConfigPath', '').trim();
  if (!configured) return undefined;
  const expanded = configured.startsWith('~')
    ? require('node:path').join(require('node:os').homedir(), configured.slice(1))
    : configured;
  return vscode.Uri.file(expanded);
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString('utf8');
  } catch {
    return undefined;
  }
}

export async function loadConfig(): Promise<LoadedConfig> {
  const wsUri = workspaceUri();
  const wsText = await readText(wsUri);
  const workspace = parseConfig(wsText ?? '', 'workspace');
  const issues: Issue[] = [...workspace.issues];

  const usrUri = userUri();
  let user: ParsedConfig | undefined;
  if (usrUri) {
    const userText = await readText(usrUri);
    if (userText !== undefined) {
      user = parseConfig(userText, 'user');
      issues.push(...user.issues);
    }
  }

  const merged = mergeServers(workspace.servers, user?.servers ?? []);
  return {
    workspaceUri: wsUri,
    userUri: usrUri,
    workspace,
    user,
    servers: merged.servers,
    conflicts: merged.conflicts,
    issues,
  };
}

/** Read the raw file as JSON, keeping any keys this extension does not own. */
async function readRoot(uri: vscode.Uri): Promise<Record<string, unknown>> {
  const text = await readText(uri);
  if (!text || !text.trim()) return { servers: {} };
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // A broken file is reported by validation; do not silently rewrite it.
    throw new Error(`${vscode.workspace.asRelativePath(uri)} is not valid JSON, fix it before adding a server`);
  }
  throw new Error(`${vscode.workspace.asRelativePath(uri)} does not contain a JSON object`);
}

export async function saveServer(def: ServerDef, scope: 'workspace' | 'user'): Promise<void> {
  const uri = scope === 'user' ? userUri() : workspaceUri();
  if (!uri) throw new Error('no user configuration path is set (akMcp.userConfigPath)');
  const root = await readRoot(uri);
  const key = root.servers && typeof root.servers === 'object' && !Array.isArray(root.servers) ? 'servers' : 'mcpServers';
  const table = (root[key] && typeof root[key] === 'object' ? root[key] : {}) as Record<string, unknown>;
  table[def.name] = toConfigEntry(def);
  root[key] = table;
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
  await vscode.workspace.fs.writeFile(uri, Buffer.from(`${JSON.stringify(root, null, 2)}\n`, 'utf8'));
}

export async function removeServer(name: string, scope: 'workspace' | 'user'): Promise<boolean> {
  const uri = scope === 'user' ? userUri() : workspaceUri();
  if (!uri) return false;
  const root = await readRoot(uri);
  for (const key of ['servers', 'mcpServers']) {
    const table = root[key];
    if (table && typeof table === 'object' && !Array.isArray(table) && name in (table as Record<string, unknown>)) {
      delete (table as Record<string, unknown>)[name];
      await vscode.workspace.fs.writeFile(uri, Buffer.from(`${JSON.stringify(root, null, 2)}\n`, 'utf8'));
      return true;
    }
  }
  return false;
}

export async function renameServer(from: string, to: string, scope: 'workspace' | 'user'): Promise<void> {
  const uri = scope === 'user' ? userUri() : workspaceUri();
  if (!uri) throw new Error('no configuration file for that scope');
  const root = await readRoot(uri);
  for (const key of ['servers', 'mcpServers']) {
    const table = root[key] as Record<string, unknown> | undefined;
    if (table && typeof table === 'object' && from in table) {
      table[to] = table[from];
      delete table[from];
      await vscode.workspace.fs.writeFile(uri, Buffer.from(`${JSON.stringify(root, null, 2)}\n`, 'utf8'));
      return;
    }
  }
  throw new Error(`server "${from}" is not in that file`);
}

/** Write a full set of servers to the workspace file (used by the import command). */
export async function writeWorkspaceServers(
  servers: ServerDef[],
  key: 'servers' | 'mcpServers' = 'servers'
): Promise<void> {
  const uri = workspaceUri();
  const root = await readRoot(uri).catch(() => ({}) as Record<string, unknown>);
  const existing = (root[key] as Record<string, unknown> | undefined) ?? {};
  const merged: ServerDef[] = [];
  for (const [name, value] of Object.entries(existing)) {
    const parsed = parseConfig(JSON.stringify({ servers: { [name]: value } }), 'workspace');
    if (parsed.servers[0]) merged.push(parsed.servers[0]);
  }
  for (const def of servers) {
    const index = merged.findIndex((entry) => entry.name === def.name);
    if (index >= 0) merged[index] = def;
    else merged.push(def);
  }
  const text = serializeConfig(merged, key, Array.isArray(root.inputs) ? root.inputs : []);
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
}

export { readText };

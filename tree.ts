/** The sidebar tree: servers grouped by where they are configured. */

import * as vscode from 'vscode';
import { ServerDef, Issue } from './config';
import { LoadedConfig } from './store';
import { TestResult } from './client';

export type Node =
  | { kind: 'group'; id: 'workspace' | 'user' | 'issues'; label: string; children: Node[] }
  | { kind: 'server'; def: ServerDef; result?: TestResult }
  | { kind: 'issue'; issue: Issue };

export class ServerTree implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  private loaded?: LoadedConfig;
  private readonly results = new Map<string, TestResult>();

  setConfig(loaded: LoadedConfig): void {
    this.loaded = loaded;
    // Results belong to a configuration; drop the ones whose server is gone.
    const names = new Set(loaded.servers.map((server) => server.name));
    for (const key of [...this.results.keys()]) if (!names.has(key)) this.results.delete(key);
    this.emitter.fire(undefined);
  }

  getConfig(): LoadedConfig | undefined {
    return this.loaded;
  }

  setResult(name: string, result: TestResult): void {
    this.results.set(name, result);
    this.emitter.fire(undefined);
  }

  getResult(name: string): TestResult | undefined {
    return this.results.get(name);
  }

  clearResults(): void {
    this.results.clear();
    this.emitter.fire(undefined);
  }

  getChildren(element?: Node): Node[] {
    if (!this.loaded) return [];
    if (!element) {
      const workspaceServers = this.loaded.servers.filter((server) => server.scope === 'workspace');
      const userServers = this.loaded.servers.filter((server) => server.scope === 'user');
      const groups: Node[] = [
        {
          kind: 'group',
          id: 'workspace',
          label: `Workspace (${workspaceServers.length})`,
          children: workspaceServers.map((def) => ({ kind: 'server', def, result: this.results.get(def.name) })),
        },
      ];
      if (this.loaded.user) {
        groups.push({
          kind: 'group',
          id: 'user',
          label: `User (${userServers.length})`,
          children: userServers.map((def) => ({ kind: 'server', def, result: this.results.get(def.name) })),
        });
      }
      if (this.loaded.issues.length) {
        groups.push({
          kind: 'group',
          id: 'issues',
          label: `Problems (${this.loaded.issues.length})`,
          children: this.loaded.issues.map((issue) => ({ kind: 'issue', issue })),
        });
      }
      return groups;
    }
    if (element.kind === 'group') return element.children;
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `group:${node.id}`;
      item.contextValue = 'akMcp.group';
      if (node.id === 'issues') item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
      return item;
    }

    if (node.kind === 'issue') {
      const item = new vscode.TreeItem(node.issue.message, vscode.TreeItemCollapsibleState.None);
      item.tooltip = `${node.issue.path || 'file'}\n${node.issue.message}`;
      item.iconPath = new vscode.ThemeIcon(node.issue.severity === 'error' ? 'error' : 'warning');
      item.description = node.issue.server ?? '';
      return item;
    }

    const { def, result } = node;
    const item = new vscode.TreeItem(def.name, vscode.TreeItemCollapsibleState.None);
    item.id = `server:${def.scope}:${def.name}`;
    item.contextValue = 'akMcp.server';
    const target = def.type === 'stdio' ? [def.command, ...(def.args ?? [])].join(' ') : def.url;
    item.description = result
      ? result.ok
        ? `${result.tools.length} tools`
        : 'failed'
      : def.type;
    item.tooltip = new vscode.MarkdownString(
      [
        `**${def.name}** (${def.type}, ${def.scope})`,
        '',
        '`' + (target ?? '') + '`',
        result
          ? result.ok
            ? `\nAnswered in ${result.durationMs} ms with ${result.tools.length} tools.`
            : `\nFailed: ${result.error ?? 'unknown error'}`
          : '',
      ].join('\n')
    );
    if (result) {
      item.iconPath = result.ok
        ? new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'))
        : new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
    } else {
      item.iconPath = new vscode.ThemeIcon(def.type === 'stdio' ? 'terminal' : 'globe');
    }
    item.command = {
      command: 'akMcp.testServer',
      title: 'Test Server',
      arguments: [node],
    };
    return item;
  }
}

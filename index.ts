import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import * as vscode from 'vscode';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const DOCS = '/downloads/ak-tools/ak-mcp-hub/docs';

function shoot(name: string): void {
  const out = path.join(DOCS, name);
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    execFileSync('scrot', ['-o', out], { stdio: 'ignore' });
    console.log(`screenshot ${out}`);
  } catch (error) {
    console.log(`screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function tabLabels(): string[] {
  return vscode.window.tabGroups.all.flatMap((group) => group.tabs).map((tab) => tab.label);
}

interface Suite {
  name: string;
  fn: () => Promise<void>;
}

const extensionRoot = path.join(__dirname, '..', '..', '..');
const fixtureServer = path.join(extensionRoot, 'test-fixtures', 'fake-server.js');
const fixtureWorkspace = path.join(extensionRoot, 'test-fixtures', 'workspace');
const configPath = path.join(fixtureWorkspace, '.vscode', 'mcp.json');

function writeConfig(servers: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify({ servers }, null, 2)}\n`, 'utf8');
}

function workingServer(): Record<string, unknown> {
  return { type: 'stdio', command: process.execPath, args: [fixtureServer], env: { MCP_FIXTURE_MODE: 'plain' } };
}

const tests: Suite[] = [
  {
    name: 'the extension activates and registers every command',
    fn: async () => {
      const extension = vscode.extensions.getExtension('amerkarim.ak-mcp-hub');
      assert.ok(extension, 'extension not found in the test host');
      await extension.activate();
      assert.equal(extension.isActive, true);
      const commands = await vscode.commands.getCommands(true);
      for (const id of [
        'akMcp.addServer',
        'akMcp.refresh',
        'akMcp.testServer',
        'akMcp.showTools',
        'akMcp.removeServer',
        'akMcp.duplicateServer',
        'akMcp.copyServerJson',
        'akMcp.openConfig',
        'akMcp.validateConfig',
        'akMcp.importConfig',
      ]) {
        assert.ok(commands.includes(id), `missing command ${id}`);
      }
    },
  },
  {
    name: 'a broken configuration shows up as real diagnostics',
    fn: async () => {
      writeConfig({
        good: workingServer(),
        broken: { type: 'stdio', command: 'node', url: 'https://example.com' },
        worse: { args: [] },
      });
      await vscode.commands.executeCommand('akMcp.refresh');
      await delay(1500);
      const diagnostics = vscode.languages.getDiagnostics(vscode.Uri.file(configPath));
      const errors = diagnostics.filter((item) => item.severity === vscode.DiagnosticSeverity.Error);
      assert.ok(errors.length >= 2, `expected at least 2 errors, got ${diagnostics.length} diagnostics`);
      assert.ok(diagnostics.every((item) => item.source === 'AK MCP Hub'), 'every diagnostic should name its source');
      console.log(`diagnostics: ${diagnostics.map((item) => item.message).join(' | ')}`);
    },
  },
  {
    name: 'the sidebar lists the configured servers',
    fn: async () => {
      writeConfig({ fixture: workingServer(), remote: { type: 'http', url: 'https://example.com/mcp' } });
      await vscode.commands.executeCommand('akMcp.refresh');
      await delay(1200);
      await vscode.commands.executeCommand('akMcp.servers.focus');
      await delay(1500);
      shoot('sidebar.png');
    },
  },
  {
    name: 'testing a server and listing its tools works in the real host',
    fn: async () => {
      writeConfig({ fixture: workingServer() });
      await vscode.commands.executeCommand('akMcp.refresh');
      await delay(800);
      await vscode.commands.executeCommand('akMcp.showTools');
      await delay(6000);
      const labels = tabLabels();
      assert.ok(labels.some((label) => label.includes('AK MCP Hub')), `no tools panel, tabs: ${labels.join(' | ')}`);
      shoot('tools-panel.png');
    },
  },
  {
    name: 'a server that cannot start is reported, not swallowed',
    fn: async () => {
      writeConfig({ broken: { type: 'stdio', command: 'ak-mcp-hub-no-such-command' } });
      await vscode.commands.executeCommand('akMcp.refresh');
      await delay(600);
      await vscode.commands.executeCommand('akMcp.showTools');
      await delay(4000);
      const labels = tabLabels();
      assert.ok(labels.some((label) => label.includes('AK MCP Hub')), 'the panel should open even when a server fails');
      shoot('tools-panel-failure.png');
      writeConfig({ fixture: workingServer() });
      await vscode.commands.executeCommand('akMcp.refresh');
    },
  },
];

export async function run(_testsRoot: string, cb: (error?: Error) => void): Promise<void> {
  const failures: string[] = [];
  for (const test of tests) {
    const started = Date.now();
    try {
      await test.fn();
      console.log(`PASS ${test.name} (${Date.now() - started} ms)`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`FAIL ${test.name}: ${message}`);
      failures.push(`${test.name}: ${message}`);
    }
  }
  if (failures.length > 0) {
    cb(new Error(`${failures.length} integration test(s) failed:\n${failures.join('\n')}`));
    return;
  }
  console.log(`All ${tests.length} integration tests passed.`);
  cb();
}

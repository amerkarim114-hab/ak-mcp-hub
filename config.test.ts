import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  inputReferences,
  mergeServers,
  parseConfig,
  parseEnvInput,
  readForeignConfig,
  serializeConfig,
  splitArgs,
  toConfigEntry,
} from '../../mcp/config';

const VSCODE_STYLE = JSON.stringify({
  servers: {
    filesystem: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'], env: { HOME: '/tmp' } },
    remote: { type: 'http', url: 'https://example.com/mcp' },
  },
});

test('reads the VS Code "servers" format', () => {
  const parsed = parseConfig(VSCODE_STYLE);
  assert.equal(parsed.key, 'servers');
  assert.equal(parsed.servers.length, 2);
  const filesystem = parsed.servers.find((server) => server.name === 'filesystem');
  assert.deepEqual(filesystem, {
    name: 'filesystem',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    env: { HOME: '/tmp' },
    scope: 'workspace',
  });
  assert.equal(parsed.issues.filter((issue) => issue.severity === 'error').length, 0);
});

test('reads the Claude/Cursor "mcpServers" format', () => {
  const parsed = parseConfig(JSON.stringify({ mcpServers: { memory: { command: 'node', args: ['memory.js'] } } }));
  assert.equal(parsed.key, 'mcpServers');
  assert.equal(parsed.servers[0].name, 'memory');
  assert.equal(parsed.servers[0].type, 'stdio');
});

test('rejects a server with both a command and a url', () => {
  const parsed = parseConfig(JSON.stringify({ servers: { bad: { command: 'node', url: 'https://x.dev' } } }));
  assert.equal(parsed.servers.length, 0);
  assert.ok(parsed.issues.some((issue) => issue.severity === 'error' && /never both/.test(issue.message)));
});

test('rejects a server with neither a command nor a url', () => {
  const parsed = parseConfig(JSON.stringify({ servers: { empty: { env: {} } } }));
  assert.equal(parsed.servers.length, 0);
  assert.ok(parsed.issues.some((issue) => /needs a command .* or a url/.test(issue.message)));
});

test('reports args that are not an array of strings', () => {
  const parsed = parseConfig(JSON.stringify({ servers: { a: { command: 'node', args: 'one two' } } }));
  assert.ok(parsed.issues.some((issue) => issue.severity === 'error' && /args must be an array/.test(issue.message)));
  const mixed = parseConfig(JSON.stringify({ servers: { a: { command: 'node', args: ['ok', 3] } } }));
  assert.ok(mixed.issues.some((issue) => /args\[1\] must be a string/.test(issue.message)));
  assert.deepEqual(mixed.servers[0].args, ['ok']);
});

test('reports env values that are not strings', () => {
  const parsed = parseConfig(JSON.stringify({ servers: { a: { command: 'node', env: { PORT: 3000 } } } }));
  assert.ok(parsed.issues.some((issue) => issue.severity === 'error' && /PORT must be a string/.test(issue.message)));
});

test('warns about a url that is not http(s)', () => {
  const parsed = parseConfig(JSON.stringify({ servers: { a: { url: 'example.com/mcp' } } }));
  assert.equal(parsed.servers.length, 1);
  assert.ok(parsed.issues.some((issue) => issue.severity === 'warning' && /http:\/\/ or https:\/\//.test(issue.message)));
});

test('keeps a url built from an ${input:} reference without a warning', () => {
  const parsed = parseConfig(
    JSON.stringify({
      inputs: [{ id: 'token', type: 'promptString', description: 'API token' }],
      servers: { a: { url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${input:token}' } } },
    })
  );
  assert.equal(parsed.issues.filter((issue) => issue.severity !== 'warning' || /input/.test(issue.message)).length, 0);
  assert.equal(parsed.servers[0].headers?.Authorization, 'Bearer ${input:token}');
});

test('warns when a server uses an input that is not declared', () => {
  const parsed = parseConfig(JSON.stringify({ servers: { a: { command: 'node', args: ['${input:missing}'] } } }));
  assert.ok(parsed.issues.some((issue) => issue.severity === 'warning' && /input:missing/.test(issue.message)));
});

test('collects input references from every field', () => {
  const refs = inputReferences({
    name: 'x',
    type: 'stdio',
    scope: 'workspace',
    command: 'node',
    args: ['${input:a}'],
    env: { KEY: '${input:b}' },
    cwd: '${input:c}',
  });
  assert.deepEqual(refs.sort(), ['a', 'b', 'c']);
});

test('warns about unknown keys instead of failing', () => {
  const parsed = parseConfig(JSON.stringify({ servers: { a: { command: 'node', timeout: 5 } } }));
  assert.equal(parsed.servers.length, 1);
  assert.ok(parsed.issues.some((issue) => issue.severity === 'warning' && /unknown key "timeout"/.test(issue.message)));
});

test('reports invalid JSON with the parser message', () => {
  const parsed = parseConfig('{ "servers": { "a": { "command": "node", } } }');
  assert.equal(parsed.servers.length, 0);
  assert.equal(parsed.issues.length, 1);
  assert.equal(parsed.issues[0].severity, 'error');
  assert.match(parsed.issues[0].message, /not valid JSON/);
});

test('says so when the file has no servers object', () => {
  const parsed = parseConfig('{ "inputs": [] }');
  assert.equal(parsed.key, null);
  assert.ok(parsed.issues.some((issue) => issue.severity === 'warning' && /no "servers" object/.test(issue.message)));
});

test('workspace servers win a name clash and the clash is reported', () => {
  const workspace = parseConfig(JSON.stringify({ servers: { shared: { command: 'node', args: ['ws.js'] } } })).servers;
  const user = parseConfig(JSON.stringify({ servers: { shared: { command: 'node', args: ['user.js'] }, extra: { url: 'https://x.dev' } } }), 'user').servers;
  const merged = mergeServers(workspace, user);
  assert.deepEqual(merged.conflicts, ['shared']);
  assert.equal(merged.servers.length, 2);
  assert.equal(merged.servers.find((server) => server.name === 'shared')?.args?.[0], 'ws.js');
  assert.equal(merged.servers.find((server) => server.name === 'extra')?.scope, 'user');
});

test('serialises back to the same servers, in name order', () => {
  const parsed = parseConfig(VSCODE_STYLE);
  const text = serializeConfig(parsed.servers, 'servers', [{ id: 'token' }]);
  const again = parseConfig(text);
  assert.equal(again.servers.length, 2);
  assert.deepEqual(again.inputs, ['token']);
  assert.equal(text.endsWith('\n'), true);
  assert.ok(text.indexOf('"filesystem"') < text.indexOf('"remote"'));
});

test('toConfigEntry drops empty args, env and headers', () => {
  assert.deepEqual(toConfigEntry({ name: 'a', type: 'stdio', command: 'node', args: [], env: {}, scope: 'workspace' }), {
    type: 'stdio',
    command: 'node',
  });
  assert.deepEqual(toConfigEntry({ name: 'b', type: 'http', url: 'https://x.dev', headers: {}, scope: 'workspace' }), {
    type: 'http',
    url: 'https://x.dev',
  });
});

test('splitArgs keeps quoted arguments together', () => {
  assert.deepEqual(splitArgs('npx -y "some package" .'), ['npx', '-y', 'some package', '.']);
  assert.deepEqual(splitArgs("node 'a b.js'"), ['node', 'a b.js']);
  assert.deepEqual(splitArgs('   '), []);
  assert.deepEqual(splitArgs(''), []);
  assert.deepEqual(splitArgs('a  b   c'), ['a', 'b', 'c']);
  assert.deepEqual(splitArgs('--flag=""'), ['--flag=']);
});

test('parseEnvInput reads KEY=value pairs', () => {
  assert.deepEqual(parseEnvInput('A=1\nB=two words, C='), { A: '1', B: 'two words', C: '' });
  assert.deepEqual(parseEnvInput('  '), {});
  assert.deepEqual(parseEnvInput('nonsense'), {});
});

test('readForeignConfig turns a pasted mcpServers block into entries', () => {
  const read = readForeignConfig(JSON.stringify({ mcpServers: { memory: { command: 'node', args: ['memory.js'] } } }));
  assert.deepEqual(Object.keys(read.servers), ['memory']);
  assert.deepEqual(read.servers.memory, { type: 'stdio', command: 'node', args: ['memory.js'] });
});

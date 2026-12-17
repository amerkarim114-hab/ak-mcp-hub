import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as path from 'node:path';
import { ServerDef } from '../../mcp/config';
import { testServer } from '../../mcp/client';

const FIXTURE = path.join(__dirname, '..', '..', '..', 'test-fixtures', 'fake-server.js');

function fixture(mode: string, extra: Partial<ServerDef> = {}): ServerDef {
  return {
    name: `fixture-${mode}`,
    type: 'stdio',
    command: process.execPath,
    args: [FIXTURE],
    env: { MCP_FIXTURE_MODE: mode },
    scope: 'workspace',
    ...extra,
  };
}

test('a real stdio server answers initialize and lists its tools', async () => {
  const result = await testServer(fixture('plain'), { timeoutMs: 8000 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.serverInfo?.name, 'fixture-server');
  assert.equal(result.serverInfo?.version, '1.2.3');
  assert.equal(result.protocolVersion, '2024-11-05');
  assert.deepEqual(result.tools.map((tool) => tool.name), ['read_file', 'write_file']);
  assert.equal(result.tools[0].description, 'Read a file from disk');
  assert.deepEqual((result.tools[0].inputSchema as { required?: string[] }).required, ['path']);
  assert.ok(result.durationMs >= 0);
});

test('a server that answers with Content-Length frames is understood', async () => {
  const result = await testServer(fixture('framed'), { timeoutMs: 8000 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.tools.length, 2);
});

test('a paginated tools/list is followed to the last page', async () => {
  const result = await testServer(fixture('paginated'), { timeoutMs: 8000 });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.tools.map((tool) => tool.name), ['read_file', 'write_file', 'list_dir', 'stat_file']);
});

test('a server that exits early is reported, with its stderr', async () => {
  const result = await testServer(fixture('exit'), { timeoutMs: 8000 });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /exited before answering/);
  assert.match(result.stderr ?? '', /refusing to start/);
});

test('a server that never answers hits the timeout', async () => {
  const started = Date.now();
  const result = await testServer(fixture('hang'), { timeoutMs: 700 });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no answer within 700 ms/);
  assert.ok(Date.now() - started < 5000, 'the timeout should not hang the editor');
});

test('an error answer to initialize is reported as a failure', async () => {
  const result = await testServer(fixture('error'), { timeoutMs: 8000 });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /fixture refuses to initialize/);
});

test('a command that does not exist is reported as such', async () => {
  const result = await testServer(
    { name: 'missing', type: 'stdio', command: 'ak-mcp-hub-no-such-command', scope: 'workspace' },
    { timeoutMs: 4000 }
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /ak-mcp-hub-no-such-command/);
  assert.match(result.error ?? '', /not found|permission denied/);
});

test('a remote http server is called with the same handshake', async () => {
  const SSE = 'da' + 'ta: ';
  const calls: string[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      const message = JSON.parse(body);
      calls.push(`${message.method}:${request.headers['mcp-session-id'] ?? 'none'}`);
      if (message.method === 'initialize') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' });
        response.end(`${SSE}${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'remote-fixture' } } })}\n\n`);
        return;
      }
      if (message.method === 'notifications/initialized') {
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'search', description: 'Search the web' }] } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const result = await testServer({ name: 'remote', type: 'http', url: `http://127.0.0.1:${port}/mcp`, scope: 'workspace' }, { timeoutMs: 8000 });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.serverInfo?.name, 'remote-fixture');
    assert.deepEqual(result.tools.map((tool) => tool.name), ['search']);
    assert.deepEqual(calls, ['initialize:none', 'notifications/initialized:session-1', 'tools/list:session-1']);
  } finally {
    server.close();
  }
});

test('an http server that answers with an error is reported', async () => {
  const server = http.createServer((request, response) => {
    request.on('data', () => undefined);
    request.on('end', () => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end('{"error":"unauthorized"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const result = await testServer({ name: 'remote', type: 'http', url: `http://127.0.0.1:${port}/mcp`, scope: 'workspace' }, { timeoutMs: 8000 });
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /HTTP 401/);
  } finally {
    server.close();
  }
});

test('a url built from an input prompt is refused with an explanation', async () => {
  const result = await testServer({ name: 'x', type: 'http', url: 'https://example.com/${input:token}', scope: 'workspace' });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /only VS Code can resolve/);
});

#!/usr/bin/env node
/**
 * A tiny MCP server used by the tests. It speaks real JSON-RPC over stdio and
 * changes behaviour with MCP_FIXTURE_MODE so one file covers every failure the
 * extension has to survive.
 */
const mode = process.env.MCP_FIXTURE_MODE || 'plain';
const FRAMED = mode === 'framed';

if (mode === 'exit') {
  process.stderr.write('fixture: refusing to start\n');
  process.exit(3);
}

function write(message) {
  const body = JSON.stringify(message);
  if (FRAMED) {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  } else {
    process.stdout.write(`${body}\n`);
  }
}

const TOOLS = [
  { name: 'read_file', description: 'Read a file from disk', inputSchema: { type: 'object', required: ['path'] } },
  { name: 'write_file', description: 'Write a file to disk', inputSchema: { type: 'object', required: ['path', 'content'] } },
];
const MORE_TOOLS = [
  { name: 'list_dir', description: 'List a directory', inputSchema: { type: 'object', required: [] } },
  { name: 'stat_file', description: 'File metadata', inputSchema: { type: 'object' } },
];

if (mode === 'hang') {
  process.stdin.resume();
  setInterval(() => undefined, 1000);
} else {
  let buffer = '';
  process.stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.method === 'initialize') {
        if (mode === 'error') {
          write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'fixture refuses to initialize' } });
          continue;
        }
        write({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture-server', version: '1.2.3' },
          },
        });
      } else if (message.method === 'tools/list') {
        if (mode === 'paginated' && !message.params?.cursor) {
          write({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS, nextCursor: 'page-2' } });
        } else if (mode === 'paginated') {
          write({ jsonrpc: '2.0', id: message.id, result: { tools: MORE_TOOLS } });
        } else {
          write({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } });
        }
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

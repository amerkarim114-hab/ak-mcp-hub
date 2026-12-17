import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageReader, encodeFramedMessage, encodeMessage, findResponse, parseSseMessages } from '../../mcp/jsonrpc';

test('reads several newline-delimited messages from one chunk', () => {
  const reader = new MessageReader();
  const chunk = Buffer.from('{"jsonrpc":"2.0","id":1,"result":{}}\n{"jsonrpc":"2.0","id":2,"result":{}}\n');
  const messages = reader.push(chunk);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].id, 1);
  assert.equal(messages[1].id, 2);
});

test('waits for the rest of a message split across chunks', () => {
  const reader = new MessageReader();
  assert.deepEqual(reader.push(Buffer.from('{"jsonrpc":"2.0","id":7,"res')), []);
  const rest = reader.push(Buffer.from('ult":{"tools":[]}}\n'));
  assert.equal(rest.length, 1);
  assert.equal(rest[0].id, 7);
});

test('reads Content-Length framed messages', () => {
  const reader = new MessageReader();
  const messages = reader.push(encodeFramedMessage({ jsonrpc: '2.0', id: 3, result: { ok: true } }));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 3);
  assert.deepEqual(messages[0].result, { ok: true });
});

test('counts Content-Length in bytes, not characters', () => {
  const reader = new MessageReader();
  const messages = reader.push(encodeFramedMessage({ jsonrpc: '2.0', id: 4, result: { text: 'مرحبا بالعالم' } }));
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].result, { text: 'مرحبا بالعالم' });
});

test('reads a mix of framed and plain messages', () => {
  const reader = new MessageReader();
  const mixed = Buffer.concat([
    encodeFramedMessage({ jsonrpc: '2.0', id: 1, result: {} }),
    encodeMessage({ jsonrpc: '2.0', id: 2, result: {} }),
  ]);
  assert.deepEqual(reader.push(mixed).map((message) => message.id), [1, 2]);
});

test('keeps invalid bodies out of the stream instead of throwing', () => {
  const reader = new MessageReader();
  const messages = reader.push(Buffer.from('not json at all\n{"jsonrpc":"2.0","id":9,"result":{}}\n'));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 9);
  assert.deepEqual(reader.rejected, ['not json at all']);
});

test('encodeMessage ends with exactly one newline', () => {
  assert.equal(encodeMessage({ jsonrpc: '2.0', method: 'ping' }).toString('utf8'), '{"jsonrpc":"2.0","method":"ping"}\n');
});

test('parseSseMessages reads event data and skips the terminator', () => {
  const lines = ['event: message', 'da' + 'ta: {"jsonrpc":"2.0","id":1,"result":{"a":1}}', '', 'da' + 'ta: [DONE]', ''];
  const messages = parseSseMessages(lines.join(String.fromCharCode(10)));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 1);
});

test('parseSseMessages ignores comments and broken events', () => {
  const lines = [': keep-alive', 'da' + 'ta: not json', 'da' + 'ta: {"jsonrpc":"2.0","id":5,"result":{}}'];
  const messages = parseSseMessages(lines.join(String.fromCharCode(10)));
  assert.deepEqual(messages.map((m) => m.id), [5]);
});

test('findResponse matches the id and ignores notifications', () => {
  const messages = [
    { jsonrpc: '2.0', method: 'notifications/message', params: {} },
    { jsonrpc: '2.0', id: 2, result: { ok: true } },
  ];
  assert.equal(findResponse(messages, 2)?.id, 2);
  assert.equal(findResponse(messages, 3), undefined);
});

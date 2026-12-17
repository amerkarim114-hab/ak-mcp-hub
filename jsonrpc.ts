/**
 * JSON-RPC framing for MCP.
 *
 * MCP over stdio is newline-delimited JSON. Some servers still answer with
 * LSP style `Content-Length: N\r\n\r\n{...}` frames, and some proxies mix the
 * two, so the reader accepts both instead of choking on a server that works
 * everywhere else.
 */

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcError;
}

export function encodeMessage(message: JsonRpcMessage): Buffer {
  return Buffer.from(`${JSON.stringify(message)}\n`, 'utf8');
}

export function encodeFramedMessage(message: JsonRpcMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'latin1'), body]);
}

/** Accumulates bytes and yields complete JSON-RPC messages. */
export class MessageReader {
  private buffer: Buffer = Buffer.alloc(0);
  /** Bodies that were not valid JSON, kept so a bad server is reported, not hidden. */
  readonly rejected: string[] = [];

  push(chunk: Buffer): JsonRpcMessage[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: JsonRpcMessage[] = [];

    for (;;) {
      // Leading whitespace between messages is legal and common.
      let skip = 0;
      while (skip < this.buffer.length) {
        const byte = this.buffer[skip];
        if (byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09) skip += 1;
        else break;
      }
      if (skip > 0) this.buffer = this.buffer.subarray(skip);
      if (this.buffer.length === 0) break;

      const head = this.buffer.subarray(0, Math.min(this.buffer.length, 15)).toString('latin1').toLowerCase();
      if (head.startsWith('content-length:')) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const header = this.buffer.subarray(0, headerEnd).toString('latin1');
        const match = /content-length:\s*(\d+)/i.exec(header);
        if (!match) {
          this.rejected.push(header);
          this.buffer = this.buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        if (this.buffer.length < headerEnd + 4 + length) break;
        const body = this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8');
        this.buffer = this.buffer.subarray(headerEnd + 4 + length);
        const parsed = this.parse(body);
        if (parsed) messages.push(parsed);
        continue;
      }

      const newline = this.buffer.indexOf(0x0a);
      if (newline === -1) break;
      const line = this.buffer.subarray(0, newline).toString('utf8').trim();
      this.buffer = this.buffer.subarray(newline + 1);
      if (!line) continue;
      const parsed = this.parse(line);
      if (parsed) messages.push(parsed);
    }

    return messages;
  }

  private parse(text: string): JsonRpcMessage | undefined {
    try {
      const value = JSON.parse(text) as JsonRpcMessage;
      if (value && typeof value === 'object') return value;
      this.rejected.push(text);
      return undefined;
    } catch {
      this.rejected.push(text);
      return undefined;
    }
  }
}

/**
 * Pull JSON-RPC messages out of an SSE body (`data: {...}` lines), which is how
 * streamable-HTTP MCP servers answer.
 */
export function parseSseMessages(body: string): JsonRpcMessage[] {
  const messages: JsonRpcMessage[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const value = JSON.parse(payload) as JsonRpcMessage;
      if (value && typeof value === 'object') messages.push(value);
    } catch {
      // A partial event or a comment line; nothing to do with the protocol.
    }
  }
  return messages;
}

/** Pick the response that answers a given request id. */
export function findResponse(messages: JsonRpcMessage[], id: number): JsonRpcMessage | undefined {
  return messages.find((message) => message.id === id && (message.result !== undefined || message.error !== undefined));
}

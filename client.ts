/**
 * Talking to an MCP server: initialize, then tools/list.
 *
 * This is the part that turns a JSON block into evidence. A stdio server is
 * spawned exactly as configured, the handshake is sent over its stdin, and the
 * process is killed afterwards whether it answered or not. An http server is
 * called with the same messages and the session id the server hands back.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { ServerDef } from './config';
import { JsonRpcMessage, MessageReader, encodeMessage, findResponse, parseSseMessages } from './jsonrpc';

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ServerInfo {
  name?: string;
  version?: string;
}

export interface TestResult {
  ok: boolean;
  serverInfo?: ServerInfo;
  protocolVersion?: string;
  tools: ToolInfo[];
  error?: string;
  /** Anything the server wrote on stderr, trimmed; it usually explains a failure. */
  stderr?: string;
  durationMs: number;
}

export interface TestOptions {
  timeoutMs?: number;
  protocolVersion?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PROTOCOL = '2024-11-05';
const MAX_TOOL_PAGES = 10;

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const withCode = error as NodeJS.ErrnoException;
    if (withCode.code === 'ENOENT') return `${error.message} (command not found)`;
    if (withCode.code === 'EACCES') return `${error.message} (permission denied: the file is not executable)`;
    return error.message;
  }
  return String(error);
}

function asTools(result: unknown): { tools: ToolInfo[]; nextCursor?: string } {
  if (!result || typeof result !== 'object') return { tools: [] };
  const record = result as { tools?: unknown; nextCursor?: unknown };
  const tools: ToolInfo[] = [];
  if (Array.isArray(record.tools)) {
    for (const entry of record.tools) {
      if (!entry || typeof entry !== 'object') continue;
      const tool = entry as { name?: unknown; description?: unknown; inputSchema?: unknown };
      if (typeof tool.name !== 'string' || !tool.name) continue;
      tools.push({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : undefined,
        inputSchema: tool.inputSchema,
      });
    }
  }
  const nextCursor = typeof record.nextCursor === 'string' ? record.nextCursor : undefined;
  return { tools, nextCursor };
}

export async function testServer(def: ServerDef, options: TestOptions = {}): Promise<TestResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL;
  if (def.type === 'http') return testHttpServer(def, timeoutMs, protocolVersion);
  return testStdioServer(def, timeoutMs, protocolVersion);
}

function testStdioServer(def: ServerDef, timeoutMs: number, protocolVersion: string): Promise<TestResult> {
  const started = Date.now();
  return new Promise<TestResult>((resolve) => {
    if (!def.command) {
      resolve({ ok: false, tools: [], error: 'the server has no command', durationMs: 0 });
      return;
    }

    let settled = false;
    let stderr = '';
    let tools: ToolInfo[] = [];
    let serverInfo: ServerInfo | undefined;
    let negotiated: string | undefined;
    const reader = new MessageReader();
    const pending = new Map<number, (message: JsonRpcMessage) => void>();
    let nextId = 1;
    let child: ChildProcessWithoutNullStreams | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: TestResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (child && !child.killed) {
        child.kill();
        // A server that ignores SIGTERM should not keep the editor waiting.
        setTimeout(() => {
          try {
            child?.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }, 500).unref?.();
      }
      resolve({ ...result, stderr: stderr.trim() ? stderr.trim().slice(-2000) : undefined });
    };

    const send = (message: JsonRpcMessage): Promise<JsonRpcMessage> => {
      const id = nextId++;
      const request = { jsonrpc: '2.0', id, ...message };
      const answer = new Promise<JsonRpcMessage>((done) => pending.set(id, done));
      child?.stdin.write(encodeMessage(request));
      return answer;
    };

    try {
      const env = { ...process.env, ...(def.env ?? {}) };
      const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(def.command);
      child = spawn(def.command, def.args ?? [], {
        cwd: def.cwd,
        env,
        shell: needsShell,
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      finish({ ok: false, tools: [], error: errorText(error), durationMs: Date.now() - started });
      return;
    }

    timer = setTimeout(() => {
      finish({
        ok: false,
        tools,
        serverInfo,
        protocolVersion: negotiated,
        error: `no answer within ${timeoutMs} ms`,
        durationMs: Date.now() - started,
      });
    }, timeoutMs);

    child.on('error', (error) => {
      finish({ ok: false, tools: [], error: errorText(error), durationMs: Date.now() - started });
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on('exit', (code, signal) => {
      if (!settled) {
        finish({
          ok: false,
          tools,
          serverInfo,
          protocolVersion: negotiated,
          error: `the server exited before answering (${signal ? `signal ${signal}` : `code ${code}`})`,
          durationMs: Date.now() - started,
        });
      }
    });
    child.stdout.on('data', (chunk: Buffer) => {
      for (const message of reader.push(chunk)) {
        if (message.id !== undefined && message.id !== null) {
          const handler = pending.get(Number(message.id));
          if (handler) {
            pending.delete(Number(message.id));
            handler(message);
          }
        }
      }
    });

    const run = async () => {
      const init = await send({
        method: 'initialize',
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: 'ak-mcp-hub', version: '0.1.0' },
        },
      });
      if (init.error) {
        finish({ ok: false, tools: [], error: `initialize failed: ${init.error.message}`, durationMs: Date.now() - started });
        return;
      }
      const result = (init.result ?? {}) as { protocolVersion?: unknown; serverInfo?: unknown };
      negotiated = typeof result.protocolVersion === 'string' ? result.protocolVersion : undefined;
      if (result.serverInfo && typeof result.serverInfo === 'object') {
        const info = result.serverInfo as { name?: unknown; version?: unknown };
        serverInfo = {
          name: typeof info.name === 'string' ? info.name : undefined,
          version: typeof info.version === 'string' ? info.version : undefined,
        };
      }
      child?.stdin.write(encodeMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }));

      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
        const listed = await send({ method: 'tools/list', params: cursor ? { cursor } : {} });
        if (listed.error) {
          finish({
            ok: false,
            tools,
            serverInfo,
            protocolVersion: negotiated,
            error: `tools/list failed: ${listed.error.message}`,
            durationMs: Date.now() - started,
          });
          return;
        }
        const pageResult = asTools(listed.result);
        tools = tools.concat(pageResult.tools);
        cursor = pageResult.nextCursor;
        if (!cursor) break;
      }
      finish({ ok: true, tools, serverInfo, protocolVersion: negotiated, durationMs: Date.now() - started });
    };

    run().catch((error: unknown) => {
      finish({ ok: false, tools: [], error: errorText(error), durationMs: Date.now() - started });
    });
  });
}

async function postJsonRpc(
  url: string,
  message: JsonRpcMessage,
  headers: Record<string, string>
): Promise<{ messages: JsonRpcMessage[]; sessionId?: string; status: number }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(message),
  });
  const sessionId = response.headers.get('mcp-session-id') ?? undefined;
  const text = await response.text();
  const type = response.headers.get('content-type') ?? '';
  const messages = type.includes('text/event-stream') ? parseSseMessages(text) : safeParse(text);
  return { messages, sessionId, status: response.status };
}

function safeParse(text: string): JsonRpcMessage[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    const value = JSON.parse(trimmed) as JsonRpcMessage;
    return value && typeof value === 'object' ? [value] : [];
  } catch {
    return parseSseMessages(text);
  }
}

async function testHttpServer(def: ServerDef, timeoutMs: number, protocolVersion: string): Promise<TestResult> {
  const started = Date.now();
  if (!def.url) return { ok: false, tools: [], error: 'the server has no url', durationMs: 0 };
  if (def.url.includes('${input:')) {
    return {
      ok: false,
      tools: [],
      error: 'this url comes from an ${input:...} prompt, which only VS Code can resolve; fill it in first',
      durationMs: Date.now() - started,
    };
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const baseHeaders = { ...(def.headers ?? {}) };
    const init = await postJsonRpc(
      def.url,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion, capabilities: {}, clientInfo: { name: 'ak-mcp-hub', version: '0.1.0' } },
      },
      baseHeaders
    );
    if (init.status >= 400) {
      return { ok: false, tools: [], error: `HTTP ${init.status} from initialize`, durationMs: Date.now() - started };
    }
    const initAnswer = findResponse(init.messages, 1);
    if (!initAnswer) {
      return { ok: false, tools: [], error: 'no JSON-RPC answer to initialize', durationMs: Date.now() - started };
    }
    if (initAnswer.error) {
      return { ok: false, tools: [], error: `initialize failed: ${initAnswer.error.message}`, durationMs: Date.now() - started };
    }
    const initResult = (initAnswer.result ?? {}) as { protocolVersion?: unknown; serverInfo?: unknown };
    const serverInfo = (initResult.serverInfo ?? undefined) as ServerInfo | undefined;
    const sessionHeaders: Record<string, string> = init.sessionId ? { 'mcp-session-id': init.sessionId } : {};

    await postJsonRpc(
      def.url,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { ...baseHeaders, ...sessionHeaders }
    ).catch(() => undefined);

    let tools: ToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listed = await postJsonRpc(
        def.url,
        { jsonrpc: '2.0', id: 100 + page, method: 'tools/list', params: cursor ? { cursor } : {} },
        { ...baseHeaders, ...sessionHeaders }
      );
      const answer = findResponse(listed.messages, 100 + page);
      if (!answer) {
        return { ok: false, tools, error: `no JSON-RPC answer to tools/list (HTTP ${listed.status})`, durationMs: Date.now() - started };
      }
      if (answer.error) {
        return { ok: false, tools, error: `tools/list failed: ${answer.error.message}`, durationMs: Date.now() - started };
      }
      const pageResult = asTools(answer.result);
      tools = tools.concat(pageResult.tools);
      cursor = pageResult.nextCursor;
      if (!cursor) break;
    }

    return {
      ok: true,
      tools,
      serverInfo,
      protocolVersion: typeof initResult.protocolVersion === 'string' ? initResult.protocolVersion : undefined,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    const message = abort.signal.aborted ? `no answer within ${timeoutMs} ms` : errorText(error);
    return { ok: false, tools: [], error: message, durationMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

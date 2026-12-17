/**
 * Reading, validating and writing MCP configuration files.
 *
 * The file format VS Code uses is { "servers": { ... }, "inputs": [ ... ] }.
 * Claude Desktop and Cursor use { "mcpServers": { ... } }. Both are accepted
 * here, because the same server block is copied between them all day long.
 *
 * Everything in this module is pure: no VS Code, no filesystem. That is what
 * the unit tests exercise.
 */

export type ServerType = 'stdio' | 'http';
export type Scope = 'workspace' | 'user';

export interface ServerDef {
  name: string;
  type: ServerType;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  scope: Scope;
}

export interface Issue {
  severity: 'error' | 'warning';
  message: string;
  /** JSON pointer of the offending value, e.g. /servers/filesystem/args */
  path: string;
  server?: string;
}

export interface ParsedConfig {
  servers: ServerDef[];
  inputs: string[];
  /** Which root key the servers were read from, or null when neither exists. */
  key: 'servers' | 'mcpServers' | null;
  issues: Issue[];
}

const KNOWN_KEYS = new Set(['type', 'command', 'args', 'env', 'cwd', 'url', 'headers']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function quote(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Server names that would break `${input:...}` substitution or shell use. */
function nameProblem(name: string): string | undefined {
  if (!name.trim()) return 'server name is empty';
  if (name !== name.trim()) return 'server name starts or ends with whitespace';
  return undefined;
}

function readStringMap(
  value: unknown,
  path: string,
  issues: Issue[],
  server: string
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    issues.push({ severity: 'error', message: `expected an object of string values, got ${quote(value)}`, path, server });
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      issues.push({
        severity: 'error',
        message: `${key} must be a string, got ${quote(entry)}`,
        path: `${path}/${key}`,
        server,
      });
      continue;
    }
    out[key] = entry;
  }
  return out;
}

/** Validate one server entry and normalise it into a ServerDef. */
export function readServer(name: string, value: unknown, scope: Scope): { def?: ServerDef; issues: Issue[] } {
  const issues: Issue[] = [];
  const base = `/servers/${name}`;

  if (!isPlainObject(value)) {
    issues.push({ severity: 'error', message: `server "${name}" must be an object, got ${quote(value)}`, path: base, server: name });
    return { issues };
  }

  const nameIssue = nameProblem(name);
  if (nameIssue) issues.push({ severity: 'error', message: nameIssue, path: base, server: name });

  for (const key of Object.keys(value)) {
    if (!KNOWN_KEYS.has(key)) {
      issues.push({ severity: 'warning', message: `unknown key "${key}" will be ignored`, path: `${base}/${key}`, server: name });
    }
  }

  const declaredType = value.type;
  if (declaredType !== undefined && declaredType !== 'stdio' && declaredType !== 'http') {
    issues.push({ severity: 'error', message: `type must be "stdio" or "http", got ${quote(declaredType)}`, path: `${base}/type`, server: name });
  }

  const hasCommand = value.command !== undefined;
  const hasUrl = value.url !== undefined;

  if (hasCommand && hasUrl) {
    issues.push({ severity: 'error', message: 'a server has either a command or a url, never both', path: base, server: name });
    return { issues };
  }
  if (!hasCommand && !hasUrl) {
    issues.push({ severity: 'error', message: 'a server needs a command (stdio) or a url (http)', path: base, server: name });
    return { issues };
  }

  const inferred: ServerType = hasCommand ? 'stdio' : 'http';
  if (declaredType && declaredType !== inferred) {
    issues.push({
      severity: 'warning',
      message: `type says "${String(declaredType)}" but the server has ${hasCommand ? 'a command' : 'a url'}; using ${inferred}`,
      path: `${base}/type`,
      server: name,
    });
  }

  if (hasCommand) {
    if (typeof value.command !== 'string' || !value.command.trim()) {
      issues.push({ severity: 'error', message: `command must be a non-empty string, got ${quote(value.command)}`, path: `${base}/command`, server: name });
      return { issues };
    }
    let args: string[] | undefined;
    if (value.args !== undefined) {
      if (!Array.isArray(value.args)) {
        issues.push({ severity: 'error', message: `args must be an array of strings, got ${quote(value.args)}`, path: `${base}/args`, server: name });
      } else {
        args = [];
        value.args.forEach((arg, index) => {
          if (typeof arg === 'string') args!.push(arg);
          else issues.push({ severity: 'error', message: `args[${index}] must be a string, got ${quote(arg)}`, path: `${base}/args/${index}`, server: name });
        });
      }
    }
    if (value.cwd !== undefined && (typeof value.cwd !== 'string' || !value.cwd.trim())) {
      issues.push({ severity: 'error', message: `cwd must be a non-empty string, got ${quote(value.cwd)}`, path: `${base}/cwd`, server: name });
    }
    const env = readStringMap(value.env, `${base}/env`, issues, name);
    const def: ServerDef = { name, type: 'stdio', command: value.command, scope };
    if (args) def.args = args;
    if (env) def.env = env;
    if (typeof value.cwd === 'string' && value.cwd.trim()) def.cwd = value.cwd;
    return { def, issues };
  }

  if (typeof value.url !== 'string' || !value.url.trim()) {
    issues.push({ severity: 'error', message: `url must be a non-empty string, got ${quote(value.url)}`, path: `${base}/url`, server: name });
    return { issues };
  }
  const url = value.url.trim();
  const isTemplate = url.includes('${input:');
  if (!isTemplate && !/^https?:\/\//i.test(url)) {
    issues.push({ severity: 'warning', message: `url should start with http:// or https://, got ${quote(url)}`, path: `${base}/url`, server: name });
  }
  const headers = readStringMap(value.headers, `${base}/headers`, issues, name);
  const def: ServerDef = { name, type: 'http', url, scope };
  if (headers) def.headers = headers;
  return { def, issues };
}

/** Collect the ids declared under "inputs". */
export function readInputs(value: unknown, issues: Issue[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push({ severity: 'error', message: `inputs must be an array, got ${quote(value)}`, path: '/inputs' });
    return [];
  }
  const ids: string[] = [];
  value.forEach((input, index) => {
    if (!isPlainObject(input)) {
      issues.push({ severity: 'error', message: `inputs[${index}] must be an object`, path: `/inputs/${index}` });
      return;
    }
    if (typeof input.id !== 'string' || !input.id.trim()) {
      issues.push({ severity: 'error', message: `inputs[${index}].id must be a non-empty string`, path: `/inputs/${index}/id` });
      return;
    }
    ids.push(input.id);
  });
  return ids;
}

/** Every ${input:name} reference in a server, so missing inputs can be reported. */
export function inputReferences(def: ServerDef): string[] {
  const found = new Set<string>();
  const scan = (text: string) => {
    const pattern = /\$\{input:([^}]+)\}/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) found.add(match[1]);
  };
  for (const value of [def.command, def.url, def.cwd, ...(def.args ?? []), ...Object.values(def.env ?? {}), ...Object.values(def.headers ?? {})]) {
    if (typeof value === 'string') scan(value);
  }
  return [...found];
}

export function parseConfig(text: string, scope: Scope = 'workspace'): ParsedConfig {
  const issues: Issue[] = [];
  if (!text.trim()) {
    return { servers: [], inputs: [], key: null, issues: [{ severity: 'warning', message: 'file is empty', path: '' }] };
  }
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { servers: [], inputs: [], key: null, issues: [{ severity: 'error', message: `not valid JSON: ${message}`, path: '' }] };
  }
  if (!isPlainObject(root)) {
    return { servers: [], inputs: [], key: null, issues: [{ severity: 'error', message: `the top level must be an object, got ${quote(root)}`, path: '' }] };
  }

  let key: 'servers' | 'mcpServers' | null = null;
  if (isPlainObject(root.servers)) key = 'servers';
  else if (isPlainObject(root.mcpServers)) key = 'mcpServers';
  else if (root.servers !== undefined) issues.push({ severity: 'error', message: `servers must be an object, got ${quote(root.servers)}`, path: '/servers' });
  else if (root.mcpServers !== undefined) issues.push({ severity: 'error', message: `mcpServers must be an object, got ${quote(root.mcpServers)}`, path: '/mcpServers' });
  else issues.push({ severity: 'warning', message: 'no "servers" object in this file yet', path: '' });

  const inputs = readInputs(root.inputs, issues);
  const servers: ServerDef[] = [];
  if (key) {
    const table = root[key] as Record<string, unknown>;
    for (const [name, value] of Object.entries(table)) {
      const read = readServer(name, value, scope);
      issues.push(...read.issues);
      if (read.def) servers.push(read.def);
    }
  }

  for (const def of servers) {
    for (const ref of inputReferences(def)) {
      if (!inputs.includes(ref)) {
        issues.push({
          severity: 'warning',
          message: `uses \${input:${ref}} but inputs has no entry with that id`,
          path: `/servers/${def.name}`,
          server: def.name,
        });
      }
    }
  }

  return { servers, inputs, key, issues };
}

/**
 * Merge workspace and user servers. The workspace wins on a name clash, the
 * same rule VS Code uses, and every clash is reported so it is never silent.
 */
export function mergeServers(
  workspace: ServerDef[],
  user: ServerDef[]
): { servers: ServerDef[]; conflicts: string[] } {
  const byName = new Map<string, ServerDef>();
  for (const def of user) byName.set(def.name, def);
  const conflicts: string[] = [];
  for (const def of workspace) {
    if (byName.has(def.name)) conflicts.push(def.name);
    byName.set(def.name, def);
  }
  return { servers: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), conflicts };
}

/** The object written back to mcp.json for one server (no scope bookkeeping). */
export function toConfigEntry(def: ServerDef): Record<string, unknown> {
  const entry: Record<string, unknown> = { type: def.type };
  if (def.type === 'stdio') {
    entry.command = def.command;
    if (def.args && def.args.length) entry.args = def.args;
    if (def.env && Object.keys(def.env).length) entry.env = def.env;
    if (def.cwd) entry.cwd = def.cwd;
  } else {
    entry.url = def.url;
    if (def.headers && Object.keys(def.headers).length) entry.headers = def.headers;
  }
  return entry;
}

/** Build the file text for a set of servers, keeping the key and the inputs. */
export function serializeConfig(
  servers: ServerDef[],
  key: 'servers' | 'mcpServers',
  inputs: unknown[] = []
): string {
  const table: Record<string, unknown> = {};
  for (const def of servers) table[def.name] = toConfigEntry(def);
  const root: Record<string, unknown> = { [key]: table };
  if (inputs.length) root.inputs = inputs;
  return `${JSON.stringify(root, null, 2)}\n`;
}

/** Split a pasted Claude/Cursor config into server names, for the import command. */
export function readForeignConfig(text: string): { servers: Record<string, unknown>; issues: Issue[] } {
  const parsed = parseConfig(text, 'workspace');
  const errors = parsed.issues.filter((issue) => issue.severity === 'error');
  if (errors.length) return { servers: {}, issues: parsed.issues };
  const table: Record<string, unknown> = {};
  for (const def of parsed.servers) table[def.name] = toConfigEntry(def);
  return { servers: table, issues: parsed.issues };
}

/**
 * Split a command line typed by a person into argv, honouring single and
 * double quotes so `npx -y "some package"` keeps its argument together.
 */
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\n') {
      if (started || current) {
        args.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (started || current) args.push(current);
  return args;
}

/** Read KEY=value pairs, one per line or separated by commas. */
export function parseEnvInput(input: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const chunk of input.split(/[\n,]+/)) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const equals = trimmed.indexOf('=');
    if (equals <= 0) continue;
    env[trimmed.slice(0, equals).trim()] = trimmed.slice(equals + 1).trim();
  }
  return env;
}

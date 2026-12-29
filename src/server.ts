/** The HTTP side: MCP over Streamable HTTP, one JSON answer per POST and no sessions. */

import { type Apps, message } from './apps.ts';
import type { Auth } from './auth.ts';
import { type Tool, tools, validate } from './tools.ts';

// The 2025 revisions open with `initialize`. The current one has no handshake; instead every request names its
// version, and repeats that, its method and its tool in headers that must match the body.
const CURRENT = '2026-07-28';
const HANDSHAKE = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SERVER = { name: 'litehouse', version: '1.0.0' };
const CAPABILITIES = { tools: {} };

// Claude's servers send no Origin. A browser does, and no page but Claude's has a reason to be here.
const ORIGINS = ['https://claude.ai'];

export function handler(apps: Apps, auth: Auth): (request: Request) => Promise<Response> {
  const endpoints = tools(apps);

  return async (request) => {
    const endpoint = new URL(request.url).pathname.slice(1);
    if (endpoint === 'healthz') return Response.json({ ok: true });
    if (endpoint !== 'apps' && endpoint !== 'admin') return new Response(null, { status: 404 });
    const origin = request.headers.get('origin');
    if (origin && !ORIGINS.includes(origin)) return new Response(null, { status: 403 });
    const refusal = auth.refuse(request, endpoint);
    if (refusal) return refusal;
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    return await answer(request, endpoints[endpoint]);
  };
}

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly status = 200, readonly data?: unknown) {
    super(message);
  }
}

async function answer(request: Request, tools: Tool[]): Promise<Response> {
  let id: unknown = null;
  try {
    const call = await request.json().catch(() => {
      throw new RpcError(-32700, 'the body is not JSON', 400);
    });
    if (typeof call?.method !== 'string') {
      throw new RpcError(-32600, 'the body is not one JSON-RPC request', 400);
    }
    if (call.id === undefined) return new Response(null, { status: 202 });
    id = call.id;
    const params = call.params ?? {};
    const current = checkVersion(request.headers, call.method, params);
    const result = await dispatch(call.method, params, current, tools, request.signal);
    return Response.json({ jsonrpc: '2.0', id, result });
  } catch (error) {
    const known = error instanceof RpcError ? error : new RpcError(-32603, 'internal error', 500);
    if (known !== error) console.error(error);
    const { code, message, data } = known;
    return Response.json({ jsonrpc: '2.0', id, error: { code, message, data } }, { status: known.status });
  }
}

/** Says whether a request follows the current revision, and refuses one that does so wrongly. */
// deno-lint-ignore no-explicit-any
function checkVersion(headers: Headers, method: string, params: any): boolean {
  if (method === 'initialize') return false;
  const header = headers.get('mcp-protocol-version');
  const meta = params._meta?.['io.modelcontextprotocol/protocolVersion'];
  const requested = meta ?? header;
  if (requested === null || HANDSHAKE.includes(requested)) return false;
  if (requested !== CURRENT) {
    const data = { supported: [CURRENT, ...HANDSHAKE], requested };
    throw new RpcError(-32022, 'unsupported protocol version', 400, data);
  }
  const matches = header === meta && headers.get('mcp-method') === method &&
    (method !== 'tools/call' || headers.get('mcp-name') === params.name);
  if (!matches) throw new RpcError(-32020, 'the MCP headers do not match the body', 400);
  return true;
}

// deno-lint-ignore no-explicit-any
async function dispatch(method: string, params: any, current: boolean, tools: Tool[], signal: AbortSignal) {
  // Older clients ignore the members that only the current revision has.
  const complete = { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': SERVER } };
  const cacheable = { ttlMs: 3_600_000, cacheScope: 'public' };
  switch (method) {
    case 'initialize': {
      const protocolVersion = HANDSHAKE.find((version) => version === params.protocolVersion) ?? HANDSHAKE[0];
      return { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER };
    }
    case 'server/discover':
      return {
        ...complete,
        ...cacheable,
        supportedVersions: [CURRENT, ...HANDSHAKE],
        capabilities: CAPABILITIES,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { ...complete, ...cacheable, tools: tools.map(({ call: _, ...tool }) => tool) };
    case 'tools/call': {
      const tool = tools.find((tool) => tool.name === params.name);
      if (!tool) throw new RpcError(-32602, `there is no tool "${params.name}"`, current ? 400 : 200);
      return { ...complete, ...await callTool(tool, params.arguments ?? {}, signal) };
    }
    default:
      throw new RpcError(-32601, `there is no method "${method}"`, current ? 404 : 200);
  }
}

async function callTool(tool: Tool, input: Record<string, unknown>, signal: AbortSignal) {
  const label = [tool.name, input.app, input.name].filter(isName).join(' ');
  try {
    validate(tool.inputSchema, input);
    const text = await tool.call(input, signal);
    if (tool.name === 'migrate' || tool.name === 'restore') console.log(label);
    return { content: [{ type: 'text', text }], isError: false };
  } catch (error) {
    // Without the message, which can quote what is in the app.
    console.warn(`${label} failed`);
    return { content: [{ type: 'text', text: message(error) }], isError: true };
  }
}

const isName = (value: unknown) => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);

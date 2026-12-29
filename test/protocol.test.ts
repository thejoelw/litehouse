import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { assertEquals, assertMatch } from '@std/assert';

import { KEYS, NOTES, startServer } from './helpers.ts';

type Tool = { name: string; annotations?: { readOnlyHint?: boolean } };

Deno.test('the official client can use both endpoints', async () => {
  const { url, stop } = await startServer();
  const connect = async (endpoint: 'apps' | 'admin') => {
    const client = new Client({ name: 'test', version: '1' });
    const headers = { authorization: `Bearer ${KEYS[endpoint]}` };
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/${endpoint}`), { requestInit: { headers } }),
    );
    return client;
  };
  const admin = await connect('admin'), apps = await connect('apps');
  assertEquals((await admin.listTools()).tools.map((t: Tool) => t.name), [
    'describe',
    'inspect',
    'migrate',
    'restore',
  ]);
  const { tools } = await apps.listTools();
  assertEquals(tools.map((t: Tool) => [t.name, t.annotations?.readOnlyHint]), [['query', true], [
    'mutate',
    false,
  ]]);

  // deno-lint-ignore no-explicit-any
  const call = async (client: Client, name: string, args: any): Promise<any> => {
    const result = await client.callTool({ name, arguments: args });
    // deno-lint-ignore no-explicit-any
    return { text: (result.content as any)[0].text, isError: result.isError };
  };
  assertEquals((await call(admin, 'migrate', NOTES)).isError, false);
  const { text } = await call(apps, 'query', { app: 'notes', name: 'count' });
  assertMatch(text, /^\{"etag":"[\w-]{22}","data":\[\{"n":0\}\]\}$/);
  assertEquals(await call(apps, 'query', { app: 'notes' }), { text: 'name is required', isError: true });
  assertEquals(await call(apps, 'query', { app: 1, name: 'x' }), {
    text: 'app must be of type string',
    isError: true,
  });
  assertEquals((await call(apps, 'mutate', { app: 'notes', name: 'add', args: [] })).isError, true);
  assertEquals(
    (await call(apps, 'mutate', { app: 'notes', name: 'add', x: 1 })).text,
    'there is no input "x"',
  );
  await Promise.all([admin.close(), apps.close()]);
  await stop();
});

Deno.test('the 2026-07-28 revision: no handshake, and headers that match the body', async () => {
  const { url, stop } = await startServer();
  const V = '2026-07-28';
  const post = async (
    method: string,
    params: object = {},
    headers: Record<string, string> = {},
    version = V,
  ) => {
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const response = await fetch(`${url}/apps`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEYS.apps}`,
        'mcp-protocol-version': version,
        'mcp-method': method,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'x', method, params: { ...params, _meta } }),
    });
    const { result, error, id } = await response.json();
    assertEquals(id, 'x');
    return { status: response.status, code: error?.code, data: error?.data, result };
  };
  const discovered = await post('server/discover');
  assertEquals(discovered.result.supportedVersions[0], V);
  assertEquals(discovered.result.resultType, 'complete');
  assertEquals((await post('tools/list')).result.tools.length, 2);

  const query = { name: 'query', arguments: { app: 'nope', name: 'x' } };
  const called = await post('tools/call', query, { 'mcp-name': 'query' });
  assertEquals([called.status, called.result.isError, called.result.resultType], [200, true, 'complete']);
  for (const headers of [{}, { 'mcp-name': 'mutate' }, { 'mcp-name': 'query', 'mcp-method': 'tools/list' }]) {
    const { status, code } = await post('tools/call', query, headers as Record<string, string>);
    assertEquals([status, code], [400, -32020]);
  }
  assertEquals((await post('tools/list', {}, { 'mcp-protocol-version': '2025-11-25' })).code, -32020);
  const unknown = await post('tools/list', {}, {}, '2099-01-01');
  assertEquals([unknown.status, unknown.code, unknown.data.requested], [400, -32022, '2099-01-01']);
  assertEquals([(await post('nope')).status, (await post('nope')).code], [404, -32601]);
  await stop();
});

Deno.test('the edges of the transport', async () => {
  const { url, stop } = await startServer();
  const send = async (
    body: string | undefined,
    init: RequestInit = {},
    headers: Record<string, string> = {},
  ) => {
    const authorization = `Bearer ${KEYS.apps}`;
    const response = await fetch(`${url}/apps`, {
      method: 'POST',
      body,
      ...init,
      headers: { authorization, ...headers },
    });
    const text = await response.text();
    return [response.status, text && JSON.parse(text).error?.code];
  };
  const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assertEquals(await send(list), [200, undefined]);
  assertEquals(await send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), [
    202,
    '',
  ]);
  assertEquals(await send('{'), [400, -32700]);
  for (const body of ['[]', 'null', '1', '{"id":1}']) assertEquals(await send(body), [400, -32600]);
  assertEquals(await send(undefined, { method: 'GET' }), [405, '']);
  assertEquals(await send(undefined, { method: 'DELETE' }), [405, '']);
  assertEquals(await send(list, {}, { origin: 'https://evil.test' }), [403, '']);
  assertEquals(await send(list, {}, { origin: 'https://claude.ai' }), [200, undefined]);
  assertEquals((await fetch(`${url}/healthz`).then((r) => r.json())).ok, true);
  for (const path of ['/', '/apps/', '/admin/x', '/.well-known/oauth-protected-resource']) {
    const response = await fetch(url + path);
    await response.body?.cancel();
    assertEquals(response.status, 404, path);
  }
  await stop();
});

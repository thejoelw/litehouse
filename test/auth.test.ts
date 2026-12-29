import { assertEquals, assertThrows } from '@std/assert';

import { Auth } from '../src/auth.ts';
import { KEYS, startServer } from './helpers.ts';

Deno.test('each endpoint takes its own key and nothing else', async () => {
  const { url, stop } = startServer();
  const status = async (path: string, authorization?: string) => {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: authorization === undefined ? {} : { authorization },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    await response.body?.cancel();
    return [response.status, response.headers.get('www-authenticate')];
  };
  const { apps, admin } = KEYS;
  assertEquals(await status('/apps', `Bearer ${apps}`), [200, null]);
  assertEquals(await status('/admin', `Bearer ${admin}`), [200, null]);

  const refused: [string, string | undefined][] = [
    ['/admin', `Bearer ${apps}`],
    ['/apps', `Bearer ${admin}`],
    ['/apps', undefined],
    ['/admin', undefined],
    ['/admin', ''],
    ['/admin', 'Bearer'],
    ['/admin', admin],
    ['/admin', `Basic ${admin}`],
    ['/admin', `Bearer ${admin}x`],
    ['/admin', `Bearer ${admin.slice(0, -1)}`],
    ['/admin', `Bearer ${apps} ${admin}`],
    [`/admin?key=${admin}&authorization=Bearer%20${admin}`, undefined],
  ];
  for (const [path, authorization] of refused) {
    // A bare challenge: anything about OAuth in it would make Claude look for a place to sign in.
    assertEquals(await status(path, authorization), [401, 'Bearer'], `${path} ${authorization}`);
  }
  for (
    const document of [
      'oauth-protected-resource',
      'oauth-protected-resource/admin',
      'oauth-authorization-server',
    ]
  ) {
    assertEquals(await status(`/.well-known/${document}`), [404, null]);
  }
  await stop();
});

Deno.test('weak or equal keys are refused, without printing them', () => {
  const { apps, admin } = KEYS;
  for (const bad of ['', 'secret', 'x'.repeat(31), ` ${admin}`, `${admin}\n`]) {
    const error = assertThrows(() => new Auth({ apps, admin: bad }), Error, 'the admin key must be');
    assertEquals(bad !== '' && error.message.includes(bad), false);
  }
  assertThrows(() => new Auth({ apps, admin: apps }), Error, 'must differ');
});

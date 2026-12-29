import { assert, assertEquals, assertRejects } from '@std/assert';

import { client, KEYS, NOTES, spawnServer } from './helpers.ts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withDirectory(work: (dir: string) => Promise<void>) {
  const dir = Deno.makeTempDirSync({ prefix: 'litehouse-' });
  try {
    await work(dir);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
}

Deno.test('kill -9 during writes: everything acknowledged is there, and nothing is half there', () =>
  withDirectory(async (dir) => {
    const pair =
      `insert into note (id, body) values (:id, 'a'); insert into note (id, body) values (:id || '+', 'b')`;
    let server = await spawnServer(dir);
    await server.admin('migrate', { ...NOTES, ops: { ...NOTES.ops, pair } });
    const acknowledged: string[] = [];
    let sent = 0;
    for (let round = 0; round < 8; round++) {
      let alive = true;
      const { mutate, end } = server;
      const writers = Array.from({ length: 6 }, async () => {
        while (alive) {
          const id = String(sent++);
          await mutate('notes', 'pair', { id }).then(() => acknowledged.push(id), () => alive = false);
        }
      });
      await pause(100 + Math.random() * 200);
      await end('SIGKILL');
      await Promise.all(writers);

      server = await spawnServer(dir);
      const inspect = (sql: string) => server.admin('inspect', { app: 'notes', sql });
      assertEquals(await inspect('pragma integrity_check'), [{ integrity_check: 'ok' }]);
      const [{ ids }] = await inspect(`select json_group_array(id) as ids from note where body = 'a'`);
      const present = new Set(JSON.parse(ids));
      assertEquals(acknowledged.filter((id) => !present.has(id)), [], 'acknowledged but lost');
      const [{ halves }] = await inspect(`select count(*) as halves from note a
        where body = 'a' and not exists (select 1 from note b where b.id = a.id || '+')`);
      assertEquals(halves, 0);
    }
    assert(acknowledged.length > 100, `only ${acknowledged.length} writes were acknowledged`);
    console.log(`${acknowledged.length} acknowledged writes survived 8 kills`);
    assertEquals((await server.end('SIGTERM')).code, 0);
  }));

Deno.test('kill -9 during migrations and restores: the app is at one version or the next', () =>
  withDirectory(async (dir) => {
    // Every row says which version wrote it, so a mixture is easy to see. Big enough to take a while.
    const rows = `with recursive n(i) as (select 1 union all select i + 1 from n limit 40000)
      insert into data select i, (select coalesce(max(version), 0) + 1 from marker), hex(randomblob(100)) from n`;
    const sql = `create table marker (version integer) strict;
      create table data (id integer primary key, version integer not null, filler text not null) strict; ${rows}`;
    let server = await spawnServer(dir);
    await server.admin('migrate', { app: 'big', base: 0, note: 'Create', sql });

    const prepare = async (kind: 'migrate' | 'restore') => {
      const { version, history } = await server.admin('describe', { app: 'big' });
      const old = history.find((v: { restorable: boolean }) => v.restorable)?.version;
      const rewrite = `insert into marker values (${version}); delete from data; ${rows}`;
      const change = kind === 'migrate'
        ? { app: 'big', base: version, note: 'Rewrite', sql: rewrite }
        : { app: 'big', version: old };
      return { version, start: () => server.admin(kind, change) };
    };
    // How long each takes when left alone, so that the kills can be spread over all of it.
    const duration = { migrate: 0, restore: 0 };
    for (const kind of ['migrate', 'restore'] as const) {
      const { start } = await prepare(kind);
      const started = performance.now();
      await start();
      duration[kind] = Math.round(performance.now() - started);
    }

    const ROUNDS = 24;
    const interrupted = { migrate: 0, restore: 0 }, found = { before: 0, after: 0 };
    for (let round = 0; round < ROUNDS; round++) {
      const kind = round % 2 ? 'restore' : 'migrate';
      const { version, start } = await prepare(kind);
      const outcome = start().then(() => 'done', () => 'interrupted');
      await pause(2 * duration[kind] * round / ROUNDS);
      await server.end('SIGKILL');
      if (await outcome === 'interrupted') interrupted[kind]++;

      server = await spawnServer(dir);
      const { version: after } = await server.admin('describe', { app: 'big' });
      assert([version, version + 1].includes(after), `${kind} went from ${version} to ${after}`);
      if (await outcome === 'done') assertEquals(after, version + 1);
      found[after === version ? 'before' : 'after']++;
      const inspect = (sql: string) => server.admin('inspect', { app: 'big', sql });
      assertEquals(await inspect('pragma integrity_check'), [{ integrity_check: 'ok' }]);
      const [data] = await inspect(`select count(*) as rows, count(distinct version) as versions,
        max(version) - (select coalesce(max(version), 0) + 1 from marker) as off from data`);
      assertEquals(data, { rows: 40000, versions: 1, off: 0 });
    }
    console.log({ duration, interrupted, found });
    assert(
      Math.min(interrupted.migrate, interrupted.restore) >= 5,
      'the kills missed, so this proves little',
    );
    await server.end('SIGTERM');
  }));

Deno.test('a restart ends held queries cleanly, and they can go on where they were', () =>
  withDirectory(async (dir) => {
    let server = await spawnServer(dir);
    await server.admin('migrate', NOTES);
    const { etag } = await server.query('notes', 'list');
    const held = Array.from({ length: 10 }, () => server.query('notes', 'list', {}, etag));
    await pause(300);
    const started = Date.now();
    const last = server.mutate('notes', 'remove', { id: 'nothing' });
    // Long enough to arrive; a request that the signal overtakes gets no answer and has not run.
    await pause(50);
    const { code } = await server.end('SIGTERM');
    assertEquals([code, (await last).changes], [0, 0]);
    assertEquals(await Promise.all(held), Array(10).fill({ etag }));
    assert(Date.now() - started < 2000);

    server = await spawnServer(dir);
    const again = server.query('notes', 'list', {}, etag);
    await pause(300);
    await server.mutate('notes', 'add', { id: 'a', body: 'x' });
    assertEquals((await again).data, [{ id: 'a', body: 'x' }]);
    await server.end('SIGTERM');
  }));

Deno.test('a request that never finishes arriving does not hold up a stop for long', () =>
  withDirectory(async (dir) => {
    const server = await spawnServer(dir);
    const { hostname, port } = new URL(server.url);
    const connection = await Deno.connect({ hostname, port: Number(port) });
    const head =
      `POST /apps HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${KEYS.apps}\r\ncontent-length: 100\r\n\r\n{`;
    await connection.write(new TextEncoder().encode(head));
    await pause(200);
    const started = Date.now();
    assertEquals((await server.end('SIGTERM')).code, 0);
    assert(Date.now() - started < 7000);
    connection.close();
  }));

Deno.test('new keys take effect at a restart, and bad ones keep the server from starting', () =>
  withDirectory(async (dir) => {
    let server = await spawnServer(dir);
    await server.admin('migrate', NOTES);
    await server.end('SIGTERM');

    server = await spawnServer(dir, { apps: 'a-new-key-'.repeat(4), admin: KEYS.admin });
    await server.query('notes', 'list');
    await server.admin('describe');
    await assertRejects(() => client(server.url).query('notes', 'list'), Error, 'the apps key');
    await server.end('SIGTERM');

    for (const apps of ['', 'short', KEYS.admin, `${KEYS.apps} with spaces`]) {
      await assertRejects(() => spawnServer(dir, { ...KEYS, apps }), Error, 'did not start');
    }
  }));

import { assert, assertEquals, assertRejects } from '@std/assert';

import { NOTES, startServer } from './helpers.ts';

Deno.test('a matching etag waits for a change; a different one does not', async () => {
  const { admin, query, mutate, stop } = await startServer(1000);
  await admin('migrate', NOTES);
  const first = await query('notes', 'list');
  assertEquals((await query('notes', 'list', {}, 'other')).etag, first.etag);

  const started = Date.now();
  const waiting = query('notes', 'list', {}, first.etag);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await mutate('notes', 'add', { id: 'a', body: 'x' });
  const second = await waiting;
  assertEquals(second.data, [{ id: 'a', body: 'x' }]);
  assert(Date.now() - started < 600, 'it should answer at the write, not at the end of the hold');

  // A write that does not change this result must not end the wait.
  const before = Date.now();
  const count = await query('notes', 'count');
  const unchanged = query('notes', 'count', {}, count.etag);
  await mutate('notes', 'add', { id: 'a', body: 'ignored' });
  assertEquals(await unchanged, { etag: count.etag }, 'nothing new, so no data');
  assert(Date.now() - before >= 950, 'it should have waited out the hold');
  await stop();
});

Deno.test('a migration or restore wakes readers, also when it removes their operation', async () => {
  const { admin, query, stop } = await startServer(5000);
  await admin('migrate', NOTES);
  const { etag } = await query('notes', 'list');
  const gone = query('notes', 'list', {}, etag);
  gone.catch(() => {});
  const seeded = query('notes', 'count', {}, (await query('notes', 'count')).etag);
  await admin('migrate', {
    app: 'notes',
    base: 1,
    note: 'Seed',
    sql: "insert into note values ('a', '')",
    ops: { list: null },
  });
  assertEquals((await seeded).data, [{ n: 1 }]);
  await assertRejects(() => gone, Error, 'no operation "list"');
  const restored = query('notes', 'count', {}, (await query('notes', 'count')).etag);
  await admin('restore', { app: 'notes', version: 1 });
  assertEquals((await restored).data, [{ n: 0 }]);
  await stop();
});

Deno.test('stopping lets waiting readers answer at once', async () => {
  const { admin, query, stop } = await startServer(60_000);
  await admin('migrate', NOTES);
  const { etag } = await query('notes', 'list');
  const waiting = query('notes', 'list', {}, etag);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const started = Date.now();
  const [answer] = await Promise.all([waiting, stop()]);
  assertEquals(answer.etag, etag);
  assert(Date.now() - started < 2000);
});

Deno.test('readers that hang up are forgotten', async () => {
  const { admin, query, apps, stop } = await startServer(60_000);
  let held = 0;
  const original = apps.query.bind(apps);
  apps.query = (...input) => {
    held++;
    return original(...input).finally(() => held--);
  };
  await admin('migrate', NOTES);
  const { etag } = await query('notes', 'list');
  const hangUp = new AbortController();
  const waiting = Array.from(
    { length: 50 },
    () => query('notes', 'list', {}, etag, hangUp.signal).catch(() => {}),
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assertEquals(held, 50);
  hangUp.abort();
  await Promise.all(waiting);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assertEquals(held, 0);
  await stop();
});

// Each round writes a small burst and then stays silent until every reader has caught up. So a write that falls
// between a reader's reading and sleeping has no later write to wake it, and shows as a reader that is stuck.
Deno.test('no reader ever misses a write', async () => {
  const { admin, query, mutate, stop } = await startServer(60_000);
  await admin('migrate', NOTES);
  const ROUNDS = 150, READERS = 20;
  const seen = Array(READERS).fill(-1);
  let written = 0, done = false, caughtUp = () => {};

  const read = async (reader: number) => {
    let etag: string | undefined;
    while (!done) {
      const result = await query('notes', 'count', {}, etag);
      assert(result.data[0].n > seen[reader] || done, 'an answer to an etag must be news');
      seen[reader] = result.data[0].n, etag = result.etag;
      if (seen.every((n) => n === written)) caughtUp();
    }
  };
  const readers = Promise.all(seen.map((_, reader) => read(reader)));

  for (let round = 0; round < ROUNDS; round++) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const stuck = setTimeout(() => reject(new Error(`round ${round}: ${seen} of ${written}`)), 5000);
    caughtUp = resolve;
    const burst = Array.from({ length: 1 + round % 4 }, () => String(written++));
    await Promise.all(burst.map(async (id) => {
      // From at once, while readers are still between answers, to when all of them are asleep.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 6));
      await mutate('notes', 'add', { id, body: '' });
    }));
    await promise;
    clearTimeout(stuck);
  }
  done = true;
  await mutate('notes', 'add', { id: 'the end', body: '' });
  await readers;
  await stop();
});

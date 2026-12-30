import { assertEquals } from '@std/assert';

import { bytes, status } from '../src/status.ts';
import { NOTES, startServer } from './helpers.ts';

Deno.test('status shows tables, rows and operations, while the server runs', async () => {
  const { dir, admin, mutate, stop } = startServer();
  assertEquals(status(dir), 'no apps yet');
  await admin('migrate', NOTES);
  await mutate('notes', 'add', { id: 'a', body: 'x' });
  const sql = 'create virtual table words using fts5(body); create table "odd ""name" (a text) strict';
  await admin('migrate', { app: 'notes', base: 1, note: 'More\ntables', sql });
  const [first, second, ...rest] = status(dir).split('\n');
  assertEquals(/^notes {2}[\d.]+ KB, version 2, 1 snapshot$/.test(first), true, first);
  assertEquals(second.endsWith(' UTC: More'), true);
  assertEquals(rest, [
    '  tables',
    '    note       1 row',
    '    odd "name  0 rows',
    '    words      0 rows',
    '  operations',
    '    query   count()',
    '    query   list()',
    '    mutate  add(id, body)',
    '    mutate  remove(id)',
  ]);
  assertEquals(status(dir, 'nope'), 'there is no app "nope"');
  await stop();
});

Deno.test('sizes', () => {
  assertEquals([0, 1023, 1024, 1536, 5 * 1024 ** 2].map(bytes), [
    '0 B',
    '1023 B',
    '1.0 KB',
    '1.5 KB',
    '5.0 MB',
  ]);
});

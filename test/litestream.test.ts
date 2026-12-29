import { assert, assertEquals } from '@std/assert';
import { DatabaseSync } from 'node:sqlite';

import { NOTES, startServer } from './helpers.ts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every row of every table except Litestream's own. */
function contents(path: string): Record<string, unknown[]> {
  const db = new DatabaseSync(path, { readOnly: true });
  assertEquals(db.prepare('pragma integrity_check').all().map((row) => ({ ...row })), [{
    integrity_check: 'ok',
  }]);
  const names = db.prepare(`select name from sqlite_schema
    where type = 'table' and name not glob '_litestream*' and name not glob 'sqlite_*' order by name`).all();
  const tables = names.map(({ name }) => [name, db.prepare(`select * from "${name}" order by 1`).all()]);
  db.close();
  return Object.fromEntries(tables);
}

Deno.test('Litestream follows new apps, writes, migrations and restores', async () => {
  const { dir, admin, mutate, stop } = await startServer();
  const work = Deno.makeTempDirSync({ prefix: 'litestream-' });
  // The same as services/litestream/litestream.yml in infra, except for where it replicates to.
  Deno.writeTextFileSync(
    `${work}/litestream.yml`,
    JSON.stringify({
      logging: { level: 'warn' },
      dbs: [{
        dir: `${dir}/apps`,
        pattern: '*.db',
        watch: true,
        replicas: [{ type: 'file', path: `${work}/replica`, 'sync-interval': '1s' }],
      }],
    }),
  );
  const litestream = () =>
    new Deno.Command('litestream', {
      args: ['replicate', '-config', `${work}/litestream.yml`],
      stdout: 'piped',
      stderr: 'piped',
    }).spawn();
  const log: string[] = [];
  const end = async (process: Deno.ChildProcess, signal: Deno.Signal) => {
    process.kill(signal);
    const { stdout, stderr } = await process.output();
    log.push(new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr));
  };

  await admin('migrate', NOTES);
  let replicator = litestream();
  let next = 0, writing = true;
  const writer = (async () => {
    while (writing) {
      await mutate('notes', 'add', { id: String(next++), body: 'x'.repeat(500) });
      await pause(5);
    }
  })();
  await pause(2000);
  await admin('migrate', { ...NOTES, app: 'later' }); // Created while Litestream runs.
  await mutate('later', 'add', { id: 'only', body: 'here' });
  await admin('migrate', {
    app: 'notes',
    base: 1,
    note: 'Color',
    sql: 'alter table note add column color text',
  });
  await pause(1500);
  await end(replicator, 'SIGKILL'); // Writes go on while it is down.
  await pause(500);
  replicator = litestream();
  await pause(1500);
  await admin('restore', { app: 'notes', version: 1 });
  await pause(1500);
  await admin('restore', { app: 'notes', version: 2 });
  writing = false;
  await writer;
  await pause(3000);
  // Killed, so that what follows is what had been replicated by then and not a last sync on the way out.
  await end(replicator, 'SIGKILL');

  for (const app of ['notes', 'later']) {
    const { success, stderr } = await new Deno.Command('litestream', {
      args: ['restore', '-o', `${work}/${app}.db`, `file://${work}/replica/${app}.db`],
    }).output();
    assert(success, new TextDecoder().decode(stderr));
    assertEquals(contents(`${work}/${app}.db`), contents(`${dir}/apps/${app}.db`), app);
  }
  const { note, _versions } = contents(`${work}/notes.db`);
  console.log(`${note.length} notes and ${_versions.length} versions restored from the replica`);
  assertEquals(_versions.length, 4);
  assertEquals(log.join('').match(/level=(ERROR|WARN).*/g) ?? [], []);
  await stop();
  Deno.removeSync(work, { recursive: true });
});

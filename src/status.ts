/** Prints what is in each app, reading the files directly: `status.ts <data directory> [app]`. */

import { checkOperations, latestVersion, open, snapshotVersions } from './apps.ts';

export function status(dataDir: string, only?: string): string {
  const apps = [...Deno.readDirSync(`${dataDir}/apps`)]
    .filter((file) => file.isFile && file.name.endsWith('.db')).map((file) => file.name.slice(0, -3))
    .filter((app) => !only || app === only).sort();
  if (apps.length === 0) return only ? `there is no app "${only}"` : 'no apps yet';
  return apps.map((app) => describe(dataDir, app)).join('\n\n');
}

function describe(dataDir: string, app: string): string {
  const db = open(`${dataDir}/apps/${app}.db`, { readOnly: true });
  try {
    const { version, at, note } = latestVersion(db);
    // Not the size of the file, which lags behind until SQLite merges the latest writes into it.
    const { size } = db.prepare(
      'select page_count * page_size as size from pragma_page_count, pragma_page_size',
    ).get()!;
    const snapshots = snapshotVersions(`${dataDir}/snapshots/${app}`).length;
    const tables = db.prepare(
      `select name from pragma_table_list where schema = 'main' and type in ('table', 'virtual')
         and name not glob '_*' and name not glob 'sqlite_*' order by name`,
    ).all().map(({ name }) => {
      const { n } = db.prepare(`select count(*) as n from "${String(name).replaceAll('"', '""')}"`).get()!;
      return [String(name), count(n as number, 'row')];
    });
    const operations = checkOperations(db).map(({ name, tool, args, error }) => [
      error ? 'broken' : tool!,
      error ? `${name}: ${error}` : `${name}(${args!.join(', ')})`,
    ]);
    return [
      `${app}  ${bytes(size as number)}, version ${version}, ${count(snapshots, 'snapshot')}`,
      `  ${at.slice(0, 16).replace('T', ' ')} UTC: ${note.split('\n')[0]}`,
      '  tables',
      ...columns(tables),
      '  operations',
      ...columns(operations.sort(([a], [b]) => b.localeCompare(a))),
    ].join('\n');
  } finally {
    db.close();
  }
}

function columns(rows: string[][]): string[] {
  const width = Math.max(...rows.map(([first]) => first.length));
  return rows.length ? rows.map(([first, second]) => `    ${first.padEnd(width)}  ${second}`) : ['    none'];
}

const count = (n: number, thing: string) => `${n} ${thing}${n === 1 ? '' : 's'}`;

export function bytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 ** 2).toFixed(1)} MB`;
}

if (import.meta.main) {
  const [dataDir, app] = Deno.args;
  if (!dataDir) throw new Error('usage: status.ts <data directory> [app]');
  console.log(status(dataDir, app));
}

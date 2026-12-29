import { Apps } from './apps.ts';
import { Auth } from './auth.ts';
import { handler } from './server.ts';

const PING_MS = 10_000;
const SHUTDOWN_MS = 5_000;

const dataDir = setting('DATA_DIR');
const apps = new Apps(dataDir);
const auth = new Auth({ apps: setting('APPS_KEY'), admin: setting('ADMIN_KEY') });

const server = Deno.serve({
  hostname: setting('HOST'),
  port: Number(setting('PORT')),
  onListen: ({ hostname, port }) => {
    console.log(`listening on ${hostname}:${port}`);
    keepSystemdPosted();
  },
}, handler(apps, auth));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  Deno.addSignalListener(signal, async () => {
    apps.stop();
    // A request whose body never arrives would otherwise hold this up until systemd loses patience.
    await Promise.race([server.shutdown(), new Promise((resolve) => setTimeout(resolve, SHUTDOWN_MS))]);
    apps.close();
    Deno.exit();
  });
}

function setting(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Tells systemd that the server is up, and then that it is not stuck. SQL that never ends stops the pings. */
function keepSystemdPosted(): void {
  const path = Deno.env.get('NOTIFY_SOCKET');
  if (!path) return;
  const socket = Deno.listenDatagram({ transport: 'unixpacket', path: `${dataDir}/tmp/notify.sock` });
  const say = (state: string) =>
    socket.send(new TextEncoder().encode(state), { transport: 'unixpacket', path });
  say('READY=1');
  setInterval(() => say('WATCHDOG=1'), PING_MS);
}

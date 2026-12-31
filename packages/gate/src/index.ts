/** The gate service (LaunchAgent com.yeackbot.gate). It keeps no logs: Proper Thought promises its visitors none. */
import { APPS, devApps } from './apps';
import { createGate } from './server';
import { dataDirFrom, StateStore } from './state';

const port = Number(process.env.GATE_PORT || 4350);
const dev = process.env.GATE_DEV === '1';
const server = createGate({
  apps: dev ? devApps(process.env.GATE_UPSTREAMS) : APPS,
  store: new StateStore(dataDirFrom(process.env)),
  ...(dev ? { scheme: 'http' as const, port } : {}),
});
server.listen(port, '127.0.0.1', () => process.stdout.write(`gate on ${dev ? `http://yeackbot.localhost:${port}` : `127.0.0.1:${port}`}\n`));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

/**
 * Prints this week's access code. Works whether or not the gate is running.
 *   node packages/gate/dist/cli.js            the current code and when it changes
 *   node packages/gate/dist/cli.js rotate     a new code now; everyone is signed out
 */
import { accessCode, weekEndsAt } from './access';
import { dataDirFrom, StateStore } from './state';

const [command = 'show', ...rest] = process.argv.slice(2);
if (rest.length || !['show', 'rotate'].includes(command)) {
  process.stderr.write('Usage: cli.js [show|rotate]\n');
  process.exit(2);
}
const store = new StateStore(dataDirFrom(process.env));
if (command === 'rotate') store.rotate();
const now = Date.now();
const until = new Date(weekEndsAt(now)).toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
process.stdout.write(`Access code: ${accessCode(store.read(), now)}\nWorks until: ${until}\nOpen: https://yeackbot.com\n`);

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AI } from './ai.js';
import { createApp } from './app.js';
import { connectDav } from './dav.js';
import { Store } from './store.js';
import { Syncer } from './sync.js';

const { PORT = '4321', HOST = '127.0.0.1', APP_PASSWORD: password } = process.env;
if (!password && !['127.0.0.1', 'localhost', '::1'].includes(HOST)) {
  console.error('Set APP_PASSWORD before making Daybreak reachable from other devices.');
  process.exit(1);
}
if (password && password.length < 10) {
  console.error('APP_PASSWORD must be at least 10 characters: it protects your tasks and calendar.');
  process.exit(1);
}
const store = new Store(process.env.DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '../data'));
if (store.settings.timezone) process.env.TZ = store.settings.timezone;

const syncer = new Syncer(store, connectDav);
let timer;
store.onChange = () => { clearTimeout(timer); timer = setTimeout(() => syncer.run(), 2000); };
setInterval(() => syncer.run(), 2 * 60000);
syncer.run();

createApp({ store, syncer, ai: new AI(store), password }).listen(Number(PORT), HOST, () => {
  console.log(`Daybreak is running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});

// Cloud hosts send SIGTERM on every update. Changes are already on disk, so stopping at once is safe.
process.on('SIGTERM', () => process.exit(0));

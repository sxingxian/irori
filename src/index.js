import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { ensureSetup } from './auth.js';
import { createHub } from './server.js';
import { createWeather } from './weather.js';
import { pruneAudit } from './audit.js';
import { createVault, loadHomeKey } from './vault.js';
import { createLinks, SYNC_MS } from './links.js';
import { createListLinks } from './listlinks.js';
import { createNoteLinks } from './notelinks.js';

const dataDir = process.env.IRORI_DATA ?? './data';
const port = Number(process.env.IRORI_PORT ?? 8080);
const bind = process.env.IRORI_BIND ?? '0.0.0.0';
// Extra host names the hub answers to, comma separated (IPs, localhost, *.local and *.ts.net always work).
const allowedHosts = (process.env.IRORI_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const db = openDb(join(dataDir, 'irori.db'));
await ensureSetup(db);
pruneAudit(db);
setInterval(() => pruneAudit(db), 24 * 3600_000).unref();

// shortcut: the key file sits in the data folder by default; the installer (PR 31) moves it out of the backup set.
const keyFile = process.env.IRORI_KEY_FILE ?? join(dataDir, 'home.key');
const vault = createVault(db, loadHomeKey(db, keyFile));
if (vault.locked) console.error(`irori: saved keys exist but ${keyFile} is missing. Put the recovery key in that file and restart.`);

const weather = createWeather(db);
weather.start();
// Linked calendars and lists refresh every 5 minutes, one at a time; the first pass waits for the hub to settle.
const links = createLinks(db, vault);
const listLinks = createListLinks(db, vault);
const noteLinks = createNoteLinks(db, vault);
const syncAll = async () => { await links.syncAll(); await listLinks.syncAll(); await noteLinks.syncAll(); };
setTimeout(syncAll, 10_000).unref();
setInterval(syncAll, SYNC_MS).unref();
const server = createHub({ db, weather, vault, links, listLinks, noteLinks, publicDir: fileURLToPath(new URL('../public', import.meta.url)), allowedHosts, receiptsDir: join(dataDir, 'receipts') });
server.listen(port, bind, () => console.log(`irori hub on http://${bind}:${port}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => { db.close(); process.exit(0); }));
}

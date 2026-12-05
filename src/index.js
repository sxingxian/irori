import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { ensureSetup } from './auth.js';
import { createHub } from './server.js';
import { createWeather } from './weather.js';
import { pruneAudit } from './audit.js';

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

const weather = createWeather(db);
weather.start();
const server = createHub({ db, weather, publicDir: fileURLToPath(new URL('../public', import.meta.url)), allowedHosts });
server.listen(port, bind, () => console.log(`irori hub on http://${bind}:${port}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => { db.close(); process.exit(0); }));
}

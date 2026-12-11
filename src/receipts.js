// Receipts for upkeep items: photos kept as files in their own folder, outside the database and the web
// root, each sealed with the home key (AES-256-GCM, its id bound in), so a copied disk shows nothing.
// At most two per item. The screen turns JPG, PNG or WebP into a JPEG first; the hub keeps JPEGs only,
// with their camera and location data stripped.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const RECEIPT_MAX = 5 * 1024 * 1024;
export const PER_ITEM = 2;
const ID = /^[0-9a-f]{32}$/;

export function createReceipts(db, vault, dir) {
  if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (id) => join(dir, `${id}.bin`);
  const name = (id) => `receipt:${id}`;
  const list = (itemId) => db.prepare('SELECT id, added FROM upkeep_receipts WHERE item_id = ? ORDER BY added, id').all(itemId);
  const owned = (itemId, id) => typeof id === 'string' && ID.test(id) && !!db.prepare('SELECT 1 FROM upkeep_receipts WHERE id = ? AND item_id = ?').get(id, itemId);

  function add(itemId, jpeg, now = Date.now()) {
    if (!dir) return { error: 'no_storage' };
    if (!jpeg) return { error: 'bad_photo' };
    if (vault.locked) return { error: 'vault_locked' };
    if (list(itemId).length >= PER_ITEM) return { error: 'too_many' };
    const id = randomBytes(16).toString('hex');
    writeFileSync(file(id), vault.seal(name(id), jpeg), { mode: 0o600, flag: 'wx' });
    db.prepare('INSERT INTO upkeep_receipts (id, item_id, added) VALUES (?, ?, ?)').run(id, itemId, now);
    return { id };
  }
  function read(itemId, id) {
    if (!dir || !owned(itemId, id) || vault.locked) return null;
    try { return vault.open(name(id), readFileSync(file(id))); } catch { return null; }
  }
  function remove(itemId, id) {
    if (!owned(itemId, id)) return { error: 'not_found' };
    db.prepare('DELETE FROM upkeep_receipts WHERE id = ?').run(id);
    rmSync(file(id), { force: true });
    return { id };
  }
  // Before an item goes: its files, as the database forgets the rows by itself.
  function removeAll(itemId) { for (const r of list(itemId)) rmSync(file(r.id), { force: true }); }
  // Files left behind by a crash between writing and saving the row.
  function sweep() {
    if (!dir) return;
    const known = new Set(db.prepare('SELECT id FROM upkeep_receipts').all().map((r) => r.id));
    for (const f of readdirSync(dir)) { const id = f.replace(/\.bin$/, ''); if (ID.test(id) && f.endsWith('.bin') && !known.has(id)) rmSync(join(dir, f), { force: true }); }
  }
  return { list, add, read, remove, removeAll, sweep };
}

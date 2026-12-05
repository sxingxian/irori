// The audit log: who did what, in plain words, kept for a year and never edited.
// Names are copied in at the time, so the log still reads right after a rename or removal.
const KEEP_MS = 365 * 24 * 3600_000;
const PAGE = 8;

export function audit(db, who, what, now = Date.now()) {
  db.prepare('INSERT INTO audit (at, who, what) VALUES (?, ?, ?)').run(now, who, what);
}

// Newest first, PAGE at a time; `before` is the id of the last entry already shown.
export function auditPage(db, before) {
  const rows = Number.isSafeInteger(before) && before > 0
    ? db.prepare('SELECT id, at, who, what FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?').all(before, PAGE + 1)
    : db.prepare('SELECT id, at, who, what FROM audit ORDER BY id DESC LIMIT ?').all(PAGE + 1);
  return { entries: rows.slice(0, PAGE), more: rows.length > PAGE };
}

// Run at start and once a day. The table's trigger refuses anything younger, whatever calls it.
export function pruneAudit(db, now = Date.now()) {
  db.prepare('DELETE FROM audit WHERE at <= ?').run(now - KEEP_MS - 60_000);
}

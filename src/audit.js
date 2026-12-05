// The audit log: who did what, in plain words, kept for a year and never edited.
// Names are copied in at the time, so the log still reads right after a rename or removal.
const KEEP_MS = 365 * 24 * 3600_000;
const PAGE = 8;

export function audit(db, who, what, now = Date.now()) {
  db.prepare('INSERT INTO audit (at, who, what) VALUES (?, ?, ?)').run(now, who, what);
}

// Newest first, PAGE at a time, with the total so a screen can say "1–8 of 23".
export function auditPage(db, page = 0) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM audit').get().n;
  const last = Math.max(0, Math.ceil(total / PAGE) - 1);
  const p = Number.isSafeInteger(page) && page > 0 ? Math.min(page, last) : 0;
  const entries = db.prepare('SELECT id, at, who, what FROM audit ORDER BY id DESC LIMIT ? OFFSET ?').all(PAGE, p * PAGE);
  return { entries, page: p, size: PAGE, total };
}

// Run at start and once a day. The table's trigger refuses anything younger, whatever calls it.
export function pruneAudit(db, now = Date.now()) {
  db.prepare('DELETE FROM audit WHERE at <= ?').run(now - KEEP_MS - 60_000);
}

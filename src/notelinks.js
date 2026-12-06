// Notes linked from OneNote or Notion, two-way. The newest pages of each picked OneNote section, or inside
// each picked Notion page, become typed notes on the hub, refreshed every 5 minutes. Editing one on the hub
// changes the page there first. Removing stays there, so a page is never deleted from a screen by mistake.
import { createMicrosoftNotes } from './microsoft.js';
import { createNotion } from './notion.js';
import { HOME_TZ } from './links.js';
import { clean, createLinked } from './linked.js';

const MAX_TEXT = 2000; // the same as a typed note on the hub

const NOTES = {
  table: 'note_sources',
  suffix: 'notes',
  max: 5, // sections per owner
  countSql: 'SELECT COUNT(*) FROM notes n WHERE n.source_id = c.id',
  tooMany: 'too_many_sections',
  pickError: 'pick_a_section',
  insert: (db, owner, name, t, accountId, remoteId) => Number(db.prepare('INSERT INTO note_sources (owner_id, name, account_id, remote_id, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(owner, clean(name).slice(0, 40) || 'Notes', accountId, remoteId, t).lastInsertRowid),
  known: (db, id) => new Map(db.prepare('SELECT remote_id, remote_at FROM notes WHERE source_id = ?').all(id).map((r) => [r.remote_id, r.remote_at])),
  // Matched by the page's id there, so a note keeps its id, and its pin, from one sync to the next.
  store(db, id, pages) {
    const owner = db.prepare('SELECT owner_id FROM note_sources WHERE id = ?').get(id).owner_id;
    const have = new Map(db.prepare('SELECT id, remote_id FROM notes WHERE source_id = ?').all(id).map((r) => [r.remote_id, r.id]));
    const update = db.prepare('UPDATE notes SET body = ?, cut = ?, remote_at = ?, updated_at = ? WHERE id = ?');
    const add = db.prepare("INSERT INTO notes (owner_id, kind, body, cut, created_at, updated_at, source_id, remote_id, remote_at) VALUES (?, 'text', ?, ?, ?, ?, ?, ?, ?)");
    for (const pg of pages) {
      const at = have.get(pg.remoteId);
      have.delete(pg.remoteId);
      if (pg.text === null) continue; // unchanged there
      const body = pg.text.slice(0, MAX_TEXT) || 'Empty page';
      const cut = pg.locked || pg.text.length > MAX_TEXT ? 1 : 0; // can't be edited here without losing some of it
      const when = pg.at || Date.now();
      if (at) update.run(body, cut, pg.at, when, at); else add.run(owner, body, cut, when, when, id, pg.remoteId.slice(0, 1024), pg.at);
    }
    const gone = db.prepare('DELETE FROM notes WHERE id = ?');
    for (const rowId of have.values()) gone.run(rowId); // removed there, or no longer among the newest
  },
};

export function createNoteLinks(db, vault, { tz = HOME_TZ, now = () => Date.now(), providers = { microsoft: createMicrosoftNotes(vault), notion: createNotion({ kind: 'notes' }) } } = {}) {
  const linked = createLinked(db, vault, NOTES, { tz, now, providers });
  const writeNote = (sourceId, pageId, text) => linked.write(sourceId, 'update', pageId, { text });
  return { ...linked, writeNote };
}

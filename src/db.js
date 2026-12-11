import { DatabaseSync } from 'node:sqlite';

// Each entry runs once, in order. Append only: never edit a migration that has shipped.
const MIGRATIONS = [
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
   CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;`,
  // Members and roles. Old one-PIN sessions are dropped: every screen signs in again once.
  // A session is a signed-in screen (signed_by), plus who is using it right now (member_id or guest)
  // and who unlocked admin settings (admin_id). Both fall back to Household when "until" passes.
  `CREATE TABLE members (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('admin', 'adult', 'child')),
     pin_hash TEXT,
     pin_is_default INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   ) STRICT;
   DROP TABLE sessions;
   CREATE TABLE sessions (
     token_hash TEXT PRIMARY KEY,
     expires_at INTEGER NOT NULL,
     signed_by INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
     guest INTEGER NOT NULL DEFAULT 0,
     admin_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
     until INTEGER NOT NULL DEFAULT 0
   ) STRICT;
   CREATE INDEX sessions_signed_by ON sessions(signed_by);`,
  // The audit log. Rows can't be changed, and can only be deleted once they are a year old,
  // so not even an admin with the database open through the app can rewrite history.
  `CREATE TABLE audit (
     id INTEGER PRIMARY KEY,
     at INTEGER NOT NULL,
     who TEXT NOT NULL,
     what TEXT NOT NULL
   ) STRICT;
   CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
   CREATE TRIGGER audit_no_early_delete BEFORE DELETE ON audit WHEN old.at > CAST(unixepoch('subsec') * 1000 AS INTEGER) - 31536000000
     BEGIN SELECT RAISE(ABORT, 'audit entries are kept for a year'); END;`,
  // Passkeys. Only the public key is kept; the private key never leaves the person's device.
  `CREATE TABLE passkeys (
     id TEXT PRIMARY KEY,
     member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     public_key TEXT NOT NULL,
     counter INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     last_used INTEGER
   ) STRICT;
   CREATE INDEX passkeys_member ON passkeys(member_id);
   ALTER TABLE members ADD COLUMN handle TEXT;`,
  // Signed-in screens, so an admin can see and sign out each one. A kiosk is a screen an admin
  // paired on purpose: it stays signed in when the PIN that signed it in changes.
  `ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'screen' CHECK (kind IN ('screen', 'kiosk'));
   ALTER TABLE sessions ADD COLUMN label TEXT NOT NULL DEFAULT 'A screen';
   ALTER TABLE sessions ADD COLUMN how TEXT NOT NULL DEFAULT 'pin';
   ALTER TABLE sessions ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;`,
  // Saved keys, sealed by the vault. The plain value is never stored, only the sealed bytes.
  `CREATE TABLE secrets (
     name TEXT PRIMARY KEY,
     sealed BLOB NOT NULL,
     last4 TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;`,
  // Calendars: the household's own (id 1) and one per member, kept on the hub ('hub'). Linked calendars
  // from outside come later as more rows of another kind. Removing a member removes theirs.
  `CREATE TABLE calendars (
     id INTEGER PRIMARY KEY,
     owner_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
     kind TEXT NOT NULL DEFAULT 'hub',
     name TEXT,
     shared INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1))
   ) STRICT;
   CREATE UNIQUE INDEX one_hub_calendar_each ON calendars (owner_id) WHERE kind = 'hub';
   INSERT INTO calendars (id, owner_id) VALUES (1, NULL);
   CREATE TABLE events (
     id INTEGER PRIMARY KEY,
     calendar_id INTEGER NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
     day TEXT NOT NULL,
     time TEXT,
     name TEXT NOT NULL,
     place TEXT NOT NULL DEFAULT '',
     created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX events_by_day ON events (day, time);`,
  // Linked calendars (kind 'ics'): when they last synced and why not. The link itself is sealed in the vault.
  // Sessions gain "own accounts" mode: a member's own links, opened with their own PIN or passkey.
  `ALTER TABLE calendars ADD COLUMN synced_at INTEGER;
   ALTER TABLE calendars ADD COLUMN sync_error TEXT;
   ALTER TABLE calendars ADD COLUMN etag TEXT;
   ALTER TABLE sessions ADD COLUMN self_id INTEGER REFERENCES members(id) ON DELETE SET NULL;`,
  // Accounts signed in at an outside service (Google now, Microsoft next). Their tokens live in the vault.
  // Each picked calendar of an account is a calendars row pointing back at it.
  `CREATE TABLE accounts (
     id INTEGER PRIMARY KEY,
     owner_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
     provider TEXT NOT NULL,
     label TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   ALTER TABLE calendars ADD COLUMN account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE;
   ALTER TABLE calendars ADD COLUMN remote_id TEXT;`,
  // "Add events here": each owner may pick one linked calendar that the hub writes to. Its account must have
  // given edit permission (can_write). Linked events keep their id at the service so they can be changed there.
  `ALTER TABLE accounts ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0 CHECK (can_write IN (0, 1));
   ALTER TABLE calendars ADD COLUMN writable INTEGER NOT NULL DEFAULT 0 CHECK (writable IN (0, 1));
   ALTER TABLE events ADD COLUMN remote_id TEXT;`,
  // To-do lists, kept on the hub: the household's (owner_id NULL) and each member's own, which only they see.
  // A to-do may have a day it's due and someone it's for; the Today card on Now shows what's due.
  `CREATE TABLE lists (
     id INTEGER PRIMARY KEY,
     owner_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE TABLE todos (
     id INTEGER PRIMARY KEY,
     list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
     text TEXT NOT NULL,
     due TEXT,
     for_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
     done_at INTEGER,
     created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX todos_by_list ON todos (list_id, done_at);
   CREATE INDEX todos_by_due ON todos (due) WHERE done_at IS NULL;`,
  // Notes kept on the hub: typed text, or handwriting saved as pen strokes (not pictures). The household's
  // (owner_id NULL) and each member's own. One pinned note per owner shows on Now.
  `CREATE TABLE notes (
     id INTEGER PRIMARY KEY,
     owner_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('text', 'ink')),
     body TEXT NOT NULL,
     pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
     created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX notes_by_owner ON notes (owner_id, updated_at);`,
  // Lists linked from outside (Microsoft To Do first): a list with an account is a two-way copy of one there.
  `ALTER TABLE lists ADD COLUMN account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE;
   ALTER TABLE lists ADD COLUMN remote_id TEXT;
   ALTER TABLE lists ADD COLUMN synced_at INTEGER;
   ALTER TABLE lists ADD COLUMN sync_error TEXT;
   ALTER TABLE todos ADD COLUMN remote_id TEXT;`,
  // Notes linked from outside (OneNote first), two-way: each picked section's pages become typed notes.
  // remote_at is when the page last changed there, so unchanged pages aren't fetched again; cut marks a
  // page too long to keep whole, which isn't written back so the rest of it isn't lost.
  `CREATE TABLE note_sources (
     id INTEGER PRIMARY KEY,
     owner_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
     remote_id TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     synced_at INTEGER,
     sync_error TEXT
   ) STRICT;
   ALTER TABLE notes ADD COLUMN source_id INTEGER REFERENCES note_sources(id) ON DELETE CASCADE;
   ALTER TABLE notes ADD COLUMN remote_id TEXT;
   ALTER TABLE notes ADD COLUMN remote_at INTEGER;
   ALTER TABLE notes ADD COLUMN cut INTEGER NOT NULL DEFAULT 0 CHECK (cut IN (0, 1));`,
  // 15: notices on the hub's screens (notify.js). reader is 'h' for the Household screen or 'm<id>' for a member.
  `CREATE TABLE notices (
     id INTEGER PRIMARY KEY,
     at INTEGER NOT NULL,
     kind TEXT NOT NULL,
     level TEXT NOT NULL CHECK (level IN ('info', 'alert')),
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     audience TEXT NOT NULL CHECK (audience IN ('everyone', 'adults', 'admins', 'member')),
     member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
     key TEXT,
     count INTEGER NOT NULL DEFAULT 1
   ) STRICT;
   CREATE INDEX notices_at ON notices (at);
   CREATE INDEX notices_key ON notices (key) WHERE key IS NOT NULL;
   CREATE TABLE notice_reads (
     notice_id INTEGER NOT NULL REFERENCES notices(id) ON DELETE CASCADE,
     reader TEXT NOT NULL,
     PRIMARY KEY (notice_id, reader)
   ) STRICT;`,
  // 16: where a member gets notices by email (email.js). Admins only ever see these.
  `ALTER TABLE members ADD COLUMN email TEXT;
   ALTER TABLE members ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 0 CHECK (notify_email IN (0, 1));`,
  // 17: a member's linked Telegram chat (telegram.js), and the name to show for it. Admins only.
  `ALTER TABLE members ADD COLUMN telegram_chat TEXT;
   ALTER TABLE members ADD COLUMN telegram_name TEXT;`,
  // 18: devices that get phone notifications (webpush.js), each for one member.
  `CREATE TABLE push_subs (
     id INTEGER PRIMARY KEY,
     member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     endpoint TEXT NOT NULL UNIQUE,
     p256dh TEXT NOT NULL,
     auth TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;`,
  // Presence: a member's Home Assistant person, and optionally a sensor whose state is the room they're in
  // (a Bluetooth room tracker such as Bermuda). Each member can stop sharing where they are.
  `ALTER TABLE members ADD COLUMN ha_person TEXT;
   ALTER TABLE members ADD COLUMN ha_room_sensor TEXT;
   ALTER TABLE members ADD COLUMN share_presence INTEGER NOT NULL DEFAULT 1 CHECK (share_presence IN (0, 1));`,
  // 20: backgrounds. A member's own choice, and the household's photo (metadata stripped before it lands here).
  `ALTER TABLE members ADD COLUMN bg TEXT;
   ALTER TABLE members ADD COLUMN grad TEXT;
   CREATE TABLE photo (id INTEGER PRIMARY KEY CHECK (id = 1), data BLOB NOT NULL, at INTEGER NOT NULL);`,
  // 21: the floor plan picture traced in the layout editor (the layout itself is a setting).
  `CREATE TABLE plan_image (id INTEGER PRIMARY KEY CHECK (id = 1), data BLOB NOT NULL, at INTEGER NOT NULL);`,
  // 22: movement, kept 24 hours, for members who share where they are. Rooms as Home Assistant area ids;
  // null with home = 0 is away, null with home = 1 is home in no known room.
  `CREATE TABLE moves (
     id INTEGER PRIMARY KEY,
     member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     from_area TEXT, from_home INTEGER NOT NULL CHECK (from_home IN (0, 1)),
     to_area TEXT, to_home INTEGER NOT NULL CHECK (to_home IN (0, 1)),
     at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX moves_at ON moves(at);`,
  // Upkeep items: due is the home's day; every is months between (none for most warranties); room is a
  // drawn room's id; reminded is the last reminder sent for this due day (30, 7 or 0 days ahead).
  `CREATE TABLE upkeep (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('warranty', 'filter', 'service', 'battery')),
     due TEXT NOT NULL,
     every INTEGER CHECK (every BETWEEN 1 AND 120),
     room TEXT,
     reminded INTEGER,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX upkeep_due ON upkeep(due);`,
  // Where an upkeep item is: a spot on the drawn plan in metres, a few words to find it, and one photo
  // (a JPEG with its metadata stripped, like the background photo).
  `ALTER TABLE upkeep ADD COLUMN x REAL;
   ALTER TABLE upkeep ADD COLUMN z REAL;
   ALTER TABLE upkeep ADD COLUMN spot TEXT;
   CREATE TABLE upkeep_photo (
     item_id INTEGER PRIMARY KEY REFERENCES upkeep(id) ON DELETE CASCADE,
     data BLOB NOT NULL,
     at INTEGER NOT NULL
   ) STRICT;`,
  // Who to call about an upkeep item, their number and a manual or warranty link (https only).
  `ALTER TABLE upkeep ADD COLUMN who TEXT;
   ALTER TABLE upkeep ADD COLUMN tel TEXT;
   ALTER TABLE upkeep ADD COLUMN link TEXT;`,
  // Receipts: photos kept as sealed files in the receipts folder, outside the database and the web root.
  `CREATE TABLE upkeep_receipts (
     id TEXT PRIMARY KEY CHECK (length(id) = 32),
     item_id INTEGER NOT NULL REFERENCES upkeep(id) ON DELETE CASCADE,
     added INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX upkeep_receipts_item ON upkeep_receipts(item_id);`,
];

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

export function getSetting(db, key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

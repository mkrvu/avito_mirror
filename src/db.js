import Database from 'better-sqlite3';
import path from 'node:path';
import { config } from './config.js';

export const db = new Database(path.join(config.dataDir, 'hub.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS cabinets (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL,
  color            TEXT NOT NULL DEFAULT '#3b82f6',
  client_id        TEXT NOT NULL DEFAULT '',
  client_secret    TEXT NOT NULL DEFAULT '',
  avito_user_id    INTEGER,
  avito_name       TEXT,
  access_token     TEXT,
  token_expires_at INTEGER,
  feed_token       TEXT NOT NULL,
  webhook_token    TEXT NOT NULL,
  webhook_url      TEXT,
  contact_phone    TEXT NOT NULL DEFAULT '',
  default_address  TEXT NOT NULL DEFAULT '',
  last_error       TEXT,
  feed_dirty       INTEGER NOT NULL DEFAULT 0,
  sort             INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Объявления, которыми сервис управляет через Автозагрузку (XML-фид).
CREATE TABLE IF NOT EXISTS ads (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  cabinet_id   INTEGER NOT NULL REFERENCES cabinets(id) ON DELETE CASCADE,
  ext_id       TEXT NOT NULL UNIQUE,          -- <Id> в фиде
  avito_id     INTEGER,                       -- <AvitoId>, если объявление уже есть на Авито
  category     TEXT NOT NULL DEFAULT '',
  title        TEXT NOT NULL DEFAULT '',
  description  TEXT NOT NULL DEFAULT '',
  price        INTEGER,
  address      TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  images       TEXT NOT NULL DEFAULT '[]',    -- JSON: массив URL
  extra        TEXT NOT NULL DEFAULT '{}',    -- JSON: { "GoodsType": "...", ... }
  extra_xml    TEXT NOT NULL DEFAULT '',      -- произвольный XML внутри <Ad>
  status       TEXT NOT NULL DEFAULT 'active', -- active | removed
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at   INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS chats (
  cabinet_id     INTEGER NOT NULL REFERENCES cabinets(id) ON DELETE CASCADE,
  id             TEXT NOT NULL,
  item_id        INTEGER,
  item_title     TEXT,
  item_url       TEXT,
  item_image     TEXT,
  item_price     TEXT,
  user_id        INTEGER,
  user_name      TEXT,
  user_avatar    TEXT,
  last_message_id   TEXT,
  last_message_text TEXT,
  last_message_at   INTEGER,
  last_message_dir  TEXT,
  unread         INTEGER NOT NULL DEFAULT 0,
  synced_message_id TEXT,  -- id последнего сообщения, до которого загружена переписка
  PRIMARY KEY (cabinet_id, id)
);
CREATE INDEX IF NOT EXISTS chats_last ON chats(last_message_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  cabinet_id  INTEGER NOT NULL REFERENCES cabinets(id) ON DELETE CASCADE,
  chat_id     TEXT NOT NULL,
  id          TEXT NOT NULL,
  author_id   INTEGER,
  direction   TEXT,          -- in | out
  type        TEXT,          -- text | image | system | ...
  text        TEXT,
  image_url   TEXT,
  created     INTEGER,
  is_read     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cabinet_id, chat_id, id)
);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(cabinet_id, chat_id, created);

CREATE TABLE IF NOT EXISTS templates (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  cabinet_id INTEGER REFERENCES cabinets(id) ON DELETE CASCADE, -- NULL = общий шаблон
  text       TEXT NOT NULL
);
`);

// ---------- миграции ----------
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
if (!cols('ads').includes('category_slug')) db.exec('ALTER TABLE ads ADD COLUMN category_slug TEXT');
if (!cols('ads').includes('problems')) db.exec("ALTER TABLE ads ADD COLUMN problems TEXT NOT NULL DEFAULT '[]'");
db.exec(`CREATE TABLE IF NOT EXISTS catalog_cache (
  key        TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
)`);

export const tx = (fn) => db.transaction(fn);

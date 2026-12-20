import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma('temp_store = MEMORY');

// Each entry runs once, in order. Never edit a shipped migration: append a new one.
const migrations = [
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE areas (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    code       TEXT,
    sort       INTEGER NOT NULL DEFAULT 0,
    active     INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE products (
    id          INTEGER PRIMARY KEY,
    code        TEXT NOT NULL UNIQUE,
    designation TEXT NOT NULL DEFAULT '',
    barcode     TEXT NOT NULL DEFAULT '',   -- several barcodes separated by "|"
    price       REAL,
    unit        TEXT NOT NULL DEFAULT '',
    stock       REAL,                       -- expected quantity (optional, never sent to phones)
    extra       TEXT,                       -- JSON of unmapped CSV columns
    active      INTEGER NOT NULL DEFAULT 1,
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX idx_products_barcode ON products(barcode);

  CREATE TABLE counts (
    id           INTEGER PRIMARY KEY,
    uid          TEXT NOT NULL UNIQUE,      -- generated on the phone: makes sync idempotent
    product_id   INTEGER REFERENCES products(id),
    barcode      TEXT NOT NULL DEFAULT '',  -- what was scanned (kept for unknown products)
    area_id      INTEGER REFERENCES areas(id),
    counter      TEXT NOT NULL,
    qty          REAL NOT NULL,
    note         TEXT NOT NULL DEFAULT '',
    device       TEXT NOT NULL DEFAULT '',
    counted_at   TEXT NOT NULL,             -- phone clock
    received_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at   TEXT,
    edited       INTEGER NOT NULL DEFAULT 0, -- 1 once the admin changed it
    deleted_at   TEXT,
    merged_into  INTEGER REFERENCES counts(id)
  );
  CREATE INDEX idx_counts_product ON counts(product_id);
  CREATE INDEX idx_counts_area    ON counts(area_id);
  CREATE INDEX idx_counts_counter ON counts(counter);
  CREATE INDEX idx_counts_deleted ON counts(deleted_at);
  `,
  // Validated inventories: a snapshot of every product's stock, taken from the counts.
  // Validated counts stay in the counts table, tagged with their inventory_id.
  `
  CREATE TABLE inventories (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL,
    validated_at TEXT NOT NULL,
    uncounted    TEXT NOT NULL,              -- 'zero' or 'keep': what happened to products without a count
    products     INTEGER NOT NULL DEFAULT 0, -- lines in the snapshot
    counted      INTEGER NOT NULL DEFAULT 0, -- products with at least one count
    entries      INTEGER NOT NULL DEFAULT 0,
    unknown      INTEGER NOT NULL DEFAULT 0, -- entries with an unknown barcode (not in the stock)
    qty          REAL NOT NULL DEFAULT 0,
    value        REAL NOT NULL DEFAULT 0,
    backup       TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE inventory_lines (
    id           INTEGER PRIMARY KEY,
    inventory_id INTEGER NOT NULL REFERENCES inventories(id) ON DELETE CASCADE,
    product_id   INTEGER REFERENCES products(id) ON DELETE SET NULL,
    code         TEXT NOT NULL,              -- product data copied, so the snapshot never changes
    designation  TEXT NOT NULL DEFAULT '',
    barcode      TEXT NOT NULL DEFAULT '',
    unit         TEXT NOT NULL DEFAULT '',
    price        REAL,
    counted      INTEGER NOT NULL,           -- 1 when the product had at least one count
    qty          REAL,                       -- counted net (counted − sold), NULL when not counted
    sold         REAL NOT NULL DEFAULT 0,
    entries      INTEGER NOT NULL DEFAULT 0,
    prev_stock   REAL,                       -- products.stock before the validation
    stock        REAL                        -- products.stock after the validation
  );
  CREATE INDEX idx_inventory_lines_inv ON inventory_lines(inventory_id);

  ALTER TABLE counts ADD COLUMN inventory_id INTEGER REFERENCES inventories(id);
  CREATE INDEX idx_counts_inventory ON counts(inventory_id);
  `,
  // Zone map: floors (levels of the building) with their plan, and the polygons of the zones on them.
  // Coordinates are metres. A zone (area) may have several polygons, on one or more floors.
  `
  CREATE TABLE floors (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    level      INTEGER NOT NULL DEFAULT 0,  -- -1 basement, 0 ground floor, 1 first floor…
    geometry   TEXT NOT NULL DEFAULT '{}',  -- JSON { outline: [[x,y]…] | null, walls: [[[x,y]…]…], fixtures: [[[x,y]…]…] }
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE map_zones (
    id       INTEGER PRIMARY KEY,
    area_id  INTEGER NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
    floor_id INTEGER NOT NULL REFERENCES floors(id) ON DELETE CASCADE,
    kind     TEXT NOT NULL DEFAULT 'vente', -- 'vente' (sales floor), 'reserve' (storage) or 'autre'
    points   TEXT NOT NULL                  -- JSON [[x,y]…], closed polygon
  );
  CREATE INDEX idx_map_zones_area  ON map_zones(area_id);
  CREATE INDEX idx_map_zones_floor ON map_zones(floor_id);
  `,
  // Where a product is expected: the zone name (or zone code) given by the product import.
  `
  ALTER TABLE products ADD COLUMN zone TEXT NOT NULL DEFAULT '';
  CREATE INDEX idx_products_zone ON products(zone);
  `,
  // Validation also sets each counted product's zones to where it was counted; the lines keep the zones
  // before and after, so the export shows them and undoing the validation puts the old ones back.
  `
  ALTER TABLE inventory_lines ADD COLUMN prev_zone TEXT;
  ALTER TABLE inventory_lines ADD COLUMN zone TEXT;
  `,
];

function migrate() {
  const current = db.pragma('user_version', { simple: true });
  for (let v = current; v < migrations.length; v++) {
    db.transaction(() => {
      db.exec(migrations[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
migrate();

const getSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
const putSetting = db.prepare(
  'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
);

export const settings = {
  get(key, fallback = null) {
    const row = getSetting.get(key);
    return row ? row.value : fallback;
  },
  set(key, value) {
    putSetting.run(key, String(value));
  },
};

/** Bumped on every product change so phones know to re-download the list. */
export function bumpProductsVersion() {
  const v = Number(settings.get('products_version', '0')) + 1;
  settings.set('products_version', v);
  return v;
}

export function nowIso() {
  return new Date().toISOString();
}

/** Consistent online copy of the database (safe while the app is running). */
export function backupTo(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.unlinkSync(file);
  db.prepare('VACUUM INTO ?').run(file);
  return file;
}

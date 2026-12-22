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
  // Stock per zone, by exact zone ("A" and "A / Regal 20" are two zones): validating a count only replaces
  // the stock of the zones where the product was counted. products.stock stays the product's total; what it
  // holds beyond the sum of its zones is stock without a zone (from the import or typed in Products).
  // inventory_zone_lines keeps each zone stock a validation changed, so undoing it puts them back.
  // The zone stocks of products whose stock still comes from their latest count are rebuilt from those counts.
  `
  CREATE TABLE zone_stock (
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    area_id    INTEGER NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
    qty        REAL NOT NULL,
    PRIMARY KEY (product_id, area_id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_zone_stock_area ON zone_stock(area_id);

  CREATE TABLE inventory_zone_lines (
    inventory_id INTEGER NOT NULL REFERENCES inventories(id) ON DELETE CASCADE,
    product_id   INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    area_id      INTEGER NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
    prev_qty     REAL,                       -- zone stock before the validation, NULL when none
    qty          REAL,                       -- after, NULL when none
    PRIMARY KEY (inventory_id, product_id, area_id)
  ) WITHOUT ROWID;

  INSERT INTO zone_stock (product_id, area_id, qty)
  SELECT c.product_id, c.area_id, ROUND(SUM(c.qty), 4)
  FROM counts c
  JOIN products p        ON p.id = c.product_id
  JOIN inventory_lines l ON l.inventory_id = c.inventory_id AND l.product_id = c.product_id
  WHERE c.deleted_at IS NULL AND c.area_id IS NOT NULL AND l.counted = 1
    AND p.stock IS NOT NULL AND l.stock IS NOT NULL AND ABS(p.stock - l.stock) < 0.00001
    AND l.inventory_id = (SELECT MAX(l2.inventory_id) FROM inventory_lines l2 WHERE l2.product_id = p.id AND l2.counted = 1)
  GROUP BY c.product_id, c.area_id
  HAVING ROUND(SUM(c.qty), 4) <> 0;
  `,
  // 7: stock moved by the admin from one zone to another (e.g. a delivery from "Quai / Réception" to its
  // shelf). A log that is never rewritten: a cancelled transfer stays, marked with cancelled_at.
  // Names are copied so the log still reads right after a product or a zone is renamed or deleted.
  `
  CREATE TABLE transfers (
    id           INTEGER PRIMARY KEY,
    product_id   INTEGER REFERENCES products(id) ON DELETE SET NULL,
    code         TEXT NOT NULL,
    designation  TEXT NOT NULL DEFAULT '',
    from_area_id INTEGER REFERENCES areas(id) ON DELETE SET NULL,
    from_zone    TEXT,                       -- NULL: stock without a zone
    to_area_id   INTEGER REFERENCES areas(id) ON DELETE SET NULL,
    to_zone      TEXT NOT NULL,
    qty          REAL NOT NULL,
    from_before  REAL,                       -- stock of the source before the transfer
    to_before    REAL,                       -- stock of the destination before the transfer (NULL: none)
    note         TEXT NOT NULL DEFAULT '',
    inventory_id INTEGER REFERENCES inventories(id) ON DELETE SET NULL, -- latest inventory when it was made
    created_at   TEXT NOT NULL,
    cancelled_at TEXT
  );
  CREATE INDEX idx_transfers_product ON transfers(product_id, id);
  CREATE INDEX idx_transfers_inventory ON transfers(inventory_id);
  `,
  // 8: the supplier's reference of a product (Articles › Code fournisseur, from the import too)
  `
  ALTER TABLE products ADD COLUMN supplier_code TEXT NOT NULL DEFAULT '';
  `,
  // 9: the supplier code copied into the lines of a validated inventory, like the other product data.
  // Older inventories take the product's current one (nothing else is known).
  `
  ALTER TABLE inventory_lines ADD COLUMN supplier_code TEXT NOT NULL DEFAULT '';
  UPDATE inventory_lines SET supplier_code = COALESCE((SELECT p.supplier_code FROM products p WHERE p.id = inventory_lines.product_id), '');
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

// Version of the data for the admin's lists: total_changes() counts every row written through this connection,
// data_version changes when another process commits (a script, the sqlite3 shell), and BOOT starts a new series
// at each start, when both reset. Any write anywhere changes it, so a list is either answered "unchanged" (304)
// or sent whole: never half old.
const BOOT = Date.now().toString(36);
const totalChanges = db.prepare('SELECT total_changes()').pluck();
export const dataTag = () => `"d${BOOT}-${db.pragma('data_version', { simple: true })}-${totalChanges.get()}"`;

/**
 * Answer a GET with the data version as ETag: 304 without a body when the browser already has this version,
 * otherwise build() (synchronous, so no write can slip between reading the version and the data).
 */
export function tagged(req, reply, build) {
  const tag = dataTag();
  reply.header('ETag', tag).header('Cache-Control', 'private, no-cache');
  // a proxy that compresses may weaken the ETag (W/"…"); the version is the same
  if (String(req.headers['if-none-match'] || '').replace(/^W\//, '') === tag) return reply.code(304).send();
  return build();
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

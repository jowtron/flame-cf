-- D1 schema for flame-cf v1.
-- Apps + config only. Bookmarks/categories/themes/queries/weather are out of scope.
--
-- Column names match Flame's existing Sequelize model where possible so a
-- one-time migration from the SQLite file in /share/Public/flame is straightforward.

CREATE TABLE IF NOT EXISTS apps (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  url          TEXT    NOT NULL,
  icon         TEXT    NOT NULL DEFAULT 'cancel',
  description  TEXT    NOT NULL DEFAULT '',
  is_pinned    INTEGER NOT NULL DEFAULT 0,
  order_id     INTEGER,
  is_public    INTEGER NOT NULL DEFAULT 1,
  invert_icon  INTEGER NOT NULL DEFAULT 0,
  favicon_url  TEXT,
  icon_r2_key  TEXT,            -- R2 object key when icon is a stored blob
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS apps_order_idx ON apps(order_id);
CREATE INDEX IF NOT EXISTS apps_pinned_idx ON apps(is_pinned);

-- Single-row-per-key config table. Mirrors Flame's Config model semantics
-- without the typed-column-per-setting approach (we just JSON the value).
CREATE TABLE IF NOT EXISTS config (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Seed the config keys the client reads on boot. defaultTheme is the
-- critical one — App.tsx calls parsePABToTheme(config.defaultTheme)
-- unconditionally on first load, which crashes the whole React tree
-- if the value is missing. greetingsSchema/daySchema/monthSchema are
-- also load-bearing: getConfig() writes them straight into localStorage
-- as `${config[key]}`, so a missing key becomes the literal string
-- "undefined" and the header date renders as "UNDEFINED, 15 UNDEFINED 2026".
INSERT OR IGNORE INTO config (key, value) VALUES
  ('customTitle',          '"Flame"'),
  ('hideHeader',           'false'),
  ('hideApps',             'false'),
  ('pinAppsByDefault',     'true'),
  ('useAmericanDate',      'false'),
  ('hideSearch',           'false'),
  ('hideDate',             'false'),
  ('showTime',             'false'),
  ('greetingsSchema',      '"Good evening!;Good afternoon!;Good morning!;Good night!"'),
  ('daySchema',            '"Sunday;Monday;Tuesday;Wednesday;Thursday;Friday;Saturday"'),
  ('monthSchema',          '"January;February;March;April;May;June;July;August;September;October;November;December"'),
  ('defaultSearchProvider', '"g"'),
  ('secondarySearchProvider', '"d"'),
  ('searchSameTab',        'false'),
  ('appsSameTab',          'false'),
  ('defaultTheme',         '"#effbff;#6ee2ff;#242b33"');

-- Schéma de la base COMMEdesARCHIVES (Cloudflare D1 / SQLite)
-- Appliquer avec : npx wrangler d1 execute commedesarchives --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS articles (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code       TEXT,
  name       TEXT,
  gamme      TEXT,
  saison     TEXT,
  type       TEXT,
  num        TEXT,
  collab     TEXT,
  material   TEXT,
  color      TEXT,
  ad         TEXT,
  ocr        TEXT,
  tag_original TEXT,                       -- photo de l'étiquette (clés R2)
  tag_web      TEXT,
  tag_thumb    TEXT,
  tag_name     TEXT,
  verif      TEXT,
  front      INTEGER NOT NULL DEFAULT 0,   -- 1 = affiché sur la page d'accueil
  legacy_id  TEXT,                         -- identifiant de la ligne AppSheet d'origine (migration)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_legacy ON articles(legacy_id) WHERE legacy_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_articles_code ON articles(code);

-- Jusqu'à 6 photos par article. Chaque photo existe en 3 versions dans R2 :
--   original : le fichier tel qu'envoyé, pleine qualité (jamais exposé par l'API publique)
--   web      : grande version pour l'affichage (2000 px de côté max)
--   thumb    : miniature pour les grilles et l'accueil (700 px max)
CREATE TABLE IF NOT EXISTS photos (
  article_id    INTEGER NOT NULL,
  position      INTEGER NOT NULL CHECK (position BETWEEN 1 AND 6),
  key_original  TEXT NOT NULL,
  key_web       TEXT NOT NULL,
  key_thumb     TEXT NOT NULL,
  original_name TEXT,
  original_size INTEGER,
  PRIMARY KEY (article_id, position)
);

-- Tables de correspondance du code étiquette (reprises d'AppSheet) :
--   gamme  : 1re lettre du code  → gamme            (cores_gamme)
--   saison : 2e lettre + année AD → saison           (corres_saison)
--   type   : lettre après le tiret → type            (corres_type)
CREATE TABLE IF NOT EXISTS refs (
  kind  TEXT NOT NULL,
  code  TEXT NOT NULL,
  ad    TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (kind, code, ad)
);

-- Compteur de lectures OCR par mois (garde-fou : Google gratuit jusqu'à 1 000 / mois)
CREATE TABLE IF NOT EXISTS ocr_usage (
  month  TEXT NOT NULL,   -- AAAA-MM (UTC, comme la facturation Google)
  engine TEXT NOT NULL,
  count  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (month, engine)
);

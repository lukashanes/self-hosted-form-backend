-- Záloha podání pro výpadek R2 (B4). Obnova do R2 kurzorem podle rowid, odložené po 5 pokusech.
-- Retence: obnovené 30 dní, značky upozornění 90 dní (maže cron obnovy). Odložené zůstávají do ručního vyřešení.
CREATE TABLE IF NOT EXISTS zaloha (
  web TEXT NOT NULL,
  id TEXT NOT NULL,
  den TEXT NOT NULL,
  klic TEXT NOT NULL,
  telo TEXT NOT NULL,
  otisk TEXT NOT NULL,
  kategorie TEXT NOT NULL DEFAULT 'neovereno',
  stav TEXT NOT NULL DEFAULT 'ceka',
  pokusy INTEGER NOT NULL DEFAULT 0,
  chyba TEXT,
  vytvoreno TEXT NOT NULL,
  obnoveno TEXT,
  PRIMARY KEY (web, id)
);
CREATE INDEX IF NOT EXISTS zaloha_stav ON zaloha (stav);
CREATE INDEX IF NOT EXISTS zaloha_den ON zaloha (web, den, kategorie);
CREATE TABLE IF NOT EXISTS upozorneni (znacka TEXT PRIMARY KEY, cas TEXT NOT NULL);

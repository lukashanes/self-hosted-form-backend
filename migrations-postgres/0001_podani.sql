-- Jedna databáze pro jeden web. Všechny časy kromě kalendářního dne v ms od epochy.
CREATE TABLE totoznost (
  jedina INTEGER PRIMARY KEY CHECK (jedina = 1),
  web TEXT NOT NULL,
  uuid TEXT NOT NULL
);

CREATE TABLE podani (
  id TEXT PRIMARY KEY NOT NULL,
  formular TEXT NOT NULL,
  prijato BIGINT NOT NULL,
  stav TEXT NOT NULL CHECK (stav IN ('overeno','neovereno','podezrele')),
  pole JSON NOT NULL,
  stranka TEXT NOT NULL,
  otisk TEXT NOT NULL,
  zdroj TEXT NOT NULL CHECK (zdroj IN ('zive','nouzova','import')),
  smazat_po BIGINT NOT NULL,
  turnstile TEXT NOT NULL,
  past INTEGER NOT NULL DEFAULT 0,
  odmitnute JSON NOT NULL DEFAULT '[]',
  zapis TEXT NOT NULL,
  povyseno INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX retence ON podani(smazat_po);
CREATE INDEX podle_casu ON podani(prijato, id);

CREATE TABLE prilohy (
  podani_id TEXT NOT NULL REFERENCES podani(id) ON DELETE CASCADE,
  poradi INTEGER NOT NULL,
  pole TEXT NOT NULL,
  nazev TEXT NOT NULL,
  typ TEXT NOT NULL,
  bajtu INTEGER NOT NULL,
  otisk TEXT NOT NULL,
  klic TEXT NOT NULL UNIQUE,
  PRIMARY KEY (podani_id, poradi)
);

CREATE TABLE ukoly (
  podani_id TEXT NOT NULL REFERENCES podani(id) ON DELETE CASCADE,
  druh TEXT NOT NULL CHECK (druh IN ('tym','potvrzeni','tabulka')),
  stav TEXT NOT NULL DEFAULT 'ceka' CHECK (stav IN ('ceka','hotovo','odlozeno')),
  pokusy INTEGER NOT NULL DEFAULT 0,
  vytvoreno BIGINT NOT NULL,
  dalsi_pokus BIGINT NOT NULL,
  chyba TEXT,
  zabrano TEXT,
  zapis TEXT NOT NULL,
  PRIMARY KEY (podani_id, druh)
);
CREATE INDEX fronta ON ukoly(stav, dalsi_pokus, vytvoreno);
CREATE UNIQUE INDEX prevzeti ON ukoly(zabrano) WHERE zabrano IS NOT NULL;

CREATE TABLE denni_limity (
  den TEXT NOT NULL,
  druh TEXT NOT NULL,
  pocet INTEGER NOT NULL CHECK (pocet >= 0),
  PRIMARY KEY (den, druh)
);

CREATE TABLE udalosti (
  podani_id TEXT NOT NULL REFERENCES podani(id) ON DELETE CASCADE,
  cas BIGINT NOT NULL,
  co TEXT NOT NULL
);
CREATE INDEX historie ON udalosti(podani_id, cas);
CREATE INDEX chyby ON udalosti(co, cas);

CREATE TABLE podpisy (
  nonce TEXT PRIMARY KEY NOT NULL,
  vyprsi BIGINT NOT NULL
);
CREATE INDEX platnost ON podpisy(vyprsi);

CREATE TABLE upozorneni (
  den TEXT NOT NULL,
  druh TEXT NOT NULL,
  zabrano TEXT,
  dalsi_pokus BIGINT,
  PRIMARY KEY (den, druh)
);
CREATE UNIQUE INDEX spolecny_limit ON upozorneni(den) WHERE druh IN ('kvota','limit');

-- Po retenci zůstane klíč až do úspěšného smazání souboru.
CREATE TABLE ke_smazani (klic TEXT PRIMARY KEY);

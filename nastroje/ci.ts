import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// V postupech zapisujeme každou akci na samostatný řádek, bez značek a aliasů.
export function overAkce(github: string) {
  const dir = join(github, 'workflows');
  const soubory = readdirSync(dir).filter(s => /\.ya?ml$/i.test(s));
  if (!soubory.includes('ci.yml') || !soubory.includes('codeql.yml')) throw Error('otisky-ci');
  for (const soubor of soubory) {
    const text = readFileSync(join(dir, soubor), 'utf8');
    const akce = text.split(/\r?\n/).filter(s => /\buses["']?\s*:/i.test(s));
    if (!akce.length || /REPLACE_WITH_|pull_request_target/.test(text) ||
      akce.some(s => !/^\s*(?:-\s*)?uses:\s+[\w.-]+\/[\w./-]+@(?!([a-f0-9])\1{39})[a-f0-9]{40}\s*(?:#.*)?$/i.test(s)))
      throw Error('otisky-ci');
  }
  if (readFileSync(join(github, 'CODEOWNERS'), 'utf8').includes('@REPLACE-')) throw Error('spravci-ci');
}

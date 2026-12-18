import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { overAkce } from '../nastroje/ci';
import { tajemstvi } from '../nastroje/tajemstvi';

it('hledá přístupové údaje i mimo nastavení webů', () => {
  for (const s of ['github_pat_' + 'T'.repeat(40), 'AKIA' + 'T'.repeat(16), 'Bearer ' + 'T'.repeat(24),
    '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----', 'SMTP_PASSWORD=' + 'x'.repeat(15),
    '"api_token": "' + 'x'.repeat(40) + '"', 'postgres://test:' + 'x'.repeat(12) + '@example.com',
    'S3_ACCESS=' + 'x'.repeat(20), 'const apiKey = "' + 'x'.repeat(24) + '"', 'token=' + 'x'.repeat(30) + '&v=1'])
    expect(tajemstvi(s)).toBe(true);
  expect(tajemstvi('SMTP_PASSWORD: ${SMTP_PASSWORD:?Chybí heslo}')).toBe(false);
  expect(tajemstvi('sha512-TESTAIza' + 'T'.repeat(38))).toBe(false);
  expect(tajemstvi('/^-----BEGIN ENCRYPTED ' + 'PRIVATE KEY-----/')).toBe(false);
});

it('vydání vyžaduje celé otisky ve všech postupech', () => {
  const dir = mkdtempSync('TEST-');
  try {
    mkdirSync(join(dir, 'workflows'));
    const zapis = (nazev: string, ref: string) => writeFileSync(join(dir, 'workflows', nazev), '- uses: actions/checkout@' + ref);
    const sha = '0123456789abcdef'.repeat(2) + '01234567';
    zapis('ci.yml', sha);
    zapis('codeql.yml', sha);
    writeFileSync(join(dir, 'CODEOWNERS'), '* @TEST');
    overAkce(dir);
    writeFileSync(join(dir, 'CODEOWNERS'), '* @REPLACE-MAINTAINER');
    expect(() => overAkce(dir)).toThrow('spravci-ci');
    writeFileSync(join(dir, 'CODEOWNERS'), '* @TEST');
    for (const ref of ['v4', 'REPLACE_WITH_VERIFIED_COMMIT_SHA', '0'.repeat(40), sha.slice(1)]) {
      zapis('navic.yaml', ref);
      expect(() => overAkce(dir)).toThrow('otisky-ci');
    }
  } finally { rmSync(dir, { recursive: true }); }
});

it('příkaz vydani se zástupnými hodnotami nevyrobí balík', async () => {
  const dir = mkdtempSync('TEST-');
  try {
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    writeFileSync(join(dir, '.github/workflows/ci.yml'), '- uses: actions/checkout@REPLACE_WITH_VERIFIED_COMMIT_SHA');
    writeFileSync(join(dir, '.github/workflows/codeql.yml'), '- uses: github/codeql-action/init@v4');
    writeFileSync(join(dir, '.github/CODEOWNERS'), '* @TEST');
    await build({ entryPoints: ['nastroje/aktualizace-cli.ts'], bundle: true, platform: 'node', format: 'esm',
      packages: 'external', outfile: join(dir, 'cli.mjs') });
    const r = spawnSync(process.execPath, ['cli.mjs', 'vydani', '--vydani', '1.2.3', '--zmeny', 'TEST'],
      { cwd: dir, encoding: 'utf8', windowsHide: true });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain('otisky-ci');
    expect(existsSync(join(dir, 'dist/1.2.3.json'))).toBe(false);
  } finally { rmSync(dir, { recursive: true }); }
});

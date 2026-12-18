import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('úložiště nezávisí ani nepřímo na běhu a poště', () => {
  const soubory = ts.sys.readDirectory(resolve('src/uloziste'), ['.ts']);
  expect(soubory.length).toBeGreaterThan(0);
  const program = ts.createProgram(soubory, { moduleResolution: ts.ModuleResolutionKind.Bundler, types: [], noLib: true });
  const importy = program.getSourceFiles().map(f => relative('src', f.fileName).split(sep)[0]);
  expect([...new Set(importy.filter(x => x === 'beh' || x === 'posta'))]).toEqual([]);
});

it('jádro vystačí s webovými API bez Cloudflare, úložiště, pošty a registru webů', () => {
  const jadro = resolve('src/jadro');
  const soubory = ts.sys.readDirectory(jadro, ['.ts']);
  expect(soubory.length).toBeGreaterThan(0);

  // Bez globálních typů Workeru. Překladač sleduje i importy typů a přeposlané exporty.
  const program = ts.createProgram(soubory, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.webworker.d.ts', 'lib.webworker.iterable.d.ts'],
    types: [], strict: true, noEmit: true, skipLibCheck: true,
  });
  const cizi = program.getSourceFiles()
    .filter((f) => !program.isSourceFileDefaultLibrary(f))
    .map((f) => relative(jadro, f.fileName))
    .filter((cesta) => cesta.startsWith('..' + sep));
  expect(cizi).toEqual([]);
  expect(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
});

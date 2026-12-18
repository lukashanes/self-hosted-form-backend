import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pauza } from 'node:timers/promises';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { aktivni, znackaProcesu } from './nasad-server';

// Starý proces musí dokončit i práci po odpovědi. Odkaz pak přečteme znovu.
export async function spoustej(koren: string, konec: AbortSignal) {
  const znacka = znackaProcesu(koren);
  // Porucha signalizace zablokuje aktualizaci, příjem musí běžet dál.
  const chybaZnacky = () => console.error('chyba-znacky-procesu');
  await mkdir(dirname(znacka), { recursive: true }).catch(chybaZnacky);
  await rm(znacka, { force: true }).catch(chybaZnacky);
  while (!konec.aborted) {
    const cesta = await aktivni(koren, true);
    if (konec.aborted) break;
    const brana = spawn(process.execPath, ['server.mjs'], { cwd: cesta, stdio: 'inherit', windowsHide: true });
    const skoncil = once(brana, 'close');
    try {
      await once(brana, 'spawn');
      try {
        await writeFile(znacka + '.nova', cesta);
        await rename(znacka + '.nova', znacka);
      } catch { chybaZnacky(); }
      while (!konec.aborted && brana.exitCode === null && brana.signalCode === null) {
        await pauza(250);
        if (await aktivni(koren, true) !== cesta) break;
      }
    } finally {
      if (brana.exitCode === null && brana.signalCode === null) {
        await rm(znacka, { force: true }).catch(chybaZnacky);
        brana.kill('SIGTERM');
      }
      await skoncil;
    }
    if (!konec.aborted && await aktivni(koren, true) === cesta) {
      console.error('proces-skoncil');
      await pauza(1000);
    }
  }
}

if (import.meta.main) {
  const konec = new AbortController();
  process.on('SIGTERM', () => konec.abort());
  process.on('SIGINT', () => konec.abort());
  await spoustej('/app/verze', konec.signal).catch(() => {
    console.error('spoustec-selhal');
    process.exitCode = 1;
  });
}

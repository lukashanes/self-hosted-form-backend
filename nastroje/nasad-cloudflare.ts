import { bezi, hodiny, zkontroluj, type Cas, type Cil } from './nasad';
import type { Brana } from './schvaleni';

type Api = (cesta: string, telo?: FormData | object) => Promise<unknown>;
function vzdaleny(ucet: string, token: string): Api {
  return async (cesta, telo) => {
    const formular = telo instanceof FormData;
    const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + ucet + cesta, {
      method: telo ? 'POST' : 'GET', body: formular ? telo : JSON.stringify(telo), redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, ...(!formular && { 'Content-Type': 'application/json' }) },
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw Error('cloudflare-http');
    const odpoved = await r.json() as { success: boolean; result: unknown };
    if (!odpoved.success) throw Error('cloudflare-api');
    return odpoved.result;
  };
}

export function cloudflare(b: Brana, token: string, klic: string, nahrada?: Api, cas: Cas = hodiny): Cil {
  if (b.druh !== 'cloudflare' || !token || !klic) throw Error('cloudflare');
  const api = nahrada ?? vzdaleny(b.ucet, token);
  const databaze = b.d1;
  const worker = '/workers/scripts/' + b.worker, d1 = '/d1/database/' + databaze;
  async function sql(sql: string) {
    const r = await api(d1 + '/query', { sql }) as { success: boolean; results: { web: string }[] }[];
    if (r.length !== 1 || !r[0].success) throw Error('d1');
    return r[0].results;
  }
  async function nasazeni() {
    const r = await api(worker + '/deployments') as { deployments: { versions: { percentage: number; version_id: string }[] }[] };
    const v = r.deployments[0]?.versions ?? [];
    const aktivni = v.find(x => x.percentage === 100)?.version_id;
    const zkouska = v.find(x => x.percentage === 0)?.version_id;
    if (!aktivni || v.some(x => typeof x.version_id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(x.version_id)) ||
      (v.length !== 1 && (v.length !== 2 || !zkouska || zkouska === aktivni))) throw Error('probiha-nasazeni');
    return { aktivni, zkouska };
  }
  async function stav() {
    return (await nasazeni()).aktivni;
  }
  async function nastav(id: string) {
    await api(worker + '/deployments', { strategy: 'percentage', versions: [{ version_id: id, percentage: 100 }] });
  }
  async function nastaveni() {
    const { resources } = await api(worker + '/versions/' + await stav()) as { resources: {
      bindings: { name: string; id?: string }[]; script_runtime: { compatibility_date: string; compatibility_flags?: string[] };
    } };
    const db = 'DB_' + b.web.toUpperCase().replaceAll('-', '_');
    if (!resources.bindings.some(v => v.name === db && v.id === databaze) ||
      !['WEB_JSON', 'KONTROLA'].every(k => resources.bindings.some(v => v.name === k))) throw Error('vazby');
    return resources;
  }
  return {
    stav,
    async bod() {
      await nastaveni();
      return (await api(d1 + '/time_travel/bookmark') as { bookmark: string }).bookmark;
    },
    async migruj(balik) {
      if ((await sql('SELECT web FROM totoznost WHERE jedina=1'))[0]?.web !== b.web) throw Error('jina-d1');
      for (const [cesta, text] of Object.entries(balik.soubory))
        if (cesta.startsWith('migrations-web/') && !cesta.includes('/0001_')) await sql(text);
    },
    async nahraj(balik) {
      const { bindings, script_runtime } = await nastaveni();
      const f = new FormData();
      f.set('metadata', JSON.stringify({ main_module: 'worker.mjs', compatibility_date: script_runtime.compatibility_date,
        compatibility_flags: script_runtime.compatibility_flags, bindings: bindings.map(({ name }) => ({ name, type: 'inherit' })) }));
      f.set('worker.mjs', new Blob([balik.soubory['worker.mjs']], { type: 'application/javascript+module' }), 'worker.mjs');
      return (await api(worker + '/versions', f) as { id: string }).id;
    },
    async vyzkousej(id, verze) {
      const { aktivni, zkouska } = await nasazeni();
      if (aktivni === id || (zkouska && zkouska !== id)) throw Error('cizi-zmena');
      try {
        if (!zkouska) await api(worker + '/deployments', { strategy: 'percentage', versions: [
          { version_id: aktivni, percentage: 100 }, { version_id: id, percentage: 0 },
        ] });
        const kontrola = () => zkontroluj(b.url, b.web, klic, b.worker + '="' + id + '"');
        if (typeof await bezi({ kontrola }, verze, cas, undefined, 'cloudflare') !== 'string') return;
      } catch {
        // I při ztrátě odpovědi mohl Cloudflare zkoušku nasadit.
      }
      const nyni = await nasazeni();
      if (nyni.aktivni !== aktivni || (nyni.zkouska && nyni.zkouska !== id)) throw Error('cizi-zmena');
      await nastav(aktivni);
      throw Error('zkouska-workeru');
    },
    async prepni(id, zmena) {
      const { aktivni, zkouska } = await nasazeni();
      if ((zmena && aktivni !== zmena.puvodni && aktivni !== zmena.nova) || (zkouska && zkouska !== zmena?.nova))
        throw Error('cizi-zmena');
      await nastav(id);
    },
    kontrola: () => zkontroluj(b.url, b.web, klic),
  };
}

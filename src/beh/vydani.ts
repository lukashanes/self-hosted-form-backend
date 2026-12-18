// Jeden Worker pro jeden web. Soukromé nastavení je součástí vazeb dané verze.
import { nactiWeb } from '../jadro/nastaveni';
import { prechod, type Env } from './env';
import { kontrolaD1 } from './kontrola';
import { worker } from './worker';

function web(env: Env) {
  if (typeof env.WEB_JSON !== 'string') throw Error('WEB_JSON');
  return nactiWeb(env.WEB_JSON);
}

export default {
  fetch(req, env, ctx) {
    const site = web(env);
    if (new URL(req.url).pathname === '/kontrola/' + site.id) {
      const { db, rozhodujeD1 } = prechod(env, site);
      if (db && rozhodujeD1) return kontrolaD1(req, site.id, env.KONTROLA, db, env.BUCKET);
      return new Response(null, { status: 404 });
    }
    return worker([site]).fetch(req, env, ctx);
  },
  scheduled(c, env, ctx) { return worker([web(env)]).scheduled(c, env, ctx); },
} satisfies ExportedHandler<Env>;

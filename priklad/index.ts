import { overWeby } from '../src/jadro/nastaveni';
import priklad from './priklad.json' with { type: 'json' };
import skola from './skola.json' with { type: 'json' };
import kurzy from './kurzy.json' with { type: 'json' };
import odber from './odber.json' with { type: 'json' };
import spolek from './spolek.json' with { type: 'json' };
import radnice from './radnice.json' with { type: 'json' };
import obchod from './obchod.json' with { type: 'json' };
import akce from './akce.json' with { type: 'json' };
import vyroba from './vyroba.json' with { type: 'json' };

export const sites = overWeby([priklad, skola, kurzy, odber, spolek, radnice, obchod, akce, vyroba]);

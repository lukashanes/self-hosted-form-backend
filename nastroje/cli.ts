import { prikaz } from './prikazy';
import { mistni } from './mistni';

process.exitCode = await prikaz(process.argv.slice(2), mistni);

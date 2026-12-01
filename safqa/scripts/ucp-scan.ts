import { STORES } from '../src/stores.ts';
import { loadRobots } from '../src/robots.ts';
import { discoverUcp } from '../src/ucp.ts';
const st: any = { urls: {}, etags: {}, refusedUntil: {}, refusals: {}, sitemapCache: {}, ucp: {} };
const only = new Set(['btech','2b','raya','sigma','elbadr','jumia','dream2000','kimo','compumarts','tradeline','spinneys','seif','chefaa','decathlon','ikea','homzmart','imedia','kenzz','activ','sourcebeauty','azzam','wayup','mlameh','bloom','eloutlet','almicrophone','egytools','gourmet','egyptlaptop','raneen']);
const out: any[] = [];
for (const s of STORES.filter((x) => only.has(x.id))) {
  const robots = await loadRobots(s.base);
  const i = robots.refused ? undefined : await discoverUcp(s.base, robots, st, s.id);
  out.push({ id: s.id, ucp: i ? (i.advertised ? `YES catalog=${i.catalog} mcp=${i.mcp ?? '-'}` : 'no') : 'n/a' });
}
console.log(JSON.stringify(out));

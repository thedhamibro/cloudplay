import { BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { cacheDir } from './settings';
import { logger } from './logger';

// Catalog export: `--export-catalog [file]` loads the portal in a hidden window using the saved
// login, pages through the site's game API from inside the page (the access token never leaves it)
// and writes a slim JSON file for the launcher, plus the home page rows (featured.json).
// Exit code 0 ok, 2 not logged in, 1 other failure.
export function catalogPath(argv: string[]): string {
  const next = argv[argv.indexOf('--export-catalog') + 1];
  if (next && !next.startsWith('--')) return path.resolve(next);
  return path.join(cacheDir(), 'catalog.json');
}

const CATALOG_PAGE_SCRIPT = `(async () => {
  let tok = localStorage.getItem('jioGamesToken');
  if (!tok) return { error: 'no-token' };
  try { const p = JSON.parse(tok); if (typeof p === 'string') tok = p; } catch (e) {}
  const j = (s) => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };
  const out = [];
  let offset = 0, count = Infinity;
  while (offset < count) {
    const u = 'https://gajmeisoloab24.jio.com/api/v2/games/gameMaster/?fdata=' + encodeURIComponent(JSON.stringify({ gmplat: ['CLOUD'] })) + '&offset=' + offset + '&limit=500';
    const r = await fetch(u, { headers: { 'Access-Token': tok } });
    if (r.status === 401 || r.status === 403) return { error: 'auth', status: r.status };
    if (!r.ok) return { error: 'http', status: r.status };
    const d = await r.json();
    count = d.count;
    if (!d.results.length) break;
    for (const g of d.results) {
      const sq = (j(g.av_isz) || []).find((x) => x && x.nm === 'square');
      const sr = j(g.steam_rating) || {};
      out.push({
        id: Number(g.id), name: g.nm, desc: g.sdesc || '', banner: g.bnr || g.icon || '',
        square: sq ? sq.img : (g.icon || ''), tags: j(g.srk_tags) || [], category: g.c_nm || '',
        partner: g.part_nm || '', controls: (j(g.sup_cntrl_data) || []).map((c) => c.name),
        age: g.arat || '', steam: sr.review_score_desc || '', steamReviews: sr.total_reviews || 0,
        comingSoon: String(g.coming_soon) === '1', active: String(g.active) === 'true',
        favorite: String(g.is_favorite) === 'true', released: g.rel_date || '',
      });
    }
    offset += d.results.length;
  }
  // Most games belong to one of the three streaming vendors. Anything else is either a one-off
  // vendor or a dead listing (Cyberpunk 2077 and Warframe are: the site cannot find them and the
  // details request fails). Ask the details API about those few, so they can be hidden.
  const KNOWN = ['Blacknut', 'Gamestream SAS', 'Ubitus KK'];
  for (const g of out) {
    if (KNOWN.includes(g.partner)) continue;
    try {
      const r = await fetch('https://gajmeisoloab24.jio.com/api/v2/games/gameMaster/' + g.id + '/details/', { headers: { 'Access-Token': tok } });
      if (r.status === 401 || r.status === 403 || r.status >= 500) continue;
      if (!r.ok) { g.unavailable = true; continue; }
      const d = await r.json();
      if (!d.game || !d.game.lpurl) g.unavailable = true;
    } catch (e) { /* network trouble: leave it visible */ }
  }
  return { games: out, total: count };
})()`;

// The site's home page rows ("Top Games this Week", "Editor's Pick", ...). Best effort: a failure
// here never fails the catalog export. Rows hold game objects; a category item's game id is item.game.id (item.id is a listing id); a slider banner holds
// item.games[], each a listing with .game.id. The launcher drops any id that is not in the catalog.
const FEATURED_PAGE_SCRIPT = `(async () => {
  let tok = localStorage.getItem('jioGamesToken');
  try { const p = JSON.parse(tok); if (typeof p === 'string') tok = p; } catch (e) {}
  const rows = [];
  let sample = null;
  for (let page = 1, pages = 1; page <= pages && page <= 6; page++) {
    const r = await fetch('https://gajmeisoloab24.jio.com/api/v2/games/home_template/?tid=70&page_no=' + page, { headers: { 'Access-Token': tok } });
    if (!r.ok) break;
    const d = await r.json();
    pages = Number(d.total_num_pages) || 1;
    for (const e of d.result || []) {
      if (e.element_type !== 'category' && e.element_type !== 'slider') continue;
      if (!e.element_name || e.element_name === 'null' || e.element_name === 'Popular Categories') continue;
      const list = Array.isArray(e.details) ? e.details : [];
      if (list.length && !sample) sample = Object.keys(list[0]);
      const gameIds = (x) => x.game ? [x.game.id] : Array.isArray(x.games) ? x.games.map((g) => g && g.game && g.game.id) : [];
      const ids = [...new Set(list.flatMap(gameIds).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
      if (ids.length) rows.push({ id: String(e.element_id), name: String(e.element_name).trim(), ids });
    }
  }
  return { rows, sample };
})()`;

export async function runCatalogExport(argv: string[]): Promise<number> {
  const file = catalogPath(argv);
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true } });
  try {
    await win.loadURL('https://cloudplay.jiogames.com/');
    // Wait for the web app to store its token (it does so after it has loaded the session).
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) {
      ready = (await win.webContents.executeJavaScript(`!!localStorage.getItem('jioGamesToken')`)) as boolean;
      if (!ready) await new Promise((r) => setTimeout(r, 750));
    }
    if (!ready) {
      logger.error('Catalog export: not logged in (no token). Log in once via the normal launcher.');
      return 2;
    }
    const res = (await win.webContents.executeJavaScript(CATALOG_PAGE_SCRIPT)) as
      | { games: Array<{ id: number }>; total: number }
      | { error: string; status?: number };
    if ('error' in res) {
      logger.error(`Catalog export failed: ${res.error}${res.status ? ' ' + res.status : ''}`);
      return res.error === 'auth' || res.error === 'no-token' ? 2 : 1;
    }
    const seen = new Set<number>();
    const games = res.games.filter((g) => (seen.has(g.id) ? false : (seen.add(g.id), true)));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: new Date().toISOString(), total: res.total, games }));
    fs.renameSync(tmp, file);
    logger.info(`Catalog export: wrote ${games.length} games (site reports ${res.total}) to ${file}`);
    try {
      const f = (await win.webContents.executeJavaScript(FEATURED_PAGE_SCRIPT)) as { rows: unknown[]; sample: string[] | null };
      const ffile = path.join(path.dirname(file), 'featured.json');
      fs.writeFileSync(ffile + '.tmp', JSON.stringify({ fetchedAt: new Date().toISOString(), rows: f.rows }));
      fs.renameSync(ffile + '.tmp', ffile);
      logger.info(`Catalog export: wrote ${f.rows.length} featured rows to ${ffile} (item keys: ${(f.sample || []).join(',')})`);
    } catch (err) {
      logger.warn(`Catalog export: featured rows skipped: ${err}`);
    }
    return 0;
  } catch (err) {
    logger.error(`Catalog export error: ${err}`);
    return 1;
  } finally {
    win.destroy();
  }
}

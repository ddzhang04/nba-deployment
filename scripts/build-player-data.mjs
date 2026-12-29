#!/usr/bin/env node
/**
 * Builds api/_data/players.json.gz from Basketball-Reference.
 *
 *   node scripts/build-player-data.mjs refresh 2027   # update one season (about a minute)
 *   node scripts/build-player-data.mjs build 2027     # rebuild 1946-47 to 2026-27 from scratch
 *
 * The season is the year it ENDS. Both are safe to rerun: with the same source pages
 * the output is byte-for-byte the same.
 *
 * refresh  reads that season's totals page and the award pages, and keeps every other
 *          season's stints, positions and All-Star picks from the current file.
 * build    reads the totals page of every NBA, BAA and ABA season, and takes nothing
 *          from the current file. Finished seasons are fetched once and then reused.
 *
 * Options:
 *   --cache <dir>   where pages are kept (default: nba-mantle-bbr in the system temp folder)
 *   --offline       use only pages already in the cache
 *   --out <file>    write somewhere else (refresh still reads the current file)
 *   --ids <file>    name list to use and update (default scripts/player-ids.json)
 *   --dry-run       do everything except write
 *
 * People are identified by Basketball-Reference id. scripts/player-ids.json maps each id
 * to the name shown in the game, in the order of the data file. Names there are never
 * changed by this script, so answers and photos keep matching; new players are added at
 * the end under their Basketball-Reference name, or "Name (YYYY)" (first season) when
 * somebody already has that name.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

const BBR = 'https://www.basketball-reference.com';
const REQUEST_GAP_MS = 5000; // Basketball-Reference allows fewer than 20 requests a minute
const LONGEST_WAIT_S = 120; // longest Retry-After to sit out before giving up
const RECHECK_MS = 12 * 60 * 60 * 1000; // pages that still change are fetched again after this
const FIRST_SEASON = 1947;
const DATA_FILE = fileURLToPath(new URL('../api/_data/players.json.gz', import.meta.url));

// Label in awards_won, by award page and league.
const AWARDS = {
  mvp: { NBA: 'nba mvp', ABA: 'aba mvp' },
  roy: { NBA: 'nba roy', ABA: 'aba roy', BAA: 'nba roy' },
  dpoy: { NBA: 'dpoy' },
  smoy: { NBA: 'smoy' },
  mip: { NBA: 'mip' },
  clutch_poy: { NBA: 'clutch_poy' },
};
// Type in all_team_selections.
const TEAMS = {
  all_league: (league) => `All-${league}`,
  all_defense: () => 'All-Defense',
  all_rookie: () => 'All-Rookie',
};

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    cache: { type: 'string', default: join(tmpdir(), 'nba-mantle-bbr') },
    offline: { type: 'boolean', default: false },
    out: { type: 'string', default: DATA_FILE },
    ids: { type: 'string', default: fileURLToPath(new URL('./player-ids.json', import.meta.url)) },
    'dry-run': { type: 'boolean', default: false },
  },
});
const [mode, seasonArg] = positionals;
const lastSeason = Number(seasonArg);
if (!['build', 'refresh'].includes(mode) || !Number.isInteger(lastSeason) || lastSeason < FIRST_SEASON || lastSeason > 2100) {
  console.error('Usage: node scripts/build-player-data.mjs <build|refresh> <season end year, e.g. 2027> [options]');
  process.exit(2);
}

// All-Star picks in a season without a game, so not on that season's totals page.
const ALL_STAR_WITHOUT_GAMES = { johnsma02: [1992] }; // Magic Johnson

// ---- Pages ----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastRequest = 0;

async function download(path) {
  for (let attempt = 1; ; attempt++) {
    await sleep(Math.max(0, lastRequest + REQUEST_GAP_MS - Date.now()));
    lastRequest = Date.now();
    const url = `${BBR}/${path}${path.endsWith('/') ? '' : '.html'}`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (res.ok) return res.text();
    const wait = Number(res.headers.get('retry-after'));
    if (res.status === 429 && attempt === 1 && wait > 0 && wait <= LONGEST_WAIT_S) {
      console.warn(`Rate limited, waiting ${wait} s`);
      await sleep(wait * 1000);
      continue;
    }
    throw new Error(`${url} answered ${res.status}` +
      (res.status === 429 ? ` (Retry-After: ${wait || 'not given'} s). Try again later; fetched pages are kept.` : ''));
  }
}

async function page(path, stillChanges) {
  const file = join(opts.cache, `${path.replace(/\/$/, '').replaceAll('/', '_')}.html`);
  const usable = existsSync(file) &&
    (opts.offline || !stillChanges || Date.now() - statSync(file).mtimeMs < RECHECK_MS);
  if (usable) return readFileSync(file, 'utf8');
  if (opts.offline) throw new Error(`${file} is not in the cache`);
  const html = await download(path);
  mkdirSync(opts.cache, { recursive: true });
  writeFileSync(file, html);
  return html;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const text = (html) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
      hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : ENTITIES[name] ?? all)
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC');

// Body rows of the tables whose id starts with `tableId`, as raw HTML.
function* tableRows(html, tableId) {
  const shown = html.replace(/<!--|-->/g, ''); // some tables are inside comments
  let found = false;
  for (const [table] of shown.matchAll(new RegExp(`<table[^>]*id="${tableId}[^>]*>.*?</table>`, 'gs'))) {
    found = true;
    for (const [row] of table.matchAll(/<tr[^>]*>.*?<\/tr>/gs)) yield row;
  }
  if (!found) throw new Error(`No table "${tableId}" in the page`);
}

// One season of one league: [{ id, name, teams, positions, allStar }], teams in the order played.
function parseTotals(html, league, season) {
  if (!html.includes(`/leagues/${league}_${season}_totals.html`)) throw new Error(`Not the ${league} ${season} totals page`);
  const players = new Map();
  for (const row of tableRows(html, 'totals_stats"')) {
    const c = {};
    let id;
    for (const [, attrs, inner] of row.matchAll(/<t[dh]\b([^>]*)>(.*?)<\/t[dh]>/gs)) {
      c[attrs.match(/data-stat="([^"]+)"/)?.[1]] = text(inner);
      id ??= attrs.match(/data-append-csv="([^"]+)"/)?.[1];
    }
    if (!id) continue;
    let p = players.get(id);
    if (!p) {
      p = { id, name: c.name_display.replace(/\*$/, ''), teams: [], positions: [], allStar: false };
      players.set(id, p);
    }
    const team = c.team_name_abbr;
    if (team !== 'TOT' && !/^\dTM$/.test(team) && !p.teams.includes(team)) {
      p.teams.push(team);
      if (c.pos) p.positions.push(c.pos);
    }
    if (c.awards.split(',').includes('AS')) p.allStar = true;
  }
  for (const p of players.values()) {
    if (!p.name || !p.teams.length || p.teams.some((t) => !/^[A-Z]{3}$/.test(t)) ||
      p.positions.some((x) => !/^(PG|SG|SF|PF|C|G|F)$/.test(x))) {
      throw new Error(`Unreadable ${league} ${season} totals row: ${JSON.stringify(p)}`);
    }
  }
  if (!players.size) throw new Error(`No players in the ${league} ${season} totals page`);
  return [...players.values()];
}

// Every pick on an award page: [{ id, league, season }].
function parsePicks(html, tableId) {
  const picks = [];
  for (const row of tableRows(html, tableId)) {
    if (/&nbsp;\s*\*/.test(row)) continue; // Rookies of the Year before the award began (1948 to 1952)
    const when = row.match(/\/leagues\/([A-Z]{3})_(\d{4})\.html/);
    if (!when) continue;
    for (const [, id] of row.matchAll(/\/players\/[a-z]\/([^."'/]+)\.html/g)) {
      picks.push({ id, league: when[1], season: Number(when[2]) });
    }
  }
  if (!picks.length) throw new Error(`No picks in table "${tableId}"`);
  return picks;
}

// ---- Collect ----

const ids = existsSync(opts.ids) ? JSON.parse(readFileSync(opts.ids, 'utf8')) : {};
const before = existsSync(DATA_FILE) ? gunzipSync(readFileSync(DATA_FILE)).toString('utf8') : '{}';
const people = new Map(); // id -> { name, position, stints, allStar, awards, selections }

const leaguesIn = (season) => [season < 1950 ? 'BAA' : 'NBA', ...(season >= 1968 && season <= 1976 ? ['ABA'] : [])];

if (mode === 'refresh') {
  const current = JSON.parse(before);
  const idOf = new Map(Object.entries(ids).map(([id, name]) => [name, id]));
  for (const [name, p] of Object.entries(current)) {
    const id = idOf.get(name);
    if (!id) throw new Error(`"${name}" is in the data file but not in ${opts.ids}`);
    people.set(id, {
      name,
      position: p.position,
      stints: p.seasons.filter((s) => s.season !== lastSeason),
      allStar: new Set(p.all_star_seasons.filter((y) => y !== lastSeason)),
    });
  }
}

for (let season = mode === 'build' ? FIRST_SEASON : lastSeason; season <= lastSeason; season++) {
  for (const league of leaguesIn(season)) {
    for (const row of parseTotals(await page(`leagues/${league}_${season}_totals`, season === lastSeason), league, season)) {
      let p = people.get(row.id);
      if (!p) people.set(row.id, (p = { name: row.name, stints: [], allStar: new Set(), positions: new Map() }));
      p.stints.push(...row.teams.map((team) => ({ team, season })));
      if (row.allStar) p.allStar.add(season);
      for (const x of row.positions) p.positions?.set(x, (p.positions.get(x) ?? 0) + 1);
    }
  }
}

for (const [id, seasons] of Object.entries(ALL_STAR_WITHOUT_GAMES)) {
  for (const season of seasons) if (season <= lastSeason) people.get(id)?.allStar.add(season);
}

for (const p of people.values()) Object.assign(p, { awards: [], selections: [] });
const pickOwner = (pick, source) => {
  const p = people.get(pick.id);
  if (!p) throw new Error(`${source} ${pick.season}: ${pick.id} is not in the totals pages`);
  return p;
};
for (const [award, labels] of Object.entries(AWARDS)) {
  const html = await page(`awards/${award}`, true);
  for (const league of Object.keys(labels)) {
    if (!html.includes(`id="${award}_${league}"`)) continue;
    for (const pick of parsePicks(html, `${award}_${league}"`)) {
      if (pick.season <= lastSeason) pickOwner(pick, award).awards.push(labels[pick.league]);
    }
  }
}
for (const [list, typeFor] of Object.entries(TEAMS)) {
  for (const pick of parsePicks(await page(`awards/${list}`, true), `awards_${list}"`)) {
    if (pick.season > lastSeason) continue;
    pickOwner(pick, list).selections.push({ season: pick.season, type: typeFor(pick.league) });
  }
}

// ---- Names ----

for (const id of Object.keys(ids)) {
  if (people.has(id) && people.get(id).stints.length) continue;
  console.warn(`Warning: ${ids[id]} (${id}) is in ${opts.ids} but has no season in the source`);
}
const taken = new Set(Object.values(ids));
if (taken.size !== Object.keys(ids).length) throw new Error(`${opts.ids} uses a name twice`);
const added = [];
for (const [id, p] of people) {
  if (ids[id]) continue;
  const name = taken.has(p.name) ? `${p.name} (${Math.min(...p.stints.map((s) => s.season))})` : p.name;
  if (taken.has(name)) throw new Error(`${p.name} (${id}) needs a name that is not taken: add it to ${opts.ids}`);
  ids[id] = name;
  taken.add(name);
  added.push(name);
}

// ---- Position ----

// The position listed for most team stints, the earliest on a tie. Some players before 1973 have
// none on the totals pages; the player index has a broad one for them (G, F-C, ...).
for (const [id, p] of people) {
  if (p.position) continue;
  const [usual] = [...p.positions].sort(([, a], [, b]) => b - a);
  if (usual) {
    p.position = usual[0];
    continue;
  }
  for (const row of tableRows(await page(`players/${id[0]}/`, false), 'players"')) {
    if (row.includes(`"${id}"`)) p.position = text(row.match(/data-stat="pos"[^>]*>(.*?)<\/td>/)?.[1] ?? '');
  }
  if (!p.position) throw new Error(`No position found for ${p.name} (${id})`);
}

// ---- Write ----

const rosters = new Map(); // "team season" -> names
for (const [id, p] of people) {
  for (const s of p.stints) {
    const key = `${s.team} ${s.season}`;
    rosters.set(key, [...(rosters.get(key) ?? []), ids[id]]);
  }
}


const db = {};
for (const id of Object.keys(ids)) {
  const p = people.get(id);
  if (!p?.stints.length) continue;
  const name = ids[id];
  const years = new Set(p.stints.map((s) => s.season));
  const start = Math.min(...years);
  const mates = new Set(p.stints.flatMap((s) => rosters.get(`${s.team} ${s.season}`)));
  mates.delete(name);
  db[name] = {
    start_year: start,
    // Not used by the game. Kept as the data has always had it: absent for debuts since
    // 2025-26 (the API then answers start_year - 1), the first season before that.
    ...(start < 2026 ? { draft_year: start } : {}),
    career_length: years.size,
    position: p.position,
    teams: [...new Set([...p.stints].sort((a, b) => a.season - b.season).map((s) => s.team))],
    all_star_seasons: [...p.allStar].sort((a, b) => b - a),
    awards_won: p.awards,
    teammates: [...mates].sort(),
    seasons: [...p.stints].sort((a, b) => b.season - a.season), // newest first, in the order played within a season
    all_team_selections: p.selections.sort((a, b) => b.season - a.season || a.type.localeCompare(b.type)),
  };
}

const after = JSON.stringify(db);
const stints = Object.values(db).reduce((n, p) => n + p.seasons.length, 0);
const thisSeason = Object.values(db).filter((p) => p.seasons[0].season === lastSeason).length;
console.log(`${Object.keys(db).length} players, ${stints} team stints; ${thisSeason} players in ${lastSeason - 1}-${String(lastSeason).slice(2)}`);
if (added.length) console.log(`New players (${added.length}): ${added.slice(0, 200).join(', ')}`);

function save(file, bytes) {
  writeFileSync(`${file}.tmp`, bytes);
  renameSync(`${file}.tmp`, file);
  console.log(`Wrote ${file}`);
}
if (opts['dry-run']) console.log(after === before ? 'Dry run: no changes.' : 'Dry run: changes not written.');
else {
  if (added.length) save(opts.ids, `${JSON.stringify(ids, null, 1)}\n`);
  if (after === before && opts.out === DATA_FILE) console.log('Player data already up to date.');
  else {
    const gz = gzipSync(after, { level: 9 });
    gz[9] = 255; // gzip "OS" byte: same output on every platform
    save(opts.out, gz);
  }
}

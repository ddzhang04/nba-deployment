/**
 * Build public/player-images.json: { "Player Name": { id, imageUrl, source?, pos? } }
 *
 *   node scripts/fetch-nba-player-images.js               quick refresh (what the GitHub Action runs)
 *   node scripts/fetch-nba-player-images.js --full        re-check every player without a photo
 *   node scripts/fetch-nba-player-images.js --wikimedia   also fill gaps from Wikimedia Commons
 *   node scripts/fetch-nba-player-images.js --verify      re-download every photo in the file and report bad ones
 *   options: --cache=DIR (keep downloads between runs), --report=FILE (write details), --dry-run
 *
 * Rules:
 * - A wrong face is worse than no face. Players are matched by name AND career years.
 *   If two people share a name and we can't tell them apart, the player is left out.
 * - Existing entries are never dropped because a source is down. An entry is only replaced
 *   when a better match was positively verified, or removed via player-images-overrides.json.
 * - "Name (YYYY)" in the player data is a different person from plain "Name".
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { gunzipSync } from 'zlib';
import { NBA_ALL_STAR_NAMES, normalizePlayerName } from '../src/data/allStarPlayers.js';
import { DAILY_PLAYERS } from '../src/data/dailyPlayers.js';
import { BALL_KNOWLEDGE_DAILY_PLAYERS } from '../src/data/ballKnowledgeDailyPlayers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const OUT_JSON = join(ROOT, 'public', 'player-images.json');
const PLAYERS_GZ = join(ROOT, 'api', '_data', 'players.json.gz');
const OVERRIDES_JSON = join(HERE, 'player-images-overrides.json');
const CREDITS_JSON = join(HERE, 'player-images-credits.json');
// Basketball-Reference id -> name in the player data (written by build-player-data.mjs).
const BBR_IDS_JSON = join(HERE, 'player-ids.json');

const has = (flag) => process.argv.includes(`--${flag}`);
const opt = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const FULL = has('full');
const WIKIMEDIA = has('wikimedia');
const VERIFY = has('verify');
const DRY = has('dry-run');
const CACHE = opt('cache');
const REPORT = opt('report');

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
const BOT_UA = 'player-image-map/1.0 (generic script)';
const NBA_INDEX_URL = 'https://stats.nba.com/js/data/ptsd/stats_ptsd.js';
const headshotUrl = (id) => `https://cdn.nba.com/headshots/nba/latest/260x190/${id}.png`;
// NBA.com answers "no photo" with HTTP 200 and this grey silhouette.
const PLACEHOLDER_MD5 = new Set(['7475ba9619305909d7998dd9dba02481']);
const TEAM_IDS = Array.from({ length: 30 }, (_, i) => 1610612737 + i);
const CONCURRENCY = 10;
// Team codes only used in the ABA (NBA.com's index does not count ABA seasons).
const ABA_TEAMS = new Set(['OAK', 'NOB', 'DNA', 'VIR', 'SSL', 'UTS', 'SDS', 'KEN', 'SDA', 'INA', 'NYA', 'SAA', 'DLC',
  'DNR', 'CAP', 'MMP', 'MMT', 'MMS', 'CAR', 'FLO', 'LAS', 'TEX', 'MNP', 'HSM', 'NJA', 'WSA', 'MNM', 'PTC', 'MMF', 'PTP', 'ANA']);
const BAD_FILE = /logo|signature|autograph|statue|jersey|retired|banner|\bteam\b|roster|card|trophy|arena|plaque|\bgrave|bust\b|sculpture|mural|\.svg$|\.pdf$|\.gif$|\.tiff?$|\.webm$|\.og[gv]$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md5 = (buf) => createHash('md5').update(buf).digest('hex');
const YEAR_TAG = /\s*\((\d{4})\)$/;
const noYear = (name) => String(name || '').replace(YEAR_TAG, '');
/** Identity of a player in our files: the app's normalized name, plus the "(YYYY)" tag when there is one. */
const keyOf = (name) => normalizePlayerName(noYear(name)) + (String(name).match(YEAR_TAG)?.[1] ?? '');
/** Fold a name for matching: like normalizePlayerName, plus letters NFD can't split. */
const fold = (name) => normalizePlayerName(
  noYear(name).replace(/ı/g, 'i').replace(/ß/g, 'ss').replace(/[øØ]/g, 'o').replace(/[đĐ]/g, 'd').replace(/[łŁ]/g, 'l'),
);
const SUFFIX = /[\s,]+(jr|sr|ii|iii|iv)\.?$/i;
const noSuffix = (name) => noYear(name).replace(SUFFIX, '');
const base = (name) => fold(noSuffix(name));
const lastName = (name) => fold(noSuffix(name).trim().split(/\s+/).pop());
const push = (map, key, value) => map.set(key, [...(map.get(key) || []), value]);

async function pool(items, worker, size = CONCURRENCY) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await worker(items[next++]);
  }));
}

async function request(url, { headers = {}, timeoutMs = 60000, retries = 3 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(2000 * 2 ** (attempt - 1));
    try {
      const res = await fetch(url, { headers: { 'User-Agent': BOT_UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return { buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || '' };
      lastError = new Error(`HTTP ${res.status} for ${url}`);
      if (res.status === 429) await sleep(Math.min(60, Number(res.headers.get('retry-after')) || 5) * 1000);
      else if (res.status < 500) break;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

function cacheWrite(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

/** Text download, cached on disk when --cache is set. */
async function cachedText(key, url, options) {
  const file = CACHE && join(CACHE, key);
  if (file && existsSync(file)) return readFileSync(file, 'utf8');
  const text = (await request(url, options)).buf.toString('utf8');
  if (file) cacheWrite(file, text);
  return text;
}

/** true = real photo, false = placeholder / not an image / missing. Throws if the server can't be reached. */
async function nbaPhotoExists(id) {
  const file = CACHE && join(CACHE, 'nba', `${id}.png`);
  let buf;
  if (file && existsSync(file)) buf = readFileSync(file);
  else {
    try {
      buf = (await request(headshotUrl(id), { headers: { 'User-Agent': BROWSER_UA } })).buf;
    } catch (e) {
      if (/HTTP (403|404)/.test(e.message)) return false;
      throw e;
    }
    if (file) cacheWrite(file, buf);
  }
  return buf.length > 1000 && buf.readUInt32BE(0) === 0x89504e47 && !PLACEHOLDER_MD5.has(md5(buf));
}

/** Every NBA player ever, with first/last season (start years): [{ id, name, from, to }] */
async function loadNbaIndex() {
  const text = await cachedText('src/ptsd.js', NBA_INDEX_URL, { headers: { 'User-Agent': BROWSER_UA } });
  const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  return json.data.players.map(([id, name, , from, to]) => {
    const [last, first = ''] = name.split(', ');
    const suffix = last.match(SUFFIX)?.[0] ?? '';
    return { id, name: `${first} ${last.replace(SUFFIX, '')}${suffix}`.trim(), from, to };
  });
}

/** Current rosters, for players signed after the index file was generated. */
async function loadRosters() {
  const found = new Map();
  await pool(TEAM_IDS, async (tid) => {
    try {
      const html = await cachedText(`src/roster-${tid}.html`, `https://www.nba.com/team/${tid}/roster`, { headers: { 'User-Agent': BROWSER_UA } });
      for (const [, id, slug] of html.matchAll(/\/player\/(\d+)\/([\w-]+)/g)) {
        found.set(Number(id), slug.split('-').map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(' '));
      }
    } catch (e) {
      console.warn(`  roster ${tid} failed: ${e.message}`);
    }
  }, 4);
  return found;
}

/** Seasons as start years (all, and NBA only), plus the biggest hole in the career. */
function career(player) {
  const seasons = player.seasons || [];
  const all = [...new Set(seasons.map((s) => s.season - 1))].sort((a, b) => a - b);
  const nba = [...new Set(seasons.filter((s) => !ABA_TEAMS.has(s.team)).map((s) => s.season - 1))];
  let gap = 0;
  for (let i = 1; i < all.length; i++) gap = Math.max(gap, all[i] - all[i - 1]);
  return { all, nba, gap, first: all[0], last: all.at(-1) };
}

/**
 * Pick the NBA id for one player. Same-name people are sometimes merged into one record in the
 * game's data, so one person has to account for at least 80% of the seasons to be accepted.
 */
function matchNbaId(name, years, lookups) {
  const seasons = years.nba.length ? years.nba : years.all;
  if (!seasons.length) return { why: 'no seasons' };
  const share = (c) => seasons.filter((y) => y >= c.from && y <= c.to).length / seasons.length;
  // Best evidence: Basketball-Reference id -> Wikidata -> NBA id, as long as the career years agree too.
  const linked = lookups.byId.get(lookups.person(name)?.nbaIds[0]);
  if (linked && share(linked) >= 0.8) return { id: linked.id, nbaName: linked.name, how: 'id' };
  for (const [how, list] of [['name', lookups.exact.get(fold(name))], ['suffix', lookups.base.get(base(name))]]) {
    const hits = (list || []).map((c) => ({ c, share: share(c) })).filter((h) => h.share > 0).sort((a, b) => b.share - a.share);
    if (!hits.length) continue;
    if (hits[0].share < 0.8 || (hits[1] && hits[1].share > 0.2)) {
      return { why: `ambiguous: ${hits.map((h) => `${h.c.name} ${h.c.from}-${h.c.to} #${h.c.id}`).join(' / ')}` };
    }
    return { id: hits[0].c.id, nbaName: hits[0].c.name, how };
  }
  // Nicknames ("Fat Lever" = Lafayette Lever): same surname, identical first and last season, only one such player.
  const from = Math.min(...seasons);
  const to = Math.max(...seasons);
  const same = (lookups.last.get(lastName(name)) || []).filter((c) => c.from === from && c.to === to && !lookups.claimed.has(c.id));
  if (same.length === 1) return { id: same[0].id, nbaName: same[0].name, how: 'nickname' };
  return { why: 'not in NBA index' };
}

function parseCsv(text) {
  return text.trim().split(/\r?\n/).slice(1).map((line) => {
    const i = line.indexOf(',');
    return [line.slice(0, i).split('/').pop(), line.slice(i + 1).replace(/^"|"$/g, '').replace(/""/g, '"')];
  });
}

async function loadWikidata() {
  const either = '{ {?p wdt:P2685 ?b} UNION {?p wdt:P3647 ?b}';
  const queries = {
    nbaid: '{?p wdt:P3647 ?v}',
    bbrid: '{?p wdt:P2685 ?v}',
    dob: `${either} ?p wdt:P569 ?v}`,
    img: `${either} ?p wdt:P18 ?v}`,
    art: `${either} ?v schema:about ?p; schema:isPartOf <https://en.wikipedia.org/>}`,
    label: `${either} ?p rdfs:label ?v FILTER(lang(?v)="en")}`,
  };
  const items = new Map();
  for (const [key, where] of Object.entries(queries)) {
    const text = await cachedText(`src/${key}.csv`, `https://query.wikidata.org/sparql?query=${encodeURIComponent(`SELECT ?p ?v WHERE ${where}`)}`,
      { headers: { Accept: 'text/csv' }, timeoutMs: 90000 });
    for (const [qid, value] of parseCsv(text)) {
      if (!items.has(qid)) items.set(qid, { nbaid: new Set(), bbrid: new Set(), dob: new Set(), img: new Set(), art: new Set(), label: new Set() });
      items.get(qid)[key].add(value);
    }
  }
  return [...items].map(([qid, it]) => {
    const title = it.art.size ? decodeURIComponent([...it.art][0].split('/wiki/')[1]).replace(/_/g, ' ') : null;
    return {
      qid,
      title,
      file: it.img.size ? decodeURIComponent([...it.img][0].split('/Special:FilePath/')[1]) : null,
      nbaIds: [...it.nbaid].map(Number),
      bbrIds: [...it.bbrid].map((v) => v.split('/').pop()),
      born: [...it.dob].map((d) => Number(d.slice(0, 4))).filter((y) => y > 1880),
      names: [...new Set([...it.label, ...(title ? [title.replace(/ \(.*\)$/, '')] : [])])],
    };
  });
}

/** MediaWiki API, 50 titles per call. Returns Map(requested title -> page). Pages are cached one by one. */
async function wikiPages(host, titles, params) {
  const file = CACHE && join(CACHE, 'wiki', `${host}.json`);
  const pages = new Map(Object.entries(file ? readJson(file, {}) : {}));
  const todo = titles.filter((t) => !pages.has(t));
  for (let i = 0; i < todo.length; i += 50) {
    const batch = todo.slice(i, i + 50);
    const query = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params, titles: batch.join('|') });
    const result = JSON.parse((await request(`https://${host}/w/api.php?${query}`, { retries: 5 })).buf.toString('utf8')).query;
    if (!result) throw new Error(`${host}: no result`);
    const moved = new Map([...(result.normalized || []), ...(result.redirects || [])].map((m) => [m.from, m.to]));
    const byTitle = new Map((result.pages || []).map((page) => [page.title, page]));
    for (const t of batch) {
      let title = t;
      for (let hops = 0; moved.has(title) && hops < 4; hops++) title = moved.get(title);
      pages.set(t, byTitle.get(title) ?? {});
    }
    if (file) cacheWrite(file, JSON.stringify(Object.fromEntries(pages)));
    await sleep(500);
  }
  return pages;
}

const plain = (html) => String(html || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 120);

async function wikimediaPhotos(wanted, wikidata, person, overrides, note) {
  const byNba = new Map();
  const byName = new Map();
  for (const it of wikidata) {
    for (const id of it.nbaIds) push(byNba, id, it);
    for (const key of new Set(it.names.flatMap((n) => [fold(n), base(n)]))) push(byName, key, it);
  }

  const chosen = [];
  for (const { name, years, nbaId, nbaName } of wanted) {
    const ageOk = (it) => it.born.length > 0 && it.born.every((b) => years.first - b >= 17 && years.first - b <= 36 && years.last - b <= 46);
    const linked = nbaId ? byNba.get(nbaId) || [] : [];
    let item = null;
    const exact = person(name);
    if (exact) {
      if (ageOk(exact)) item = exact;
      else note(name, `age does not fit ${exact.qid}`);
    } else if (linked.length === 1 && ageOk(linked[0]) && linked[0].names.some((n) => [lastName(name), lastName(nbaName)].includes(lastName(n)))) {
      item = linked[0];
    } else if (!linked.length) {
      const named = [...new Set([...(byName.get(fold(name)) || []), ...(byName.get(base(name)) || [])])]
        .filter((it) => !it.nbaIds.length && (!it.born.length || ageOk(it)));
      if (named.length > 1) note(name, `several Wikidata people: ${named.map((i) => i.qid).join(' ')}`);
      else if (named.length === 1 && named[0].born.length) item = named[0];
    }
    if (item && (item.title || item.file || overrides.useFile[name])) chosen.push({ name, item });
  }
  console.log(`  ${chosen.length} players identified on Wikidata/Wikipedia`);

  // The article's lead image, if it lives on Commons; otherwise the image set on Wikidata.
  const articles = await wikiPages('en.wikipedia.org', [...new Set(chosen.map((c) => c.item.title).filter(Boolean))],
    { prop: 'pageimages', piprop: 'original|name', pilicense: 'free', pilimit: '50', redirects: '1' });
  const leadImage = (title) => {
    const page = articles.get(title);
    return page?.original?.source.includes('/wikipedia/commons/') ? page.pageimage.replace(/_/g, ' ') : null;
  };
  const usable = (f) => f && !BAD_FILE.test(f) && !overrides.skipFiles[f];
  for (const c of chosen) c.file = overrides.useFile[c.name] ?? [leadImage(c.item.title), c.item.file?.replace(/_/g, ' ')].find(usable);

  const files = await wikiPages('commons.wikimedia.org', [...new Set(chosen.map((c) => c.file).filter(Boolean))].map((f) => `File:${f}`),
    { prop: 'imageinfo', iiprop: 'url|mime|size|extmetadata', iiurlwidth: '250', iiextmetadatafilter: 'Artist|LicenseShortName' });
  const photoInfo = (f) => {
    const ii = files.get(`File:${f}`)?.imageinfo?.[0];
    return ii && /^image\/(jpeg|png|webp)$/.test(ii.mime) ? ii : null;
  };

  // The same picture used for two people means at least one is wrong (or it is a group photo).
  const uses = new Map();
  for (const c of chosen) if (c.file) push(uses, c.file, c.name);
  const out = {};
  for (const { name, item, file } of chosen) {
    const ii = file && photoInfo(file);
    if (!ii) continue;
    if (uses.get(file).length > 1) {
      note(name, `picture shared with ${uses.get(file).filter((n) => n !== name).join(', ')}`);
      continue;
    }
    out[name] = {
      entry: { id: item.qid, imageUrl: (ii.thumburl || ii.url).split('?')[0], source: 'wikimedia' },
      credit: { file, artist: plain(ii.extmetadata?.Artist?.value), license: plain(ii.extmetadata?.LicenseShortName?.value) },
    };
  }
  return out;
}

const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);
/** One entry per line: small, but still easy to review in a diff. */
function save(file, obj) {
  const lines = Object.entries(obj).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`);
  writeFileSync(`${file}.tmp`, `{\n${lines.join(',\n')}\n}\n`);
  renameSync(`${file}.tmp`, file);
}

async function verifyAll(images) {
  const bad = [];
  let done = 0;
  await pool(Object.entries(images), async ([name, { imageUrl }]) => {
    try {
      const { buf, type } = await request(imageUrl, { headers: imageUrl.includes('nba.com') ? { 'User-Agent': BROWSER_UA } : {} });
      if (!type.startsWith('image/')) bad.push(`${name}: not an image (${type})`);
      else if (PLACEHOLDER_MD5.has(md5(buf))) bad.push(`${name}: placeholder`);
    } catch (e) {
      bad.push(`${name}: ${e.message}`);
    }
    if (++done % 500 === 0) console.log(`  checked ${done}`);
  }, 6);
  console.log(bad.length ? bad.join('\n') : `All ${done} photos load and none is a placeholder.`);
}

async function main() {
  const existing = readJson(OUT_JSON, {});
  if (VERIFY) return verifyAll(existing);

  const players = JSON.parse(gunzipSync(readFileSync(PLAYERS_GZ)));
  const overrides = { useNbaId: {}, useFile: {}, skipPlayers: {}, skipFiles: {}, ...readJson(OVERRIDES_JSON, {}) };
  const credits = readJson(CREDITS_JSON, {});
  const names = Object.keys(players);
  const listed = new Set([...NBA_ALL_STAR_NAMES, ...DAILY_PLAYERS, ...BALL_KNOWLEDGE_DAILY_PLAYERS].map(keyOf));
  const careers = Object.fromEntries(names.map((n) => [n, career(players[n])]));
  const latest = Math.max(...names.map((n) => careers[n].last ?? 0));
  const notes = {};
  const note = (name, why) => { notes[name] = why; };

  let index = [];
  try {
    index = await loadNbaIndex();
    console.log(`NBA index: ${index.length} players`);
  } catch (e) {
    console.warn(`NBA index unavailable (${e.message}); using current rosters only`);
  }
  const indexed = index.length > 0;
  const known = new Set(index.map((p) => p.id));
  for (const p of index) if (p.to >= latest - 1) p.to = latest + 1; // still active, or signed again since
  for (const [id, name] of await loadRosters()) if (!known.has(id)) index.push({ id, name, from: latest - 1, to: latest + 1 });

  let wikidata = [];
  if (FULL || WIKIMEDIA) {
    try {
      wikidata = await loadWikidata();
    } catch (e) {
      console.warn(`Wikidata unavailable (${e.message}); matching by name and years only`);
    }
  }
  const bbrByName = new Map();
  for (const [bbr, name] of Object.entries(readJson(BBR_IDS_JSON, {}))) push(bbrByName, name, bbr);
  const personByBbr = new Map();
  for (const it of wikidata) for (const bbr of it.bbrIds) push(personByBbr, bbr, it);
  /** The one Wikidata person behind a name, or null when unknown or not unique. */
  const person = (name) => {
    const ids = bbrByName.get(name) || [];
    const people = ids.length === 1 ? personByBbr.get(ids[0]) || [] : [];
    return people.length === 1 && people[0].nbaIds.length < 2 && people[0].bbrIds.length === 1 ? people[0] : null;
  };

  const lookups = { exact: new Map(), base: new Map(), last: new Map(), claimed: new Set(), byId: new Map(index.map((p) => [p.id, p])), person };
  for (const p of index) {
    push(lookups.exact, fold(p.name), p);
    push(lookups.base, base(p.name), p);
    push(lookups.last, lastName(p.name), p);
  }

  const matches = {};
  for (const pass of ['direct', 'nickname']) {
    for (const name of names) {
      if (matches[name]?.id || overrides.skipPlayers[name]) continue;
      const forced = overrides.useNbaId[name];
      const m = forced ? { id: forced, nbaName: name, how: 'override' } : matchNbaId(name, careers[name], lookups);
      if (pass === 'direct' && m.how === 'nickname') continue;
      matches[name] = m;
      if (m.id && pass === 'direct') lookups.claimed.add(m.id);
    }
  }
  // One NBA id can only belong to one player: prefer the full-name match.
  const owners = new Map();
  for (const name of names) if (matches[name]?.id) push(owners, matches[name].id, name);
  for (const [id, group] of owners) {
    if (group.length < 2) continue;
    const full = group.filter((n) => ['id', 'name', 'override'].includes(matches[n].how));
    for (const n of group) {
      if (full.length !== 1 || n !== full[0]) matches[n] = { why: `NBA id ${id} also matches ${group.filter((g) => g !== n).join(', ')}` };
    }
  }

  const images = {};
  const skipKeys = new Set(Object.keys(overrides.skipPlayers).map(keyOf));
  // Keys follow the spelling in the player data; entries for people who are not in it are dropped.
  const nameByKey = new Map(names.map((n) => [keyOf(n), n]));
  const nameById = new Map(names.filter((n) => matches[n]?.id).map((n) => [String(matches[n].id), n]));
  const dropped = [];
  for (const [key, entry] of Object.entries(existing)) {
    if (!entry?.imageUrl || skipKeys.has(keyOf(key))) continue;
    if (entry.source === 'wikimedia' && overrides.skipFiles[credits[key]?.file]) continue;
    const name = !FULL && players[key] ? key : nameById.get(String(entry.id)) ?? nameByKey.get(keyOf(key));
    if (!name) dropped.push(key);
    else if (FULL && /^\d+$/.test(entry.id) && matches[name]?.id && String(matches[name].id) !== String(entry.id)) dropped.push(`${key} (photo of someone else)`);
    else if (!images[name] || key === name) {
      images[name] = entry;
      if (credits[key] && name !== key) credits[name] = credits[key];
    }
  }
  if (dropped.length) console.log(`Dropped, not in the player data or wrong person: ${dropped.join(', ')}`);
  const keysFor = new Map();
  for (const k of Object.keys(images)) push(keysFor, keyOf(k), k);
  const photoOf = (name) => images[keysFor.get(keyOf(name))?.[0]];

  // Full runs also re-check the headshots we already have: some were saved while NBA.com only had the silhouette.
  if (FULL) {
    await pool(Object.keys(images).filter((n) => images[n].imageUrl === headshotUrl(images[n].id)), async (n) => {
      const real = await nbaPhotoExists(images[n].id).catch(() => true);
      if (real) return;
      console.log(`  removed ${n}: NBA.com only has the silhouette`);
      delete images[n];
      keysFor.delete(keyOf(n));
    });
  }

  // Quick runs only look at current players and the puzzle lists; --full looks at everyone.
  const toCheck = names.filter((n) => {
    const id = matches[n]?.id;
    const have = photoOf(n);
    if (!id || (have && String(have.id) === String(id))) return false;
    if (have && have.source !== 'wikimedia' && !FULL) return false; // only a full run may change a photo we already have
    return FULL || listed.has(keyOf(n)) || careers[n].last >= latest - 1;
  });
  console.log(`Checking ${toCheck.length} NBA.com headshots...`);
  let added = 0;
  let failed = 0;
  await pool(toCheck, async (name) => {
    const { id } = matches[name];
    try {
      if (!(await nbaPhotoExists(id))) return;
    } catch {
      failed++;
      return;
    }
    // Update the key(s) the file already uses for this player, if any.
    for (const k of keysFor.get(keyOf(name)) || [name]) {
      if (images[k]) console.log(`  replaced ${k}: ${images[k].id} -> ${id}`);
      images[k] = { id: String(id), imageUrl: headshotUrl(id) };
    }
    if (!keysFor.has(keyOf(name))) keysFor.set(keyOf(name), [name]);
    added++;
  });
  console.log(`  ${added} added or updated${failed ? `, ${failed} could not be reached (kept as they were)` : ''}`);

  if (WIKIMEDIA && indexed && wikidata.length) {
    console.log('Looking for Wikimedia Commons photos...');
    const wanted = names
      .filter((n) => !/^(https:\/\/cdn\.nba\.com|https:\/\/[a-z]+\.wikimedia\.org)\//.test(photoOf(n)?.imageUrl) && !overrides.skipPlayers[n] && careers[n].all.length)
      .filter((n) => matches[n].id || person(n) || (matches[n].why === 'not in NBA index' && careers[n].gap <= 4))
      .map((n) => ({ name: n, years: careers[n], nbaId: matches[n].id, nbaName: matches[n].nbaName || n }));
    try {
      const found = await wikimediaPhotos(wanted, wikidata, person, overrides, note);
      for (const [name, { entry, credit }] of Object.entries(found)) {
        images[name] = entry;
        credits[name] = credit;
        keysFor.set(keyOf(name), [name]);
      }
      console.log(`  ${Object.keys(found).length} added`);
    } catch (e) {
      console.warn(`  Wikimedia step skipped: ${e.message}`);
    }
  }

  for (const n of Object.keys(credits)) if (images[n]?.source !== 'wikimedia') delete credits[n];
  for (const n of names) if (matches[n]?.why && matches[n].why !== 'not in NBA index' && !notes[n]) note(n, matches[n].why);

  const count = (list) => `${list.filter(photoOf).length}/${list.length}`;
  console.log(`Coverage: all ${count(names)}, daily ${count([...new Set(DAILY_PLAYERS)])}, hardcore ${count([...new Set(BALL_KNOWLEDGE_DAILY_PLAYERS)])}, all-stars ${count([...NBA_ALL_STAR_NAMES])}`);
  if (REPORT) writeFileSync(REPORT, JSON.stringify({ matches, notes, missing: names.filter((n) => !photoOf(n)) }, null, 1));
  if (DRY) return console.log('Dry run: nothing written.');
  save(OUT_JSON, images);
  if (WIKIMEDIA || existsSync(CREDITS_JSON)) save(CREDITS_JSON, credits);
  console.log(`Wrote ${Object.keys(images).length} entries to ${OUT_JSON}`);
}

main().catch((e) => {
  console.error('Player image refresh stopped; public/player-images.json was not changed.');
  console.error(e);
  process.exit(1);
});

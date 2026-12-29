// NBA Mantle scoring, served from this app's own /api functions.
//
// This is a line-by-line port of the Flask backend that used to run on Render
// (ddzhang04/NBA-Mantle-6-5, backend/nba_mantle_backend.py at commit 4f5dd98),
// including its difflib-based fuzzy name lookup, so scores, breakdowns, top-5
// lists and player lists stay identical. One addition: names typed without accents or
// punctuation are matched before the fuzzy lookup. Player data: api/_data/players.json.gz
// (players_awards.json reduced to the fields the scoring and summaries use).

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { foldPlayerName, playerForAlias } from '../src/lib/playerNames.js';

const DATA_URL = new URL('./_data/players.json.gz', import.meta.url);

const MULTI_TEAM_MARKERS = new Set(['2TM', '3TM', '4TM', '5TM', '6TM', 'TOT']);

const POSITION_ADJACENT = {
  PG: new Set(['SG']),
  SG: new Set(['PG', 'SF']),
  SF: new Set(['SG', 'PF']),
  PF: new Set(['SF', 'C']),
  C: new Set(['PF']),
};

let db = null; // { name: rawPlayer }
let names = null; // insertion order, same as the Python dict
let lowerIndex = null; // lowercased name -> first name with that lowercase form
let foldedIndex = null; // name without accents/punctuation -> name, or null when several players share it
const derivedCache = new Map();
const top5Cache = new Map();
let summaryCache = null;

function load() {
  if (db) return;
  db = JSON.parse(gunzipSync(readFileSync(DATA_URL)).toString('utf8'));
  names = Object.keys(db);
  lowerIndex = new Map();
  foldedIndex = new Map();
  for (const n of names) {
    const folded = foldPlayerName(n);
    foldedIndex.set(folded, foldedIndex.has(folded) ? null : n);
    const k = n.toLowerCase();
    if (!lowerIndex.has(k)) lowerIndex.set(k, n);
  }
}

function filteredSeasons(p) {
  return (p.seasons || []).filter((s) => !MULTI_TEAM_MARKERS.has(s.team) && 'season' in s);
}

function filteredTeams(p) {
  return (p.teams || []).filter((t) => !MULTI_TEAM_MARKERS.has(t));
}

function careerLength(p) {
  const seasons = filteredSeasons(p);
  if (!seasons.length) return Math.max(p.career_length ?? 0, 0);
  return new Set(seasons.map((s) => s.season)).size;
}

function draftYear(p) {
  if ('draft_year' in p) return p.draft_year;
  const start = p.start_year ?? 0;
  if (start > 0) return start - 1;
  const seasons = p.seasons || [];
  if (seasons.length) return Math.min(...seasons.map((s) => s.season)) - 1;
  return 0;
}

function derived(name) {
  let d = derivedCache.get(name);
  if (d) return d;
  const p = db[name];
  d = {
    seasons: new Set(filteredSeasons(p).map((s) => `${s.team}\u0000${s.season}`)),
    teammates: new Set(p.teammates || []),
    teams: new Set(filteredTeams(p)),
    pos: String(p.position || '').trim().split('-')[0].trim(),
    start: p.start_year ?? 0,
    careerLength: careerLength(p),
    allStar: new Set(p.all_star_seasons || []),
    selections: p.all_team_selections || [],
    awards: new Set(p.awards_won || []),
  };
  derivedCache.set(name, d);
  return d;
}

function overlapCount(a, b) {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let n = 0;
  for (const x of small) if (big.has(x)) n++;
  return n;
}

export function computeSimilarity(name1, name2) {
  const a = derived(name1);
  const b = derived(name2);
  let score = 0;
  const breakdown = {};

  // 1. Shared seasons on the same team
  const shared = overlapCount(a.seasons, b.seasons);
  let pts = 0;
  if (shared >= 6) pts = 60;
  else if (shared >= 4) pts = 50;
  else if (shared >= 2) pts = 40;
  else if (shared === 1) pts = 30;
  score += pts;
  breakdown.shared_seasons = pts;

  // 2. Shared teammates
  const tm = overlapCount(a.teammates, b.teammates);
  let tmPts = 0;
  if (tm >= 40) tmPts = 5;
  else if (tm >= 25) tmPts = 3;
  else if (tm >= 10) tmPts = 2;
  else if (tm >= 3) tmPts = 1;
  score += tmPts;
  breakdown.shared_teammates = tmPts;

  // 3. Shared franchises
  const teams = overlapCount(a.teams, b.teams);
  let teamPts = 0;
  if (teams >= 3) teamPts = 10;
  else if (teams === 2) teamPts = 8;
  else if (teams === 1) teamPts = 5;
  score += teamPts;
  breakdown.shared_teams = teamPts;

  // 4. Position (primary listed position)
  let posPts = 0;
  if (a.pos && a.pos === b.pos) posPts = 10;
  else if (a.pos && b.pos && POSITION_ADJACENT[a.pos]?.has(b.pos)) posPts = 5;
  score += posPts;
  breakdown.position_match = posPts;

  // 5. Era (start year)
  let eraPts = 0;
  if (a.start && b.start) {
    const diff = Math.abs(a.start - b.start);
    if (diff === 0) eraPts = 10;
    else if (diff <= 5) eraPts = 7;
    else if (diff <= 10) eraPts = 4;
  }
  score += eraPts;
  breakdown.era_similarity = eraPts;

  // 6. Career length
  const clDiff = Math.abs(a.careerLength - b.careerLength);
  let clPts = 0;
  if (clDiff <= 3) clPts = 6;
  else if (clDiff <= 5) clPts = 3;
  score += clPts;
  breakdown.career_length_similarity = clPts;

  // 7. Accolades
  const allStarPts = overlapCount(a.allStar, b.allStar) > 0 ? 5 : 0;
  score += allStarPts;
  breakdown.all_star_overlap = allStarPts;

  let allNba = 0;
  let allDef = 0;
  let allRookie = 0;
  for (const s1 of a.selections) {
    for (const s2 of b.selections) {
      if (s1.season !== s2.season) continue;
      const t1 = String(s1.type || '').toLowerCase();
      const t2 = String(s2.type || '').toLowerCase();
      if (!t1 || t1 !== t2) continue;
      if (t1.includes('all-nba') && allNba === 0) allNba = 5;
      else if (t1.includes('all-def') && allDef === 0) allDef = 5;
      else if (t1.includes('rookie') && allRookie === 0) allRookie = 5;
    }
    if (allNba && allDef && allRookie) break;
  }
  score += allNba + allDef + allRookie;
  breakdown.all_nba_overlap = allNba;
  breakdown.all_defense_overlap = allDef;
  breakdown.all_rookie_overlap = allRookie;

  const awardPts = overlapCount(a.awards, b.awards) > 0 ? 8 : 0;
  score += awardPts;
  breakdown.award_overlap = awardPts;

  breakdown.total = Math.min(score, 99);
  return [breakdown.total, breakdown];
}

// ---- difflib.get_close_matches(word, possibilities, n=1, cutoff=0.8), ported exactly ----
// Names are far shorter than 200 characters, so difflib's autojunk never applies and
// there are no junk elements.

function matchingCharCount(a, b) {
  const b2j = new Map();
  b.forEach((ch, j) => {
    const list = b2j.get(ch);
    if (list) list.push(j);
    else b2j.set(ch, [j]);
  });

  const findLongestMatch = (alo, ahi, blo, bhi) => {
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map();
    for (let i = alo; i < ahi; i++) {
      const newj2len = new Map();
      for (const j of b2j.get(a[i]) || []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) || 0) + 1;
        newj2len.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = newj2len;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--;
      bestj--;
      bestsize++;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) {
      bestsize++;
    }
    return [besti, bestj, bestsize];
  };

  let matches = 0;
  const queue = [[0, a.length, 0, b.length]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop();
    const [i, j, k] = findLongestMatch(alo, ahi, blo, bhi);
    if (k) {
      matches += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return matches;
}

function ratioFromMatches(matches, total) {
  return total ? (2.0 * matches) / total : 1.0;
}

function quickRatio(a, b) {
  const avail = new Map();
  for (const ch of b) avail.set(ch, (avail.get(ch) || 0) + 1);
  let matches = 0;
  for (const ch of a) {
    const n = avail.get(ch) || 0;
    if (n > 0) matches++;
    avail.set(ch, n - 1);
  }
  return ratioFromMatches(matches, a.length + b.length);
}

function closestName(word, cutoff = 0.8) {
  const b = Array.from(word);
  let best = null;
  for (const x of names) {
    const a = Array.from(x);
    const total = a.length + b.length;
    if (ratioFromMatches(Math.min(a.length, b.length), total) < cutoff) continue;
    if (quickRatio(a, b) < cutoff) continue;
    const r = ratioFromMatches(matchingCharCount(a, b), total);
    if (r < cutoff) continue;
    // heapq.nlargest(1, [(ratio, name), ...]): highest ratio, ties go to the larger name
    if (!best || r > best[0] || (r === best[0] && x > best[1])) best = [r, x];
  }
  return best ? best[1] : null;
}

export function resolvePlayer(input) {
  load();
  const q = String(input ?? '').trim().toLowerCase();
  const exact = lowerIndex.get(q);
  if (exact) return exact;
  const folded = foldedIndex.get(foldPlayerName(q));
  if (folded) return folded;
  const aliased = playerForAlias(q);
  if (aliased && aliased in db) return aliased;
  return closestName(q);
}

export function playerNames() {
  load();
  return names.slice();
}

export function playersSummary() {
  load();
  if (summaryCache) return summaryCache;
  const out = {};
  for (const n of names) {
    const p = db[n];
    const cl = careerLength(p);
    out[n] = {
      start_year: p.start_year ?? 0,
      draft_year: draftYear(p),
      career_length: cl,
      position: p.position ?? '',
      teams: filteredTeams(p),
      seasons_count: cl,
      is_all_star: (p.all_star_seasons || []).length > 0,
    };
  }
  summaryCache = out;
  return out;
}

function top5For(targetKey) {
  let cached = top5Cache.get(targetKey);
  if (cached) return cached;
  const sims = [];
  for (const other of names) {
    if (other === targetKey) continue;
    sims.push([other, computeSimilarity(other, targetKey)[0]]);
  }
  sims.sort((x, y) => y[1] - x[1]); // stable, like Python's sorted(..., reverse=True)
  cached = sims.slice(0, 5);
  top5Cache.set(targetKey, cached);
  return cached;
}

// Same contract as the old POST /api/guess on Render:
// returns { status, body } with body exactly as Flask returned it.
export function scoreGuess(guessInput, targetInput) {
  load();
  const guessKey = resolvePlayer(guessInput);
  const targetKey = resolvePlayer(targetInput);
  if (!guessKey || !targetKey) return { status: 400, body: { error: 'Invalid player name.' } };

  if (guessKey === targetKey) {
    return {
      status: 200,
      body: {
        score: 100,
        message: '🔥 You got it!',
        matched_name: guessKey,
        top_5: top5For(targetKey).map(([n, s]) => [n, s]),
      },
    };
  }

  const [score, breakdown] = computeSimilarity(guessKey, targetKey);
  return { status: 200, body: { score, matched_name: guessKey, breakdown } };
}

/**
 * Check the answer keys (Daily, Hardcore, and the All-Star list) against the player data.
 *
 *   node scripts/check-answers.mjs                     run every check, exit 1 on any failure
 *   node scripts/check-answers.mjs --fingerprint 300   print a FROZEN entry for puzzles #1 to #300
 *
 * Puzzle problems are reported by number and namesakes alphabetically without a number, so running
 * it does not give away an upcoming answer.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { scoreGuess, resolvePlayer } from '../api/_mantle.js';
import { NBA_ALL_STAR_NAMES, normalizePlayerName } from '../src/data/allStarPlayers.js';
import { BALL_KNOWLEDGE_DAILY_PLAYERS } from '../src/data/ballKnowledgeDailyPlayers.js';
import { DAILY_PLAYERS, getDailyPuzzleDayIndex } from '../src/data/dailyPlayers.js';

// Same as DAILY_PUZZLE_INDEX_OFFSET in src/App.jsx: Daily #1 was live on 2026-03-26 and 2026-03-27.
const APP_INDEX_OFFSET = -1;

// Answers up to `through` must never change. Add a newer entry now and then with --fingerprint;
// keep the old ones.
const FROZEN = [
  { through: 285, daily: '273b65c2e79caf1c', hardcore: '9fca9b71a9221ef9' },
];

const LISTS = { daily: DAILY_PLAYERS, hardcore: BALL_KNOWLEDGE_DAILY_PLAYERS };
const answerAt = (list, number) => list[(number - 1) % list.length];
const fingerprint = (list, through) => {
  const answers = Array.from({ length: through }, (_, i) => answerAt(list, i + 1));
  return createHash('sha256').update(answers.join('\n')).digest('hex').slice(0, 16);
};

const flag = process.argv.indexOf('--fingerprint');
if (flag > 0) {
  const through = Number(process.argv[flag + 1]);
  if (!Number.isInteger(through) || through < 1) {
    console.error('Usage: node scripts/check-answers.mjs --fingerprint <puzzle number>');
    process.exit(1);
  }
  const hashes = Object.entries(LISTS).map(([mode, list]) => `${mode}: '${fingerprint(list, through)}'`);
  console.log(`  { through: ${through}, ${hashes.join(', ')} },`);
  process.exit(0);
}

const db = JSON.parse(gunzipSync(readFileSync(new URL('../api/_data/players.json.gz', import.meta.url))).toString('utf8'));
const today = getDailyPuzzleDayIndex(new Date(), APP_INDEX_OFFSET) + 1;
const frozenThrough = Math.max(...FROZEN.map((f) => f.through));

let failures = 0;
const fail = (msg) => { failures++; console.error(`FAIL ${msg}`); };
const warn = (msg) => console.warn(`warn ${msg}`);

console.log(`Today is puzzle #${today}. Answers are frozen through #${frozenThrough}.`);
if (today + 1 > frozenThrough) {
  warn(`the frozen range is behind; add the entry printed by: --fingerprint ${today + 7}`);
}

for (const [mode, list] of Object.entries(LISTS)) {
  console.log(`${mode}: ${list.length} answers, wraps back to #1's answer at #${list.length + 1}`);

  for (const f of FROZEN) {
    if (fingerprint(list, f.through) !== f[mode]) fail(`${mode}: an answer in #1 to #${f.through} changed`);
  }

  const firstUse = new Map();
  list.forEach((name, i) => {
    const label = `${mode} #${i + 1}`;
    const player = Object.hasOwn(db, name) ? db[name] : null;
    if (!player || resolvePlayer(name) !== name) {
      fail(`${label}: name is not an exact match in the player data`);
      return;
    }

    const key = normalizePlayerName(name);
    if (firstUse.has(key)) {
      // Repeats that already ran cannot be changed.
      const msg = `${label}: same player as #${firstUse.get(key)}`;
      if (i + 1 <= frozenThrough) warn(`${msg} (already played)`);
      else fail(msg);
    } else {
      firstUse.set(key, i + 1);
    }

    const { status, body } = scoreGuess(name, name);
    const top5 = body?.top_5;
    const ok = status === 200 && top5?.length === 5 &&
      top5.every(([n, s]) => n && Number.isFinite(s) && s > 0 && s < 100);
    if (!ok) fail(`${label}: top 5 or ceiling could not be computed`);

    // Two people with the same name stored as one player shows up as a long hole in the career.
    const years = [...new Set((player.seasons || []).map((s) => s.season))].sort((a, b) => a - b);
    if (years.some((y, j) => j > 0 && y - years[j - 1] >= 9)) {
      warn(`${label}: career has a gap of 9+ years, the data may mix two players with this name`);
    }
  });
}

const dailyKeys = new Set(DAILY_PLAYERS.map(normalizePlayerName));
BALL_KNOWLEDGE_DAILY_PLAYERS.forEach((name, i) => {
  if (dailyKeys.has(normalizePlayerName(name))) fail(`hardcore #${i + 1}: also in the daily list`);
});

// All-Star list: every name resolves, and it matches the 1986+ All-Stars in the data both ways.
const allStarKeys = new Set(NBA_ALL_STAR_NAMES.map(normalizePlayerName));
if (allStarKeys.size !== NBA_ALL_STAR_NAMES.length) fail('All-Star list has a duplicate');
const dataKeys = new Set(Object.keys(db).map(normalizePlayerName));
const dataAllStars = Object.keys(db).filter((n) => (db[n].all_star_seasons || []).some((y) => y >= 1986));
const dataAllStarKeys = new Set(dataAllStars.map(normalizePlayerName));
for (const name of NBA_ALL_STAR_NAMES) {
  const key = normalizePlayerName(name);
  if (!dataKeys.has(key)) fail(`All-Star list: ${name} is not in the player data`);
  else if (!dataAllStarKeys.has(key)) fail(`All-Star list: ${name} has no All-Star season from 1986 on in the data`);
}
for (const name of dataAllStars) {
  if (!allStarKeys.has(normalizePlayerName(name))) fail(`All-Star list: ${name} is missing`);
}
console.log(`All-Star list: ${NBA_ALL_STAR_NAMES.length} names`);

// People who share a name: the best known one keeps the plain name, the others are "Name (YYYY)".
// List who the plain name points to, so a person can confirm it is the intended one.
const siblings = new Map();
for (const n of Object.keys(db)) {
  const m = n.match(/^(.+) \(\d{4}\)$/);
  if (!m) continue;
  const key = normalizePlayerName(m[1]);
  siblings.set(key, [...(siblings.get(key) || []), n]);
}
const describe = (name) => {
  const p = db[name];
  const years = (p?.seasons || []).map((s) => s.season);
  if (!years.length) return `${name}: no seasons`;
  return `${name}: ${Math.min(...years)} to ${Math.max(...years)}, ${p.position}, ${(p.teams || []).join('/')}`;
};
const dataNameByKey = new Map(Object.keys(db).map((n) => [normalizePlayerName(n), n]));
for (const [label, list] of Object.entries({ ...LISTS, 'All-Star list': NBA_ALL_STAR_NAMES })) {
  const shared = [...new Set(list)].filter((n) => siblings.has(normalizePlayerName(n))).sort();
  if (shared.length) warn(`${label}: ${shared.length} name(s) shared with another player; confirm who each one is`);
  for (const n of shared) {
    const key = normalizePlayerName(n);
    console.warn(`       ${describe(dataNameByKey.get(key) ?? n)}`);
    for (const other of siblings.get(key)) console.warn(`         not ${describe(other)}`);
  }
}

console.log(failures ? `${failures} problem(s) found` : 'All answer checks passed');
process.exit(failures ? 1 : 0);

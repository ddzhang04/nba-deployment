import { playerNames } from './_mantle.js';

let playersByNormalized = null;

function normalizeName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/\./g, '')
    .replace(/[^a-zA-Z0-9'\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function loadPlayersMap() {
  if (playersByNormalized) return playersByNormalized;
  const map = new Map();
  for (const raw of playerNames()) {
    const name = String(raw || '').trim();
    if (!name) continue;
    const key = normalizeName(name);
    if (!key) continue;
    if (!map.has(key)) map.set(key, name);
  }
  playersByNormalized = map;
  return map;
}

// Map loose input (accents, punctuation, case) to the exact database name when possible.
export function canonicalizePlayerName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  try {
    return loadPlayersMap().get(normalizeName(raw)) || raw;
  } catch {
    return raw;
  }
}

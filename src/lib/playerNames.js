/**
 * Player name matching shared by the app and the api/ functions.
 */

// Letters that Unicode NFD doesn't split into a plain letter plus an accent.
const LETTER_FOLDS = { ı: 'i', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ß: 'ss', æ: 'ae', œ: 'oe' };

/**
 * Lookup key that ignores accents, case, spaces and punctuation: "Luka Dončić" and "luka doncic" match.
 * Digits are kept, so "Charles Smith (1990)" stays separate from other players named Charles Smith.
 */
export function foldPlayerName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[ıøłđðþßæœ]/g, (ch) => LETTER_FOLDS[ch])
    .replace(/[^a-z0-9]/g, '');
}

/** True for names that carry a year to tell apart people who share a name, like "Charles Smith (1990)". */
export function hasYearSuffix(name) {
  return /\(\d{4}\)\s*$/.test(String(name || ''));
}

/** Other names people type for a player: folded alias -> name in the player data. */
const PLAYER_ALIASES = new Map([
  ['Kenyon Martin Jr.', 'KJ Martin'],
].map(([alias, name]) => [foldPlayerName(alias), name]));

/** The player an exact alias stands for, or null. */
export function playerForAlias(name) {
  return PLAYER_ALIASES.get(foldPlayerName(name)) ?? null;
}

/** Players whose alias contains the typed text (for search suggestions). */
export function playersWithAliasLike(query) {
  const q = foldPlayerName(query);
  return q ? [...PLAYER_ALIASES].filter(([alias]) => alias.includes(q)).map(([, name]) => name) : [];
}

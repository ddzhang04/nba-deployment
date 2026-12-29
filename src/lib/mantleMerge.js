/**
 * Helpers for saved Daily / Hardcore results (App.jsx uses the guess count).
 * Kept in a plain module so we can stress-test invariants with `npm run verify:draft`.
 */

/** Guess count from a stored daily/hardcore completion entry. */
export function guessCountFromMantleCompletionEntry(ent) {
  if (!ent || typeof ent !== 'object') return 0;
  const gh = Array.isArray(ent.guessHistory) ? ent.guessHistory.length : 0;
  const g = Number(ent.guesses);
  return Math.max(gh, Number.isFinite(g) ? g : 0);
}

/**
 * When two saved rows exist for the same daily, pick the better snapshot.
 * Wins beat losses/reveals; among same outcome, prefer more guesses; then newer completedAt.
 */
export function pickBetterMantleCompletionEntry(local, other) {
  if (!local || typeof local !== 'object') return other;
  if (!other || typeof other !== 'object') return local;
  const lw = local.won !== false;
  const cw = other.won !== false;
  if (lw && cw) {
    const at = String(local.completedAt || '');
    const bt = String(other.completedAt || '');
    return bt > at ? other : local;
  }
  if (lw !== cw) return lw ? local : other;
  const lh = guessCountFromMantleCompletionEntry(local);
  const ch = guessCountFromMantleCompletionEntry(other);
  if (ch !== lh) return ch > lh ? other : local;
  const at = String(local.completedAt || '');
  const bt = String(other.completedAt || '');
  return bt > at ? other : local;
}

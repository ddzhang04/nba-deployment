import { DAILY_PLAYERS } from '../src/data/dailyPlayers.js';
import { BALL_KNOWLEDGE_DAILY_PLAYERS } from '../src/data/ballKnowledgeDailyPlayers.js';
import { canonicalizePlayerName } from './_canonicalize.js';
import { scoreGuess } from './_mantle.js';

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(raw); } catch { return null; }
}

function resolveDailyTarget({ mode, dailyNumber }) {
  const n = Number(dailyNumber);
  if (!Number.isFinite(n) || n < 1) return '';
  const idx = Math.floor(n - 1);
  const list = mode === 'hardcore' ? BALL_KNOWLEDGE_DAILY_PLAYERS : DAILY_PLAYERS;
  if (!Array.isArray(list) || list.length === 0) return '';
  return String(list[idx % list.length] ?? '');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed' });
  }

  const body = await readBody(req);
  if (!body || typeof body !== 'object') return json(res, 400, { error: 'Invalid JSON body' });

  const guess = typeof body.guess === 'string' ? body.guess.trim() : '';
  const targetDirect = typeof body.target === 'string' ? body.target.trim() : '';
  const mode = body.mode === 'hardcore' ? 'hardcore' : 'daily';
  const dailyNumber = body.dailyNumber;

  if (!guess) return json(res, 400, { error: 'Missing guess' });

  const target = targetDirect || resolveDailyTarget({ mode, dailyNumber });
  if (!target) return json(res, 400, { error: 'Missing target' });

  try {
    const safeGuess = canonicalizePlayerName(guess);
    // Daily targets come from curated lists, so skip the extra players lookup there.
    const safeTarget = targetDirect ? canonicalizePlayerName(target) : target;
    const result = scoreGuess(safeGuess, safeTarget);
    if (result.status !== 200) return json(res, result.status, result.body);
    const data = result.body;

    // Only reveal answer on an exact hit (score 100).
    if (data?.score === 100) return json(res, 200, { ...data, answer: target });
    return json(res, 200, data);
  } catch (error) {
    console.error('[api/guess] scoring failed', error?.message || error);
    return json(res, 500, { error: 'Scoring failed' });
  }
}


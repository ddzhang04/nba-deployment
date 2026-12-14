import { DAILY_PLAYERS } from '../src/data/dailyPlayers.js';
import { BALL_KNOWLEDGE_DAILY_PLAYERS } from '../src/data/ballKnowledgeDailyPlayers.js';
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
  const startedAt = Date.now();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed' });
  }

  const body = await readBody(req);
  if (!body || typeof body !== 'object') return json(res, 400, { error: 'Invalid JSON body' });

  const mode = body.mode === 'hardcore' ? 'hardcore' : 'daily';
  const dailyNumber = body.dailyNumber;
  console.log('[api/ceiling] request', { mode, dailyNumber });
  const answer = resolveDailyTarget({ mode, dailyNumber });
  if (!answer) return json(res, 400, { error: 'Missing dailyNumber' });

  try {
    // top_5 from a self-guess gives the closest any other player gets.
    const result = scoreGuess(answer, answer);
    const top5 = result.status === 200 && Array.isArray(result.body?.top_5) ? result.body.top_5 : [];
    const ceiling = Array.isArray(top5?.[0]) ? top5[0][1] : null;
    console.log('[api/ceiling] success', { mode, dailyNumber, top5Count: top5.length, totalMs: Date.now() - startedAt });
    return json(res, 200, { ceiling: typeof ceiling === 'number' ? ceiling : null });
  } catch (error) {
    // Graceful fallback for UI startup: don't hard-fail the whole screen on ceiling.
    console.error('[api/ceiling] scoring failed', { mode, dailyNumber, message: error?.message || 'unknown' });
    return json(res, 200, { ceiling: null });
  }
}


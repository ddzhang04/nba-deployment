import { playersSummary } from './_mantle.js';
import { sendJson, onlyGet } from './_http.js';

// Per-player filter data for Free Play modes (replaces the old Render /api/players_data).
export default function handler(req, res) {
  if (!onlyGet(req, res)) return;
  sendJson(res, 200, playersSummary(), { cacheSeconds: 3600 });
}

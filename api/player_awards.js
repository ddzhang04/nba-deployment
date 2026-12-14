import { playerNames } from './_mantle.js';
import { sendJson, onlyGet } from './_http.js';

// All player names in database order (replaces the old Render /api/player_awards).
export default function handler(req, res) {
  if (!onlyGet(req, res)) return;
  sendJson(res, 200, playerNames(), { cacheSeconds: 3600 });
}

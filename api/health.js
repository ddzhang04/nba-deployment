import { playerNames } from './_mantle.js';
import { sendJson } from './_http.js';

export default function handler(req, res) {
  sendJson(res, 200, { status: 'Server is running', players_loaded: playerNames().length });
}

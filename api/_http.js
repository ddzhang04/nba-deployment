export function sendJson(res, status, body, { cacheSeconds = 0 } = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (cacheSeconds > 0) {
    res.setHeader('Cache-Control', `public, max-age=300, s-maxage=${cacheSeconds}, stale-while-revalidate=86400`);
  }
  res.end(JSON.stringify(body));
}

export function onlyGet(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  res.setHeader('Allow', 'GET');
  sendJson(res, 405, { error: 'Method not allowed' });
  return false;
}

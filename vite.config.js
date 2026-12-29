import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const read = (path) => readFileSync(new URL(path, import.meta.url))

// "1.1.0" shows as "v1.1", "1.1.2" as "v1.1.2".
const appVersion = `v${JSON.parse(read('./package.json')).version.replace(/\.0$/, '')}`

// Changes whenever anything that affects scores, answers or player lists changes,
// so browsers stop using values they cached from older data.
const dataHash = createHash('sha256')
for (const path of [
  './api/_data/players.json.gz',
  './api/_mantle.js',
  './src/lib/playerNames.js',
  './src/data/dailyPlayers.js',
  './src/data/ballKnowledgeDailyPlayers.js',
]) {
  dataHash.update(read(path))
}
const dataVersion = dataHash.digest('hex').slice(0, 10)

const escapeHtml = (text) =>
  String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const licenseUrl = (license) => {
  const [, kind, version] = license.match(/^CC (BY(?:-SA)?) (\d\.\d)/) || [];
  if (kind) return `https://creativecommons.org/licenses/${kind.toLowerCase()}/${version}/`;
  return license === 'CC0' ? 'https://creativecommons.org/publicdomain/zero/1.0/' : null;
};

/** Builds /photo-credits.html: who took each Wikimedia Commons photo, and its license. */
const photoCredits = () => ({
  name: 'photo-credits',
  apply: 'build',
  generateBundle() {
    const credits = JSON.parse(read('./scripts/player-images-credits.json'));
    const rows = Object.entries(credits)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([player, { file, artist, license }]) => {
        const url = licenseUrl(license);
        const terms = url ? `<a href="${url}">${escapeHtml(license)}</a>` : escapeHtml(license);
        return `<li><b>${escapeHtml(player)}</b>: <a href="https://commons.wikimedia.org/wiki/File:${encodeURIComponent(file.replace(/ /g, '_'))}">${escapeHtml(file)}</a> by ${escapeHtml(artist || 'unknown author')}, ${terms}</li>`;
      });
    this.emitFile({
      type: 'asset',
      fileName: 'photo-credits.html',
      source: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Photo credits | NBA Mantle</title>
<style>body{margin:0 auto;max-width:820px;padding:24px 16px;background:#0f172a;color:#cbd5e1;font:15px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}h1,b{color:#e5e7eb}a{color:#93c5fd}ul{padding-left:18px}li{margin:6px 0}</style>
</head>
<body>
<h1>Photo credits</h1>
<p>These photos come from Wikimedia Commons and are cropped to fit in the game. All other player photos are from NBA.com.</p>
<ul>
${rows.join('\n')}
</ul>
</body>
</html>
`,
    });
  },
});

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), photoCredits()],
  base: process.env.VITE_BASE_PATH || "/nba-deployment",
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __DATA_VERSION__: JSON.stringify(dataVersion),
  },
})

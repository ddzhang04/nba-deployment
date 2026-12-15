# NBA Mantle

Guess a mystery NBA player by similarity scores — Wordle-style.  
Live: [https://nba-deployment.vercel.app/](https://nba-deployment.vercel.app/)

## Setup

No accounts or database. Progress (past Daily and Hardcore results, streaks) is saved in the browser on each device.

Deploy: push to GitHub; Vercel builds the site and the `api/` functions.

---

## Stack

- React 19 + Vite  
- Vercel `api/` — player list, similarity scoring, and daily guess / reveal / ceiling (keeps answers off the client)

## Game modes

- **Daily** / **Hardcore Daily** — shared calendar puzzles  
- **All Stars 1986+**, **Classic**, **All** — random mystery players from the pool  

## Local dev

```bash
npm install
npm run dev
```

Open the URL Vite prints (usually port 5173).  
`/api/*` on Vercel does not run inside `npm run dev`; use **`vercel dev`** if you need those routes locally.

## `api/` routes

- `POST /api/guess`, `POST /api/reveal`, `POST /api/ceiling` — daily/hardcore  
- `GET /api/players`, `/api/player_awards`, `/api/players_data`, `/api/health`

## Edit daily puzzles

- `src/data/dailyPlayers.js` — `DAILY_PLAYERS`, `DAILY_PUZZLE_EPOCH`  
- `src/data/ballKnowledgeDailyPlayers.js` — hardcore rotation  

## Optional: static app without same-origin `/api`

If the UI is hosted somewhere that has no `/api`, set:

```bash
VITE_API_ORIGIN=https://your-vercel-deployment.vercel.app
```

## Scripts

See [`scripts/README.md`](scripts/README.md) for player image helpers.

### Automation (hands-off scaling)

This repo now includes scheduled GitHub Actions so you do not need daily manual checks:

- **`Refresh Player Images`** (`.github/workflows/player-images-refresh.yml`)
  - runs daily
  - executes `node scripts/fetch-nba-player-images.js --targetsFrom=gameplayLists`
  - auto-opens/updates a PR when `public/player-images.json` changes

- **`Production Healthcheck`** (`.github/workflows/production-healthcheck.yml`)
  - runs every 30 minutes
  - executes `node scripts/healthcheck.js`
  - checks the homepage and the daily ceiling/reveal API and fails if broken

You can set optional GitHub repository variables:

- `HEALTHCHECK_BASE_URL` (default: `https://nba-deployment.vercel.app`)
- `HEALTHCHECK_API_BASE_URL` (default: `<HEALTHCHECK_BASE_URL>/api`)

Local equivalents:

```bash
npm run refresh:player-images
npm run healthcheck
```

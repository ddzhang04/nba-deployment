# Scripts

## Player photos

`public/player-images.json` maps each player to a photo. The app downloads it once.

```json
"Fat Lever": { "id": "Q2327311", "imageUrl": "https://...", "source": "wikimedia", "pos": "50% 54%" }
```

- `imageUrl`: the photo. No entry means no photo we trust, and the app shows a silhouette.
- `source`: only set to `wikimedia` for Wikimedia Commons photos. Everything else is an NBA.com headshot.
- `pos`: only set when the face isn't near the top middle. Use it as the CSS `object-position`.

### Update the photos

```bash
node scripts/fetch-nba-player-images.js
```

This is the quick run that the GitHub Action does every day. It adds new NBA.com headshots for current players and the daily, hardcore and All-Star lists. Photos already in the file stay, even if NBA.com is down.

After adding a lot of players, do the full run:

```bash
node scripts/fetch-nba-player-images.js --full --wikimedia --cache=/tmp/mantle-photos
```

It checks every player without a photo and then looks on Wikimedia Commons. The first run takes 10 to 20 minutes because Wikimedia limits requests. With the same `--cache` folder, later runs take about a minute; delete the folder to get fresh data. Other options:

- `--verify`: download every photo in the file and list any that are broken
- `--dry-run`: show the result without writing
- `--report=FILE`: save who was matched to whom, and who is missing

**Look at every new Wikimedia photo before you publish.** Some show the wrong person or a crowd (about 1 in 13 did the first time). Add those to `skipFiles`, described below.

On a Mac, `scripts/player-images-focus.py` then finds the faces and fills in `pos` (setup is at the top of that file).

### How it avoids wrong faces

- Players are matched by Basketball-Reference ID (`player-ids.json`), and career years have to agree. Without an ID it uses name plus years.
- "Charles Smith" and "Charles Smith (1998)" are different people. If it can't tell two people apart, both get no photo.
- NBA.com sends a gray silhouette when it has no photo. The script recognizes it and skips it.

### Fix a photo by hand

Edit `player-images-overrides.json`, then do the full run:

- `skipPlayers`: `{ "Name": "reason" }` never show a photo for this player
- `skipFiles`: `{ "File.jpg": "reason" }` never use this Wikimedia picture
- `useFile`: `{ "Name": "File.jpg" }` use this Wikimedia picture
- `useNbaId`: `{ "Name": 123 }` use this NBA.com player ID

### Photo credits

`player-images-credits.json` lists the file, author and license of every Wikimedia photo. Many of those licenses require visible credit, so keep it up to date and link to it from the site. NBA.com photos belong to the NBA and may be subject to its terms of use.

`scrape-nba-players.js` is an older way to collect current players with a real browser. It overwrites the file with current players only, so don't use it for updates.

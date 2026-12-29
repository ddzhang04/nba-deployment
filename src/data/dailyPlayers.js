/**
 * DAILY PUZZLE PLAYERS — Edit this file to change which player is used each day.
 *
 * How it works:
 * - The app uses a shared calendar day (US Eastern / New York) for "today's" puzzle # so it
 *   doesn't flip at UTC midnight while it's still the previous evening in the US. Everyone
 *   shares the same daily number at the same moment.
 * - Day 0 = first day (epoch date below), Day 1 = next day, etc.
 * - Each day maps to the player at that index in the array below.
 * - To add more dailies: add names to the end of ADDED_DAILY_PLAYERS (not to BASE_DAILY_PLAYERS:
 *   changing the length of the base list reshuffles every puzzle, including past ones).
 * - After any edit run: node scripts/check-answers.mjs
 * - If there are more days than players, the list cycles (e.g. after the last name it wraps to the first).
 *
 * To reset to "Day 1": set DAILY_PUZZLE_EPOCH to today's date in America/New_York (YYYY-MM-DD),
 * then bump ROTATION_SHUFFLE_VERSION + STORAGE_RESET_VERSION in App.
 */

// Day index 0 = Daily #1 on the epoch date (see DAILY_PUZZLE_CALENDAR_TIMEZONE).
export const DAILY_PUZZLE_EPOCH = '2026-03-26';

// Bump when you reshuffle the rotation for everyone.
export const ROTATION_SHUFFLE_VERSION = 'shuffle-v14';
export const ROTATION_SHUFFLE_SEED_EPOCH = '2026-03-26';

/** Which calendar date defines "today's" daily # (shared by the app and serverless APIs). */
export const DAILY_PUZZLE_CALENDAR_TIMEZONE = 'America/New_York';

const getYmdInTimeZone = (date, timeZone) => {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (!y || !m || !d) return '';
    return `${y}-${m}-${d}`;
  } catch {
    return '';
  }
};

const ymdDayIndex = (ymd) => {
  const [y, mo, da] = String(ymd).split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(da)) return 0;
  return Math.floor(Date.UTC(y, mo - 1, da) / 86400000);
};

/** 0-based day index from epoch (Daily #1 = index 0 on the epoch date). */
export const getDailyPuzzleDayIndex = (now = new Date(), indexOffset = 0) => {
  const ref = now instanceof Date ? now : new Date(now);
  const todayYmd = getYmdInTimeZone(ref, DAILY_PUZZLE_CALENDAR_TIMEZONE);
  if (!todayYmd) {
    const epoch = new Date(`${DAILY_PUZZLE_EPOCH}T00:00:00.000Z`).getTime();
    const todayUTC = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
    return Math.max(0, Math.floor((todayUTC - epoch) / 86400000) + indexOffset);
  }
  const delta = ymdDayIndex(todayYmd) - ymdDayIndex(DAILY_PUZZLE_EPOCH);
  return Math.max(0, delta + indexOffset);
};

/** ISO date (YYYY-MM-DD) for puzzle day index `index` (0 = epoch day). */
export const getISODateForDailyIndexFromEpoch = (index) => {
  try {
    const [y, m, d] = DAILY_PUZZLE_EPOCH.split('-').map(Number);
    const t = Date.UTC(y, m - 1, d) + index * 86400000;
    return new Date(t).toISOString().slice(0, 10);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
};

const hashSeed = (str) => {
  // FNV-1a 32-bit
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};

const mulberry32 = (a) => () => {
  let t = (a += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export const shuffleDeterministic = (arr, seedStr) => {
  const out = Array.isArray(arr) ? [...arr] : [];
  const rand = mulberry32(hashSeed(String(seedStr ?? '')));
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const BASE_DAILY_PLAYERS = [
  "Kevin Garnett",
  "Allen Iverson",
  "Dwight Howard",
  "Vince Carter",
  "Chauncey Billups",
  "Chris Bosh",
  "Shawn Marion",
  "Yao Ming",
  "Dikembe Mutombo",
  "Marc Gasol",
  "Isiah Thomas",
  "Lamar Odom",
  "Bojan Bogdanović",
  "Baron Davis",
  "Wesley Matthews",
  "Derrick Rose",
  "Kevin Johnson",
  "Jamal Mashburn",
  "Kyle Kuzma",
  "P.J. Tucker",
  "Jarrett Allen",
  "Spencer Dinwiddie",
  "Khris Middleton",
  "Patrick Beverley",
  "Rajon Rondo",
  "Richard Jefferson",
  "Jalen Duren",
  "Bob McAdoo",
  "Donovan Mitchell",
  "Bernard King",
  "Grant Hill",
  "LeBron James",
  "Jeremy Lin",
  "Derrick White",
  "Bill Walton",
  "Nikola Vučević",
  "Kevin Martin",
  "Scoot Henderson",
  "Chauncey Billups",
  "Jalen Green",
  "Josh Howard",
  "Patrick Ewing",
  "Jusuf Nurkić",
  "LaMelo Ball",
  "Charles Barkley",
  "Jimmy Butler",
  "Alperen Şengün",
  "Wilt Chamberlain",
  "Dillon Brooks",
  "CJ McCollum",
  "Steve Francis",
  "Kenneth Faried",
  "Steven Adams",
  "Jalen Brunson",
  "Dirk Nowitzki",
  "Danilo Gallinari",
  "Jalen Suggs",
  "Ausar Thompson",
  "Yao Ming",
  "Al Jefferson",
  "Taj Gibson",
  "Draymond Green",
  "Kirk Hinrich",
  "Bobby Portis",
  "Jakob Poeltl",
  "Mikal Bridges",
  "Oscar Robertson",
  "Kareem Abdul-Jabbar",
  "Jrue Holiday",
  "Jordan Poole",
  "Kevin McHale",
  "James Worthy",
  "Tracy McGrady",
  "Alex Caruso",
  "Andre Iguodala",
  "Jaden Ivey",
  "Desmond Bane",
  "Andrei Kirilenko",
  "Russell Westbrook",
  "DeMar DeRozan",
  "Dwyane Wade",
  "Ben Wallace",
  "Hassan Whiteside",
  "Dereck Lively II",
  "Kyrie Irving",
  "Cam Thomas",
  "Christian Braun",
  "George Mikan",
  "Chris Paul",
  "Patty Mills",
  "Jonas Valančiūnas",
  "David Lee",
  "Magic Johnson",
  "Trey Murphy III",
  "Luka Dončić",
  "Jason Terry",
  "Tyrese Haliburton",
  "Tony Parker",
  "Marcus Morris",
  "Luis Scola",
  "Bogdan Bogdanović",
  "Tobias Harris",
  "Victor Wembanyama",
  "Joe Dumars",
  "Evan Mobley",
  "Terry Rozier",
  "Daniel Gafford",
  "Sean Elliott",
  "Kevin Love",
  "Chet Holmgren",
  "Clint Capela",
  "Stephen Jackson",
  "Domantas Sabonis",
  "Jason Kidd",
  "Antoine Walker",
  "Avery Bradley",
  "D'Angelo Russell",
  "Zion Williamson",
  "Stephen Curry",
  "Dennis Johnson",
  "Bob Cousy",
  "Jason Richardson",
  "John Wall",
  "Toni Kukoč",
  "Cuttino Mobley",
  "DeAndre Jordan",
  "Juwan Howard",
  "Marcin Gortat",
  "Collin Sexton",
  "Jalen Williams",
  "Glen Rice",
  "Harrison Barnes",
  "Malcolm Brogdon",
  "Andre Miller",
  "Kevin Porter Jr.",
  "Fred VanVleet",
  "Kawhi Leonard",
  "Payton Pritchard",
  "Michael Cooper",
  "Mitch Richmond",
  "Serge Ibaka",
  "Tim Duncan",
  "Chris Mullin",
  "Zydrunas Ilgauskas",
  "Malik Monk",
  "Ja Morant",
  "Shawn Marion",
  "Mario Chalmers",
  "Jalen Rose",
  "Grayson Allen",
  "Damian Lillard",
  "Gerald Wallace",
  "Artis Gilmore",
  "Tony Allen",
  "Mike Bibby",
  "A.C. Green",
  "Darren Collison",
  "Rasheed Wallace",
  "Luol Deng",
  "Paul Millsap",
  "J.J. Redick",
  "Tim Hardaway",
  "James Harden",
  "Michael Jordan",
  "Devin Booker",
  "Andrew Wiggins",
  "Danny Granger",
  "Deron Williams",
  "Rick Barry",
  "Michael Finley",
  "Peja Stojaković",
  "Franz Wagner",
  "Amen Thompson",
  "Jerry West",
  "Shaquille O'Neal",
  "Antawn Jamison",
  "Brandon Roy",
  "Klay Thompson",
  "Jameer Nelson",
  "Derrick Favors",
  "Nicolas Batum",
  "Scottie Barnes",
  "Larry Johnson",
  "Isaiah Stewart",
  "Derrick Coleman",
  "Kemba Walker",
  "George Gervin",
  "Jerami Grant",
  "Lonzo Ball",
  "Otto Porter Jr.",
  "Anfernee Simons",
  "Brook Lopez",
  "Donte DiVincenzo",
  "Bam Adebayo",
  "Caris LeVert",
  "Gilbert Arenas",
  "Jermaine O'Neal",
  "Karl-Anthony Towns",
  "Chris Bosh",
  "Dražen Petrović",
  "Josh Giddey",
  "Mark Price",
  "Andrew Bogut",
  "Elvin Hayes",
  "Thaddeus Young",
  "Onyeka Okongwu",
  "DeMarcus Cousins",
  "Lou Williams",
  "LaMarcus Aldridge",
  "Adrian Dantley",
  "Enes Freedom",
  "Jamal Crawford",
  "P.J. Washington",
  "Brandon Miller",
  "Nikola Jokić",
  "David West",
  "Tyus Jones",
  "Herbert Jones",
  "Bennedict Mathurin",
  "Metta World Peace",
  "Myles Turner",
  "John Collins",
  "Carlos Boozer",
  "Amar'e Stoudemire",
  "Giannis Antetokounmpo",
  "Dave Cowens",
  "Richard Hamilton",
  "Kevin Durant",
  "Isaiah Thomas",
  "Kyle Korver",
  "Robert Parish",
  "Blake Griffin",
  "David Thompson",
  "Jalen Johnson",
  "Duncan Robinson",
  "Dennis Schröder",
  "Goran Dragić",
  "Keegan Murray",
  "Jaylen Brown",
  "JaVale McGee",
  "Dikembe Mutombo",
  "Arvydas Sabonis",
  "John Stockton",
  "Eric Gordon",
  "Sidney Moncrief",
  "Larry Bird",
  "Chris Webber",
  "Manu Ginóbili",
  "Ben Simmons",
  "Kobe Bryant",
  "Jerry Lucas",
  "Brandon Jennings",
  "Lauri Markkanen",
  "Ben Gordon",
  "Dyson Daniels",
  "Cameron Johnson",
  "Jaren Jackson Jr.",
  "Paul George",
  "Dennis Rodman",
  "Ty Lawson",
  "Gary Payton",
  "Marcus Camby",
  "Muggsy Bogues",
  "Bruce Brown",
  "Jabari Smith Jr.",
  "Jayson Tatum",
  "Ricky Rubio",
  "Moses Malone",
  "Alonzo Mourning",
  "Coby White",
  "Cade Cunningham",
  "David Robinson",
  "Darius Garland",
  "Cory Joseph",
  "Greg Monroe",
  "Elgin Baylor",
  "Scottie Pippen",
  "Willis Reed",
  "J.R. Smith",
  "Victor Oladipo",
  "Trae Young",
  "Raymond Felton",
  "Mitchell Robinson",
  "Sam Hauser",
  "Jordan Clarkson",
  "Kenyon Martin",
  "Reggie Miller",
  "Deandre Ayton",
  "Steve Nash",
  "Brandin Podziemski",
  "Bill Russell",
  "Keldon Johnson",
  "Paul Pierce",
  "Zach LaVine",
  "Robert Williams",
  "Roy Hibbert",
  "Karl Malone",
  "Kristaps Porziņģis",
  "Rudy Gobert",
  "Tyson Chandler",
  "Ricky Davis",
  "Tyler Herro",
  "Julius Erving",
  "Paolo Banchero",
  "Boris Diaw",
  "Shawn Kemp",
  "Jae Crowder",
  "Devin Vassell",
  "Clyde Drexler",
  "Rashard Lewis",
  "Joe Johnson",
  "Naz Reid",
  "Wes Unseld",
  "Joakim Noah",
  "Alex English",
  "Immanuel Quickley",
  "Chris Kaman",
  "Gordon Hayward",
  "Ray Allen",
  "Bradley Beal",
  "Anfernee Hardaway",
  "Kyle Lowry",
  "Vlade Divac",
  "Julius Randle",
  "Marc Gasol",
  "Danny Green",
  "Anthony Davis",
  "Zach Randolph",
  "Andrew Bynum",
  "De'Aaron Fox",
  "Dominique Wilkins",
  "Rudy Gay",
  "Pascal Siakam",
  "Austin Reaves",
  "Jamal Murray",
  "Walker Kessler",
  "Monta Ellis",
  "Stephon Castle",
  "Michael Redd",
  "Shai Gilgeous-Alexander",
  "Pau Gasol",
  "Nate Thurmond",
  "Carmelo Anthony",
  "Tyrese Maxey",
  "Bob Pettit",
  "Tayshaun Prince",
  "Isaiah Hartenstein",
  "Ralph Sampson",
  "Anthony Edwards",
  "Vince Carter",
  "Al Horford",
  "Norman Powell",
  "Buddy Hield",
  "Marcus Smart",
  "Miles Bridges",
  "OG Anunoby",
  "Rik Smits",
  "Michael Porter Jr.",
  "Brandon Ingram",
  "Josh Smith",
  "Allan Houston",
  "Jerry Stackhouse",
  "Mike Miller",
  "Joel Embiid",
  "RJ Barrett",
  "Caron Butler",
  "Josh Hart",
  "Raja Bell",
  "Deni Avdija",
  "Dejounte Murray",
  "Dell Curry",
  "Pete Maravich",
  "Stephon Marbury",
  "Alvin Robertson",
  "John Havlicek",
  "Andre Drummond",
  "Trevor Ariza",
  "Derek Fisher",
];

/**
 * Holiday pins: put a fitting player on a holiday's puzzle by swapping them with whoever
 * the shuffle put there. Only pin days that are still in the future (and only swap with a
 * future slot) so no already-played puzzle changes.
 * `index` is the 0-based list index: Daily #N uses index N - 1.
 */
const DAILY_HOLIDAY_PINS = [
  { index: 273, player: 'Kobe Bryant', note: 'Daily #274, Christmas Day 2026-12-25' },
];

/** Swap each pinned player into its slot; whoever was there takes the pinned player's old slot. */
const applyPins = (list, pins) => {
  const out = [...list];
  for (const { index, player } of pins) {
    const from = out.indexOf(player);
    if (from < 0 || index < 0 || index >= out.length || from === index) continue;
    [out[index], out[from]] = [out[from], out[index]];
  }
  return out;
};

/**
 * Change a finished rotation without reshuffling it:
 * - replacements: overwrite a slot (used where the shuffle had a repeat of an earlier answer)
 * - additions: new players appended after the last slot
 * - pins: bring an addition forward into a slot; the player it displaces moves to the end
 * Keys are puzzle numbers (Daily #N is on 2026-03-26 plus N days). Only touch future puzzles.
 */
export const updateRotation = (list, { replacements, additions, pins }) => {
  const out = [...list];
  for (const [number, player] of Object.entries(replacements)) out[Number(number) - 1] = player;
  return applyPins(
    [...out, ...additions],
    Object.entries(pins).map(([number, player]) => ({ index: Number(number) - 1, player }))
  );
};

// 2026-27 season update. These slots repeated a player already used earlier in the list.
const DAILY_REPLACEMENTS = {
  298: 'Cooper Flagg',
  308: 'Jaden McDaniels',
  309: 'Ivica Zubac',
  355: 'Donovan Clingan',
};

const ADDED_DAILY_PLAYERS = [
  'Dylan Harper',
  'Nickeil Alexander-Walker',
  'Aaron Gordon',
  'VJ Edgecombe',
  'Jonathan Kuminga',
  'Ayo Dosunmu',
  'Cedric Coward',
  'Andrew Nembhard',
  'Luguentz Dort',
  'Zach Edey',
  "De'Andre Hunter",
  'Jared McCain',
  'Rui Hachimura',
  'Matas Buzelis',
  'Alex Sarr',
  'Ace Bailey',
  'Zaccharie Risacher',
  // 2026-27 rookies
  'AJ Dybantsa',
  'Darius Acuff Jr.',
  'Darryn Peterson',
  'Cameron Boozer',
];

// Bring some of the additions forward so they show up this season.
const DAILY_PINS = {
  288: 'Nickeil Alexander-Walker',
  320: 'Dylan Harper',
  328: 'Aaron Gordon',
  338: 'Ayo Dosunmu',
  349: 'VJ Edgecombe',
  359: 'Jonathan Kuminga',
  367: 'Cedric Coward',
  375: 'Andrew Nembhard',
};

export const DAILY_PLAYERS = updateRotation(
  applyPins(
    shuffleDeterministic(BASE_DAILY_PLAYERS, `${ROTATION_SHUFFLE_SEED_EPOCH}-${ROTATION_SHUFFLE_VERSION}-daily`),
    DAILY_HOLIDAY_PINS
  ),
  { replacements: DAILY_REPLACEMENTS, additions: ADDED_DAILY_PLAYERS, pins: DAILY_PINS }
);

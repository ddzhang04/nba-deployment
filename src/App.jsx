import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import './NBAGuessGame.css'; // Import the CSS file
import './theme-modern.css';
import './ui/polish.css';
import { FloatingTip, MotionLayer, ResultsModal, ToastStack } from './ui/Polish';
import { BREAKDOWN_TIPS, useToasts } from './ui/polishHelpers';
import { NBA_ALL_STAR_NAMES, isAllStarPlayerName } from './data/allStarPlayers';
import { DAILY_PLAYERS, getISODateForDailyIndexFromEpoch, getDailyPuzzleDayIndex } from './data/dailyPlayers';
import { BALL_KNOWLEDGE_DAILY_PLAYERS } from './data/ballKnowledgeDailyPlayers';
import { guessCountFromMantleCompletionEntry } from './lib/mantleMerge';
import { foldPlayerName, hasYearSuffix, playerForAlias, playersWithAliasLike } from './lib/playerNames';

/**
 * Part of every localStorage key. Changing it WIPES players' saved progress, streaks and history,
 * so leave it alone for data or app updates: cached scores use DATA_VERSION below instead.
 */
const STORAGE_RESET_VERSION = 'v18';
const mantleStorageKey = (k) => `${k}-${STORAGE_RESET_VERSION}`;
const DAILY_COMPLETIONS_KEY = mantleStorageKey('nba-mantle-daily-completions');
const BALL_KNOWLEDGE_DAILY_KEY = mantleStorageKey('nba-mantle-ball-knowledge-daily');
/** Unfinished Daily / Hardcore runs, one slot per mode and puzzle: { 'daily-278': draft, ... }. */
const UNFINISHED_DRAFTS_KEY = mantleStorageKey('nba-mantle-unfinished-dailies');
/** Before v1.1 there was a single slot for all puzzles. Only read to move it into the slots above. */
const LEGACY_DRAFT_KEY = mantleStorageKey('nba-mantle-daily-hardcore-in-progress');
/** Past day open in this tab (sessionStorage), so a reload can return to an unfinished past puzzle. */
const SELECTED_PAST_DAY_KEY = mantleStorageKey('nba-mantle-selected-past-day');

/** Header label, from "version" in package.json (see vite.config.js). */
const APP_VERSION = __APP_VERSION__;
/** Fingerprint of the player data, scoring code and daily lists, made at build time (see vite.config.js). */
const DATA_VERSION = __DATA_VERSION__;
/** Season note in the header. Update both when api/_data gets new data. */
const DATA_STATUS = { season: '2026-2027', asOf: 'Dec 29, 2026' };

// Values computed from the player data. Their keys carry DATA_VERSION, so new data never shows old values.
const DATA_CACHE_PREFIXES = ['nba-mantle-players-cache', 'nba-mantle-players-data-cache', 'nba-mantle-daily-ceiling'];
const dataCacheKey = (k) => mantleStorageKey(`${k}-${DATA_VERSION}`);

/** Drop cached lists and ceilings from other data versions. Never touches progress, streaks or history. */
const removeOutdatedDataCaches = () => {
  try {
    const currentSuffix = dataCacheKey('');
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && DATA_CACHE_PREFIXES.some((p) => k.startsWith(`${p}-`)) && !k.endsWith(currentSuffix)) {
        localStorage.removeItem(k);
      }
    }
  } catch {}
};

const normalizeKnownPlayerAnswer = (value) => {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (/^bonyell\s+marshall$/i.test(raw)) return 'Donyell Marshall';
  if (/^donyell\s+marshell$/i.test(raw)) return 'Donyell Marshall';
  return raw;
};

const parseCompletionMapFromStorageRaw = (raw) => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out = {};
    for (const [num, val] of Object.entries(parsed)) {
      const canonicalDate = (() => {
        const n = Number(num);
        if (!Number.isFinite(n) || n < 1) return '';
        return getISODateForDailyIndexFromEpoch(n - 1);
      })();
      if (typeof val === 'string') {
        out[num] = { date: canonicalDate || val, completedAt: '', guesses: null, guessHistory: [], won: true, answer: '', top5: [] };
      } else {
        const arr = Array.isArray(val?.guessHistory) ? val.guessHistory : [];
        const top5 = Array.isArray(val?.top5) ? val.top5 : [];
        out[num] = {
          date: (typeof val?.date === 'string' && val.date.trim()) || canonicalDate || '',
          completedAt: val?.completedAt ?? '',
          guesses: val?.guesses ?? null,
          guessHistory: arr,
          won: val?.won !== false,
          answer: normalizeKnownPlayerAnswer(val?.answer),
          top5,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
};

const readCompletionMapFromLocalStorageKey = (storageKey) => {
  try {
    return parseCompletionMapFromStorageRaw(localStorage.getItem(storageKey));
  } catch {
    return {};
  }
};

const readDailyCompletionsFromLocalStorage = (storageKey) => readCompletionMapFromLocalStorageKey(storageKey);

const readBallKnowledgeDailyFromLocalStorage = (storageKey) => {
  try {
    return parseCompletionMapFromStorageRaw(localStorage.getItem(storageKey));
  } catch {
    return {};
  }
};

// Daily # uses the shared calendar timezone (America/New_York),
// so rollover happens at midnight in Boston/ET.
// Keep gameplay pinned to the existing puzzle rollout.
const DAILY_PUZZLE_INDEX_OFFSET = -1;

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

const MANTLE_IN_PROGRESS_DRAFT_VERSION = 1;

/** Validated in-progress Daily / Hardcore daily draft (null if invalid). */
const parseMantleInProgressDraft = (o) => {
  try {
    if (!o || typeof o !== 'object') return null;
    if (Number(o.v) !== MANTLE_IN_PROGRESS_DRAFT_VERSION) return null;
    if (o.mode !== 'daily' && o.mode !== 'ballKnowledgeDaily') return null;
    const idx = Number(o.activeDailyIndex);
    if (!Number.isFinite(idx) || idx < 0) return null;
    const dn = Number(o.dailyNumber);
    if (!Number.isFinite(dn) || dn < 1 || dn !== idx + 1) return null;
    if (!Array.isArray(o.guessHistory)) return null;
    const gc = Number(o.guessCount);
    if (!Number.isFinite(gc) || gc < 0) return null;
    return {
      mode: o.mode,
      activeDailyIndex: idx,
      dailyNumber: dn,
      guessHistory: o.guessHistory,
      guessCount: gc,
      targetPlayer: typeof o.targetPlayer === 'string' ? o.targetPlayer : '',
      targetMaxSimilar: typeof o.targetMaxSimilar === 'number' && Number.isFinite(o.targetMaxSimilar) ? o.targetMaxSimilar : null,
      prefetchedTargetTop5: Array.isArray(o.prefetchedTargetTop5) ? o.prefetchedTargetTop5 : [],
      prefetchedTargetTop5For:
        typeof o.prefetchedTargetTop5For === 'string' ? o.prefetchedTargetTop5For : null,
      // Missing in drafts saved before v1.1, which means "scored with older data".
      dataVersion: typeof o.dataVersion === 'string' ? o.dataVersion : '',
    };
  } catch {
    return null;
  }
};

const MAX_UNFINISHED_DRAFTS = 10;
const draftSlot = (mode, dailyNumber) => `${mode}-${dailyNumber}`;

const readUnfinishedDrafts = () => {
  try {
    const slots = JSON.parse(localStorage.getItem(UNFINISHED_DRAFTS_KEY));
    return slots && typeof slots === 'object' && !Array.isArray(slots) ? slots : {};
  } catch {
    return {};
  }
};

/** Saved unfinished run for one puzzle, or null when there is none (or it has no guesses). */
const readDraft = (mode, dailyNumber) => {
  const d = parseMantleInProgressDraft(readUnfinishedDrafts()[draftSlot(mode, dailyNumber)]);
  return d && d.mode === mode && d.dailyNumber === dailyNumber && d.guessHistory.length > 0 ? d : null;
};

/** Save one run in its own slot, keeping only the most recently played ones. Returns false if storage failed. */
const writeDraft = (draft) => {
  try {
    const slots = { ...readUnfinishedDrafts(), [draftSlot(draft.mode, draft.dailyNumber)]: draft };
    const newestFirst = Object.entries(slots).sort(([, a], [, b]) =>
      String(b?.savedAt || '').localeCompare(String(a?.savedAt || ''))
    );
    localStorage.setItem(
      UNFINISHED_DRAFTS_KEY,
      JSON.stringify(Object.fromEntries(newestFirst.slice(0, MAX_UNFINISHED_DRAFTS)))
    );
    return true;
  } catch {
    return false;
  }
};

const removeDraft = (mode, dailyNumber) => {
  try {
    const slots = readUnfinishedDrafts();
    delete slots[draftSlot(mode, dailyNumber)];
    if (Object.keys(slots).length > 0) localStorage.setItem(UNFINISHED_DRAFTS_KEY, JSON.stringify(slots));
    else localStorage.removeItem(UNFINISHED_DRAFTS_KEY);
  } catch {}
};

/**
 * Distinguish in-progress saved rows (won=false, no stored answer yet) from reveal (won=false + answer).
 * Without this, partial runs look like "already played" and completion restore opens the reveal screen.
 */
const isMantleCompletionInProgress = (entry) => {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.won !== false) return false;
  const ans = typeof entry.answer === 'string' ? entry.answer.trim() : '';
  if (ans !== '') return false;
  const gh = Array.isArray(entry.guessHistory) ? entry.guessHistory.length : 0;
  return gh > 0;
};

/** Move the single pre-v1.1 draft into its puzzle's slot (today's puzzle if it doesn't say which one). */
const migrateLegacyDraft = (todayDailyIndex, todayYmd) => {
  try {
    const raw = localStorage.getItem(LEGACY_DRAFT_KEY);
    if (raw == null) return;
    let old = null;
    try {
      old = JSON.parse(raw);
    } catch {}
    const guessHistory = Array.isArray(old?.guessHistory) ? old.guessHistory.filter((g) => g?.name) : [];
    if (guessHistory.length > 0) {
      const mode = old.mode === 'ballKnowledgeDaily' ? 'ballKnowledgeDaily' : 'daily';
      const known = parseMantleInProgressDraft(old);
      const activeDailyIndex = known && known.activeDailyIndex <= todayDailyIndex ? known.activeDailyIndex : todayDailyIndex;
      const dailyNumber = activeDailyIndex + 1;
      const finished = readCompletionMapFromLocalStorageKey(
        mode === 'daily' ? DAILY_COMPLETIONS_KEY : BALL_KNOWLEDGE_DAILY_KEY
      )[String(dailyNumber)];
      const existing = readDraft(mode, dailyNumber);
      const keepOld =
        (!finished || isMantleCompletionInProgress(finished)) &&
        (!existing || guessHistory.length > existing.guessHistory.length);
      if (keepOld) {
        const saved = writeDraft({
          ...old,
          v: MANTLE_IN_PROGRESS_DRAFT_VERSION,
          mode,
          activeDailyIndex,
          dailyNumber,
          guessHistory,
          guessCount: Number.isFinite(Number(old.guessCount)) ? Math.max(Number(old.guessCount), guessHistory.length) : guessHistory.length,
        });
        if (!saved) return; // storage full: leave the old slot so nothing is lost
        // They were on a past day today: open that day again, as the old version did.
        if (mode === 'daily' && dailyNumber !== todayDailyIndex + 1 && getYmdInTimeZone(new Date(old.savedAt), 'America/New_York') === todayYmd) {
          sessionStorage.setItem(SELECTED_PAST_DAY_KEY, JSON.stringify({ index: activeDailyIndex, on: todayYmd }));
        }
      }
    }
    localStorage.removeItem(LEGACY_DRAFT_KEY);
  } catch {}
};

/** Day index to open on page load: the past day this tab was on if it has an unfinished run, else null (today). */
const getPastDayToReopen = () => {
  const now = new Date();
  const todayIndex = getDailyPuzzleDayIndex(now, DAILY_PUZZLE_INDEX_OFFSET);
  const todayYmd = getYmdInTimeZone(now, 'America/New_York');
  migrateLegacyDraft(todayIndex, todayYmd);
  try {
    const { index, on } = JSON.parse(sessionStorage.getItem(SELECTED_PAST_DAY_KEY)) || {};
    if (on === todayYmd && Number.isInteger(index) && index < todayIndex && readDraft('daily', index + 1)) return index;
  } catch {}
  return null;
};

const getPastDailyStatusLabel = (entry) => {
  if (!entry || typeof entry !== 'object') return 'not played';
  if (isMantleCompletionInProgress(entry)) {
    const guesses = guessCountFromMantleCompletionEntry(entry);
    return Number.isFinite(guesses) && guesses > 0
      ? `in progress (${guesses} guess${guesses === 1 ? '' : 'es'})`
      : 'in progress';
  }
  if (entry?.won !== false) return `✓ ${entry?.guesses ?? '?'} guesses`;
  return 'revealed';
};

const STREAK_REWARD_TIERS = [
  { streak: 30, id: 'legend', frame: '30-day streak badge', flair: 'GOAT Aura', color: '#f43f5e', emoji: '👑' },
  { streak: 14, id: 'allstar', frame: '14-day streak badge', flair: 'Clutch Flame', color: '#a855f7', emoji: '🌟' },
  { streak: 7, id: 'starter', frame: '7-day streak badge', flair: 'Hot Hand', color: '#3b82f6', emoji: '🔥' },
  { streak: 3, id: 'rookie', frame: '3-day streak badge', flair: 'Rising', color: '#10b981', emoji: '✨' },
];

const getStreakRewardTier = (streak) => {
  const s = Number(streak) || 0;
  return STREAK_REWARD_TIERS.find((tier) => s >= tier.streak) || null;
};

const getUnlockedStreakRewardTiers = (streak) => {
  const s = Number(streak) || 0;
  return STREAK_REWARD_TIERS.filter((tier) => s >= tier.streak).reverse();
};

const buildSparklinePoints = (scores, width = 220, height = 64, padding = 6) => {
  const values = Array.isArray(scores) ? scores.filter((n) => Number.isFinite(Number(n))).map(Number) : [];
  if (values.length === 0) return '';
  if (values.length === 1) {
    const y = height - padding - ((values[0] / 100) * (height - padding * 2));
    return `${padding},${y.toFixed(2)} ${(width - padding).toFixed(2)},${y.toFixed(2)}`;
  }
  const innerW = width - padding * 2;
  const innerH = height - padding * 2;
  return values
    .map((v, i) => {
      const x = padding + (i / Math.max(1, values.length - 1)) * innerW;
      const y = height - padding - ((Math.max(0, Math.min(100, v)) / 100) * innerH);
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
};

const computePostGameInsights = ({ history }) => {
  const rows = Array.isArray(history) ? history : [];
  const scores = rows
    .map((g) => Number(g?.score))
    .filter((s) => Number.isFinite(s))
    .map((s) => Math.max(0, Math.min(100, s)));
  if (scores.length === 0) return null;
  const start = scores[0];
  const end = scores[scores.length - 1];
  let bestLeap = 0;
  let bestLeapAt = null;
  for (let i = 1; i < scores.length; i++) {
    const leap = scores[i] - scores[i - 1];
    if (leap > bestLeap) {
      bestLeap = leap;
      bestLeapAt = i + 1;
    }
  }
  return {
    scores,
    sparklinePoints: buildSparklinePoints(scores),
    startScore: start,
    endScore: end,
    trendDelta: end - start,
    bestLeap,
    bestLeapAt,
  };
};

/** Player photo, or an outline silhouette when there is no photo or it fails to load. */
const PlayerAvatar = ({ name, src, pos, size, radius }) => {
  const [failedSrc, setFailedSrc] = useState(null);
  if (src && src !== failedSrc) {
    return (
      <img
        src={src}
        alt={`${name} headshot`}
        loading="lazy"
        decoding="async"
        onError={() => setFailedSrc(src)}
        // pos keeps the face in the square crop; without one, crop near the top.
        style={{ width: size, height: size, borderRadius: radius, objectFit: 'cover', objectPosition: pos || '50% 10%', flexShrink: 0 }}
      />
    );
  }

  const label = String(name || '').trim() ? `No photo: ${String(name).trim()}` : 'Player silhouette';
  const s = Math.max(12, Math.round(size * 0.52));
  return (
    <div
      role="img"
      aria-label={label}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        background: 'rgba(59, 130, 246, 0.14)',
        border: '1px solid rgba(59, 130, 246, 0.32)',
        display: 'grid',
        placeItems: 'center',
        flexShrink: 0,
        overflow: 'hidden',
        color: 'rgba(148, 163, 184, 0.85)',
      }}
    >
      <svg
        width={s}
        height={s}
        viewBox="0 0 48 48"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        {/* Outline-only bust when no headshot (empty silhouette) */}
        <circle
          cx="24"
          cy="17"
          r="10.25"
          stroke="currentColor"
          strokeWidth="2"
          opacity="0.72"
        />
        <path
          d="M9.5 45.5c1.2-8.8 7.8-15.2 14.5-15.2s13.3 6.4 14.5 15.2"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          opacity="0.72"
        />
      </svg>
    </div>
  );
};

const NBAGuessGame = () => {
  const [targetPlayer, setTargetPlayer] = useState('');
  const [guess, setGuess] = useState('');
  const [guessHistory, setGuessHistory] = useState([]);
  const [gameWon, setGameWon] = useState(false);
  const [guessCount, setGuessCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [top5Players, setTop5Players] = useState([]);
  const [showAnswer, setShowAnswer] = useState(false);
  const [allPlayers, setAllPlayers] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(-1);
  const [gameMode, setGameMode] = useState('daily');
  const [filteredPlayers, setFilteredPlayers] = useState([]);
  const [playersData, setPlayersData] = useState({});
  const [showHowToPlay, setShowHowToPlay] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [showSecondaryPanel, setShowSecondaryPanel] = useState(false);
  const [showMoreGames, setShowMoreGames] = useState(false);
  const { toasts, pushToast, dismissToast } = useToasts();
  const [showResultsModal, setShowResultsModal] = useState(false);
  const [playerImagesMap, setPlayerImagesMap] = useState({}); // normalized key -> { id, imageUrl }
  const [targetMaxSimilar, setTargetMaxSimilar] = useState(null);
  const [prefetchedTargetTop5, setPrefetchedTargetTop5] = useState([]); // top_5 for current target (prefetched)
  const [prefetchedTargetTop5Loading, setPrefetchedTargetTop5Loading] = useState(false);
  const [prefetchedTargetTop5For, setPrefetchedTargetTop5For] = useState(null); // playerName the prefetched top5 belongs to
  const [confirmAction, setConfirmAction] = useState(null); // 'reveal' | 'newGame' | null

  const key = mantleStorageKey;
  // Data version the scores in guessHistory came from. Differs from DATA_VERSION only after
  // restoring a run started before a data update, until those guesses are scored again.
  const [guessScoresVersion, setGuessScoresVersion] = useState(DATA_VERSION);

  const bestPrevRef = useRef(null);
  const fetchDailyCeilingRef = useRef(() => {});
  const guessSectionRef = useRef(null);
  const guessInputRef = useRef(null);
  const guessHistoryEndRef = useRef(null);
  const postGamePanelScrollRef = useRef(null);
  const pulseGuessCardRef = useRef(null);
  const [bestSoFar, setBestSoFar] = useState(null);
  const [bestDelta, setBestDelta] = useState(null);

  const [nextDailyCountdown, setNextDailyCountdown] = useState(null);
  // Forces periodic re-renders so daily # updates promptly at the rollover moment
  // (even if no other state changes happen right at midnight).
  const [nowTs, setNowTs] = useState(() => Date.now());

  const [showDailyHistoryPanel, setShowDailyHistoryPanel] = useState(() => {
    try {
      const raw = localStorage.getItem(key('nba-mantle-ui-show-daily-history'));
      if (raw === '0') return false;
      if (raw === '1') return true;
      return true;
    } catch {
      return true;
    }
  });
  const [showHardcoreHistoryPanel, setShowHardcoreHistoryPanel] = useState(() => {
    try {
      const raw = localStorage.getItem(key('nba-mantle-ui-show-hardcore-history'));
      if (raw === '0') return false;
      if (raw === '1') return true;
      return true;
    } catch {
      return true;
    }
  });
  const [shakeInput, setShakeInput] = useState(false);
  const [pulseGuessName, setPulseGuessName] = useState(null);
  const [confettiBurstId, setConfettiBurstId] = useState(null);
  const [guessHistorySort, setGuessHistorySort] = useState('score'); // 'score' | 'chronological'
  const [postGameRightPanelView, setPostGameRightPanelView] = useState('guesses'); // 'guesses' | 'top5'
  const [restoringTop5, setRestoringTop5] = useState(false);

  // Same-origin /api: scoring, player lists and daily guess/reveal/ceiling all run in this
  // app's own serverless functions (daily answers stay off the client).
  const SECURE_API_BASE = useMemo(() => {
    try {
      const fromEnv = typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_ORIGIN;
      if (fromEnv) return `${String(fromEnv).replace(/\/$/, '')}/api`;
      if (typeof window !== 'undefined' && window.location?.origin) {
        return `${window.location.origin}/api`;
      }
    } catch {}
    return '/api';
  }, []);
  const API_BASE = SECURE_API_BASE;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fetchWithTimeout = async (url, options = {}, timeoutMs = 15000) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      return res;
    } finally {
      clearTimeout(timeout);
    }
  };
  const fetchJsonWithRetry = async (url, options = {}, { timeoutMs = 15000, retries = 1, retryDelayMs = 600 } = {}) => {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetchWithTimeout(url, options, timeoutMs);
        if (!res.ok) {
          let detail = '';
          const finalStatus = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
          try {
            const body = await res.json();
            const err = body?.error ? String(body.error) : '';
            const det = body?.details ? String(body.details) : '';
            const hint = body?.hint ? String(body.hint) : '';
            detail = [err, det && det !== err ? det : '', hint].filter(Boolean).join(' · ');
          } catch {
            try {
              detail = await res.text();
            } catch {}
          }
          const httpErr = new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
          httpErr.status = res.status;
          httpErr.final = finalStatus;
          throw httpErr;
        }
        return await res.json();
      } catch (e) {
        lastErr = e;
        if (attempt < retries && !e?.final) {
          await sleep(retryDelayMs);
          continue;
        }
      }
    }
    throw lastErr || new Error('Request failed');
  };

  const resetAllLocalDataNow = () => {
    try {
      // Remove all keys we own, across versions, plus the reset marker.
      const markerKey = 'nba-mantle-storage-reset-marker';
      const testerKey = 'nba-mantle-tester';
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (!k) continue;
        // Preserve tester flag so you can repeatedly reset while staying in tester mode.
        if (k === markerKey || (k.startsWith('nba-mantle-') && k !== testerKey)) {
          localStorage.removeItem(k);
        }
      }
    } catch {}
    try { sessionStorage.clear(); } catch {}
    // Hard reload so React state can't keep stale data
    try { window.location.reload(); } catch {}
  };

  // Cache player name list locally so the UI feels instant on repeat visits.
  // We still refresh from the API in the background.
  const PLAYERS_CACHE_KEY = dataCacheKey('nba-mantle-players-cache');
  const PLAYERS_CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
  const readPlayersCache = () => {
    try {
      const raw = localStorage.getItem(PLAYERS_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed?.players)) return null;
      if (typeof parsed?.ts !== 'number') return null;
      if (Date.now() - parsed.ts > PLAYERS_CACHE_TTL_MS) return null;
      return parsed.players;
    } catch {
      return null;
    }
  };
  const writePlayersCache = (players) => {
    try {
      localStorage.setItem(PLAYERS_CACHE_KEY, JSON.stringify({ ts: Date.now(), players }));
    } catch {}
  };

  // Cache full players_data locally (this can be large / slower to download).
  // This makes Classic/Easy filtering fast while the fresh copy downloads.
  const PLAYERS_DATA_CACHE_KEY = dataCacheKey('nba-mantle-players-data-cache');
  const PLAYERS_DATA_CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
  const readPlayersDataCache = () => {
    try {
      const raw = localStorage.getItem(PLAYERS_DATA_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed?.data !== 'object' || parsed.data === null) return null;
      if (typeof parsed?.ts !== 'number') return null;
      if (Date.now() - parsed.ts > PLAYERS_DATA_CACHE_TTL_MS) return null;
      return parsed.data;
    } catch {
      return null;
    }
  };
  const writePlayersDataCache = (data) => {
    try {
      localStorage.setItem(PLAYERS_DATA_CACHE_KEY, JSON.stringify({ ts: Date.now(), data }));
    } catch {}
  };

  // Fallback modern NBA players (only used if API loading fails)
  const modernPlayers = [
    'LeBron James', 'Stephen Curry', 'Kevin Durant', 'Giannis Antetokounmpo',
    'Luka Dončić', 'Jayson Tatum', 'Joel Embiid', 'Nikola Jokić', 'Damian Lillard',
    'Jimmy Butler', 'Kawhi Leonard', 'Anthony Davis', 'Russell Westbrook',
    'James Harden', 'Chris Paul', 'Klay Thompson', 'Draymond Green',
    'Paul George', 'Kyrie Irving', 'Bradley Beal', 'Devin Booker',
    'Donovan Mitchell', 'Ja Morant', 'Trae Young', 'Zion Williamson',
    'Pascal Siakam', 'Bam Adebayo', 'Jaylen Brown', 'Tyler Herro'
  ];

  const getDailyPlayerForIndex = (index) =>
    DAILY_PLAYERS[index % DAILY_PLAYERS.length] ?? DAILY_PLAYERS[0];
  const getBallKnowledgeDailyPlayer = (index) =>
    BALL_KNOWLEDGE_DAILY_PLAYERS[index % BALL_KNOWLEDGE_DAILY_PLAYERS.length] ?? BALL_KNOWLEDGE_DAILY_PLAYERS[0];
  const getResolvedAnswerForModeIndex = (mode, index) => {
    if (mode === 'ballKnowledgeDaily' || mode === 'hardcore') return getBallKnowledgeDailyPlayer(index);
    if (mode === 'daily') return getDailyPlayerForIndex(index);
    return '';
  };

  // Allow playing a past daily by selecting a specific day index.
  // This affects Daily + Hardcore Daily (same calendar).
  const PAST_DAILY_PAGE_SIZE = 30;
  const [selectedDailyIndexOverride, setSelectedDailyIndexOverride] = useState(getPastDayToReopen); // number | null
  const [showPastDailyPicker, setShowPastDailyPicker] = useState(false);
  const [pastDailyPickerOffset, setPastDailyPickerOffset] = useState(0);
  const todayDailyIndex = getDailyPuzzleDayIndex(new Date(nowTs), DAILY_PUZZLE_INDEX_OFFSET);
  useEffect(() => {
    if (!showPastDailyPicker) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [showPastDailyPicker]);
  const todayYmdNY = getYmdInTimeZone(new Date(nowTs), 'America/New_York');
  // Seasonal theme: Dec 20 - Jan 1 (New York date). ?holiday=xmas / ?holiday=off override for testing.
  const holidayTheme = useMemo(() => {
    let forced = null;
    try {
      forced = new URLSearchParams(window.location.search).get('holiday');
    } catch {
      forced = null;
    }
    if (forced === 'off') return null;
    if (forced === 'xmas') return 'xmas';
    const md = String(todayYmdNY || '').slice(5);
    if (!md) return null;
    return md >= '12-20' || md <= '01-01' ? 'xmas' : null;
  }, [todayYmdNY]);
  const isChristmasDay = String(todayYmdNY || '').slice(5) === '12-25';
  const lastTodayYmdNYRef = useRef(null);
  useEffect(() => {
    if (!todayYmdNY) return;
    const prev = lastTodayYmdNYRef.current;
    lastTodayYmdNYRef.current = todayYmdNY;
    // If user had selected a past day, clear it when the live rollover day changes.
    // This prevents "Daily #2" sticking after midnight.
    if (prev && prev !== todayYmdNY && selectedDailyIndexOverride != null) {
      setSelectedDailyIndexOverride(null);
      setShowPastDailyPicker(false);
    }
  }, [todayYmdNY, selectedDailyIndexOverride]);
  const activeDailyIndex =
    (gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') && selectedDailyIndexOverride != null
      ? selectedDailyIndexOverride
      : todayDailyIndex;
  const activeDailyNumber = activeDailyIndex + 1;
  const isPastDailySelected = activeDailyIndex !== todayDailyIndex;
  const isDailyGame = gameMode === 'daily' || gameMode === 'ballKnowledgeDaily';
  const activeSlot = isDailyGame ? draftSlot(gameMode, activeDailyNumber) : gameMode;
  /** Latest puzzle on screen, so slow API replies for another puzzle can be ignored. */
  const activeSlotRef = useRef(activeSlot);
  activeSlotRef.current = activeSlot;

  useEffect(() => {
    try {
      if (selectedDailyIndexOverride == null) sessionStorage.removeItem(SELECTED_PAST_DAY_KEY);
      else sessionStorage.setItem(SELECTED_PAST_DAY_KEY, JSON.stringify({ index: selectedDailyIndexOverride, on: todayYmdNY }));
    } catch {}
  }, [selectedDailyIndexOverride, todayYmdNY]);


  const formatHMS = useCallback((ms) => {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }, []);

  const getISODateForDailyIndex = (index) => getISODateForDailyIndexFromEpoch(index);
  const getDisplayDateForDailyIndex = (index) => getISODateForDailyIndex(index - DAILY_PUZZLE_INDEX_OFFSET);

  const computeDailyStats = (completions, todayIdx) => {
    const entries = Object.entries(completions || {});
    const totalPlayed = entries.length;

    const wonEntries = entries
      .map(([num, entry]) => ({ num: Number(num), entry }))
      .filter(({ num }) => Number.isFinite(num) && num > 0)
      .filter(({ entry }) => typeof entry === 'object' && entry != null && entry?.won !== false && entry?.guesses != null);

    const wins = wonEntries.length;
    const avgGuesses =
      wins > 0
        ? wonEntries.reduce((sum, { entry }) => sum + (Number(entry.guesses) || 0), 0) / wins
        : null;

    const reveals = entries.filter(([, entry]) => typeof entry === 'object' && entry != null && entry?.won === false).length;

    const isLiveWin = (num, entry) => {
      if (!Number.isFinite(num) || num <= 0) return false;
      if (!(typeof entry === 'object' && entry != null && entry?.won !== false)) return false;
      const completedAt = entry?.completedAt ?? '';
      if (typeof completedAt !== 'string' || !completedAt) return false;
      // IMPORTANT: compare using the puzzle timezone (ET), not UTC.
      // ISO timestamps are stored in UTC (`Z`), so slicing YYYY-MM-DD can incorrectly
      // shift late-evening ET solves into the next day and break streaks.
      const completedDate = getYmdInTimeZone(new Date(completedAt), 'America/New_York');
      if (!completedDate) return false;

      // Compare against the *live puzzle calendar day*, not the displayed/stored date.
      // If dailyNumber = num corresponds to dayIndex = num-1, then live day for that index is:
      // liveDayIndex = (num - 1) - DAILY_PUZZLE_INDEX_OFFSET
      const liveDayIndex = (num - 1) - DAILY_PUZZLE_INDEX_OFFSET;
      const liveDate = getISODateForDailyIndex(liveDayIndex);
      return completedDate === liveDate;
    };

    const todayEntry = (() => {
      const num = todayIdx + 1;
      return completions?.[String(num)];
    })();
    const hasLiveWonToday = isLiveWin(todayIdx + 1, todayEntry);
    const hasLiveRevealToday = typeof todayEntry === 'object' && todayEntry != null && todayEntry?.won === false;

    let currentStreak = 0;
    if (!hasLiveRevealToday) {
      const streakStartIdx = hasLiveWonToday ? todayIdx : todayIdx - 1;
      for (let idx = streakStartIdx; idx >= 0; idx--) {
        const num = idx + 1;
        const e = completions?.[String(num)];
        if (!isLiveWin(num, e)) break;
        currentStreak++;
      }
    }

    let maxStreak = 0;
    let run = 0;
    for (let idx = 0; idx <= todayIdx; idx++) {
      const num = idx + 1;
      const e = completions?.[String(num)];
      if (isLiveWin(num, e)) {
        run++;
        if (run > maxStreak) maxStreak = run;
      } else {
        run = 0;
      }
    }

    const recent = [];
    const start = Math.max(0, todayIdx - 9);
    for (let idx = start; idx <= todayIdx; idx++) {
      const num = idx + 1;
      const e = completions?.[String(num)];
      const guesses = typeof e === 'object' && e != null && e?.won !== false ? Number(e?.guesses) : null;
      recent.push({ num, guesses: Number.isFinite(guesses) ? guesses : null });
    }

    return { totalPlayed, wins, reveals, avgGuesses, currentStreak, maxStreak, recent };
  };

  const getWinsCount = (completions) =>
    Object.values(completions || {}).filter((e) => typeof e === 'object' && e != null && e?.won !== false).length;

  // Next daily puzzle time (ET midnight rollover based on the same daily-number logic).
  const nextDailyRolloverTsRef = useRef(null);
  useEffect(() => {
    const isDailyMode = gameMode === 'daily' || gameMode === 'ballKnowledgeDaily';
    if (!isDailyMode) {
      nextDailyRolloverTsRef.current = null;
      setNextDailyCountdown(null);
      return;
    }

    const computeNextRolloverTs = () => {
      const startMs = Date.now();
      const currentIdx = getDailyPuzzleDayIndex(new Date(startMs), DAILY_PUZZLE_INDEX_OFFSET);

      let low = startMs;
      let high = startMs + 36 * 60 * 60 * 1000; // 36h upper bound

      // If we're somehow very close to a boundary and `high` still matches, extend a bit.
      let safety = 0;
      while (
        safety < 12 &&
        getDailyPuzzleDayIndex(new Date(high), DAILY_PUZZLE_INDEX_OFFSET) === currentIdx
      ) {
        high += 3 * 60 * 60 * 1000; // +3h
        safety++;
      }

      if (getDailyPuzzleDayIndex(new Date(high), DAILY_PUZZLE_INDEX_OFFSET) === currentIdx) return null;

      // Binary search for first moment when the day index changes.
      for (let i = 0; i < 32; i++) {
        const mid = (low + high) / 2;
        const midIdx = getDailyPuzzleDayIndex(new Date(mid), DAILY_PUZZLE_INDEX_OFFSET);
        if (midIdx === currentIdx) low = mid;
        else high = mid;
      }
      return high;
    };

    nextDailyRolloverTsRef.current = computeNextRolloverTs();

    const tick = () => {
      const ts = nextDailyRolloverTsRef.current;
      if (!ts) {
        setNextDailyCountdown(null);
        return;
      }
      const diff = ts - Date.now();
      if (diff <= 0) {
        nextDailyRolloverTsRef.current = computeNextRolloverTs();
        const ts2 = nextDailyRolloverTsRef.current;
        setNextDailyCountdown(ts2 ? formatHMS(ts2 - Date.now()) : null);
        return;
      }
      setNextDailyCountdown(formatHMS(diff));
    };

    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [gameMode, formatHMS, todayDailyIndex]);

  // Tick a lightweight clock while playing daily puzzles so the daily # changes even
  // if the page is left open across midnight.
  useEffect(() => {
    const isDailyMode = gameMode === 'daily' || gameMode === 'ballKnowledgeDaily';
    if (!isDailyMode) return;
    const id = setInterval(() => setNowTs(Date.now()), 15000);
    return () => clearInterval(id);
  }, [gameMode]);

  // Past daily mantles: keyed by daily number, value = { date, completedAt, guesses, guessHistory, won, answer, top5 }
  // Once you play a daily (win or lose), you can't play it again.
  const getDailyCompletionsFromStorage = () => (dailyCompletions || {});
  const saveDailyCompletionToStorage = (dailyNumber, dateStr, guesses = null, guessHistory = [], won = true, answer = '', top5 = []) => {
    const prev = getDailyCompletionsFromStorage();
    const next = { ...prev, [String(dailyNumber)]: { date: dateStr, completedAt: new Date().toISOString(), guesses, guessHistory, won, answer, top5 } };
    return next;
  };

  const [dailyCompletions, setDailyCompletions] = useState(() => ({}));
  const [selectedDailyDetail, setSelectedDailyDetail] = useState(null);
  const [selectedDailyHistoryNum, setSelectedDailyHistoryNum] = useState('');
  // Lock out replaying when there's a finished run (win or reveal). In-progress partials must stay playable.
  const dailyAlreadyPlayed =
    gameMode === 'daily' &&
    dailyCompletions[String(activeDailyNumber)] != null &&
    !isMantleCompletionInProgress(dailyCompletions[String(activeDailyNumber)]);

  const getBallKnowledgeDailyFromStorage = () => (ballKnowledgeDailyCompletions || {});
  const saveBallKnowledgeDailyToStorage = (dailyNumber, dateStr, guesses = null, guessHistory = [], won = true, answer = '', top5 = []) => {
    const prev = getBallKnowledgeDailyFromStorage();
    const next = { ...prev, [String(dailyNumber)]: { date: dateStr, completedAt: new Date().toISOString(), guesses, guessHistory, won, answer, top5 } };
    return next;
  };
  const [ballKnowledgeDailyCompletions, setBallKnowledgeDailyCompletions] = useState(() => ({}));
  const [selectedBallKnowledgeDetail, setSelectedBallKnowledgeDetail] = useState(null);
  const [selectedHardcoreHistoryNum, setSelectedHardcoreHistoryNum] = useState('');
  const ballKnowledgeDailyAlreadyPlayed =
    gameMode === 'ballKnowledgeDaily' &&
    ballKnowledgeDailyCompletions[String(activeDailyNumber)] != null &&
    !isMantleCompletionInProgress(ballKnowledgeDailyCompletions[String(activeDailyNumber)]);
  const hasExtraPanels = Object.keys(dailyCompletions).length > 0 || Object.keys(ballKnowledgeDailyCompletions).length > 0;
  const isPostGameView = gameWon || showAnswer || dailyAlreadyPlayed || ballKnowledgeDailyAlreadyPlayed;

  /** Forget the unfinished run of the puzzle on screen (other days keep theirs). */
  const clearActiveDraft = useCallback(() => removeDraft(gameMode, activeDailyNumber), [gameMode, activeDailyNumber]);

  // Persist partial Daily / Hardcore runs so a refresh keeps guesses (until win/reveal).
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    if (gameWon || showAnswer) return;
    const midRunDespiteDailyPlayed = guessHistory.length > 0 && dailyAlreadyPlayed;
    const midRunDespiteHardcorePlayed = guessHistory.length > 0 && ballKnowledgeDailyAlreadyPlayed;
    // A saved partial row can mark the puzzle "already played" mid-run, so still persist guesses.
    if (gameMode === 'daily' && dailyAlreadyPlayed && !midRunDespiteDailyPlayed) return;
    if (gameMode === 'ballKnowledgeDaily' && ballKnowledgeDailyAlreadyPlayed && !midRunDespiteHardcorePlayed) return;
    if (guessHistory.length === 0) {
      setGuessScoresVersion(DATA_VERSION);
      return;
    }
    writeDraft({
      v: MANTLE_IN_PROGRESS_DRAFT_VERSION,
      mode: gameMode,
      activeDailyIndex,
      dailyNumber: activeDailyNumber,
      guessHistory,
      guessCount,
      targetPlayer,
      targetMaxSimilar,
      prefetchedTargetTop5,
      prefetchedTargetTop5For,
      dataVersion: guessScoresVersion,
      savedAt: new Date().toISOString(),
    });
    // Intentionally omit prefetched top5 deps: they change often; we snapshot them whenever guessHistory updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- prefetchedTargetTop5(For) read from latest render
  }, [
    gameMode,
    activeDailyIndex,
    activeDailyNumber,
    guessHistory,
    guessCount,
    gameWon,
    showAnswer,
    dailyAlreadyPlayed,
    ballKnowledgeDailyAlreadyPlayed,
    targetPlayer,
    targetMaxSimilar,
    guessScoresVersion,
  ]);

  useEffect(() => {
    if (!isPostGameView) {
      setPostGameRightPanelView('guesses');
    }
  }, [isPostGameView]);
  useEffect(() => {
    if (!isPostGameView) return;
    const el = postGamePanelScrollRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      try {
        el.scrollTop = 0;
      } catch {}
    });
  }, [isPostGameView, postGameRightPanelView]);

  useEffect(() => {
    // On storage version migration, wipe legacy keys then start empty. Otherwise rehydrate from
    // localStorage so a reload keeps past results.
    let migrated = false;
    try {
      const markerKey = 'nba-mantle-storage-reset-marker';
      const prevMarker = localStorage.getItem(markerKey);

      if (prevMarker !== STORAGE_RESET_VERSION) {
        migrated = true;
        const oldKeys = [
          'nba-mantle-ui-show-daily-history',
          'nba-mantle-ui-show-hardcore-history',
          'nba-mantle-ui-show-averages',
          'nba-mantle-ui-averages-scope',
          'nba-mantle-analytics-id-v1',
          'nba-mantle-players-cache-v1',
          'nba-mantle-daily-completions-v12',
          'nba-mantle-daily-completions-v13',
          'nba-mantle-ball-knowledge-daily-v1',
          'nba-mantle-ball-knowledge-daily-v13',
          'nba-mantle-favorites-v13',
          'nba-mantle-favorites-v14',
        ];
        for (const k of oldKeys) localStorage.removeItem(k);

        // Clear other known nba-mantle keys from prior versions.
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (!k) continue;
          if (k.startsWith('nba-mantle-') && !k.endsWith(`-${STORAGE_RESET_VERSION}`) && k !== markerKey) {
            localStorage.removeItem(k);
          }
        }

        localStorage.setItem(markerKey, STORAGE_RESET_VERSION);
      }
    } catch {}

    if (migrated) {
      setDailyCompletions({});
      setBallKnowledgeDailyCompletions({});
    } else {
      // Progress lives only on this device: restore past Daily / Hardcore results on load.
      setDailyCompletions(readDailyCompletionsFromLocalStorage(DAILY_COMPLETIONS_KEY));
      setBallKnowledgeDailyCompletions(readBallKnowledgeDailyFromLocalStorage(BALL_KNOWLEDGE_DAILY_KEY));
    }
    removeOutdatedDataCaches();
  }, []);

  const resetPuzzleState = () => {
    setGuess('');
    setGuessHistory([]);
    setGameWon(false);
    setGuessCount(0);
    setError('');
    setTop5Players([]);
    setShowAnswer(false);
    setSuggestions([]);
    setShowSuggestions(false);
    setSelectedSuggestionIndex(-1);
    setBestSoFar(null);
    setBestDelta(null);
  };

  // The puzzle on screen changed (picked another day, switched mode, or midnight passed): empty the
  // board before any effect runs, so its guesses can't be saved under the new puzzle.
  const [boardSlot, setBoardSlot] = useState(activeSlot);
  if (boardSlot !== activeSlot) {
    setBoardSlot(activeSlot);
    resetPuzzleState();
  }

  // Track best score (+delta when it improves).
  useEffect(() => {
    if (!Array.isArray(guessHistory) || guessHistory.length === 0) {
      setBestSoFar(null);
      setBestDelta(null);
      bestPrevRef.current = null;
      return;
    }
    const bestNow = Math.max(...guessHistory.map((g) => (typeof g?.score === 'number' ? g.score : -Infinity)));
    const prevBest = bestPrevRef.current;
    setBestSoFar(bestNow);
    if (typeof prevBest === 'number' && bestNow > prevBest) {
      setBestDelta(bestNow - prevBest);
    } else {
      setBestDelta(null);
    }
    bestPrevRef.current = bestNow;
  }, [guessHistory]);

  const getActiveCompletionEntry = () => {
    if (gameMode === 'daily') return dailyCompletions[String(activeDailyNumber)] ?? null;
    if (gameMode === 'ballKnowledgeDaily') return ballKnowledgeDailyCompletions[String(activeDailyNumber)] ?? null;
    return null;
  };

  const getEndScreenModel = () => {
    const completion = getActiveCompletionEntry();
    const completionWon = typeof completion === 'object' && completion != null ? completion?.won !== false : false;
    const completionGuesses = typeof completion === 'object' && completion != null ? completion?.guesses ?? null : null;
    const completionAnswer = typeof completion === 'object' && completion != null ? completion?.answer ?? '' : '';
    const dailyFallbackAnswer = getResolvedAnswerForModeIndex(gameMode, activeDailyIndex);

    const isDailyMode = gameMode === 'daily' || gameMode === 'ballKnowledgeDaily';
    if (!isDailyMode) {
      if (gameWon) {
        return { state: 'won', answer: targetPlayer, guesses: guessCount, canShare: true, canReveal: false, completionKey: null };
      }
      if (showAnswer) {
        return { state: 'revealed', answer: targetPlayer, guesses: null, canShare: false, canReveal: false, completionKey: null };
      }
      return null;
    }

    if (dailyAlreadyPlayed || ballKnowledgeDailyAlreadyPlayed) {
      if (completionWon) {
        return { state: 'won', answer: completionAnswer || targetPlayer || dailyFallbackAnswer, guesses: completionGuesses, canShare: true, canReveal: false, completionKey: String(activeDailyNumber) };
      }
      return { state: 'revealed', answer: completionAnswer || targetPlayer || dailyFallbackAnswer, guesses: null, canShare: false, canReveal: false, completionKey: String(activeDailyNumber) };
    }

    if (gameWon) {
      return { state: 'won', answer: targetPlayer, guesses: guessCount, canShare: true, canReveal: false, completionKey: null };
    }
    if (showAnswer) {
      return { state: 'revealed', answer: targetPlayer, guesses: null, canShare: false, canReveal: false, completionKey: null };
    }
    return null;
  };

  // Sync daily targets when you pick a past day (this was the main "past mantles" bug).
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    // This puzzle has a saved unfinished run: the restore effect below fills the board, so don't wipe it here.
    if (readDraft(gameMode, activeDailyNumber)) {
      void fetchDailyCeiling();
      return;
    }
    // Keep daily/hardcore answers server-side (prevents casual console peeking).
    setTargetPlayer('');
    resetPuzzleState();
    fetchDailyCeiling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameMode, activeDailyIndex]);

  // Restore in-progress Daily / Hardcore (partial run) after refresh.
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;

    // Live run in memory: never clear the draft from this effect.
    if (guessHistory.length > 0 && !gameWon && !showAnswer) return;

    const playedMap = gameMode === 'daily' ? dailyCompletions : ballKnowledgeDailyCompletions;
    const d = readDraft(gameMode, activeDailyNumber);
    const todayEntry = playedMap?.[String(activeDailyNumber)];
    const todayIsRevealOnly =
      typeof todayEntry === 'object' &&
      todayEntry != null &&
      todayEntry.won === false &&
      !isMantleCompletionInProgress(todayEntry);
    // A saved *reveal* row for today can exist while this tab is still mid-guess.
    // Treat that as "not played" so we restore the draft instead of wiping it.
    let played =
      (gameMode === 'daily' ? dailyAlreadyPlayed : ballKnowledgeDailyAlreadyPlayed) &&
      !(todayIsRevealOnly && d);
    // A saved completion row may be stale (shorter history) vs this tab's draft.
    if (
      played &&
      d &&
      todayEntry &&
      d.guessHistory.length > guessCountFromMantleCompletionEntry(todayEntry)
    ) {
      played = false;
    }

    if (played) {
      clearActiveDraft();
      return;
    }

    if (!d) return;
    // An older partial row saved with at least as many guesses wins (the completion effect below shows it).
    if (isMantleCompletionInProgress(todayEntry) && d.guessHistory.length <= guessCountFromMantleCompletionEntry(todayEntry)) {
      clearActiveDraft();
      return;
    }

    setGuessHistory(d.guessHistory);
    setGuessCount(d.guessCount);
    if (d.targetPlayer) setTargetPlayer(d.targetPlayer);
    else setTargetPlayer('');
    const scoredWithCurrentData = d.dataVersion === DATA_VERSION;
    setGuessScoresVersion(d.dataVersion);
    if (scoredWithCurrentData && typeof d.targetMaxSimilar === 'number') setTargetMaxSimilar(d.targetMaxSimilar);
    else setTargetMaxSimilar(null);
    if (scoredWithCurrentData && d.prefetchedTargetTop5?.length) setPrefetchedTargetTop5(d.prefetchedTargetTop5);
    else setPrefetchedTargetTop5([]);
    setPrefetchedTargetTop5For(scoredWithCurrentData ? d.prefetchedTargetTop5For || null : null);

    void fetchDailyCeilingRef.current?.();
  }, [
    gameMode,
    activeDailyNumber,
    dailyAlreadyPlayed,
    ballKnowledgeDailyAlreadyPlayed,
    dailyCompletions,
    ballKnowledgeDailyCompletions,
    clearActiveDraft,
    guessHistory.length,
    gameWon,
    showAnswer,
  ]);

  // The player data changed while this run was in progress: score its guesses again so they match
  // the current ceiling. Guesses, their order and the count are kept. If a request fails, the old
  // scores stay and the next page load tries again. Finished games keep the scores they ended with.
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    if (guessScoresVersion === DATA_VERSION || guessHistory.length === 0 || gameWon || showAnswer) return;
    let cancelled = false;
    (async () => {
      const rescored = new Map();
      const guessedNames = guessHistory.map((g) => g.name);
      try {
        for (let i = 0; i < guessedNames.length; i += 6) {
          await Promise.all(
            guessedNames.slice(i, i + 6).map(async (name) => {
              try {
                const r = await fetchJsonWithRetry(`${SECURE_API_BASE}/guess`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json; charset=utf-8' },
                  body: JSON.stringify({
                    guess: name,
                    mode: gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily',
                    dailyNumber: activeDailyNumber,
                  }),
                });
                const samePlayer = foldPlayerName(r?.matched_name) === foldPlayerName(playerForAlias(name) || name);
                if (samePlayer && typeof r.score === 'number') rescored.set(name, r);
              } catch (e) {
                if (e?.status !== 400) throw e; // 400: name no longer in the data, keep its old score
              }
            })
          );
          if (cancelled) return;
        }
      } catch {
        return;
      }
      // Only possible if the puzzle's answer itself was changed: take that guess off the board
      // so it can be guessed again for the win (repeat guesses are otherwise ignored).
      const isNowAnswer = (g) => rescored.get(g.name)?.score === 100;
      const removed = guessHistory.filter(isNowAnswer).length;
      if (removed === guessHistory.length) clearActiveDraft(); // empty board: nothing left to restore
      setGuessHistory((prev) =>
        prev
          .filter((g) => !isNowAnswer(g))
          .map((g) => {
            const r = rescored.get(g.name);
            return r ? { ...g, name: r.matched_name, score: r.score, breakdown: r.breakdown || {} } : g;
          })
      );
      if (removed) setGuessCount((prev) => Math.max(0, prev - removed));
      setGuessScoresVersion(DATA_VERSION);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restarts when a guess is added; fetch helpers are stable in behavior
  }, [guessScoresVersion, gameMode, activeDailyNumber, guessHistory.length, gameWon, showAnswer]);

  // If the selected daily is already completed, restore its end-state (including Top 5).
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    const completion = getActiveCompletionEntry();
    const savedAsWon = completion && completion.won !== false;

    const draftForCompletion = readDraft(gameMode, activeDailyNumber);

    // A stale/short saved row may mark today "played" but still in-progress
    // if this tab (or draft) has more guesses than that row, or if a local draft exists before restore runs.
    const inProgress =
      !savedAsWon &&
      !gameWon &&
      !showAnswer &&
      (guessHistory.length > 0 ||
        (draftForCompletion &&
          (!completion ||
            (completion.won === false &&
              draftForCompletion.guessHistory.length >
                guessCountFromMantleCompletionEntry(completion)))));

    if (inProgress) return;

    if (!completion) return;

    const restoredHistory = Array.isArray(completion?.guessHistory) ? completion.guessHistory : [];
    const won = completion?.won !== false;
    setGuessHistory(restoredHistory);
    setGuessCount(typeof completion?.guesses === 'number' ? completion.guesses : restoredHistory.length);

    // Partial in-progress (won=false, no answer yet): keep playing, do not open reveal UI.
    if (isMantleCompletionInProgress(completion)) {
      setGameWon(false);
      setShowAnswer(false);
      void fetchDailyCeilingRef.current?.();
      return;
    }

    setGameWon(won);
    setShowAnswer(!won);

    const top5 = Array.isArray(completion?.top5) ? completion.top5 : [];
    const answerMissing = !completion?.answer;
    const top5Missing = top5.length === 0;
    if (!answerMissing) setTargetPlayer(normalizeKnownPlayerAnswer(completion.answer));
    if (!top5Missing) setTop5Players(top5);
    if (!answerMissing && !top5Missing) return;

    // Fallback: if older saves don't have answer/top5, re-fetch from the server rotation.
    const modeKey = gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily';
    setRestoringTop5(true);
    // Important: protect against async responses from the *previous* daily mode/daily.
    // This prevents showing Daily Top 5 on Hardcore Daily after a quick switch.
    let cancelled = false;
    const modeAtStart = gameMode;
    const activeDailyNumberAtStart = activeDailyNumber;
    (async () => {
      try {
        const result = await fetchJsonWithRetry(
          `${SECURE_API_BASE}/reveal`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ mode: modeKey, dailyNumber: activeDailyNumberAtStart }),
          },
          { timeoutMs: 25000, retries: 1, retryDelayMs: 800 }
        );
        const fetchedTop5 = Array.isArray(result?.top_5) ? result.top_5 : [];
        const fetchedAnswer = typeof result?.answer === 'string' ? result.answer : '';
        if (cancelled) return;
        if (modeAtStart !== gameMode) return;
        if (activeDailyNumberAtStart !== activeDailyNumber) return;
        if (fetchedTop5.length) setTop5Players(fetchedTop5);
        if (fetchedAnswer) setTargetPlayer(fetchedAnswer);

        // Patch missing fields into local history so refreshes always show them.
        if (gameMode === 'daily') {
          setDailyCompletions((prev) => {
            const next = { ...(prev || {}) };
            const cur = next[String(activeDailyNumberAtStart)];
            if (typeof cur === 'object' && cur != null) {
              next[String(activeDailyNumberAtStart)] = {
                ...cur,
                answer: normalizeKnownPlayerAnswer(cur.answer || fetchedAnswer || ''),
                top5: (Array.isArray(cur.top5) && cur.top5.length) ? cur.top5 : fetchedTop5,
              };
              try { localStorage.setItem(DAILY_COMPLETIONS_KEY, JSON.stringify(next)); } catch {}
            }
            return next;
          });
        } else if (gameMode === 'ballKnowledgeDaily') {
          setBallKnowledgeDailyCompletions((prev) => {
            const next = { ...(prev || {}) };
            const cur = next[String(activeDailyNumberAtStart)];
            if (typeof cur === 'object' && cur != null) {
              next[String(activeDailyNumberAtStart)] = {
                ...cur,
                answer: normalizeKnownPlayerAnswer(cur.answer || fetchedAnswer || ''),
                top5: (Array.isArray(cur.top5) && cur.top5.length) ? cur.top5 : fetchedTop5,
              };
              try { localStorage.setItem(BALL_KNOWLEDGE_DAILY_KEY, JSON.stringify(next)); } catch {}
            }
            return next;
          });
        }
      } catch {}
      finally {
        if (!cancelled) setRestoringTop5(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the omitted helpers are recreated every render
  }, [
    gameMode,
    activeDailyNumber,
    dailyAlreadyPlayed,
    ballKnowledgeDailyAlreadyPlayed,
    dailyCompletions,
    ballKnowledgeDailyCompletions,
    guessHistory.length,
    gameWon,
    showAnswer,
  ]);

  // Auto-dismiss confetti after a win.
  useEffect(() => {
    if (!confettiBurstId) return;
    const id = setTimeout(() => setConfettiBurstId(null), 3600);
    return () => clearTimeout(id);
  }, [confettiBurstId]);

  // If a completed Daily was restored without local Top 5, use the already-prefetched Top 5.
  useEffect(() => {
    if (top5Players.length > 0) return;
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    if (!(gameWon || showAnswer || dailyAlreadyPlayed || ballKnowledgeDailyAlreadyPlayed)) return;
    const canUsePrefetched =
      prefetchedTargetTop5For === targetPlayer && Array.isArray(prefetchedTargetTop5) && prefetchedTargetTop5.length > 0;
    if (canUsePrefetched) setTop5Players(prefetchedTargetTop5);
  }, [
    top5Players.length,
    gameMode,
    gameWon,
    showAnswer,
    dailyAlreadyPlayed,
    ballKnowledgeDailyAlreadyPlayed,
    prefetchedTargetTop5For,
    prefetchedTargetTop5,
    targetPlayer,
  ]);

  const filterPlayersForMode = (players, playerData, mode) => {
    if (mode === 'all' || mode === 'daily' || mode === 'ballKnowledgeDaily') {
      return players;
    }

    return players.filter(playerName => {
      const player = playerData[playerName];

      if (mode === 'easy') {
        // All Stars 1986 or Later: use cleaned list from allStarPlayers.js only
        // (it ignores digits, so "Name (1990)" needs an exact match to not count as a different "Name").
        return hasYearSuffix(playerName) ? NBA_ALL_STAR_NAMES.includes(playerName) : isAllStarPlayerName(playerName);
      }

      if (!player) {
        return false;
      }

      const startYear = player.start_year || 0;
      const seasonsCount = player.seasons_count || player.career_length || 0;

      if (mode === 'classic') {
        // Classic mode: 2011+ debut with 6+ seasons
        return startYear >= 2011 && seasonsCount >= 6;
      }

      return true;
    });
  };

  const fetchTargetMaxSimilarity = async (playerName) => {
    const reqId = (fetchTargetMaxSimilarity._reqId = (fetchTargetMaxSimilarity._reqId || 0) + 1);
    if (!playerName) {
      setTargetMaxSimilar(null);
      setPrefetchedTargetTop5([]);
      setPrefetchedTargetTop5Loading(false);
      setPrefetchedTargetTop5For(null);
      return;
    }

    try {
      // Clear any stale prefetched values until this request finishes.
      setPrefetchedTargetTop5For(playerName);
      setPrefetchedTargetTop5([]);
      setPrefetchedTargetTop5Loading(true);
      const result = await fetchJsonWithRetry(
        `${API_BASE}/guess`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            guess: playerName,
            target: playerName,
          }),
        },
        { timeoutMs: 20000, retries: 1, retryDelayMs: 700 }
      );

      // Ignore stale responses (e.g., mode switched to Daily/Hardcore).
      if (reqId !== fetchTargetMaxSimilarity._reqId) return;

      const top5 = result?.top_5 || [];
      setPrefetchedTargetTop5(Array.isArray(top5) ? top5 : []);
      if (Array.isArray(top5) && top5.length > 0) {
        const [, score] = top5[0];
        setTargetMaxSimilar(typeof score === 'number' ? score : null);
      } else {
        setTargetMaxSimilar(null);
      }
    } catch {
      if (reqId !== fetchTargetMaxSimilarity._reqId) return;
      setTargetMaxSimilar(null);
      setPrefetchedTargetTop5([]);
      setPrefetchedTargetTop5For(null);
    } finally {
      if (reqId === fetchTargetMaxSimilarity._reqId) setPrefetchedTargetTop5Loading(false);
    }
  };

  const startNewGame = () => {
    let chosenPlayer;
    if (gameMode === 'daily') {
      clearActiveDraft();
      // Daily answer is server-side.
      setTargetPlayer('');
      setTargetMaxSimilar(null);
      fetchDailyCeiling();
    } else if (gameMode === 'ballKnowledgeDaily') {
      clearActiveDraft();
      // Hardcore answer is server-side.
      setTargetPlayer('');
      setTargetMaxSimilar(null);
      fetchDailyCeiling();
    } else {
      // Don't use full list fallback for All Stars Only when backend hasn't provided is_all_star
      const playersToUse = filteredPlayers.length > 0
        ? filteredPlayers
        : gameMode === 'easy'
          ? []
          : modernPlayers;
      if (playersToUse.length === 0) return;
      chosenPlayer = playersToUse[Math.floor(Math.random() * playersToUse.length)];
      setTargetPlayer(chosenPlayer);
      fetchTargetMaxSimilarity(chosenPlayer);
    }
    resetPuzzleState();
  };

  // Scroll only the guess list (not the page) so the given card is in view.
  const scrollCardIntoList = (cardEl, behavior = 'smooth') => {
    if (!cardEl) return;
    const list = cardEl.closest('.nm-guess-history-scroll');
    if (!list) return;
    const listRect = list.getBoundingClientRect();
    const cardRect = cardEl.getBoundingClientRect();
    const top = list.scrollTop + (cardRect.top - listRect.top) - 8;
    try {
      list.scrollTo({ top: Math.max(0, top), behavior });
    } catch {
      list.scrollTop = Math.max(0, top);
    }
  };

  const maybeScrollAfterGuess = () => {
    const cardEl = pulseGuessCardRef.current;
    const historyEl = guessHistoryEndRef.current;
    const inputEl = guessSectionRef.current;
    if (!inputEl || (!historyEl && !cardEl)) return;

    // Keep the guess box on screen so they can keep guessing...
    try {
      const r = inputEl.getBoundingClientRect();
      // When the guess list sits under the guess box (phones/tablets), line the
      // guess box up with the top of the screen so the list gets the rest of it.
      const stacked = window.matchMedia?.('(max-width: 1099px)').matches;
      if (stacked ? Math.abs(r.top) > 12 : r.top < 0 || r.bottom > window.innerHeight) {
        inputEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch {}

    // ...and bring the new result into view inside the guess list.
    if (cardEl) {
      scrollCardIntoList(cardEl);
    } else {
      const list = historyEl.closest('.nm-guess-history-scroll');
      if (list) list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
    }
  };

  const confirmNow = async () => {
    const action = confirmAction;
    setConfirmAction(null);
    if (!action) return;

    if (action === 'reveal') {
      await revealAnswer();
    } else if (action === 'newGame') {
      startNewGame();
    }
  };

  const handleModeChange = (newMode) => {
    setGameMode(newMode);

    // Filter players based on new mode
    const filtered = filterPlayersForMode(allPlayers, playersData, newMode);
    setFilteredPlayers(filtered);
    
    // Start a new game with the new mode (or clear target if no players for this mode)
    if (filtered.length > 0) {
      if (newMode === 'daily' || newMode === 'ballKnowledgeDaily') {
        setTargetPlayer('');
        setTargetMaxSimilar(null);
      } else {
        const target = filtered[Math.floor(Math.random() * filtered.length)];
        setTargetPlayer(target);
        fetchTargetMaxSimilarity(target);
      }
    } else {
      setTargetPlayer('');
      setTargetMaxSimilar(null);
    }
    
    // Reset game state
    setGuess('');
    setGuessHistory([]);
    setGameWon(false);
    setGuessCount(0);
    setError('');
    setTop5Players([]);
    setShowAnswer(false);
    setSuggestions([]);
    setShowSuggestions(false);
    setSelectedSuggestionIndex(-1);
    
  };

  useEffect(() => {
    const loadPlayerNames = async () => {
      // 1) Render instantly from cache (if present), then refresh from API.
      const cached = readPlayersCache();
      const sortedCached = cached?.length ? [...cached].sort() : [];
      if (cached?.length) {
        setAllPlayers(sortedCached);
        setFilteredPlayers(filterPlayersForMode(sortedCached, playersData, gameMode));
      }

      // 1b) Render instantly from players_data cache (if present).
      const cachedPlayersData = readPlayersDataCache();
      if (cachedPlayersData) {
        setPlayersData(cachedPlayersData);
        if (cached?.length) {
          setFilteredPlayers((prev) => {
            const base = cached?.length ? [...cached].sort() : prev;
            const filtered = filterPlayersForMode(base, cachedPlayersData, gameMode);
            return filtered.length ? filtered : base;
          });
        }
      }

      // Fast path: if both caches are warm, render instantly.
      // Then do a silent background refresh (stale-while-revalidate).
      const hasWarmCache = sortedCached.length && cachedPlayersData;
      if (hasWarmCache) {
        const filtered = filterPlayersForMode(sortedCached, cachedPlayersData, gameMode);
        const pool = filtered.length ? filtered : sortedCached;
        setFilteredPlayers(pool);
        if (gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') {
          setTargetPlayer('');
          // Do not clear targetMaxSimilar here: fetchDailyCeiling (daily sync effect) may already
          // have set it from cache; clearing would blank the "closest" / ceiling until mode toggle.
        } else {
          setTargetPlayer((prev) => (pool.includes(prev) ? prev : pool[Math.floor(Math.random() * pool.length)]));
        }
      }

      try {
        // 2) Load player names (fast endpoint) and update UI immediately.
        let playerNames = null;
        try {
          playerNames = await fetchJsonWithRetry(`${API_BASE}/players?v=${DATA_VERSION}`, {}, { timeoutMs: 9000, retries: 1, retryDelayMs: 700 });
        } catch {
          playerNames = await fetchJsonWithRetry(`${API_BASE}/player_awards?v=${DATA_VERSION}`, {}, { timeoutMs: 9000, retries: 1, retryDelayMs: 700 });
        }
        writePlayersCache(playerNames);
        const sortedPlayers = [...playerNames].sort();
        setAllPlayers(sortedPlayers);

        // Without players_data, keep the app playable using all names.
        setFilteredPlayers(sortedPlayers);
        if (gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') {
          setTargetPlayer('');
          // Same as warm-cache path: keep ceiling from fetchDailyCeiling; do not null it here.
        } else {
          const initialTarget = sortedPlayers[Math.floor(Math.random() * sortedPlayers.length)];
          setTargetPlayer(initialTarget);
          fetchTargetMaxSimilarity(initialTarget);
        }

        // 3) Load full players_data in the background (improves classic/easy filtering).
        (async () => {
          try {
            const fullData = await fetchJsonWithRetry(
              `${API_BASE}/players_data?v=${DATA_VERSION}`,
              {},
              { timeoutMs: 20000, retries: 1, retryDelayMs: 900 }
            );
            if (!fullData) return;
            setPlayersData(fullData);
            writePlayersDataCache(fullData);

            const filtered = filterPlayersForMode(sortedPlayers, fullData, gameMode);
            setFilteredPlayers(filtered.length ? filtered : sortedPlayers);

            // If current mode relies on players_data (classic/easy), ensure the target is valid.
            if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily' && gameMode !== 'all') {
              const pool = filtered.length ? filtered : sortedPlayers;
              setTargetPlayer((prev) => (pool.includes(prev) ? prev : pool[Math.floor(Math.random() * pool.length)]));
            }
          } catch {
            // ignore (keep gameplay usable without fullData)
          }
        })();
      } catch (error) {
        console.error('Could not load players from API, using fallback:', error);
        const fallback = modernPlayers;
        setAllPlayers(fallback);
        setFilteredPlayers(fallback);
        if (gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') {
          setTargetPlayer('');
          // Same: preserve daily ceiling if already fetched.
        } else {
          const target = fallback[Math.floor(Math.random() * fallback.length)];
          setTargetPlayer(target);
          fetchTargetMaxSimilarity(target);
        }
      }
    };

    loadPlayerNames();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once on page load
  }, []);

  // Load player headshots (from public/player-images.json, built by scripts/fetch-nba-player-images.js)
  useEffect(() => {
    let cancelled = false;
    const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '') || '';
    fetch((base ? base + '/' : '/') + 'player-images.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        const byNormalized = {};
        for (const [name, entry] of Object.entries(data)) {
          if (!entry || !entry.imageUrl) continue;
          byNormalized[name] = entry;
          byNormalized[foldPlayerName(name)] = entry;
        }
        setPlayerImagesMap(byNormalized);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const getPlayerImage = (name) => {
    if (!name || !playerImagesMap) return null;
    return playerImagesMap[name] ?? playerImagesMap[foldPlayerName(name)] ?? null;
  };

  const renderPlayerAvatar = (name, { size = 40, radius = 8 } = {}) => {
    const image = getPlayerImage(name);
    return <PlayerAvatar name={name} src={image?.imageUrl} pos={image?.pos} size={size} radius={radius} />;
  };

  const triggerInputShake = () => {
    setShakeInput(true);
    setTimeout(() => setShakeInput(false), 440);
  };

  const fetchDailyCeiling = async () => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    // Invalidate any in-flight non-daily ceiling prefetches.
    fetchTargetMaxSimilarity._reqId = (fetchTargetMaxSimilarity._reqId || 0) + 1;
    const modeKey = gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily';
    const ceilingCacheKey = dataCacheKey(`nba-mantle-daily-ceiling-${modeKey}-${activeDailyNumber}`);
    let cachedCeiling = null;
    // The ceiling only changes with the player data, and the key carries DATA_VERSION, so it is safe to reuse.
    try {
      const raw = localStorage.getItem(ceilingCacheKey);
      if (raw != null) {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.ceiling === 'number') {
          cachedCeiling = parsed.ceiling;
          setTargetMaxSimilar(parsed.ceiling);
        } else {
          setTargetMaxSimilar(null);
        }
      } else {
        setTargetMaxSimilar(null);
      }
    } catch {
      setTargetMaxSimilar(null);
    }

    // Already cached for this day + mode: skip the request so startup stays instant.
    if (typeof cachedCeiling === 'number') return;

    try {
      const r = await fetchJsonWithRetry(
        `${SECURE_API_BASE}/ceiling`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ mode: modeKey, dailyNumber: activeDailyNumber }),
        },
        { timeoutMs: 20000, retries: 1, retryDelayMs: 700 }
      );
      const ceiling = typeof r?.ceiling === 'number' ? r.ceiling : null;
      if (activeSlotRef.current === activeSlot) setTargetMaxSimilar(ceiling);
      try { localStorage.setItem(ceilingCacheKey, JSON.stringify({ ceiling })); } catch {}
    } catch {
      if (activeSlotRef.current === activeSlot) setTargetMaxSimilar(null);
    }
  };

  fetchDailyCeilingRef.current = fetchDailyCeiling;

  const makeGuess = async () => {
    if (!guess.trim()) {
      pushToast('Type a player name first.', 'info', 2000);
      triggerInputShake();
      return;
    }
    setShowSuggestions(false);
    setSuggestions([]);
    setSelectedSuggestionIndex(-1);
    setLoading(true);
    setError('');

    try {
      const isDailyLike = gameMode === 'daily' || gameMode === 'ballKnowledgeDaily';
      const result = await fetchJsonWithRetry(
        isDailyLike ? `${SECURE_API_BASE}/guess` : `${API_BASE}/guess`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify(
            isDailyLike
              ? { guess: guess.trim(), mode: gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily', dailyNumber: activeDailyNumber }
              : { guess: guess.trim(), target: targetPlayer }
          ),
        },
        { timeoutMs: 25000, retries: 1, retryDelayMs: 800 }
      );

      if (activeSlotRef.current !== activeSlot) {
        setLoading(false);
        return; // moved to another puzzle while waiting
      }
      const { score, matched_name, breakdown, top_5 } = result;
      const resolvedAnswerFromResult = typeof result?.answer === 'string' ? result.answer : '';
      const resolvedAnswer = score === 100 && resolvedAnswerFromResult ? resolvedAnswerFromResult : targetPlayer;
      if (score === 100 && resolvedAnswerFromResult) setTargetPlayer(resolvedAnswerFromResult);

        const newGuess = {
          name: matched_name || guess.trim(),
          score: score,
          breakdown: breakdown || {}
        };

        const alreadyGuessed = guessHistory.some(g => g.name === newGuess.name);
        
        if (!alreadyGuessed) {
          setPulseGuessName(newGuess.name);
          setTimeout(() => setPulseGuessName(null), 900);

          setGuessHistory(prev => {
            const updated = [...prev, newGuess];
            return updated;
          });

          const newCount = guessCount + 1;
          setGuessCount(prev => prev + 1);

          if (score === 100) {
            setGameWon(true);
            setConfettiBurstId(Date.now());
            // Let the confetti land for a beat before the results popup slides in.
            setTimeout(() => setShowResultsModal(true), 1100);
            const canUsePrefetchedTop5 =
              prefetchedTargetTop5For === targetPlayer && Array.isArray(prefetchedTargetTop5) && prefetchedTargetTop5.length > 0;
            setTop5Players((top_5 && top_5.length) ? top_5 : (canUsePrefetchedTop5 ? prefetchedTargetTop5 : []));
            if (gameMode === 'daily') {
              const dateStr = isPastDailySelected
                ? getDisplayDateForDailyIndex(activeDailyIndex)
                : (todayYmdNY || getDisplayDateForDailyIndex(activeDailyIndex));
              const fullHistory = [...guessHistory, newGuess].map((g) => ({
                name: g.name,
                score: g.score,
                ...(g?.breakdown && typeof g.breakdown === 'object' ? { breakdown: g.breakdown } : {}),
              }));
              if (!isPastDailySelected || dailyCompletions[String(activeDailyNumber)] == null) {
                const top5ToStore = (top_5 && top_5.length) ? top_5 : (canUsePrefetchedTop5 ? prefetchedTargetTop5 : []);
                const answerToStore = resolvedAnswer || targetPlayer;
                const next = saveDailyCompletionToStorage(activeDailyNumber, dateStr, newCount, fullHistory, true, answerToStore, top5ToStore);
                setDailyCompletions(next);
                try {
                  localStorage.setItem(DAILY_COMPLETIONS_KEY, JSON.stringify(next));
                } catch {}
                clearActiveDraft();
              }
            } else if (gameMode === 'ballKnowledgeDaily') {
              const dateStr = isPastDailySelected
                ? getDisplayDateForDailyIndex(activeDailyIndex)
                : (todayYmdNY || getDisplayDateForDailyIndex(activeDailyIndex));
              const fullHistory = [...guessHistory, newGuess].map((g) => ({
                name: g.name,
                score: g.score,
                ...(g?.breakdown && typeof g.breakdown === 'object' ? { breakdown: g.breakdown } : {}),
              }));
              if (!isPastDailySelected || ballKnowledgeDailyCompletions[String(activeDailyNumber)] == null) {
                const top5ToStore = (top_5 && top_5.length) ? top_5 : (canUsePrefetchedTop5 ? prefetchedTargetTop5 : []);
                const answerToStore = resolvedAnswer || targetPlayer;
                const next = saveBallKnowledgeDailyToStorage(activeDailyNumber, dateStr, newCount, fullHistory, true, answerToStore, top5ToStore);
                setBallKnowledgeDailyCompletions(next);
                try {
                  localStorage.setItem(BALL_KNOWLEDGE_DAILY_KEY, JSON.stringify(next));
                } catch {}
                clearActiveDraft();
              }
            }
          }
        } else {
          pushToast(`Already guessed ${newGuess.name}. It's highlighted on the board.`, 'info');
          setPulseGuessName(newGuess.name);
          setTimeout(() => setPulseGuessName(null), 900);
          triggerInputShake();
          // Scroll to the existing card and highlight it.
          setTimeout(() => {
            try {
              scrollCardIntoList(pulseGuessCardRef.current);
            } catch {}
          }, 50);
        }

        setGuess('');
        if (!alreadyGuessed && score !== 100) {
          // On mobile: show the new guess card, then scroll back to the input.
          setTimeout(() => maybeScrollAfterGuess(), 250);
        }
    } catch (err) {
      const msg = String(err?.message || '');
      if (err?.status === 400 && /invalid player|not found|unknown player/i.test(msg)) {
        // The API didn't recognize the name: that's a typo, not a connection problem.
        pushToast(`Couldn't find "${guess.trim()}". Pick a name from the dropdown.`, 'error', 6000);
        triggerInputShake();
      } else {
        setError('Connection error. Please check your internet connection and try again.');
        console.error('API Error:', err);
      }
    }

    setLoading(false);
  };

  const revealAnswer = async () => {
    const isDailyLike = gameMode === 'daily' || gameMode === 'ballKnowledgeDaily';
    if (!isDailyLike && !targetPlayer) return;
    
    setLoading(true);
    let top5Now = [];
    let revealedAnswer = '';
    try {
      if (!isDailyLike && prefetchedTargetTop5For === targetPlayer && Array.isArray(prefetchedTargetTop5) && prefetchedTargetTop5.length > 0) {
        top5Now = prefetchedTargetTop5;
      } else if (isDailyLike) {
        const r = await fetchJsonWithRetry(
          `${SECURE_API_BASE}/reveal`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ mode: gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily', dailyNumber: activeDailyNumber }),
          },
          { timeoutMs: 25000, retries: 1, retryDelayMs: 800 }
        );
        revealedAnswer = typeof r?.answer === 'string' ? r.answer : '';
        if (revealedAnswer && activeSlotRef.current === activeSlot) setTargetPlayer(revealedAnswer);
        top5Now = Array.isArray(r?.top_5) ? r.top_5 : [];
      } else {
        const result = await fetchJsonWithRetry(
          `${API_BASE}/guess`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
            },
            body: JSON.stringify({
              guess: targetPlayer,
              target: targetPlayer,
            }),
          },
          { timeoutMs: 25000, retries: 1, retryDelayMs: 800 }
        );
        top5Now = Array.isArray(result?.top_5) ? result.top_5 : [];
      }
    } catch (err) {
      console.error('Error fetching top 5:', err);
    }

    if (activeSlotRef.current !== activeSlot) {
      setLoading(false);
      return; // moved to another puzzle while waiting
    }
    if (isDailyLike && !revealedAnswer) {
      revealedAnswer = getResolvedAnswerForModeIndex(gameMode, activeDailyIndex);
      if (revealedAnswer) setTargetPlayer(revealedAnswer);
    }
    setTop5Players(top5Now);
    
    setShowAnswer(true);
    setShowResultsModal(true);
    if (gameMode === 'daily') {
      const dateStr = isPastDailySelected
        ? getDisplayDateForDailyIndex(activeDailyIndex)
        : (todayYmdNY || getDisplayDateForDailyIndex(activeDailyIndex));
      const history = guessHistory.map((g) => ({
        name: g.name,
        score: g.score,
        ...(g?.breakdown && typeof g.breakdown === 'object' ? { breakdown: g.breakdown } : {}),
      }));
      if (!isPastDailySelected || dailyCompletions[String(activeDailyNumber)] == null) {
        const answerToStore = isDailyLike ? (revealedAnswer || targetPlayer) : targetPlayer;
        const next = saveDailyCompletionToStorage(activeDailyNumber, dateStr, guessCount, history, false, answerToStore, top5Now || []);
        setDailyCompletions(next);
        try {
          localStorage.setItem(DAILY_COMPLETIONS_KEY, JSON.stringify(next));
        } catch {}
        clearActiveDraft();
      }
    } else if (gameMode === 'ballKnowledgeDaily') {
      const dateStr = isPastDailySelected
        ? getDisplayDateForDailyIndex(activeDailyIndex)
        : (todayYmdNY || getDisplayDateForDailyIndex(activeDailyIndex));
      const history = guessHistory.map((g) => ({
        name: g.name,
        score: g.score,
        ...(g?.breakdown && typeof g.breakdown === 'object' ? { breakdown: g.breakdown } : {}),
      }));
      if (!isPastDailySelected || ballKnowledgeDailyCompletions[String(activeDailyNumber)] == null) {
        const answerToStore = isDailyLike ? (revealedAnswer || targetPlayer) : targetPlayer;
        const next = saveBallKnowledgeDailyToStorage(activeDailyNumber, dateStr, guessCount, history, false, answerToStore, top5Now || []);
        setBallKnowledgeDailyCompletions(next);
        try {
          localStorage.setItem(BALL_KNOWLEDGE_DAILY_KEY, JSON.stringify(next));
        } catch {}
        clearActiveDraft();
      }
    }
    setLoading(false);
  };

  const handleSuggestionSelect = (selectedName) => {
    setGuess(selectedName);
    setSuggestions([]);
    setShowSuggestions(false);
    setSelectedSuggestionIndex(-1);
  };

  const copyToClipboardBestEffort = async (text) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}

    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  };

  const handleShare = async (override) => {
    const mode = override?.mode ?? gameMode;
    const dailyNumber = override?.dailyNumber ?? activeDailyNumber;
    const guesses = override?.guesses ?? guessCount;
    // `answer` used to be referenced here without being defined, which threw and broke Share.
    const answer = override?.answer ?? targetPlayer;
    if (!answer) return;

    const shareText =
      mode === 'daily'
        ? `🏀 I got the daily NBA Mantle #${dailyNumber} in ${guesses} guesses! Show me what you got 👉 https://nba-deployment.vercel.app/`
        : mode === 'hardcore' || mode === 'ballKnowledgeDaily'
        ? `🏀 I got Hardcore Daily #${dailyNumber} in ${guesses} guesses! Show me what you got 👉 https://nba-deployment.vercel.app/`
        : (() => {
            const modeLabel =
              mode === 'classic'
                ? 'Classic'
                : mode === 'easy'
                ? 'All Stars 1986 or Later'
                : 'All Players';
            return `🏀 I guessed ${answer} in ${guesses} guesses on NBA Mantle (${modeLabel} mode)! Think you know ball? Try it here 👉 https://nba-deployment.vercel.app/`;
          })();

    try {
      if (navigator.share) {
        await navigator.share({ text: shareText });
        return;
      }
    } catch {
      // fall back to clipboard
    }

    const copied = await copyToClipboardBestEffort(shareText);
    if (copied) {
      pushToast('Result copied. Paste it in the group chat.', 'success');
    } else {
      pushToast('Could not share or copy. Please copy manually.', 'error', 6000);
    }
  };

  const createShareCardBlob = async (override) => {
    const mode = override?.mode ?? gameMode;
    const dailyNumber = override?.dailyNumber ?? activeDailyNumber;
    const guesses = override?.guesses ?? guessCount;
    const top5 = Array.isArray(override?.top5) ? override.top5 : top5Players;
    const history = Array.isArray(override?.guessHistory) ? override.guessHistory : guessHistory;
    const scores = history
      .map((g) => Number(g?.score))
      .filter((s) => Number.isFinite(s))
      .map((s) => Math.max(0, Math.min(100, s)));

    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 630;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    grad.addColorStop(0, '#0f172a');
    grad.addColorStop(1, '#1e3a8a');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(44, 44, canvas.width - 88, canvas.height - 88);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 52px Inter, Arial, sans-serif';
    const title = mode === 'hardcore' || mode === 'ballKnowledgeDaily' ? `Hardcore Daily #${dailyNumber}` : `Daily #${dailyNumber}`;
    ctx.fillText(title, 80, 120);

    ctx.font = '600 34px Inter, Arial, sans-serif';
    ctx.fillStyle = '#bfdbfe';
    ctx.fillText(`Solved in ${guesses ?? '?'} guesses`, 80, 172);

    ctx.font = '600 30px Inter, Arial, sans-serif';
    ctx.fillStyle = '#e2e8f0';
    ctx.fillText('Spoiler-free result card', 80, 224);

    const topRow = Array.isArray(top5) && top5.length > 0 ? top5[0] : null;
    const topScore = Number.isFinite(Number(topRow?.[1])) ? Number(topRow[1]) : null;
    ctx.font = '500 26px Inter, Arial, sans-serif';
    ctx.fillStyle = '#fde68a';
    ctx.fillText(`Top similarity hidden${topScore == null ? '' : ' (score hidden)'}`, 80, 270);

    ctx.strokeStyle = '#60a5fa';
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    const chartX = 80;
    const chartY = 320;
    const chartW = 1040;
    const chartH = 220;
    ctx.strokeRect(chartX, chartY, chartW, chartH);

    if (scores.length > 0) {
      const points = buildSparklinePoints(scores, chartW, chartH, 12).split(' ');
      ctx.beginPath();
      points.forEach((pt, idx) => {
        const [x, y] = pt.split(',').map(Number);
        const px = chartX + x;
        const py = chartY + y;
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 6;
      ctx.stroke();
    }

    ctx.font = '500 24px Inter, Arial, sans-serif';
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText('nba-deployment.vercel.app', 80, 590);

    return await new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
  };

  const handleShareImage = async (override) => {
    try {
      const blob = await createShareCardBlob(override);
      if (!blob) throw new Error('Share image generation failed');
      const file = new File([blob], `nba-mantle-spoiler-free-${override?.dailyNumber ?? activeDailyNumber}.png`, { type: 'image/png' });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: 'NBA Mantle result' });
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      pushToast('Share card downloaded.', 'success');
    } catch (e) {
      if (e?.name === 'AbortError') return; // closed the share sheet
      pushToast(e?.message || 'Could not export the share card image.', 'error', 6000);
    }
  };

  const getScoreColor = (score) => {
    if (score >= 80) return '#10b981';
    if (score >= 60) return '#f59e0b';
    if (score >= 40) return '#f97316';
    return '#ef4444';
  };

  const ScoreBar = ({ score }) => {
    const percentage = Math.max(0, Math.min(100, score));
    const color = getScoreColor(score);
    
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px' }}>
        <div
          style={{
            position: 'relative',
            width: '100%',
            height: '10px',
            backgroundColor: 'rgba(242, 234, 216, 0.08)',
            borderRadius: '2px',
            overflow: 'hidden'
          }}
        >
          <div
            style={{
              width: `${percentage}%`,
              height: '100%',
              background: `linear-gradient(90deg, ${color}dd, ${color})`,
              boxShadow: `0 0 10px ${color}40`,
              transition: 'width 0.3s ease'
            }}
          />
        </div>
        <div
          style={{
            color: color,
            fontWeight: 700,
            fontSize: '14px',
            minWidth: '52px',
            textAlign: 'right',
            fontFamily: "'Oswald', 'Barlow', sans-serif",
            letterSpacing: '0.04em'
          }}
        >
          {score}/100
        </div>
      </div>
    );
  };

  const escapeRegExp = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const renderHighlightedName = (name, query) => {
    const text = String(name || '');
    const q = String(query || '').trim();
    if (!q) return text;

    const safe = escapeRegExp(q);
    const re = new RegExp(`(${safe})`, 'ig');
    if (!re.test(text)) return text;
    re.lastIndex = 0;

    const parts = text.split(re);
    const qLower = q.toLowerCase();
    return parts.map((part, idx) => {
      const isMatch = part.toLowerCase() === qLower;
      return isMatch ? (
        <span key={`${part}-${idx}`} style={{ color: '#93c5fd', fontWeight: 700 }}>
          {part}
        </span>
      ) : (
        <span key={`${part}-${idx}`}>{part}</span>
      );
    });
  };

  const ConfettiBurst = () => {
    const pieces = useMemo(() => {
      const colors = ['#22c55e', '#3b82f6', '#f59e0b', '#ef4444', '#a78bfa', '#06b6d4', '#f472b6'];
      const count = 120;
      return Array.from({ length: count }).map((_, i) => {
        const x = Math.random() * 100;
        const dx = (Math.random() * 200 - 100) * 0.9; // px
        const dy = 420 + Math.random() * 520; // px
        const rot = Math.random() * 720 - 360; // deg
        const c = colors[i % colors.length];
        const delay = Math.random() * 180; // ms
        const w = 4 + Math.random() * 6;
        const h = 8 + Math.random() * 10;
        return { x, dx, dy, rot, c, delay, w, h };
      });
    }, []);

    return (
      <div className="nm-confetti" aria-hidden="true">
        {pieces.map((p, i) => (
          <span
            key={i}
            className="nm-confetti-piece"
            style={{
              left: `${p.x}%`,
              width: `${p.w}px`,
              height: `${p.h}px`,
              ['--x']: `${p.dx}px`,
              ['--y']: `${p.dy}px`,
              ['--rot']: `${p.rot}deg`,
              ['--c']: p.c,
              ['--d']: `${p.delay}ms`,
            }}
          />
        ))}
      </div>
    );
  };

  const formatBreakdownKey = (key) => {
    const labels = {
      shared_seasons: 'Shared Seasons on Same Team',
      shared_teammates: 'Shared Teammates',
      shared_teams: 'Shared Franchises',
      position_match: 'Position Similarity',
      era_similarity: 'Start Year Similarity',
      career_length_similarity: 'Career Length Similarity',
      all_star_overlap: 'All-Star Overlap',
      all_nba_overlap: 'All-NBA Overlap',
      all_defense_overlap: 'All-Defense Overlap',
      all_rookie_overlap: 'All-Rookie Overlap',
      award_overlap: 'Accolades Overlap',
      // Legacy keys kept for backwards compatibility
      shared_streak_bonus: 'Consecutive Seasons Bonus',
      team_tenure: 'Tenure Bonus',
      start_year_diff: 'Draft Era',
      shared_all_star: 'All-Star',
      shared_all_team: 'All-Team',
      all_team_overlap: 'All-Team Overlap',
      shared_awards: 'Accolades'
    };
    return labels[key] || key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
  };

  // Results popup: only while there is a finished game to show; closes when a new one starts.
  const resultsEnd = getEndScreenModel();
  const hasResults = resultsEnd != null;
  useEffect(() => {
    if (!hasResults) setShowResultsModal(false);
  }, [hasResults]);

  const showTop5FromResults = () => {
    setPostGameRightPanelView('top5');
    setTimeout(() => {
      try {
        document.querySelector('.guess-history-aside')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch {
        /* older browsers: no smooth scroll */
      }
    }, 220);
  };

  // Escape closes whichever popup is on top (the results popup handles its own, with an exit animation).
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || showResultsModal) return;
      if (confirmAction) return setConfirmAction(null);
      if (showPastDailyPicker) return setShowPastDailyPicker(false);
      if (selectedDailyDetail != null) return setSelectedDailyDetail(null);
      if (selectedBallKnowledgeDetail != null) return setSelectedBallKnowledgeDetail(null);
      if (showHowToPlay) return setShowHowToPlay(false);
      if (showStats) return setShowStats(false);
      if (showMoreGames) return setShowMoreGames(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [
    showResultsModal,
    confirmAction,
    showPastDailyPicker,
    selectedDailyDetail,
    selectedBallKnowledgeDetail,
    showHowToPlay,
    showStats,
    showMoreGames,
  ]);

  return (
    <div className={`nm-root${holidayTheme ? ` nm-holiday-${holidayTheme}` : ''}`} style={{
      minHeight: '100vh',
      background: [
        // subtle vignette
        'radial-gradient(900px 520px at 50% 15%, rgba(0, 0, 0, 0.22), transparent 60%)',
        // hardwood grain lines
        'repeating-linear-gradient(90deg, rgba(0,0,0,0.10) 0px, rgba(0,0,0,0.10) 2px, rgba(0,0,0,0.00) 2px, rgba(0,0,0,0.00) 40px)',
        // warm wood base
        'linear-gradient(135deg, #2b170a 0%, #5b3418 28%, #8a5a2b 55%, #b47c3c 78%, #8a5a2b 100%)',
      ].join(', '),
      color: 'white',
      fontFamily: 'inherit'
    }}>
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
      <FloatingTip />
      <MotionLayer />

      {showResultsModal && resultsEnd && (() => {
        const end = resultsEnd;
        const isDaily = gameMode === 'daily' || gameMode === 'ballKnowledgeDaily';
        const completion = getActiveCompletionEntry();
        const completionHistory =
          typeof completion === 'object' && completion != null && Array.isArray(completion?.guessHistory)
            ? completion.guessHistory
            : [];
        const history = guessHistory.length > 0 ? guessHistory : completionHistory;
        const kicker =
          gameMode === 'daily'
            ? `Daily #${activeDailyNumber}`
            : gameMode === 'ballKnowledgeDaily'
            ? `Hardcore #${activeDailyNumber}`
            : gameMode === 'classic'
            ? 'Free Play · Classic'
            : gameMode === 'easy'
            ? 'Free Play · All Stars'
            : 'Free Play · All Players';
        const shareArgs = {
          mode: gameMode === 'ballKnowledgeDaily' ? 'hardcore' : gameMode,
          dailyNumber: activeDailyNumber,
          answer: end.answer,
          guesses: end.guesses ?? guessCount,
        };
        return (
          <ResultsModal
            state={end.state}
            kicker={kicker}
            answer={end.answer}
            guesses={end.guesses ?? guessCount}
            history={history}
            scoreColor={getScoreColor}
            avatar={renderPlayerAvatar(end.answer, { size: 72, radius: 14 })}
            countdown={isDaily && !isPastDailySelected ? nextDailyCountdown : null}
            canShare={end.canShare}
            onShare={() => handleShare(shareArgs)}
            onExport={() => handleShareImage({ ...shareArgs, top5: top5Players, guessHistory: history })}
            onShowTop5={showTop5FromResults}
            onClose={() => setShowResultsModal(false)}
          />
        );
      })()}
      {confettiBurstId && <ConfettiBurst key={confettiBurstId} burstId={confettiBurstId} />}

      {confirmAction && (
        <div
          className="nm-overlay"
          onClick={() => setConfirmAction(null)}
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15,23,42,0.85)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 80,
            padding: '16px'
          }}
        >
          <div
            className="nm-dialog"
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: '480px',
              background: 'linear-gradient(135deg, #0f172a, #1e293b)',
              borderRadius: '16px',
              padding: '18px',
              boxShadow: '0 25px 50px -12px rgba(0,0,0,0.75)',
              border: '1px solid #334155'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', marginBottom: '10px' }}>
              <div style={{ color: '#e5e7eb', fontWeight: 800, fontSize: '1.1rem' }}>Are you sure?</div>
              <button
                type="button"
                onClick={() => setConfirmAction(null)}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: '#94a3b8',
                  cursor: 'pointer',
                  fontSize: '18px',
                  padding: '4px 8px',
                  borderRadius: '999px'
                }}
                aria-label="Close confirmation"
              >
                ×
              </button>
            </div>

            {confirmAction === 'reveal' ? (
              <div style={{ color: '#cbd5e1', fontSize: '0.95rem', lineHeight: 1.5, marginBottom: '16px' }}>
                Revealing will show the answer for this puzzle. Do you want to continue?
              </div>
            ) : (
              <div style={{ color: '#cbd5e1', fontSize: '0.95rem', lineHeight: 1.5, marginBottom: '16px' }}>
                Start a new puzzle? Your current progress will be cleared.
              </div>
            )}

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => setConfirmAction(null)}
                style={{
                  padding: '10px 14px',
                  borderRadius: '10px',
                  border: '1px solid #334155',
                  backgroundColor: 'rgba(15,23,42,0.55)',
                  color: '#cbd5e1',
                  fontWeight: 800,
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={confirmNow}
                style={{
                  padding: '10px 14px',
                  borderRadius: '10px',
                  border: 'none',
                  backgroundColor: confirmAction === 'reveal' ? '#f59e0b' : '#10b981',
                  color: 'white',
                  fontWeight: 800,
                  cursor: loading ? 'not-allowed' : 'pointer',
                  opacity: loading ? 0.8 : 1
                }}
              >
                {confirmAction === 'reveal' ? 'Reveal' : 'New Game'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="game-content-wrapper" style={{ maxWidth: '1200px', margin: '0 auto', padding: '6px' }}>
        {/* Header */}
        <div className="game-header" style={{ 
          background: 'linear-gradient(135deg, rgba(17, 24, 39, 0.82), rgba(30, 41, 59, 0.72))',
          borderRadius: '12px',
          padding: '6px',
          paddingTop: '6px',
          marginBottom: '5px',
          textAlign: 'center',
          border: '1px solid rgba(255, 255, 255, 0.10)',
          backdropFilter: 'blur(6px)'
        }}>
          <div className="game-header__version" style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '4px' }}>
            <span
              style={{
                display: 'inline-block',
                padding: '3px 10px',
                borderRadius: '999px',
                border: '1px solid rgba(251, 191, 36, 0.55)',
                color: '#fde68a',
                fontSize: '11px',
                fontWeight: 800,
                backgroundColor: 'rgba(15, 23, 42, 0.65)',
              }}
            >
              Version {APP_VERSION}
            </span>
          </div>
          <div className="game-header__title-row" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', marginBottom: '6px' }}>
            <span style={{ fontSize: '25px' }}>🏀</span>
            <h1 className="nm-wordmark">NBA <span className="nm-wordmark__accent">Mantle</span></h1>
            <span style={{ fontSize: '25px' }}>🎯</span>
          </div>

          <div className="game-header__intro" style={{ margin: '0 auto 10px', maxWidth: '64ch' }}>
            <p style={{ color: '#dbeafe', margin: '0 0 4px', fontSize: '0.95rem', lineHeight: 1.25, fontWeight: 700 }}>
              Guess the mystery NBA player - each guess shows your similarity score.
            </p>
            {holidayTheme === 'xmas' && (
              <div className="nm-holiday-banner" role="note">
                <span aria-hidden="true">🎄</span>
                {isChristmasDay
                  ? "Christmas Day puzzle: today's mystery player has plenty of Christmas Day history."
                  : 'Happy holidays from NBA Mantle. Christmas Day has a special daily.'}
              </div>
            )}
            <div className="game-header__season-note" style={{ color: 'rgba(255,255,255,0.82)', fontSize: '0.84rem', margin: '0 0 4px', lineHeight: 1.25 }}>
              Includes the current <strong>{DATA_STATUS.season}</strong> NBA season so far (as of {DATA_STATUS.asOf}).
            </div>
          </div>

          <div className="header-buttons" style={{ marginTop: '2px', marginBottom: '2px' }}>

            <div className="header-buttons__tools">
            <button
              onClick={() => setShowHowToPlay(true)}
              className="how-to-play-btn"
              style={{
                padding: '6px 12px',
                borderRadius: '10px',
                border: '1px solid #4b5563',
                backgroundColor: '#111827',
                color: '#94a3b8',
                fontSize: '12px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '4px'
              }}
            >
              <span>❓</span>
              <span>How to Play</span>
            </button>

            {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') && (
              <button
                onClick={() => setShowStats(true)}
                style={{
                  padding: '6px 12px',
                  borderRadius: '10px',
                  border: '1px solid #4b5563',
                  backgroundColor: '#111827',
                  color: '#94a3b8',
                  fontSize: '12px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <span>📊</span>
                <span>Stats</span>
              </button>
            )}
            {hasExtraPanels && (
              <button
                type="button"
                onClick={() => setShowSecondaryPanel((v) => !v)}
                style={{
                  padding: '6px 12px',
                  borderRadius: '10px',
                  border: '1px solid #4b5563',
                  backgroundColor: showSecondaryPanel ? 'rgba(59, 130, 246, 0.18)' : '#111827',
                  color: showSecondaryPanel ? '#93c5fd' : '#94a3b8',
                  fontSize: '12px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
                data-tip="Show or hide your past Daily and Hardcore results"
              >
                <span>🧾</span>
                <span>{showSecondaryPanel ? 'Hide history panels' : 'Show history panels'}</span>
              </button>
            )}

            {(() => {
              // Hide destructive "reset" for normal users.
              // Enable by visiting with `?tester=1` (or `?tester=true`) OR setting localStorage `nba-mantle-tester=1`.
              try {
                const qs = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
                const q = qs ? (qs.get('tester') || '') : '';
                if (q === '1' || q === 'true') return true;
                return localStorage.getItem('nba-mantle-tester') === '1';
              } catch {
                return false;
              }
            })() && (
              <button
                onClick={resetAllLocalDataNow}
                style={{
                  padding: '6px 12px',
                  borderRadius: '10px',
                  border: '1px solid rgba(248, 113, 113, 0.55)',
                  backgroundColor: 'rgba(127, 29, 29, 0.35)',
                  color: '#fecaca',
                  fontSize: '12px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontWeight: 700,
                }}
                title="Clears your saved history and reloads"
              >
                🧹 Reset local data
              </button>
            )}
            <button
              type="button"
              className="header-buttons__more"
              onClick={() => setShowMoreGames(true)}
              style={{
                padding: '6px 12px',
                borderRadius: '10px',
                border: '1px solid #4b5563',
                backgroundColor: '#111827',
                color: '#94a3b8',
                fontSize: '12px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '4px'
              }}
            >
              <span>🎮</span>
              <span className="header-buttons__more-label">More<span className="header-buttons__more-suffix"> / About</span></span>
            </button>
            </div>
          </div>

          {/* Game Mode Selection */}
          <div className="game-header__mode" style={{ marginBottom: '10px' }}>
            <div
              className="game-header__mode-shell"
              style={{
                maxWidth: '560px',
                margin: '0 auto',
                padding: '6px',
                borderRadius: '12px',
                border: '1px solid rgba(71, 85, 105, 0.7)',
                backgroundColor: 'rgba(15, 23, 42, 0.68)',
              }}
            >
              <div className="nm-glide" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' }}>
                {[
                  {
                    id: 'daily',
                    icon: '📅',
                    label: `Daily #${activeDailyNumber}`,
                    tip: "Today's puzzle. Same player for everyone.",
                    isActive: gameMode === 'daily',
                    onClick: () => handleModeChange('daily'),
                  },
                  {
                    id: 'hardcore',
                    icon: '🧠',
                    label: `Hardcore #${activeDailyNumber}`,
                    tip: 'A tougher daily pick for deep-cut fans.',
                    isActive: gameMode === 'ballKnowledgeDaily',
                    onClick: () => handleModeChange('ballKnowledgeDaily'),
                  },
                  {
                    id: 'freeplay',
                    icon: '🎮',
                    label: 'Free Play',
                    tip: 'Random players, as many games as you want.',
                    isActive: gameMode === 'easy' || gameMode === 'classic' || gameMode === 'all',
                    onClick: () =>
                      handleModeChange(
                        gameMode === 'easy' || gameMode === 'classic' || gameMode === 'all' ? gameMode : 'easy'
                      ),
                  },
                ].map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    className={`nm-pill${pill.isActive ? ' nm-pill--active' : ''}`}
                    data-tip={pill.tip}
                    aria-pressed={pill.isActive}
                    onClick={pill.onClick}
                    style={{
                      minHeight: '36px',
                      borderRadius: '9px',
                      border: pill.isActive ? '1px solid rgba(125, 211, 252, 0.6)' : '1px solid rgba(71, 85, 105, 0.85)',
                      background: pill.isActive ? 'linear-gradient(135deg, rgba(30, 64, 175, 0.52), rgba(124, 58, 237, 0.45))' : 'rgba(15, 23, 42, 0.6)',
                      color: pill.isActive ? '#dbeafe' : '#94a3b8',
                      fontWeight: 800,
                      fontSize: 'clamp(10px, 2.7vw, 12px)',
                      letterSpacing: '0.01em',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '4px',
                      padding: '6px',
                    }}
                  >
                    <span>{pill.icon}</span>
                    <span style={{ whiteSpace: 'nowrap' }}>{pill.label}</span>
                  </button>
                ))}
              </div>
              {(gameMode === 'easy' || gameMode === 'classic' || gameMode === 'all') && (
                <div className="nm-glide" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px', marginTop: '6px' }}>
                  {[
                    { id: 'easy', icon: '😊', label: 'All Stars', active: gameMode === 'easy', tip: 'All-Stars from 1986 on. Best place to start.' },
                    { id: 'classic', icon: '🏆', label: 'Classic', active: gameMode === 'classic', tip: 'Debuted 2011 or later with 6+ seasons.' },
                    { id: 'all', icon: '🌟', label: 'All Players', active: gameMode === 'all', tip: 'Anyone in the database. Good luck.' },
                  ].map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      className={`nm-pill nm-pill--sub${mode.active ? ' nm-pill--active' : ''}`}
                      data-tip={mode.tip}
                      aria-pressed={mode.active}
                      onClick={() => handleModeChange(mode.id)}
                      style={{
                        minHeight: '34px',
                        borderRadius: '8px',
                        border: mode.active ? '1px solid rgba(52, 211, 153, 0.55)' : '1px solid rgba(71, 85, 105, 0.85)',
                        backgroundColor: mode.active ? 'rgba(16, 185, 129, 0.22)' : 'rgba(15, 23, 42, 0.45)',
                        color: mode.active ? '#d1fae5' : '#94a3b8',
                        fontWeight: 700,
                        fontSize: '11px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '5px',
                        padding: '5px 6px',
                      }}
                    >
                      <span>{mode.icon}</span>
                      <span>{mode.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {(gameMode === 'easy' || gameMode === 'classic' || gameMode === 'all') && (
            <div className="game-header__meta" style={{ marginTop: '6px', fontSize: '12px', color: '#94a3b8' }}>
              {gameMode === 'easy' &&
                `All Stars 1986 or Later (${filteredPlayers.length} players)`}
              {gameMode === 'classic' && 
                `Classic: Modern era players (2011+) with 6+ seasons (${filteredPlayers.length} players)`}
              {gameMode === 'all' && 
                `All Players: Complete database (${filteredPlayers.length} players)`}
            </div>
            )}

            {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') && (
              <div className="game-header__past-row" style={{ marginTop: '8px', display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => {
                    setPastDailyPickerOffset(0);
                    setShowPastDailyPicker(true);
                  }}
                  style={{
                    padding: '9px 13px',
                    borderRadius: '999px',
                    border: '1px solid rgba(148, 163, 184, 0.52)',
                    backgroundColor: 'rgba(15, 23, 42, 0.85)',
                    color: '#e2e8f0',
                    cursor: 'pointer',
                    fontSize: '12.5px',
                    fontWeight: 800,
                  }}
                >
                  {gameMode === 'ballKnowledgeDaily' ? 'Pick a past Hardcore Daily' : 'Pick a past day'}
                </button>
                {selectedDailyIndexOverride != null && (
                  <button
                    type="button"
                    onClick={() => setSelectedDailyIndexOverride(null)}
                    style={{
                      padding: '9px 13px',
                      borderRadius: '999px',
                      border: '1px solid rgba(148, 163, 184, 0.45)',
                      backgroundColor: 'rgba(30, 41, 59, 0.72)',
                      color: '#cbd5e1',
                      cursor: 'pointer',
                      fontSize: '12.5px',
                      fontWeight: 800,
                    }}
                  >
                    {gameMode === 'ballKnowledgeDaily' ? "↩ Back to today's Hardcore Daily" : '↩ Back to today'}
                  </button>
                )}
              </div>
            )}

            {/* Status row (Guesses / Next / Best / Answer) */}
            <div className="game-header__status" style={{ display: 'flex', justifyContent: 'center', gap: '22px', flexWrap: 'wrap', fontSize: '1.05rem', alignItems: 'center', marginTop: '10px' }}>
              {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') && (
                <span style={{ color: '#fbbf24', fontWeight: 800 }}>Guesses: {guessCount}</span>
              )}
              {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') && !isPastDailySelected && nextDailyCountdown != null && (
                <span style={{ color: '#60a5fa', fontWeight: 800, fontSize: '1rem' }}>
                  Next in {nextDailyCountdown} ET
                </span>
              )}
              {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') && bestSoFar != null && (
                <span style={{ color: '#34d399', fontWeight: 800, fontSize: '1rem' }}>
                  Best: {bestSoFar}{bestDelta != null ? ` (+${bestDelta})` : ''}
                </span>
              )}
              {gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily' && (
                <span style={{ color: '#fbbf24', fontWeight: 800 }}>⚡ Attempt #{guessCount}</span>
              )}
              {!gameWon && !showAnswer && (
                <span className="nm-status-mystery" style={{ color: '#94a3b8', fontWeight: 700 }}>Mystery Player: ???</span>
              )}
              {(gameWon || showAnswer) && (
                <span style={{ color: '#10b981', fontWeight: 800 }}>Answer: {targetPlayer || getEndScreenModel()?.answer}</span>
              )}
            </div>

            {showPastDailyPicker && typeof document !== 'undefined' && createPortal((
              <div
                className="nm-overlay"
                onClick={() => setShowPastDailyPicker(false)}
                style={{
                  position: 'fixed',
                  inset: 0,
                  backgroundColor: 'rgba(2, 6, 23, 0.78)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  zIndex: 2000,
                  padding: 'clamp(12px, 4vh, 28px)',
                  isolation: 'isolate'
                }}
              >
                <div
                  className="nm-dialog"
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    position: 'relative',
                    zIndex: 2001,
                    width: '100%',
                    maxWidth: '540px',
                    maxHeight: 'min(78vh, 760px)',
                    background: 'linear-gradient(145deg, #0b1220, #172554)',
                    borderRadius: '18px',
                    padding: '18px',
                    boxShadow: '0 34px 70px -20px rgba(2, 6, 23, 0.95), 0 0 0 1px rgba(147, 197, 253, 0.18)',
                    border: '1px solid rgba(100, 116, 139, 0.95)',
                    overflow: 'hidden',
                    display: 'flex',
                    flexDirection: 'column',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                    <div>
                      <div style={{ color: '#f8fafc', fontWeight: 800, fontSize: '1.05rem' }}>
                        Play a past {gameMode === 'ballKnowledgeDaily' ? 'Hardcore Daily' : 'daily'}
                      </div>
                      <div style={{ color: '#cbd5e1', fontSize: '0.9rem', marginTop: '2px' }}>
                        Select a day to play. Today is #{todayDailyIndex + 1}.
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowPastDailyPicker(false)}
                      style={{ border: 'none', background: 'transparent', color: '#9ca3af', cursor: 'pointer', fontSize: '20px', padding: '4px 8px', borderRadius: '4px' }}
                    >
                      ×
                    </button>
                  </div>

                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedDailyIndexOverride(null);
                        setShowPastDailyPicker(false);
                      }}
                      style={{
                        padding: '10px 12px',
                        borderRadius: '12px',
                        border: selectedDailyIndexOverride == null ? '1px solid rgba(59, 130, 246, 0.55)' : '1px solid #334155',
                        backgroundColor: selectedDailyIndexOverride == null ? 'rgba(59, 130, 246, 0.14)' : 'rgba(15, 23, 42, 0.4)',
                        color: '#f8fafc',
                        cursor: 'pointer',
                        fontWeight: 700,
                        fontSize: '0.9rem',
                      }}
                    >
                      Today
                    </button>
                    <div style={{ color: '#cbd5e1', fontSize: '0.85rem', alignSelf: 'center' }}>
                      Tip: browse older days with Older/Newer below.
                    </div>
                  </div>

                  {(() => {
                    const boundedOffset = Math.max(0, Math.min(pastDailyPickerOffset, todayDailyIndex));
                    const visibleStartIndex = todayDailyIndex - boundedOffset;
                    const visibleCount = Math.max(0, Math.min(PAST_DAILY_PAGE_SIZE, visibleStartIndex + 1));
                    const oldestVisibleIndex = visibleStartIndex - (visibleCount - 1);
                    const canGoNewer = boundedOffset > 0;
                    const canGoOlder = oldestVisibleIndex > 0;
                    const visibleIndices = Array.from({ length: visibleCount }, (_, i) => visibleStartIndex - i);
                    return (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
                          <button
                            type="button"
                            onClick={() => setPastDailyPickerOffset((prev) => Math.max(0, prev - PAST_DAILY_PAGE_SIZE))}
                            disabled={!canGoNewer}
                            style={{
                              padding: '8px 10px',
                              borderRadius: '10px',
                              border: '1px solid rgba(100, 116, 139, 0.65)',
                              backgroundColor: canGoNewer ? 'rgba(30, 41, 59, 0.75)' : 'rgba(51, 65, 85, 0.4)',
                              color: canGoNewer ? '#e2e8f0' : '#94a3b8',
                              cursor: canGoNewer ? 'pointer' : 'not-allowed',
                              fontWeight: 700,
                              fontSize: '0.82rem',
                            }}
                          >
                            Newer
                          </button>
                          <div style={{ color: '#cbd5e1', fontSize: '0.82rem', fontWeight: 700 }}>
                            Showing {visibleCount ? `#${oldestVisibleIndex + 1} - #${visibleStartIndex + 1}` : 'none'}
                          </div>
                          <button
                            type="button"
                            onClick={() => setPastDailyPickerOffset((prev) => Math.min(todayDailyIndex, prev + PAST_DAILY_PAGE_SIZE))}
                            disabled={!canGoOlder}
                            style={{
                              padding: '8px 10px',
                              borderRadius: '10px',
                              border: '1px solid rgba(100, 116, 139, 0.65)',
                              backgroundColor: canGoOlder ? 'rgba(30, 41, 59, 0.75)' : 'rgba(51, 65, 85, 0.4)',
                              color: canGoOlder ? '#e2e8f0' : '#94a3b8',
                              cursor: canGoOlder ? 'pointer' : 'not-allowed',
                              fontWeight: 700,
                              fontSize: '0.82rem',
                            }}
                          >
                            Older
                          </button>
                        </div>
                        <div style={{ display: 'grid', gap: '8px', maxHeight: 'min(54vh, 520px)', overflowY: 'auto', paddingRight: '4px' }}>
                          {visibleIndices.map((idx) => {
                            const num = idx + 1;
                            const iso = getDisplayDateForDailyIndex(idx);
                            let displayDate = iso;
                            try {
                              const d = new Date(iso + 'T12:00:00');
                              if (!isNaN(d.getTime())) displayDate = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
                            } catch {}
                            const unfinished = (mode) => {
                              const d = readDraft(mode, num);
                              return d ? { won: false, answer: '', guesses: d.guessCount, guessHistory: d.guessHistory } : null;
                            };
                            const dailyEntry = dailyCompletions[String(num)] ?? unfinished('daily');
                            const hardcoreEntry = ballKnowledgeDailyCompletions[String(num)] ?? unfinished('ballKnowledgeDaily');
                            const isSelected = selectedDailyIndexOverride === idx || (selectedDailyIndexOverride == null && idx === todayDailyIndex);
                            return (
                              <button
                                key={num}
                                type="button"
                                onClick={() => {
                                  setSelectedDailyIndexOverride(idx);
                                  setShowPastDailyPicker(false);
                                }}
                                style={{
                                  textAlign: 'left',
                                  padding: '12px 12px',
                                  borderRadius: '12px',
                                  border: isSelected ? '1px solid rgba(59, 130, 246, 0.75)' : '1px solid rgba(71, 85, 105, 0.9)',
                                  backgroundColor: isSelected ? 'rgba(30, 64, 175, 0.24)' : 'rgba(15, 23, 42, 0.68)',
                                  color: '#f8fafc',
                                  cursor: 'pointer',
                                  font: 'inherit',
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', alignItems: 'center' }}>
                                  <div style={{ fontWeight: 800 }}>{`Daily #${num}`}</div>
                                  <div style={{ color: '#cbd5e1', fontSize: '0.86rem', fontWeight: 600 }}>{displayDate}</div>
                                </div>
                                <div style={{ marginTop: '6px', display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                                  <span style={{ color: '#ddd6fe', fontSize: '0.85rem', fontWeight: 700 }}>
                                    Daily: {getPastDailyStatusLabel(dailyEntry)}
                                  </span>
                                  <span style={{ color: '#fde68a', fontSize: '0.85rem', fontWeight: 700 }}>
                                    Hardcore: {getPastDailyStatusLabel(hardcoreEntry)}
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </>
                    );
                  })()}
                </div>
              </div>
            ), document.body)}

            {showSecondaryPanel && Object.keys(dailyCompletions).length > 0 && (
              <div style={{
                marginTop: '14px',
                padding: '14px 16px',
                background: 'linear-gradient(135deg, rgba(139, 92, 246, 0.12), rgba(139, 92, 246, 0.06))',
                borderRadius: '12px',
                border: '1px solid rgba(139, 92, 246, 0.35)',
                boxShadow: '0 2px 8px rgba(0,0,0,0.2)'
              }}>
                <button
                  type="button"
                  onClick={() => {
                    setShowDailyHistoryPanel((prev) => {
                      const next = !prev;
                      try { localStorage.setItem(key('nba-mantle-ui-show-daily-history'), next ? '1' : '0'); } catch {}
                      return next;
                    });
                  }}
                  style={{
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    cursor: 'pointer',
                    font: 'inherit',
                    textAlign: 'left',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                    <div
                      aria-hidden
                      style={{
                        width: '28px',
                        height: '28px',
                        borderRadius: '10px',
                        display: 'grid',
                        placeItems: 'center',
                        backgroundColor: 'rgba(139, 92, 246, 0.18)',
                        border: '1px solid rgba(139, 92, 246, 0.35)',
                        flex: '0 0 auto',
                      }}
                    >
                      🏆
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ color: '#e9d5ff', fontWeight: 700, fontSize: '14px', lineHeight: 1.2 }}>
                        Your daily mantles
                        <span style={{ color: '#94a3b8', fontWeight: 600, fontSize: '12px', marginLeft: '8px' }}>
                          {Object.keys(dailyCompletions).length} played
                        </span>
                      </div>
                      <div style={{ color: '#94a3b8', fontSize: '12px', marginTop: '3px' }}>
                        {showDailyHistoryPanel ? 'Expanded' : 'Collapsed'}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '0 0 auto' }}>
                    <span style={{ color: '#c4b5fd', fontWeight: 700, fontSize: '12px' }}>
                      {showDailyHistoryPanel ? 'Hide' : 'Show'}
                    </span>
                    <div style={{ color: '#c4b5fd', fontWeight: 700, fontSize: '18px', lineHeight: 1 }}>
                      {showDailyHistoryPanel ? '▾' : '▸'}
                    </div>
                  </div>
                </button>
                {showDailyHistoryPanel && (() => {
                  const items = Object.entries(dailyCompletions).sort(([a], [b]) => Number(a) - Number(b));
                  const selected = selectedDailyHistoryNum && dailyCompletions[selectedDailyHistoryNum]
                    ? selectedDailyHistoryNum
                    : (items.length ? String(items[items.length - 1][0]) : '');
                  return (
                    <div style={{ display: 'flex', gap: '8px', marginTop: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        value={selected}
                        onChange={(e) => setSelectedDailyHistoryNum(e.target.value)}
                        style={{
                          flex: '1 1 240px',
                          minWidth: '220px',
                          padding: '8px 10px',
                          borderRadius: '8px',
                          backgroundColor: 'rgba(15, 23, 42, 0.65)',
                          border: '1px solid rgba(139, 92, 246, 0.45)',
                          color: '#e9d5ff',
                          fontSize: '13px'
                        }}
                      >
                        {items.map(([num, entry]) => {
                          const guesses = typeof entry === 'object' && entry != null ? entry.guesses : null;
                          const answer = typeof entry === 'object' && entry != null ? String(entry?.answer || '').trim() : '';
                          const won = !(typeof entry === 'object' && entry != null && entry?.won === false);
                          return (
                            <option key={num} value={num} style={{ color: '#0f172a' }}>
                              {`Daily #${num} • ${won ? 'win' : 'reveal'}${guesses != null ? ` • ${guesses} guesses` : ''}${answer ? ` • ${answer}` : ''}`}
                            </option>
                          );
                        })}
                      </select>
                      <button
                        type="button"
                        onClick={() => selected && setSelectedDailyDetail(selected)}
                        disabled={!selected}
                        style={{
                          padding: '8px 12px',
                          borderRadius: '8px',
                          border: '1px solid rgba(139, 92, 246, 0.45)',
                          backgroundColor: selected ? 'rgba(139, 92, 246, 0.22)' : 'rgba(51, 65, 85, 0.35)',
                          color: selected ? '#e9d5ff' : '#94a3b8',
                          fontWeight: 700,
                          cursor: selected ? 'pointer' : 'not-allowed',
                        }}
                      >
                        Open
                      </button>
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Daily detail modal: tap a completed daily to see guesses */}
            {selectedDailyDetail != null && dailyCompletions[selectedDailyDetail] && (
              <div
                className="nm-overlay"
                onClick={() => setSelectedDailyDetail(null)}
                style={{
                  position: 'fixed',
                  inset: 0,
                  backgroundColor: 'rgba(15,23,42,0.85)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  zIndex: 50,
                  padding: '16px'
                }}
              >
                <div
                  className="nm-dialog"
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    width: '100%',
                    maxWidth: '420px',
                    maxHeight: '85vh',
                    background: 'linear-gradient(135deg, #1e293b, #334155)',
                    borderRadius: '16px',
                    padding: '20px',
                    boxShadow: '0 25px 50px -12px rgba(0,0,0,0.5)',
                    border: '1px solid rgba(139, 92, 246, 0.4)',
                    overflowY: 'auto'
                  }}
                >
                  {(() => {
                    const entry = dailyCompletions[selectedDailyDetail];
                    const dateStr = entry?.date ?? '';
                    let displayDate = dateStr;
                    try {
                      const d = new Date(dateStr + 'T12:00:00');
                      if (!isNaN(d.getTime())) {
                        displayDate = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
                      }
                    } catch {}
                    // Display in saved order only (chronological, never sort)
                    const history = Array.isArray(entry?.guessHistory) ? entry.guessHistory : [];
                    const top5 = Array.isArray(entry?.top5) ? entry.top5 : [];
                    return (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                          <div>
                            <h3 style={{ margin: 0, fontSize: '1.25rem', color: '#e5e7eb' }}>Daily #{selectedDailyDetail}</h3>
                            <p style={{ margin: '4px 0 0', fontSize: '0.9rem', color: '#94a3b8' }}>{entry?.answer ? `Answer: ${entry.answer} · ` : ''}{displayDate}{entry?.guesses != null ? ` · ${entry.guesses} guess${entry.guesses !== 1 ? 'es' : ''}` : ''}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => setSelectedDailyDetail(null)}
                            style={{ border: 'none', background: 'transparent', color: '#9ca3af', cursor: 'pointer', fontSize: '20px', padding: '4px 8px', borderRadius: '4px' }}
                          >
                            ×
                          </button>
                        </div>
                        <div style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '10px' }}>Recent guesses</div>
                        {history.length === 0 ? (
                          <p style={{ color: '#64748b', fontSize: '0.9rem' }}>No guesses saved for this daily.</p>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                            {history.map((item, idx) => (
                              <div
                                key={idx}
                                style={{
                                  padding: '10px 12px',
                                  borderRadius: '8px',
                                  backgroundColor: 'rgba(15, 23, 42, 0.5)',
                                  border: '1px solid #334155'
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                                  <span style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, fontWeight: '600', color: '#f1f5f9' }}>{renderPlayerAvatar(item.name, { size: 28, radius: 6 })}{idx + 1}. {item.name}</span>
                                  <span style={{ color: getScoreColor(item.score), fontWeight: 'bold', fontSize: '14px' }}>{item.score}/100</span>
                                </div>
                                <ScoreBar score={item.score} showLabel={false} />
                              </div>
                            ))}
                          </div>
                        )}
                        <div style={{ fontSize: '13px', color: '#94a3b8', margin: '16px 0 10px' }}>Top 5 Most Similar</div>
                        {top5.length === 0 ? (
                          <p style={{ color: '#64748b', fontSize: '0.9rem' }}>No Top 5 saved for this daily.</p>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            {top5.map((item, idx) => {
                              const name = Array.isArray(item) ? item[0] : item?.name;
                              const score = Array.isArray(item) ? item[1] : item?.score;
                              return (
                                <div
                                  key={`top5-${idx}-${String(name || '')}`}
                                  style={{
                                    padding: '10px 12px',
                                    borderRadius: '8px',
                                    backgroundColor: 'rgba(15, 23, 42, 0.5)',
                                    border: '1px solid #334155',
                                  }}
                                >
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                    <span style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, fontWeight: 600, color: '#f1f5f9' }}>{renderPlayerAvatar(name, { size: 28, radius: 6 })}{idx + 1}. {name || 'Unknown'}</span>
                                    <span style={{ color: getScoreColor(score), fontWeight: 'bold', fontSize: '14px' }}>
                                      {Number.isFinite(Number(score)) ? `${Number(score)}/100` : '-'}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
              </div>
            )}

            {/* Past Hardcore Dailies */}
            {showSecondaryPanel && Object.keys(ballKnowledgeDailyCompletions).length > 0 && (
              <div style={{
                marginTop: '14px',
                padding: '14px 16px',
                background: 'linear-gradient(135deg, rgba(217, 119, 6, 0.12), rgba(217, 119, 6, 0.06))',
                borderRadius: '12px',
                border: '1px solid rgba(217, 119, 6, 0.35)',
                boxShadow: '0 2px 8px rgba(0,0,0,0.2)'
              }}>
                <button
                  type="button"
                  onClick={() => {
                    setShowHardcoreHistoryPanel((prev) => {
                      const next = !prev;
                      try { localStorage.setItem(key('nba-mantle-ui-show-hardcore-history'), next ? '1' : '0'); } catch {}
                      return next;
                    });
                  }}
                  style={{
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    cursor: 'pointer',
                    font: 'inherit',
                    textAlign: 'left',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                    <div
                      aria-hidden
                      style={{
                        width: '28px',
                        height: '28px',
                        borderRadius: '10px',
                        display: 'grid',
                        placeItems: 'center',
                        backgroundColor: 'rgba(217, 119, 6, 0.16)',
                        border: '1px solid rgba(217, 119, 6, 0.32)',
                        flex: '0 0 auto',
                      }}
                    >
                      🧠
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ color: '#fef3c7', fontWeight: 700, fontSize: '14px', lineHeight: 1.2 }}>
                        Your hardcore dailies
                        <span style={{ color: '#94a3b8', fontWeight: 600, fontSize: '12px', marginLeft: '8px' }}>
                          {Object.keys(ballKnowledgeDailyCompletions).length} played
                        </span>
                      </div>
                      <div style={{ color: '#94a3b8', fontSize: '12px', marginTop: '3px' }}>
                        {showHardcoreHistoryPanel ? 'Expanded' : 'Collapsed'}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '0 0 auto' }}>
                    <span style={{ color: '#fcd34d', fontWeight: 700, fontSize: '12px' }}>
                      {showHardcoreHistoryPanel ? 'Hide' : 'Show'}
                    </span>
                    <div style={{ color: '#fcd34d', fontWeight: 700, fontSize: '18px', lineHeight: 1 }}>
                      {showHardcoreHistoryPanel ? '▾' : '▸'}
                    </div>
                  </div>
                </button>
                {showHardcoreHistoryPanel && (() => {
                  const items = Object.entries(ballKnowledgeDailyCompletions).sort(([a], [b]) => Number(a) - Number(b));
                  const selected = selectedHardcoreHistoryNum && ballKnowledgeDailyCompletions[selectedHardcoreHistoryNum]
                    ? selectedHardcoreHistoryNum
                    : (items.length ? String(items[items.length - 1][0]) : '');
                  return (
                    <div style={{ display: 'flex', gap: '8px', marginTop: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        value={selected}
                        onChange={(e) => setSelectedHardcoreHistoryNum(e.target.value)}
                        style={{
                          flex: '1 1 240px',
                          minWidth: '220px',
                          padding: '8px 10px',
                          borderRadius: '8px',
                          backgroundColor: 'rgba(15, 23, 42, 0.65)',
                          border: '1px solid rgba(217, 119, 6, 0.45)',
                          color: '#fef3c7',
                          fontSize: '13px'
                        }}
                      >
                        {items.map(([num, entry]) => {
                          const guesses = typeof entry === 'object' && entry != null ? entry.guesses : null;
                          const answer = typeof entry === 'object' && entry != null ? String(entry?.answer || '').trim() : '';
                          const won = !(typeof entry === 'object' && entry != null && entry?.won === false);
                          return (
                            <option key={num} value={num} style={{ color: '#0f172a' }}>
                              {`Hardcore #${num} • ${won ? 'win' : 'reveal'}${guesses != null ? ` • ${guesses} guesses` : ''}${answer ? ` • ${answer}` : ''}`}
                            </option>
                          );
                        })}
                      </select>
                      <button
                        type="button"
                        onClick={() => selected && setSelectedBallKnowledgeDetail(selected)}
                        disabled={!selected}
                        style={{
                          padding: '8px 12px',
                          borderRadius: '8px',
                          border: '1px solid rgba(217, 119, 6, 0.45)',
                          backgroundColor: selected ? 'rgba(217, 119, 6, 0.22)' : 'rgba(51, 65, 85, 0.35)',
                          color: selected ? '#fef3c7' : '#94a3b8',
                          fontWeight: 700,
                          cursor: selected ? 'pointer' : 'not-allowed',
                        }}
                      >
                        Open
                      </button>
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Hardcore Daily detail modal */}
            {selectedBallKnowledgeDetail != null && ballKnowledgeDailyCompletions[selectedBallKnowledgeDetail] && (
              <div
                className="nm-overlay"
                onClick={() => setSelectedBallKnowledgeDetail(null)}
                style={{
                  position: 'fixed',
                  inset: 0,
                  backgroundColor: 'rgba(15,23,42,0.85)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  zIndex: 50,
                  padding: '16px'
                }}
              >
                <div
                  className="nm-dialog"
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    width: '100%',
                    maxWidth: '420px',
                    maxHeight: '85vh',
                    background: 'linear-gradient(135deg, #1e293b, #334155)',
                    borderRadius: '16px',
                    padding: '20px',
                    boxShadow: '0 25px 50px -12px rgba(0,0,0,0.5)',
                    border: '1px solid rgba(217, 119, 6, 0.4)',
                    overflowY: 'auto'
                  }}
                >
                  {(() => {
                    const entry = ballKnowledgeDailyCompletions[selectedBallKnowledgeDetail];
                    const dateStr = entry?.date ?? '';
                    let displayDate = dateStr;
                    try {
                      const d = new Date(dateStr + 'T12:00:00');
                      if (!isNaN(d.getTime())) {
                        displayDate = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
                      }
                    } catch {}
                    const history = Array.isArray(entry?.guessHistory) ? entry.guessHistory : [];
                    const top5 = Array.isArray(entry?.top5) ? entry.top5 : [];
                    return (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                          <div>
                            <h3 style={{ margin: 0, fontSize: '1.25rem', color: '#e5e7eb' }}>Hardcore Daily #{selectedBallKnowledgeDetail}</h3>
                            <p style={{ margin: '4px 0 0', fontSize: '0.9rem', color: '#94a3b8' }}>{entry?.answer ? `Answer: ${entry.answer} · ` : ''}{displayDate}{entry?.guesses != null ? ` · ${entry.guesses} guess${entry.guesses !== 1 ? 'es' : ''}` : ''}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => setSelectedBallKnowledgeDetail(null)}
                            style={{ border: 'none', background: 'transparent', color: '#9ca3af', cursor: 'pointer', fontSize: '20px', padding: '4px 8px', borderRadius: '4px' }}
                          >
                            ×
                          </button>
                        </div>
                        <div style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '10px' }}>Recent guesses</div>
                        {history.length === 0 ? (
                          <p style={{ color: '#64748b', fontSize: '0.9rem' }}>No guesses saved for this daily.</p>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                            {history.map((item, idx) => (
                              <div
                                key={idx}
                                style={{
                                  padding: '10px 12px',
                                  borderRadius: '8px',
                                  backgroundColor: 'rgba(15, 23, 42, 0.5)',
                                  border: '1px solid #334155'
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                                  <span style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, fontWeight: '600', color: '#f1f5f9' }}>{renderPlayerAvatar(item.name, { size: 28, radius: 6 })}{idx + 1}. {item.name}</span>
                                  <span style={{ color: getScoreColor(item.score), fontWeight: 'bold', fontSize: '14px' }}>{item.score}/100</span>
                                </div>
                                <ScoreBar score={item.score} showLabel={false} />
                              </div>
                            ))}
                          </div>
                        )}
                        <div style={{ fontSize: '13px', color: '#94a3b8', margin: '16px 0 10px' }}>Top 5 Most Similar</div>
                        {top5.length === 0 ? (
                          <p style={{ color: '#64748b', fontSize: '0.9rem' }}>No Top 5 saved for this daily.</p>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            {top5.map((item, idx) => {
                              const name = Array.isArray(item) ? item[0] : item?.name;
                              const score = Array.isArray(item) ? item[1] : item?.score;
                              return (
                                <div
                                  key={`top5-hardcore-${idx}-${String(name || '')}`}
                                  style={{
                                    padding: '10px 12px',
                                    borderRadius: '8px',
                                    backgroundColor: 'rgba(15, 23, 42, 0.5)',
                                    border: '1px solid #334155',
                                  }}
                                >
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                    <span style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, fontWeight: 600, color: '#f1f5f9' }}>{renderPlayerAvatar(name, { size: 28, radius: 6 })}{idx + 1}. {name || 'Unknown'}</span>
                                    <span style={{ color: getScoreColor(score), fontWeight: 'bold', fontSize: '14px' }}>
                                      {Number.isFinite(Number(score)) ? `${Number(score)}/100` : '-'}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
              </div>
            )}
          </div>
          
          
        </div>

        {/* How to Play Modal */}
        {showHowToPlay && (
          <div
            className="nm-howto-overlay nm-overlay"
            onClick={() => setShowHowToPlay(false)}
            style={{
              position: 'fixed',
              inset: 0,
              backgroundColor: 'rgba(15,23,42,0.85)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 50,
              padding: '16px',
            }}
          >
            <div
              className="nm-howto-modal nm-dialog"
              onClick={(e) => e.stopPropagation()}
              style={{
                width: '100%',
                maxWidth: '540px',
                maxHeight: '100%',
                background: 'linear-gradient(135deg, #0f172a, #1e293b)',
                borderRadius: '16px',
                padding: '20px',
                boxShadow: '0 25px 50px -12px rgba(0,0,0,0.75)',
                border: '1px solid #334155',
                overflowY: 'auto',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <h2 style={{ fontSize: '1.4rem', margin: 0, color: '#e5e7eb' }}>How to Play NBA Mantle</h2>
                <button
                  onClick={() => setShowHowToPlay(false)}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: '#9ca3af',
                    cursor: 'pointer',
                    fontSize: '18px',
                    padding: '4px 8px',
                    borderRadius: '999px',
                  }}
                >
                  ×
                </button>
              </div>

              <div
                style={{
                  display: 'grid',
                  gap: '12px',
                  marginBottom: '14px',
                }}
              >
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: '12px',
                    border: '1px solid #334155',
                    background: 'rgba(15, 23, 42, 0.35)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                    <div style={{ color: '#e5e7eb', fontWeight: 700, fontSize: '0.95rem' }}>🎯 Goal</div>
                    <div style={{ color: '#93c5fd', fontWeight: 700, fontSize: '0.95rem' }}>Get to 100</div>
                  </div>
                  <div style={{ marginTop: '6px', color: '#cbd5e1', fontSize: '0.95rem', lineHeight: 1.45 }}>
                    Guess players to find the <strong>mystery player</strong>. Each guess gives a <strong>0–100</strong> similarity score.
                  </div>
                </div>

                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: '12px',
                    border: '1px solid #334155',
                    background: 'rgba(15, 23, 42, 0.35)',
                  }}
                >
                  <div style={{ color: '#e5e7eb', fontWeight: 700, fontSize: '0.95rem', marginBottom: '8px' }}>⚡ How it works</div>
                  <div style={{ display: 'grid', gap: '8px' }}>
                    <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                      <div style={{ width: '22px', height: '22px', borderRadius: '8px', backgroundColor: '#1d4ed8', color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: '12px' }}>1</div>
                      <div style={{ color: '#cbd5e1', fontSize: '0.95rem', lineHeight: 1.45 }}>
                        Type a player and hit <strong>Submit Guess</strong>.
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                      <div style={{ width: '22px', height: '22px', borderRadius: '8px', backgroundColor: '#7c3aed', color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: '12px' }}>2</div>
                      <div style={{ color: '#cbd5e1', fontSize: '0.95rem', lineHeight: 1.45 }}>
                        Use the <strong>breakdown</strong> chips to see what made them similar. Hover or tap a chip to see what it means.
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                      <div style={{ width: '22px', height: '22px', borderRadius: '8px', backgroundColor: '#059669', color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: '12px' }}>3</div>
                      <div style={{ color: '#cbd5e1', fontSize: '0.95rem', lineHeight: 1.45 }}>
                        Adjust your next guess. <strong>Higher score = closer</strong>.
                      </div>
                    </div>
                  </div>
                  <div style={{ marginTop: '10px', color: '#94a3b8', fontSize: '0.85rem', lineHeight: 1.45 }}>
                    Exact scoring is intentionally a bit hidden. Think of it as <strong>clues</strong>, not a formula.
                  </div>
                </div>

                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: '12px',
                    border: '1px solid #334155',
                    background: 'rgba(15, 23, 42, 0.35)',
                  }}
                >
                  <div style={{ color: '#e5e7eb', fontWeight: 700, fontSize: '0.95rem', marginBottom: '10px' }}>🕹️ Modes</div>
                  <div className="nm-howto-modes" style={{ display: 'grid', gap: '8px' }}>
                    <div className="nm-howto-mode-row" style={{ display: 'grid', gridTemplateColumns: '170px minmax(0, 1fr)', gap: '10px', alignItems: 'center' }}>
                      <span className="nm-howto-mode-name" style={{ color: '#e9d5ff', fontWeight: 700 }}>📅 Daily</span>
                      <span className="nm-howto-mode-desc" style={{ color: '#94a3b8', fontSize: '0.9rem' }}>One puzzle/day • one saved completion/day</span>
                    </div>
                    <div className="nm-howto-mode-row" style={{ display: 'grid', gridTemplateColumns: '170px minmax(0, 1fr)', gap: '10px', alignItems: 'center' }}>
                      <span className="nm-howto-mode-name" style={{ color: '#fef3c7', fontWeight: 700 }}>🧠 Hardcore Daily</span>
                      <span className="nm-howto-mode-desc" style={{ color: '#94a3b8', fontSize: '0.9rem' }}>Harder list • one saved completion/day</span>
                    </div>
                    <div className="nm-howto-mode-row" style={{ display: 'grid', gridTemplateColumns: '170px minmax(0, 1fr)', gap: '10px', alignItems: 'center' }}>
                      <span className="nm-howto-mode-name" style={{ color: '#bbf7d0', fontWeight: 700 }}>😊 All Stars 1986+</span>
                      <span className="nm-howto-mode-desc" style={{ color: '#94a3b8', fontSize: '0.9rem' }}>All-Star players only</span>
                    </div>
                    <div className="nm-howto-mode-row" style={{ display: 'grid', gridTemplateColumns: '170px minmax(0, 1fr)', gap: '10px', alignItems: 'center' }}>
                      <span className="nm-howto-mode-name" style={{ color: '#bfdbfe', fontWeight: 700 }}>🏆 Classic</span>
                      <span className="nm-howto-mode-desc" style={{ color: '#94a3b8', fontSize: '0.9rem' }}>Modern (2011+) • 6+ seasons</span>
                    </div>
                    <div className="nm-howto-mode-row" style={{ display: 'grid', gridTemplateColumns: '170px minmax(0, 1fr)', gap: '10px', alignItems: 'center' }}>
                      <span className="nm-howto-mode-name" style={{ color: '#fde68a', fontWeight: 700 }}>🌟 All Players</span>
                      <span className="nm-howto-mode-desc" style={{ color: '#94a3b8', fontSize: '0.9rem' }}>Full database</span>
                    </div>
                  </div>
                </div>

                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: '12px',
                    border: '1px solid #334155',
                    background: 'rgba(15, 23, 42, 0.35)',
                  }}
                >
                  <div style={{ color: '#e5e7eb', fontWeight: 700, fontSize: '0.95rem', marginBottom: '8px' }}>🎁 Rewards & Social</div>
                  <div style={{ display: 'grid', gap: '6px', color: '#cbd5e1', fontSize: '0.9rem', lineHeight: 1.45 }}>
                    <div><strong>Streak rewards:</strong> earn badge unlocks at 3 / 7 / 14 / 30-day streaks.</div>
                    <div><strong>Post-game insights:</strong> quick summary of trend and best jump.</div>
                    <div><strong>Share cards:</strong> use Share or Export Card to post your result with puzzle # and progress chart.</div>
                  </div>
                  <div style={{ marginTop: '6px', color: '#94a3b8', fontSize: '0.82rem' }}>
                    These features are optional extras; core gameplay is unchanged.
                  </div>
                </div>

                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: '12px',
                    border: '1px solid #334155',
                    background: 'rgba(15, 23, 42, 0.35)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', marginBottom: '10px' }}>
                    <div style={{ color: '#e5e7eb', fontWeight: 700, fontSize: '0.95rem' }}>🧩 Breakdown clues</div>
                    <div style={{ color: '#94a3b8', fontSize: '0.85rem' }}>Closer match → higher score</div>
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                      gap: '8px',
                    }}
                  >
                    {[
                      ['Same team (seasons)', 'Shared-team seasons: 0–50 (more seasons on the same team = higher).'],
                      ['Shared teammates', 'Shared teammate overlap: 0–5 (more shared teammates = higher).'],
                      ['Shared franchises', 'Shared franchise overlap: 0–10 (same orgs = higher).'],
                      ['Position', 'Position similarity: 0–10 (closer roles on the court = higher).'],
                      ['Start year', 'Start-year similarity: 0–10 (closer start years = higher).'],
                      ['Career length', 'Career-length similarity: 0–6 (closer career span = higher).'],
                      ['Accolades', 'Awards/recognition overlap: All-Star / All-NBA / All-Defense / All-Rookie (and similar). Higher = more shared honors.'],
                    ].map(([title, desc]) => (
                      <div
                        key={title}
                        style={{
                          padding: '10px 10px',
                          borderRadius: '10px',
                          backgroundColor: 'rgba(30, 41, 59, 0.55)',
                          border: '1px solid rgba(51, 65, 85, 0.9)',
                        }}
                      >
                        <div style={{ color: '#e5e7eb', fontWeight: 700, fontSize: '0.9rem', marginBottom: '4px' }}>
                          {title}
                        </div>
                        <div style={{ color: '#94a3b8', fontSize: '0.82rem', lineHeight: 1.35 }}>
                          {desc}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div style={{ marginTop: '10px', color: '#cbd5e1', fontSize: '0.9rem', lineHeight: 1.45 }}>
                    Tip: start broad (similar start year / similar position), then use team + teammate overlap to zoom in.
                  </div>
                  <div style={{ marginTop: '6px', color: '#94a3b8', fontSize: '0.85rem' }}>
                    You can always press <strong>Reveal</strong> to see the answer and the top 5 closest players.
                  </div>
                </div>
              </div>

              <div style={{ position: 'sticky', bottom: 0, marginTop: '12px' }}>
                <button
                  onClick={() => setShowHowToPlay(false)}
                  style={{
                    width: '100%',
                    padding: '10px 18px',
                    borderRadius: '10px',
                    border: 'none',
                    backgroundColor: '#3b82f6',
                    color: 'white',
                    fontWeight: 'bold',
                    cursor: 'pointer',
                    fontSize: '0.95rem',
                  }}
                >
                  Got it, let&apos;s play
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Stats Modal */}
        {showStats && (
          <div
            className="nm-overlay"
            onClick={() => setShowStats(false)}
            style={{
              position: 'fixed',
              inset: 0,
              backgroundColor: 'rgba(15,23,42,0.85)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 50,
              padding: '16px',
            }}
          >
            <div
              className="nm-dialog"
              onClick={(e) => e.stopPropagation()}
              style={{
                width: '100%',
                maxWidth: '540px',
                maxHeight: '100%',
                background: 'linear-gradient(135deg, #0f172a, #1e293b)',
                borderRadius: '16px',
                padding: '20px',
                boxShadow: '0 25px 50px -12px rgba(0,0,0,0.75)',
                border: '1px solid #334155',
                overflowY: 'auto',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <h2 style={{ fontSize: '1.4rem', margin: 0, color: '#e5e7eb' }}>Stats</h2>
                <button
                  onClick={() => setShowStats(false)}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: '#9ca3af',
                    cursor: 'pointer',
                    fontSize: '18px',
                    padding: '4px 8px',
                    borderRadius: '999px',
                  }}
                >
                  ×
                </button>
              </div>

              {(() => {
                const dailyStats = computeDailyStats(dailyCompletions, todayDailyIndex);
                const bkdStats = computeDailyStats(ballKnowledgeDailyCompletions, todayDailyIndex);
                const dailyWins = getWinsCount(dailyCompletions);
                const bkdWins = getWinsCount(ballKnowledgeDailyCompletions);

                const pill = (label, value, tint, subLabel = '') => (
                  <div
                    key={`${label}-${subLabel}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '10px',
                      padding: '10px 12px',
                      borderRadius: '12px',
                      border: `1px solid ${tint.border}`,
                      backgroundColor: tint.bg,
                      color: tint.fg,
                      fontSize: '13px',
                      fontWeight: 800,
                      lineHeight: 1.2,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ opacity: 0.95, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</div>
                      {subLabel ? (
                        <div style={{ marginTop: '2px', opacity: 0.75, fontSize: '12px', fontWeight: 700 }}>
                          {subLabel}
                        </div>
                      ) : null}
                    </div>
                    <span style={{ color: 'white' }}>{value}</span>
                  </div>
                );

                const dailyTint = { bg: 'rgba(139, 92, 246, 0.14)', border: 'rgba(139, 92, 246, 0.40)', fg: '#e9d5ff' };
                const bkdTint = { bg: 'rgba(217, 119, 6, 0.12)', border: 'rgba(217, 119, 6, 0.34)', fg: '#fef3c7' };
                const renderRecentGuesses = (label, stats, tint) => (
                  <div
                    style={{
                      borderRadius: '12px',
                      border: `1px solid ${tint.border}`,
                      backgroundColor: tint.bg,
                      padding: '10px 12px',
                    }}
                  >
                    <div style={{ color: tint.fg, fontSize: '12px', fontWeight: 800, marginBottom: '8px' }}>
                      {label} recent guesses
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {(Array.isArray(stats?.recent) ? stats.recent : []).map((r) => (
                        <span
                          key={`recent-${r?.num ?? 'x'}`}
                          title={`Daily #${r?.num ?? '-'}`}
                          style={{
                            borderRadius: '999px',
                            border: '1px solid rgba(148, 163, 184, 0.45)',
                            padding: '4px 8px',
                            color: '#e2e8f0',
                            fontSize: '11px',
                            fontWeight: 700,
                            backgroundColor: 'rgba(15, 23, 42, 0.55)',
                          }}
                        >
                          #{r?.num ?? '-'}: {r?.guesses == null ? '-' : r.guesses}
                        </span>
                      ))}
                    </div>
                  </div>
                );

                return (
                  <div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px' }}>
                      {pill('Daily', dailyWins, dailyTint, 'Wins')}
                      {pill('Hardcore', bkdWins, bkdTint, 'Wins')}
                      {pill('Daily', dailyStats.currentStreak, dailyTint, 'Live streak')}
                      {pill('Hardcore', bkdStats.currentStreak, bkdTint, 'Live streak')}
                      {pill('Daily', dailyStats.maxStreak, dailyTint, 'Best live streak')}
                      {pill('Hardcore', bkdStats.maxStreak, bkdTint, 'Best live streak')}
                    </div>
                    <div style={{ marginTop: '10px', color: '#94a3b8', fontSize: '12px', lineHeight: 1.35 }}>
                      Streaks only count when you solve on the scheduled day. Solving past days won’t change streaks.
                    </div>
                    <div style={{ marginTop: '12px', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px' }}>
                      {[
                        { label: 'Daily unlocks', unlocked: getUnlockedStreakRewardTiers(dailyStats.maxStreak), tint: dailyTint },
                        { label: 'Hardcore unlocks', unlocked: getUnlockedStreakRewardTiers(bkdStats.maxStreak), tint: bkdTint },
                      ].map((block) => (
                        <div
                          key={block.label}
                          style={{
                            borderRadius: '12px',
                            border: `1px solid ${block.tint.border}`,
                            backgroundColor: block.tint.bg,
                            padding: '10px 12px',
                          }}
                        >
                          <div style={{ color: block.tint.fg, fontSize: '12px', fontWeight: 800, marginBottom: '8px' }}>
                            {block.label}
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                            {block.unlocked.length === 0 ? (
                              <span style={{ color: '#94a3b8', fontSize: '11px', fontWeight: 700 }}>No cosmetics unlocked yet</span>
                            ) : (
                              block.unlocked.map((tier) => (
                                <span
                                  key={`${block.label}-${tier.id}`}
                                  style={{
                                    borderRadius: '999px',
                                    border: `1px solid ${tier.color}88`,
                                    backgroundColor: `${tier.color}22`,
                                    color: '#f8fafc',
                                    padding: '4px 8px',
                                    fontSize: '11px',
                                    fontWeight: 800,
                                  }}
                                >
                                  {tier.emoji} {tier.frame}
                                </span>
                              ))
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div style={{ marginTop: '12px', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px' }}>
                      {renderRecentGuesses('Daily', dailyStats, dailyTint)}
                      {renderRecentGuesses('Hardcore', bkdStats, bkdTint)}
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>
        )}

        {/* More games / About modal */}
        {showMoreGames && (
          <div
            className="nm-overlay"
            onClick={() => setShowMoreGames(false)}
            style={{
              position: 'fixed',
              inset: 0,
              backgroundColor: 'rgba(15,23,42,0.85)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 50,
              padding: '16px',
              overflowY: 'auto',
            }}
          >
            <div
              className="nm-dialog"
              onClick={(e) => e.stopPropagation()}
              style={{
                width: '100%',
                maxWidth: '480px',
                background: 'linear-gradient(135deg, #0f172a, #1e293b)',
                borderRadius: '16px',
                padding: '24px',
                boxShadow: '0 25px 50px -12px rgba(0,0,0,0.75)',
                border: '1px solid #334155',
                maxHeight: '85vh',
                overflowY: 'auto',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                <h2 style={{ fontSize: '1.3rem', margin: 0, color: '#e5e7eb' }}>More / About</h2>
                <button
                  onClick={() => setShowMoreGames(false)}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: '#9ca3af',
                    cursor: 'pointer',
                    fontSize: '18px',
                    padding: '4px 8px',
                    borderRadius: '999px',
                  }}
                >
                  ×
                </button>
              </div>

              <div
                style={{
                  padding: '14px 14px',
                  borderRadius: '14px',
                  border: '1px solid rgba(59, 130, 246, 0.35)',
                  background: 'linear-gradient(135deg, rgba(59, 130, 246, 0.12), rgba(15, 23, 42, 0.35))',
                  marginBottom: '14px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', marginBottom: '8px' }}>
                  <div style={{ color: '#e5e7eb', fontWeight: 700, fontSize: '1rem' }}>👋 About the creator</div>
                  <div style={{ color: '#93c5fd', fontWeight: 700, fontSize: '0.85rem' }}>Beta</div>
                </div>
                <div style={{ color: '#cbd5e1', fontSize: '0.95rem', lineHeight: 1.5 }}>
                  Hey, I&apos;m <strong>Josh</strong>, an undergrad at Northeastern studying <strong>Data Science</strong>. I built NBA Mantle because I love the NBA and stats.
                </div>
                <div style={{ marginTop: '10px', display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' }}>
                  <a
                    href="https://instagram.com/jomohoops"
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '10px 12px',
                      borderRadius: '12px',
                      backgroundColor: 'rgba(236, 72, 153, 0.16)',
                      border: '1px solid rgba(236, 72, 153, 0.35)',
                      color: '#fce7f3',
                      textDecoration: 'none',
                      fontWeight: 700,
                      fontSize: '0.9rem',
                    }}
                  >
                    <span>📷</span>
                    Instagram @jomohoops
                  </a>
                  <div style={{ color: '#94a3b8', fontSize: '0.9rem' }}>
                    Questions or bugs? DM me or email jmoy2077@gmail.com. Also, share it with friends.
                  </div>
                </div>
              </div>

              <p style={{ margin: '0 0 14px', color: '#94a3b8', fontSize: '0.85rem' }}>
                Player photos: NBA.com and Wikimedia Commons.{' '}
                <a
                  href={`${import.meta.env.BASE_URL.replace(/\/$/, '')}/photo-credits.html`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: '#93c5fd' }}
                >
                  Photo credits
                </a>
              </p>

              <div className="nm-more-games">
                <div className="nm-more-games__kicker">More games</div>
                <a
                  className="nm-more-games__card nm-more-games__card--featured"
                  href="https://playstartingfive.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="nm-more-games__title">
                    Starting <span className="nm-more-games__accent">Five</span>
                  </span>
                  <span className="nm-more-games__desc">
                    Build a five from any NBA season since 1946-47. Daily puzzle, ranked, head to head and online tournaments with friends.
                  </span>
                  <span className="nm-more-games__cta">Play Starting Five →</span>
                </a>
                <a
                  className="nm-more-games__card"
                  href="https://joshuamoy.com/budgetball/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="nm-more-games__title">NBA Budget Ball</span>
                  <span className="nm-more-games__desc">Build a champion on a budget: salary cap roster builder and season sim.</span>
                  <span className="nm-more-games__cta">Play →</span>
                </a>
                <a className="nm-more-games__card" href="https://joshuamoy.com/" target="_blank" rel="noopener noreferrer">
                  <span className="nm-more-games__title">Joshua Moy</span>
                  <span className="nm-more-games__desc">More games and data projects.</span>
                  <span className="nm-more-games__cta">joshuamoy.com →</span>
                </a>
              </div>
            </div>
          </div>
        )}

        <div className="main-layout main-layout--with-history">
          <div className="play-stage">
            {/* Input Section */}
            <div style={{ 
              background: 'linear-gradient(135deg, #1e293b, #334155)',
              borderRadius: '16px',
              padding: '16px',
              border: '1px solid #334155',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
            }} ref={guessSectionRef} className="nm-guess-box">
              <h3 style={{ fontSize: '1.15rem', marginBottom: '8px', color: '#f1f5f9', fontWeight: 800 }}>Guess a player</h3>

              {!gameWon && !showAnswer && !dailyAlreadyPlayed && !ballKnowledgeDailyAlreadyPlayed && (
                <div className="nm-ceiling-hint" role="status" aria-live="polite">
                  {targetMaxSimilar != null ? (
                    <span className="nm-ceiling-hint__line">
                      The closest any guess gets to the mystery player is{' '}
                      <span className="nm-ceiling-hint__value">{targetMaxSimilar}/100</span>.
                    </span>
                  ) : (
                    <span className="nm-ceiling-hint--loading">Finding similarity range…</span>
                  )}
                </div>
              )}
              
              {(() => {
                const end = getEndScreenModel();
                if (!end) return null;

                const isHardcore = gameMode === 'ballKnowledgeDaily';
                const completion = getActiveCompletionEntry();
                const dateStr = typeof completion === 'object' && completion != null ? completion?.date ?? '' : '';
                const completionHistory =
                  typeof completion === 'object' && completion != null && Array.isArray(completion?.guessHistory)
                    ? completion.guessHistory
                    : [];
                const historyForInsights = guessHistory.length > 0 ? guessHistory : completionHistory;
                const insights = computePostGameInsights({
                  history: historyForInsights,
                });
                const modeStats = computeDailyStats(
                  gameMode === 'ballKnowledgeDaily' ? ballKnowledgeDailyCompletions : dailyCompletions,
                  todayDailyIndex
                );
                const rewardTier = getStreakRewardTier(modeStats?.maxStreak ?? 0);
                let displayDate = dateStr;
                try {
                  const d = new Date((dateStr ?? '') + 'T12:00:00');
                  if (!isNaN(d.getTime())) displayDate = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
                } catch {}

                const accentBorder = end.state === 'won'
                  ? '1px solid rgba(34, 197, 94, 0.35)'
                  : isHardcore
                  ? '1px solid rgba(217, 119, 6, 0.35)'
                  : '1px solid rgba(139, 92, 246, 0.35)';

                const accentBg = end.state === 'won'
                  ? 'rgba(34, 197, 94, 0.18)'
                  : isHardcore
                  ? 'rgba(217, 119, 6, 0.15)'
                  : 'rgba(139, 92, 246, 0.15)';

                return (
                  <div className={`nm-end-card nm-end-card--${end.state === 'won' ? 'won' : 'reveal'}`} style={{ padding: '12px', borderRadius: '12px', backgroundColor: accentBg, border: accentBorder }}>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: '1.7rem', marginBottom: '6px' }}>{end.state === 'won' ? '🎉' : '🎯'}</div>
                      <div style={{ marginBottom: '6px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' }}>
                        <div style={rewardTier ? { borderRadius: '16px', padding: '3px', border: `2px solid ${rewardTier.color}`, boxShadow: `0 0 18px ${rewardTier.color}66` } : {}}>
                          {renderPlayerAvatar(end.answer, { size: 56, radius: 12 })}
                        </div>
                        {rewardTier ? (
                          <div style={{ color: rewardTier.color, fontSize: '0.78rem', fontWeight: 800 }}>
                            {rewardTier.emoji} Streak reward unlocked: {rewardTier.frame}
                          </div>
                        ) : null}
                      </div>
                      {end.state === 'won' ? (
                        <p style={{ margin: 0, fontSize: '1rem', color: 'white' }}>
                          {gameMode === 'daily' ? 'Daily' : gameMode === 'ballKnowledgeDaily' ? 'Hardcore Daily' : 'Game'} #{activeDailyNumber}{displayDate ? ` (${displayDate})` : ''}: you got it in <strong>{end.guesses ?? '?'}</strong> guesses! The answer was <strong>{end.answer}</strong>.
                        </p>
                      ) : (
                        <p style={{ margin: 0, fontSize: '1rem', color: 'white' }}>
                          The answer was <strong>{end.answer}</strong>
                        </p>
                      )}

                      {insights ? (
                        <div
                          style={{
                            marginTop: '10px',
                            backgroundColor: 'rgba(15, 23, 42, 0.45)',
                            border: '1px solid rgba(148, 163, 184, 0.35)',
                            borderRadius: '10px',
                            padding: '8px 10px',
                          }}
                        >
                          <div style={{ color: '#bfdbfe', fontSize: '0.8rem', fontWeight: 800 }}>
                            Insights: Trend <strong>{insights.trendDelta >= 0 ? '+' : ''}{insights.trendDelta}</strong>
                            {' · '}Best leap <strong>+{insights.bestLeap}</strong>{insights.bestLeapAt ? ` (G${insights.bestLeapAt})` : ''}
                          </div>
                        </div>
                      ) : null}

                      {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') ? (
                        <div style={{ marginTop: '8px', color: '#cbd5e1', fontSize: '0.8rem', display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span>Daily recap:</span>
                          <span><strong>{end.guesses ?? guessCount}</strong> guesses</span>
                          {insights ? <span>best leap <strong>+{insights.bestLeap}</strong></span> : null}
                        </div>
                      ) : null}
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        gap: '10px',
                        flexWrap: 'wrap',
                        marginTop: '12px',
                        justifyContent: 'center',
                        alignItems: 'center',
                      }}
                    >
                      <button
                        type="button"
                        className="nm-btn nm-btn--primary"
                        onClick={() => setShowResultsModal(true)}
                      >
                        View results
                      </button>
                      {end.canShare && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              handleShare({
                                mode: gameMode === 'ballKnowledgeDaily' ? 'hardcore' : gameMode,
                                dailyNumber: activeDailyNumber,
                                answer: end.answer,
                                guesses: end.guesses ?? guessCount,
                              })
                            }
                            style={{
                              padding: '10px 16px',
                              borderRadius: '8px',
                              border: 'none',
                              backgroundColor: '#3b82f6',
                              color: 'white',
                              fontWeight: '800',
                              cursor: 'pointer',
                              fontSize: '0.9rem',
                            }}
                          >
                            📤 Share
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleShareImage({
                                mode: gameMode === 'ballKnowledgeDaily' ? 'hardcore' : gameMode,
                                dailyNumber: activeDailyNumber,
                                answer: end.answer,
                                guesses: end.guesses ?? guessCount,
                                top5: top5Players,
                                guessHistory: historyForInsights,
                              })
                            }
                            style={{
                              padding: '10px 16px',
                              borderRadius: '8px',
                              border: '1px solid rgba(191, 219, 254, 0.6)',
                              backgroundColor: 'rgba(30, 58, 138, 0.35)',
                              color: '#e0f2fe',
                              fontWeight: '800',
                              cursor: 'pointer',
                              fontSize: '0.9rem',
                            }}
                          >
                            🖼️ Export Card
                          </button>
                        </>
                      )}
                    </div>

                    {isPostGameView && (
                      <button
                        type="button"
                        onClick={() => setPostGameRightPanelView((prev) => (prev === 'guesses' ? 'top5' : 'guesses'))}
                        className="nm-postgame-view-toggle nm-postgame-view-toggle--in-answer-card"
                      >
                        <span className="nm-postgame-view-toggle__icon" aria-hidden="true">
                          {postGameRightPanelView === 'guesses' ? '📈' : '📝'}
                        </span>
                        <span>
                          {postGameRightPanelView === 'guesses' ? 'Show Top 5 Most Similar' : 'Show Guesses'}
                        </span>
                      </button>
                    )}
                  </div>
                );
              })()}
              
              {!gameWon && !showAnswer && !dailyAlreadyPlayed && !ballKnowledgeDailyAlreadyPlayed && (
                <div style={{ width: '100%', maxWidth: '400px', marginLeft: 'auto', marginRight: 'auto' }}>
                  <div style={{ position: 'relative', marginBottom: '16px', width: '100%' }}>
                    <input
                      type="text"
                      id="player-guess-input"
                      role="combobox"
                      aria-label="Player name"
                      aria-autocomplete="list"
                      aria-expanded={showSuggestions}
                      aria-controls="player-suggestions-list"
                      aria-activedescendant={
                        selectedSuggestionIndex >= 0 ? `player-suggestions-option-${selectedSuggestionIndex}` : undefined
                      }
                      className={shakeInput ? 'nm-shake' : ''}
                      value={guess}
                      ref={guessInputRef}
                      onChange={(e) => {
                        const value = e.target.value;
                        setGuess(value);
                        setSelectedSuggestionIndex(-1);
                        
                        if (value.length > 0) {
                          const normQuery = foldPlayerName(value);
                          const filtered = allPlayers.filter(name =>
                            !name.includes('?') &&
                            foldPlayerName(name).includes(normQuery)
                          ).slice(0, 8);
                          // Nicknames and former names only when no actual name matches, so they never crowd out real ones.
                          if (filtered.length === 0) {
                            filtered.push(...playersWithAliasLike(value).filter((name) => allPlayers.includes(name)));
                          }
                          const sorted = [...filtered].sort((a, b) => a.localeCompare(b));
                          setSuggestions(sorted);
                          setShowSuggestions(true);
                        } else {
                          setSuggestions([]);
                          setShowSuggestions(false);
                        }
                        
                        if (error) setError('');
                      }}
                      onKeyDown={(e) => {
                        if (showSuggestions && suggestions.length > 0) {
                          if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            setSelectedSuggestionIndex(prev => 
                              prev < suggestions.length - 1 ? prev + 1 : 0
                            );
                          } else if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            setSelectedSuggestionIndex(prev => 
                              prev > 0 ? prev - 1 : suggestions.length - 1
                            );
                          } else if (e.key === 'Enter') {
                            e.preventDefault();
                            if (selectedSuggestionIndex >= 0) {
                              handleSuggestionSelect(suggestions[selectedSuggestionIndex]);
                            } else {
                              makeGuess();
                            }
                          } else if (e.key === 'Escape') {
                            setShowSuggestions(false);
                            setSuggestions([]);
                            setSelectedSuggestionIndex(-1);
                          }
                        } else if (e.key === 'Enter') {
                          e.preventDefault();
                          makeGuess();
                        }
                      }}
                      onBlur={() => {
                        setTimeout(() => {
                          setShowSuggestions(false);
                          setSuggestions([]);
                          setSelectedSuggestionIndex(-1);
                        }, 150);
                      }}
                      placeholder="Enter NBA player name..."
                      disabled={loading}
                      autoComplete="off"
                      spellCheck={false}
                      style={{
                        width: '100%',
                        padding: '12px 16px',
                        borderRadius: '8px',
                        border: '2px solid #475569',
                        backgroundColor: '#0f172a',
                        color: 'white',
                        fontSize: '16px'
                      }}
                    />
                    
                    {showSuggestions && suggestions.length > 0 && (
                      <ul
                        id="player-suggestions-list"
                        role="listbox"
                        aria-label="Player suggestions"
                        style={{
                        position: 'absolute',
                        top: '100%',
                        left: 0,
                        right: 0,
                        backgroundColor: '#1e293b',
                        border: '1px solid #475569',
                        borderRadius: '8px',
                        maxHeight: '200px',
                        overflowY: 'auto',
                        zIndex: 1000,
                        listStyle: 'none',
                        padding: 0,
                        margin: 0,
                        textAlign: 'left',
                      }}
                      >
                        {suggestions.map((suggestion, index) => (
                          <li
                            key={index}
                            id={`player-suggestions-option-${index}`}
                            role="option"
                            aria-selected={index === selectedSuggestionIndex}
                            style={{
                              padding: '12px 16px',
                              cursor: 'pointer',
                              backgroundColor: index === selectedSuggestionIndex ? '#334155' : 'transparent',
                              borderBottom: index < suggestions.length - 1 ? '1px solid #334155' : 'none'
                            }}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              handleSuggestionSelect(suggestion);
                            }}
                            onMouseEnter={() => setSelectedSuggestionIndex(index)}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                              <div style={{ flexShrink: 0 }}>{renderPlayerAvatar(suggestion, { size: 28, radius: 6 })}</div>
                              <div style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {renderHighlightedName(suggestion, guess)}
                              </div>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  
                  <button
                    className="nm-submit"
                    onClick={makeGuess}
                    disabled={loading || !guess.trim() || ((gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') && !targetPlayer)}
                    style={{
                      width: '100%',
                      padding: '12px 24px',
                      borderRadius: '8px',
                      border: 'none',
                      backgroundColor: loading || !guess.trim() || ((gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') && !targetPlayer) ? '#475569' : '#3b82f6',
                      color: 'white',
                      fontWeight: 'bold',
                      cursor: loading || !guess.trim() || ((gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') && !targetPlayer) ? 'not-allowed' : 'pointer',
                      fontSize: '16px'
                    }}
                  >
                    {loading ? 'Searching...' : 'Submit Guess'}
                  </button>
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  aria-live="polite"
                  style={{ 
                  backgroundColor: '#fecaca', 
                  color: '#dc2626', 
                  padding: '12px', 
                  borderRadius: '8px', 
                  marginTop: '16px',
                  textAlign: 'left',
                  maxWidth: '400px',
                  marginLeft: 'auto',
                  marginRight: 'auto',
                }}
                >
                  {error}
                </div>
              )}

              {/* Universal end screen handles win/reveal/already-played */}

              <div className="nm-action-row" style={{ display: 'flex', gap: '12px', marginTop: '16px', width: '100%', maxWidth: '400px', marginLeft: 'auto', marginRight: 'auto' }}>
                {!dailyAlreadyPlayed && !ballKnowledgeDailyAlreadyPlayed && (
                  <button 
                    className="nm-btn-secondary"
                    data-tip="Start over with a new mystery player."
                    onClick={() => setConfirmAction('newGame')}
                    style={{
                      flex: 1,
                      padding: '12px 20px',
                      borderRadius: '8px',
                      border: 'none',
                      backgroundColor: '#10b981',
                      color: 'white',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      fontSize: '16px'
                    }}
                  >
                    New Game
                  </button>
                )}
                
                {!gameWon && !showAnswer && !dailyAlreadyPlayed && !ballKnowledgeDailyAlreadyPlayed && (
                  <button 
                    className="nm-btn-secondary nm-btn-reveal"
                    data-tip="Give up and see the answer plus the top 5."
                    onClick={() => setConfirmAction('reveal')}
                    style={{
                      flex: 1,
                      padding: '12px 20px',
                      borderRadius: '8px',
                      border: 'none',
                      backgroundColor: '#f59e0b',
                      color: 'white',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      fontSize: '16px'
                    }}
                  >
                    Reveal
                  </button>
                )}
              </div>
            </div>

            {/* Top 5 Similar Players */}
            {!isPostGameView && top5Players.length > 0 && (
              <div style={{ 
                background: 'linear-gradient(135deg, #1e293b, #334155)',
                borderRadius: '16px',
                padding: '14px',
                border: '1px solid #334155'
              }}>
                <h3 style={{ fontSize: '1.05rem', marginBottom: '10px', color: '#f1f5f9' }}>📈 Top 5 Most Similar</h3>
                <div>
                  {top5Players.map(([name, score], index) => (
                    <div key={name} style={{ marginBottom: '10px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px' }}>
                        <span style={{ 
                          backgroundColor: '#3b82f6', 
                          color: 'white', 
                          width: '24px', 
                          height: '24px', 
                          borderRadius: '50%', 
                          display: 'flex', 
                          alignItems: 'center', 
                          justifyContent: 'center', 
                          fontSize: '12px', 
                          fontWeight: 'bold' 
                        }}>
                          {index + 1}
                        </span>
                        <div style={{ flexShrink: 0 }}>{renderPlayerAvatar(name, { size: 36, radius: 8 })}</div>
                        <span style={{ fontWeight: 'bold', color: '#f1f5f9' }}>{name}</span>
                      </div>
                      <ScoreBar score={score} />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Top 5 placeholder while backend warms / prefetch runs */}
            {!isPostGameView && top5Players.length === 0 && (prefetchedTargetTop5Loading || restoringTop5) && (
              <div style={{
                background: 'linear-gradient(135deg, #1e293b, #334155)',
                borderRadius: '16px',
                padding: '14px',
                border: '1px solid #334155'
              }}>
                <h3 style={{ fontSize: '1.3rem', marginBottom: '10px', color: '#f1f5f9' }}>📈 Top 5 Most Similar</h3>
                <div style={{ color: '#cbd5e1', fontSize: '0.95rem', marginBottom: '14px' }}>
                  {restoringTop5 ? 'Loading this daily’s Top 5 Most Similar…' : 'Generating closest guesses… (server may be warming up)'}
                </div>
                <div style={{ display: 'grid', gap: '12px' }}>
                  {Array.from({ length: 5 }).map((_, i) => (
                    <div
                      key={i}
                      style={{
                        backgroundColor: '#0f172a',
                        border: '1px solid rgba(51,65,85,0.9)',
                        borderRadius: '12px',
                        padding: '14px'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '8px' }}>
                        <div className="nm-skeleton" style={{ width: 24, height: 24, borderRadius: '999px' }} />
                        <div className="nm-skeleton" style={{ width: 36, height: 36, borderRadius: 8 }} />
                        <div className="nm-skeleton" style={{ flex: 1, height: 12, borderRadius: 8 }} />
                      </div>
                      <div className="nm-skeleton" style={{ width: '100%', height: 24, borderRadius: 12 }} />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Guess history: always visible so new guesses appear immediately */}
          <div className="guess-history-aside">
            <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', marginBottom: '10px', flexWrap: 'wrap' }}>
                  <h3 style={{ fontSize: '1rem', margin: 0, color: '#cbd5e1', fontWeight: 800, letterSpacing: '0.02em', textTransform: 'uppercase' }}>
                    {postGameRightPanelView === 'top5' ? `Top 5 Most Similar (${top5Players.length})` : `Guesses (${guessHistory.length})`}
                  </h3>
                  {postGameRightPanelView !== 'top5' && (
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className={`nm-sort${guessHistorySort === 'score' ? ' nm-sort--active' : ''}`}
                      onClick={() => setGuessHistorySort('score')}
                      style={{
                        padding: '8px 12px',
                        borderRadius: '999px',
                        border: '1px solid rgba(59,130,246,0.35)',
                        backgroundColor: guessHistorySort === 'score' ? 'rgba(59,130,246,0.18)' : 'rgba(15,23,42,0.35)',
                        color: guessHistorySort === 'score' ? '#93c5fd' : '#94a3b8',
                        cursor: 'pointer',
                        fontWeight: 700,
                        font: 'inherit',
                        fontSize: '12px'
                      }}
                      data-tip="Closest guesses first"
                    >
                      Score
                    </button>
                    <button
                      type="button"
                      className={`nm-sort${guessHistorySort === 'chronological' ? ' nm-sort--active' : ''}`}
                      onClick={() => setGuessHistorySort('chronological')}
                      style={{
                        padding: '8px 12px',
                        borderRadius: '999px',
                        border: '1px solid rgba(52,211,153,0.35)',
                        backgroundColor: guessHistorySort === 'chronological' ? 'rgba(52,211,153,0.16)' : 'rgba(15,23,42,0.35)',
                        color: guessHistorySort === 'chronological' ? '#6ee7b7' : '#94a3b8',
                        cursor: 'pointer',
                        fontWeight: 700,
                        font: 'inherit',
                        fontSize: '12px'
                      }}
                      data-tip="In the order you guessed"
                    >
                      Chronological
                    </button>
                    </div>
                  )}
                </div>

                {postGameRightPanelView === 'top5' ? (
                  <div ref={postGamePanelScrollRef} className="nm-guess-history-scroll">
                    {top5Players.length > 0 ? (
                      <div>
                        {top5Players.map(([name, score], index) => (
                          <div key={name} style={{ marginBottom: '11px', backgroundColor: 'rgba(15, 23, 42, 0.55)', border: '1px solid rgba(71,85,105,0.6)', borderRadius: '10px', padding: '10px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '7px' }}>
                              <span
                                style={{
                                  backgroundColor: '#3b82f6',
                                  color: 'white',
                                  width: '24px',
                                  height: '24px',
                                  borderRadius: '50%',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: '12px',
                                  fontWeight: 'bold',
                                  flex: '0 0 auto',
                                }}
                              >
                                {index + 1}
                              </span>
                              <div style={{ flexShrink: 0 }}>{renderPlayerAvatar(name, { size: 34, radius: 8 })}</div>
                              <span style={{ fontWeight: 'bold', color: '#f1f5f9', fontSize: '0.98rem', lineHeight: 1.2 }}>{name}</span>
                            </div>
                            <ScoreBar score={score} />
                          </div>
                        ))}
                      </div>
                    ) : (prefetchedTargetTop5Loading || restoringTop5) ? (
                      <div style={{ color: '#cbd5e1', fontSize: '0.9rem' }}>
                        {restoringTop5 ? 'Loading this daily Top 5...' : 'Generating closest guesses...'}
                      </div>
                    ) : (
                      <div style={{ color: '#94a3b8', fontSize: '0.9rem' }}>Top 5 is not available for this game yet.</div>
                    )}
                  </div>
                ) : guessHistory.length === 0 ? (
                  loading ? (
                    <div style={{ padding: '12px 0' }}>
                      <div style={{ marginBottom: '12px', backgroundColor: '#0f172a', borderRadius: 12, border: '1px solid #334155', padding: 16 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                          <div className="nm-skeleton" style={{ width: 40, height: 40, borderRadius: 8 }} />
                          <div className="nm-skeleton" style={{ flex: 1, height: 16, borderRadius: 8 }} />
                        </div>
                        <div className="nm-skeleton" style={{ width: '100%', height: 24, borderRadius: 12 }} />
                        <div style={{ display: 'grid', gap: 8, marginTop: 12 }}>
                          <div className="nm-skeleton" style={{ width: '80%', height: 12, borderRadius: 8 }} />
                          <div className="nm-skeleton" style={{ width: '65%', height: 12, borderRadius: 8 }} />
                          <div className="nm-skeleton" style={{ width: '90%', height: 12, borderRadius: 8 }} />
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div style={{ textAlign: 'center', color: '#64748b', padding: '20px 12px', fontSize: '0.92rem' }}>
                      <div style={{ fontSize: '1.9rem', marginBottom: '8px', opacity: 0.85 }}>🔍</div>
                      <p style={{ margin: 0 }}>No guesses yet.</p>
                    </div>
                  )
                ) : (
                  <div
                    ref={postGamePanelScrollRef}
                    className="nm-guess-history-scroll"
                  >
                    {(guessHistorySort === 'chronological' ? guessHistory : guessHistory.slice().sort((a, b) => b.score - a.score)).map((item, index) => (
                      <div
                        key={index}
                        ref={item.name === pulseGuessName ? pulseGuessCardRef : null}
                        className={[
                          'nm-guess-card',
                          item.name === pulseGuessName ? 'nm-pulse' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        style={{
                        backgroundColor: 'rgba(15, 23, 42, 0.65)',
                        borderRadius: '10px',
                        padding: '13px',
                        marginBottom: '9px',
                        border: '1px solid rgba(51, 65, 85, 0.75)',
                        textAlign: 'left',
                      }}>
                        <div style={{ marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '10px' }}>
                          {renderPlayerAvatar(item.name, { size: 36, radius: 8 })}
                          <h4 style={{ margin: 0, color: '#e2e8f0', fontSize: '1rem', fontWeight: 800, flex: 1, minWidth: 0 }}>{item.name}</h4>
                        </div>

                        <ScoreBar score={item.score} animate={item.name === pulseGuessName} />

                        {item.breakdown && Object.keys(item.breakdown).length > 0 && (
                          <div style={{ marginTop: '12px', display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                            {(() => {
                              const rawEntries = Object.entries(item.breakdown).filter(
                                ([key, value]) =>
                                  key !== 'total' &&
                                  key !== 'shared_seasons_detail' &&
                                  typeof value === 'number' &&
                                  value > 0
                              );
                              if (!rawEntries.length) return null;
                              const seen = new Set();
                              const entries = rawEntries.filter(([key]) => {
                                const label = formatBreakdownKey(key);
                                if (seen.has(label)) return false;
                                seen.add(label);
                                return true;
                              });
                              const maxVal = Math.max(...entries.map(([, v]) => v));
                              return entries.map(([key, value]) => {
                                const isMax = value === maxVal;
                                const displayVal = Number.isInteger(value) ? String(value) : value.toFixed(1);
                                const tipBase = BREAKDOWN_TIPS[key] || 'Part of the similarity score.';
                                return (
                                  <div
                                    key={key}
                                    className={`nm-chip${isMax ? ' nm-chip--max' : ''}`}
                                    tabIndex={0}
                                    data-tip={`+${displayVal}: ${tipBase}${isMax ? ' Biggest clue on this guess.' : ''}`}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: '10px',
                                      fontSize: '12px',
                                      color: isMax ? '#e0f2fe' : '#cbd5e1',
                                      padding: '6px 10px',
                                      borderRadius: '999px',
                                      border: isMax ? '1px solid rgba(56,189,248,0.45)' : '1px solid rgba(148,163,184,0.20)',
                                      backgroundColor: isMax ? 'rgba(56,189,248,0.18)' : 'rgba(148,163,184,0.10)',
                                      maxWidth: '100%'
                                    }}
                                  >
                                    <span style={{ fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                      {formatBreakdownKey(key)}
                                    </span>
                                    <span style={{ color: '#10b981', fontWeight: 'bold', marginLeft: 'auto', flex: '0 0 auto' }}>
                                      +{displayVal}
                                    </span>
                                  </div>
                                );
                              });
                            })()}
                          </div>
                        )}
                      </div>
                    ))}
                    <div ref={guessHistoryEndRef} />
                  </div>
                )}

                {isPostGameView && (
                  <button
                    type="button"
                    onClick={() => setPostGameRightPanelView((prev) => (prev === 'guesses' ? 'top5' : 'guesses'))}
                    className="nm-postgame-view-toggle nm-postgame-view-toggle--under-guesses"
                  >
                    <span className="nm-postgame-view-toggle__icon" aria-hidden="true">
                      {postGameRightPanelView === 'guesses' ? '📈' : '📝'}
                    </span>
                    <span>
                      {postGameRightPanelView === 'guesses' ? 'Show Top 5 Most Similar' : 'Show Guesses'}
                    </span>
                  </button>
                )}
                
              </>
          </div>
        </div>
        {/* Phones only: the header hides the version and season note there. */}
        <p className="nm-phone-footer">
          Version {APP_VERSION} · {DATA_STATUS.season} season so far, as of {DATA_STATUS.asOf}
        </p>
        <p className="nm-site-link">
          More from Joshua Moy: <a href="https://joshuamoy.com/" target="_blank" rel="noopener noreferrer">joshuamoy.com</a>
        </p>
      </div>
    </div>

  );
};

export default NBAGuessGame;
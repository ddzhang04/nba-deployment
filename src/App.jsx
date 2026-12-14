import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import './NBAGuessGame.css'; // Import the CSS file
import './theme-modern.css';
import { isAllStarPlayerName, normalizePlayerName } from './data/allStarPlayers';
import { DAILY_PLAYERS, getISODateForDailyIndexFromEpoch, getDailyPuzzleDayIndex } from './data/dailyPlayers';
import { BALL_KNOWLEDGE_DAILY_PLAYERS } from './data/ballKnowledgeDailyPlayers';
import { supabase } from './lib/supabaseClient';
import { guessCountFromMantleCompletionEntry, pickBetterMantleCompletionEntry } from './lib/mantleMerge';

/** Bump to wipe versioned localStorage keys (daily progress, caches, etc.). */
const STORAGE_RESET_VERSION = 'v18';
const mantleStorageKey = (k) => `${k}-${STORAGE_RESET_VERSION}`;
const APP_VERSION = 'v1.0';

const normalizeKnownPlayerAnswer = (value) => {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (/^bonyell\s+marshall$/i.test(raw)) return 'Donyell Marshall';
  if (/^donyell\s+marshell$/i.test(raw)) return 'Donyell Marshall';
  return raw;
};

const parseStoredCompletionMap = (raw) => {
  try {
    const p = JSON.parse(raw || '{}');
    if (!(p && typeof p === 'object' && !Array.isArray(p))) return {};
    const out = {};
    for (const [num, val] of Object.entries(p)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        out[num] = {
          ...val,
          answer: normalizeKnownPlayerAnswer(val?.answer),
        };
      } else {
        out[num] = val;
      }
    }
    return out;
  } catch {
    return {};
  }
};

/** True when this load was triggered by a full browser refresh (not OAuth return / in-app navigation). */
const isPageReload = () => {
  try {
    const nav = performance.getEntriesByType?.('navigation')?.[0];
    if (nav && nav.type === 'reload') return true;
  } catch {}
  try {
    if (performance.navigation?.type === 1) return true; // TYPE_RELOAD
  } catch {}
  return false;
};

/** Set before OAuth redirect so a reload-style return doesn’t wipe `IN_PROGRESS_DRAFT_KEY` in the guest effect. */
const OAUTH_RETURN_EXPECTED_KEY = 'nba-mantle-oauth-return-expected';

/** Gmail / @googlemail.com must use Google OAuth — not email+password or recovery-by-email flows. */
const GMAIL_USE_GOOGLE_ONLY_MSG =
  'Gmail addresses cannot use email and password on this site. Use “Continue with Google” below.';

const isLikelyGmailAddress = (emailRaw) => {
  const email = String(emailRaw || '').trim().toLowerCase();
  return email.endsWith('@gmail.com') || email.endsWith('@googlemail.com');
};

/** Canonical mode key for mantle_runs (daily | hardcore). */
const normalizeMantleRunMode = (rawMode) => {
  const m = String(rawMode || '').trim();
  if (m === 'hardcore' || m === 'ballKnowledgeDaily' || m === 'ball_knowledge_daily' || m === 'hardcore_daily') {
    return 'hardcore';
  }
  return 'daily';
};

/** True for account-scoped mantle rows (not device-anon guest). */
const isCanonicalMantleUserRow = (row) => {
  const uid = row?.user_id;
  if (uid != null && String(uid).trim() !== '') return true;
  const aid = String(row?.anon_id ?? '').trim();
  return aid.startsWith('user:');
};

/** Return URL Supabase may send in the password-reset email (must be allowlisted in Supabase Auth). */
const getRedirectToWithSid = (baseRedirectTo) => {
  try {
    if (typeof window === 'undefined') return baseRedirectTo;
    if (typeof baseRedirectTo !== 'string') return baseRedirectTo;

    const trimmed = baseRedirectTo.trim();
    if (!trimmed) return baseRedirectTo;

    // Normalize to avoid "almost identical" redirect URLs.
    const normalized = trimmed.endsWith('/') && trimmed.length > 1 ? trimmed.slice(0, -1) : trimmed;

    // Prefer anon id already present in current URL (if any), otherwise use the current device's local anon id.
    let sid = '';
    try {
      const qs = new URLSearchParams(window.location.search);
      sid = qs.get('sid') || '';
    } catch {}
    if (!sid) {
      try {
        sid = localStorage.getItem(mantleStorageKey('nba-mantle-analytics-id')) || '';
      } catch {}
    }

    if (!sid) return normalized;

    const url = new URL(normalized, window.location.origin);
    url.searchParams.set('sid', sid);
    return url.toString();
  } catch {
    return baseRedirectTo;
  }
};

const getPasswordRecoveryRedirectTo = () => {
  const fromEnv = import.meta.env.VITE_SUPABASE_PASSWORD_REDIRECT_TO || import.meta.env.VITE_SUPABASE_OAUTH_REDIRECT_TO;
  if (typeof fromEnv === 'string') {
    const trimmed = fromEnv.trim();
    if (trimmed) return trimmed.endsWith('/') && trimmed.length > 1 ? trimmed.slice(0, -1) : trimmed;
  }
  if (typeof window === 'undefined') return undefined;
  const { origin, pathname } = window.location;
  const path = pathname.split('?')[0].split('#')[0] || '/';
  if (path === '/' || path === '') return origin.endsWith('/') ? origin.slice(0, -1) : origin;
  const base = `${origin}${path}`;
  return getRedirectToWithSid(base);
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

const MANTLE_IN_PROGRESS_DRAFT_VERSION = 1;

/** Parsed in-progress Daily / Hardcore daily draft from localStorage (null if invalid). */
const parseMantleInProgressDraft = (raw) => {
  try {
    const o = JSON.parse(raw);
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
    };
  } catch {
    return null;
  }
};

/**
 * Distinguish in-progress cloud/local rows (won=false, no stored answer yet) from reveal (won=false + answer).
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

const getPastDailyStatusLabel = (entry) => {
  if (!entry || typeof entry !== 'object') return 'not played';
  if (isMantleCompletionInProgress(entry)) {
    const guesses = guessCountFromMantleCompletionEntry(entry);
    return Number.isFinite(guesses) && guesses > 0
      ? `in progress (${guesses} guess${guesses === 1 ? '' : 'es'})`
      : 'in progress';
  }
  if (entry?.won !== false) return `✓ ${entry?.guesses ?? '?'} guesses`;
  return '— revealed';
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

const toFriendCode = (userId) => {
  const raw = String(userId || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!raw) return '';
  return `NBM-${raw.slice(0, 10)}`;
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

const computePostGameInsights = ({ history, guesses, globalAverage, percentileVsAverage = null }) => {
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
  const avg = Number(globalAverage);
  const g = Number(guesses);
  let percentile = Number.isFinite(Number(percentileVsAverage)) ? Number(percentileVsAverage) : null;
  if (percentile == null && Number.isFinite(avg) && avg > 0 && Number.isFinite(g) && g > 0) {
    const ratio = g / avg;
    percentile = Math.max(1, Math.min(99, Math.round(50 + (1 - ratio) * 35)));
  }
  return {
    scores,
    sparklinePoints: buildSparklinePoints(scores),
    startScore: start,
    endScore: end,
    trendDelta: end - start,
    bestLeap,
    bestLeapAt,
    percentileVsAverage: percentile,
  };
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
  const [showLeaderboards, setShowLeaderboards] = useState(false);
  const [leaderboardMode, setLeaderboardMode] = useState('daily'); // 'daily' | 'hardcore'
  const [leaderboardData, setLeaderboardData] = useState(null);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);
  const [leaderboardError, setLeaderboardError] = useState('');
  const [friendCodes, setFriendCodes] = useState([]);
  const [friendCodeInput, setFriendCodeInput] = useState('');
  const [showMoreGames, setShowMoreGames] = useState(false);
  const [showCopyToast, setShowCopyToast] = useState(false);
  const [playerImagesMap, setPlayerImagesMap] = useState({}); // normalized key -> { id, imageUrl }
  const [targetMaxSimilar, setTargetMaxSimilar] = useState(null);
  const [prefetchedTargetTop5, setPrefetchedTargetTop5] = useState([]); // top_5 for current target (prefetched)
  const [prefetchedTargetTop5Loading, setPrefetchedTargetTop5Loading] = useState(false);
  const [prefetchedTargetTop5For, setPrefetchedTargetTop5For] = useState(null); // playerName the prefetched top5 belongs to
  const [confirmAction, setConfirmAction] = useState(null); // 'reveal' | 'newGame' | null

  const key = mantleStorageKey;
  // Completion keys — synced with React state and merged with cloud when signed in.
  const DAILY_COMPLETIONS_KEY = key('nba-mantle-daily-completions');
  const BALL_KNOWLEDGE_DAILY_KEY = key('nba-mantle-ball-knowledge-daily');
  const IN_PROGRESS_DRAFT_KEY = key('nba-mantle-daily-hardcore-in-progress');
  const FRIEND_CODES_KEY = key('nba-mantle-friend-codes-v1');

  const bestPrevRef = useRef(null);
  /** Skip one `activeDailyIndex` sync reset (used when restoring a saved in-progress draft that changes the selected day). */
  const skipNextDailySyncResetRef = useRef(null);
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
  const [postWinGlobalDailyAverage, setPostWinGlobalDailyAverage] = useState(null); // { avg, wins } | null
  const [postWinGlobalDailyAverageLoading, setPostWinGlobalDailyAverageLoading] = useState(false);
  const [postWinGuessPercentile, setPostWinGuessPercentile] = useState(null);
  const postWinGlobalAvgReqIdRef = useRef(0);
  const postWinGlobalAvgInFlightRef = useRef(false);
  const globalDailyAvgInFlightRef = useRef(new Map()); // cacheKey -> Promise<value|null>
  const [supabaseDebug, setSupabaseDebug] = useState({ lastSubmitOk: null, lastError: '' });
  const [backendWarming, setBackendWarming] = useState(false);
  const backendWarmPromiseRef = useRef(null);
  const backendLastWarmTsRef = useRef(0);
  const [shakeInput, setShakeInput] = useState(false);
  const [pulseGuessName, setPulseGuessName] = useState(null);
  const [confettiBurstId, setConfettiBurstId] = useState(null);
  const [showAccountModal, setShowAccountModal] = useState(false);
  const [guessHistorySort, setGuessHistorySort] = useState('score'); // 'score' | 'chronological'
  const [postGameRightPanelView, setPostGameRightPanelView] = useState('guesses'); // 'guesses' | 'top5'
  const [restoringTop5, setRestoringTop5] = useState(false);
  const [identityInitialized, setIdentityInitialized] = useState(false);
  const [anonId, setAnonId] = useState('');
  const anonIdFallbackRef = useRef(null);
  const sessionAnonIdRef = useRef('');
  // (leaderboard/profile modal removed)
  const [authSession, setAuthSession] = useState(null);
  /** True only while the first `getSession()` runs on app load. */
  const [authLoading, setAuthLoading] = useState(false);
  /** Which email-auth action is in flight (keeps form visible; null = idle). */
  const [emailAuthAction, setEmailAuthAction] = useState(null); // 'signin' | 'signup' | 'google' | 'resend' | 'reset' | null
  const [authError, setAuthError] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [accountSaving, setAccountSaving] = useState(false);
  const accountSyncHardTimeoutRef = useRef({ key: '', timer: null });
  const accountSavingStartedAtRef = useRef(0);
  /** Used to prevent a race: hydrate-from-cloud can run before anon_links upsert finishes on mobile. */
  const [anonLinksLinkedForDevice, setAnonLinksLinkedForDevice] = useState(false);
  useEffect(() => {
    // Component unmount safety: clear any pending unblock timer.
    return () => {
      try {
        if (accountSyncHardTimeoutRef.current?.timer) clearTimeout(accountSyncHardTimeoutRef.current.timer);
      } catch {}
    };
  }, []);

  // Watchdog: if something goes wrong and `accountSaving` never clears, force it.
  useEffect(() => {
    const id = setInterval(() => {
      if (!accountSaving) return;
      const startedAt = accountSavingStartedAtRef.current;
      if (!startedAt) return;
      const elapsed = Date.now() - startedAt;
      if (elapsed > 10000) {
        try {
          setAccountSaving(false);
          setAnonLinksLinkedForDevice(true);
          setAccountDisplayName((d) => (d ? d : ''));
          setAccountAvatarUrl((v) => v || '');
          setAccountIsVerified(false);
        } catch {}
      }
    }, 650);
    return () => clearInterval(id);
  }, [accountSaving]);
  const [passwordRecoveryMode, setPasswordRecoveryMode] = useState(false);
  const [newRecoveryPassword, setNewRecoveryPassword] = useState('');
  const [newRecoveryPassword2, setNewRecoveryPassword2] = useState('');
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [accountDisplayName, setAccountDisplayName] = useState('');
  const [accountAvatarUrl, setAccountAvatarUrl] = useState('');
  const [accountIsVerified, setAccountIsVerified] = useState(false);
  const [authNotice, setAuthNotice] = useState('');
  const safeAccountDisplayName = typeof accountDisplayName === 'string' ? accountDisplayName : '';
  useEffect(() => {
    try {
      const raw = localStorage.getItem(FRIEND_CODES_KEY);
      const parsed = JSON.parse(raw || '[]');
      if (!Array.isArray(parsed)) {
        setFriendCodes([]);
        return;
      }
      const normalized = Array.from(
        new Set(
          parsed
            .map((c) => String(c || '').trim().toUpperCase())
            .filter((c) => /^NBM-[A-Z0-9]{4,10}$/.test(c))
        )
      );
      setFriendCodes(normalized);
    } catch {
      setFriendCodes([]);
    }
  }, [FRIEND_CODES_KEY]);

  const persistFriendCodes = useCallback((codes) => {
    const normalized = Array.from(
      new Set(
        (Array.isArray(codes) ? codes : [])
          .map((c) => String(c || '').trim().toUpperCase())
          .filter((c) => /^NBM-[A-Z0-9]{4,10}$/.test(c))
      )
    );
    setFriendCodes(normalized);
    try {
      localStorage.setItem(FRIEND_CODES_KEY, JSON.stringify(normalized));
    } catch {}
  }, [FRIEND_CODES_KEY]);
  const [mantleRunsDetailsSupported, setMantleRunsDetailsSupported] = useState(null); // null | boolean
  const accountBackfillMarkerRef = useRef('');
  const accountBackfillInFlightRef = useRef(false);
  /** Signed-in only: `(daily|hardcore):number` keys that already exist in cloud for this account (incl. linked guest rows). */
  const accountMantleSlotKeysRef = useRef(new Set());
  const accountDetailsSyncMarkerRef = useRef('');
  const cloudHydrateInFlightRef = useRef(false);
  const cloudHydrateLastTsRef = useRef(0);
  /** idle | saving | saved — drives Save name button + inline confirmation */
  const [profileSaveUi, setProfileSaveUi] = useState('idle');
  const [accountActivityToast, setAccountActivityToast] = useState(null); // { variant, message } | null
  const accountActivityToastTimerRef = useRef(null);
  /** Only close account modal on backdrop click if pointer down started on the backdrop (avoids closing when text selection ends outside the modal). */
  const accountModalBackdropPointerDownRef = useRef(false);
  const leaderboardBackdropPointerDownRef = useRef(false);
  /** Synced every render after Daily/Hardcore fields exist — call before OAuth/email sign-in so LS has latest guesses. */
  const flushInProgressDraftNowRef = useRef(() => {});

  const showAccountActivityToast = useCallback((message, variant = 'success') => {
    setAccountActivityToast({ message, variant });
    if (accountActivityToastTimerRef.current) clearTimeout(accountActivityToastTimerRef.current);
    accountActivityToastTimerRef.current = setTimeout(() => {
      setAccountActivityToast(null);
      accountActivityToastTimerRef.current = null;
    }, 3800);
  }, []);

  useEffect(() => {
    setProfileSaveUi('idle');
  }, [authSession?.user?.id]);

  // Detect whether mantle_runs supports storing details like guess_history/top5.
  useEffect(() => {
    if (!supabase) return;
    let cancelled = false;
    (async () => {
      try {
        const { error } = await supabase.from('mantle_runs').select('guess_history,top5').limit(1);
        if (cancelled) return;
        setMantleRunsDetailsSupported(!error);
      } catch {
        if (!cancelled) setMantleRunsDetailsSupported(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // API base URL - updated to match your backend
  const API_BASE = 'https://nba-mantle-6-5.onrender.com/api';
  // Same-origin /api — only daily/hardcore guess + reveal + ceiling (answers stay off the client).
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
          throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
        }
        return await res.json();
      } catch (e) {
        lastErr = e;
        if (attempt < retries) {
          await sleep(retryDelayMs);
          continue;
        }
      }
    }
    throw lastErr || new Error('Request failed');
  };
  const leaderboardLoadInFlightRef = useRef(false);
  const loadLeaderboards = useCallback(async (modeInput, { force = false } = {}) => {
    const mode = modeInput === 'hardcore' ? 'hardcore' : 'daily';
    if (!force && leaderboardLoadInFlightRef.current) return;
    leaderboardLoadInFlightRef.current = true;
    setLeaderboardLoading(true);
    setLeaderboardError('');
    try {
      if (!supabase) throw new Error('Supabase is not configured');
      const limit = 20;
      const todayDailyNumber = getDailyPuzzleDayIndex(new Date(), -1) + 1;
      // Include every daily from #1 through today so past dailies (e.g. #1 after many days)
      // still count toward totals. Cap the window at `today` to avoid future-dated junk.
      const firstDailyNumber = 1;

      const { data: rows, error: rpcErr } = await supabase.rpc('get_leaderboard_snapshot', {
        p_mode: mode,
        p_first_daily: firstDailyNumber,
        p_last_daily: todayDailyNumber,
      });
      if (rpcErr) throw rpcErr;

      const entries = (Array.isArray(rows) ? rows : [])
        .map((r) => {
          const uidRaw = r?.user_id;
          const userId = uidRaw != null ? String(uidRaw).trim() : '';
          const user =
            String(r?.display_name || '').trim() ||
            (userId ? `Player ${userId.replace(/-/g, '').slice(0, 8)}` : '');
          if (!userId || !user) return null;
          const completions = Number(r?.completions) || 0;
          const wins = Number(r?.wins) || 0;
          const totalGuessesWins = Number(r?.total_guesses) || 0;
          const totalGuessesAll = Number(r?.total_guesses_all) || totalGuessesWins;
          return {
            userId,
            user,
            friendCode: toFriendCode(userId),
            completions,
            wins,
            totalGuessesWins,
            totalGuessesAll,
            currentStreak: Number(r?.current_live_streak) || 0,
            maxStreak: Number(r?.max_live_streak) || 0,
          };
        })
        .filter(Boolean);

      // One signed-in person can have multiple historical anon_ids.
      // Collapse by account so leaderboards show one row per real user.
      const byUser = new Map();
      for (const e of entries) {
        const key = e.userId || e.user.toLowerCase();
        const prev = byUser.get(key);
        if (!prev) {
          byUser.set(key, { ...e });
          continue;
        }
        prev.completions += e.completions;
        prev.wins += e.wins;
        prev.totalGuessesWins += e.totalGuessesWins;
        prev.totalGuessesAll += e.totalGuessesAll;
        if (e.maxStreak > prev.maxStreak) prev.maxStreak = e.maxStreak;
        if (e.currentStreak > prev.currentStreak) prev.currentStreak = e.currentStreak;
      }
      const mergedEntries = Array.from(byUser.values()).map((e) => {
        const wins = Number(e.wins) || 0;
        const avgGuesses = wins > 0 ? e.totalGuessesWins / wins : null;
        // Streaks are win-only in SQL; clamp so a reveal-only day (0 wins) never shows a phantom streak.
        const streakSafe = wins <= 0 ? { currentStreak: 0, maxStreak: 0 } : {};
        return {
          ...e,
          wins,
          ...streakSafe,
          avgGuesses: avgGuesses == null ? null : Number(avgGuesses.toFixed(2)),
        };
      });

      const viewerId = authSession?.user?.id ? String(authSession.user.id).trim() : '';
      const viewerIdNorm = viewerId.toLowerCase();
      const viewerLabel =
        (safeAccountDisplayName || '').trim() ||
        (viewerId ? `Player ${viewerId.replace(/-/g, '').slice(0, 8)}` : '');
      const viewerRowFromRpc = viewerIdNorm
        ? mergedEntries.find((e) => String(e.userId).toLowerCase() === viewerIdNorm)
        : null;
      const viewerRowFallback =
        viewerId && viewerLabel
          ? {
              userId: viewerId,
              user: viewerLabel,
              completions: 0,
              wins: 0,
              totalGuessesWins: 0,
              totalGuessesAll: 0,
              currentStreak: 0,
              maxStreak: 0,
              avgGuesses: null,
            }
          : null;
      const getViewerSnapshot = () => viewerRowFromRpc || viewerRowFallback;

      const pinViewerIfMissing = (list, shouldIncludeViewer) => {
        if (!viewerId || !shouldIncludeViewer()) return list;
        if (list.some((e) => String(e.userId).toLowerCase() === viewerIdNorm)) return list;
        const snap = getViewerSnapshot();
        if (!snap) return list;
        return [...list, { ...snap, viewerPinned: true }];
      };

      const wins = mergedEntries
        .filter((e) => e.wins > 0)
        .sort((a, b) => {
          if (a.wins !== b.wins) return b.wins - a.wins;
          const aa = Number.isFinite(a.avgGuesses) ? a.avgGuesses : Infinity;
          const bb = Number.isFinite(b.avgGuesses) ? b.avgGuesses : Infinity;
          if (aa !== bb) return aa - bb;
          return b.maxStreak - a.maxStreak;
        })
        .slice(0, limit);

      const streaks = pinViewerIfMissing(
        mergedEntries
          .filter((e) => (Number(e.maxStreak) || 0) > 0 || (Number(e.currentStreak) || 0) > 0)
          .sort((a, b) => {
            if (a.maxStreak !== b.maxStreak) return b.maxStreak - a.maxStreak;
            if (a.currentStreak !== b.currentStreak) return b.currentStreak - a.currentStreak;
            return b.wins - a.wins;
          })
          .slice(0, limit),
        () => {
          const v = getViewerSnapshot();
          return !!(v && ((Number(v.maxStreak) || 0) > 0 || (Number(v.currentStreak) || 0) > 0));
        }
      );

      const guesses = pinViewerIfMissing(
        mergedEntries
          .filter((e) => e.totalGuessesAll > 0)
          .sort((a, b) => {
            if (a.totalGuessesAll !== b.totalGuessesAll) return b.totalGuessesAll - a.totalGuessesAll;
            return b.completions - a.completions;
          })
          .slice(0, limit),
        () => {
          const v = getViewerSnapshot();
          return !!(v && v.totalGuessesAll > 0);
        }
      );

      const completed = pinViewerIfMissing(
        mergedEntries
          .filter((e) => e.completions > 0)
          .sort((a, b) => {
            if (a.completions !== b.completions) return b.completions - a.completions;
            return b.wins - a.wins;
          })
          .slice(0, limit),
        () => {
          const v = getViewerSnapshot();
          return !!(v && v.completions > 0);
        }
      );

      setLeaderboardData({
        mode,
        todayDailyNumber,
        updatedAt: new Date().toISOString(),
        entries: mergedEntries,
        wins,
        streaks,
        completed,
        guesses,
      });
    } catch (e) {
      setLeaderboardError(e?.message || 'Could not load leaderboards');
    } finally {
      leaderboardLoadInFlightRef.current = false;
      setLeaderboardLoading(false);
    }
  }, [supabase, authSession?.user?.id, safeAccountDisplayName]);
  const warmBackend = async ({ force = false, background = false } = {}) => {
    const now = Date.now();
    if (!force && now - backendLastWarmTsRef.current < 1000 * 60 * 5) return true;
    if (backendWarmPromiseRef.current) return backendWarmPromiseRef.current;

    const run = (async () => {
      if (!background) setBackendWarming(true);
      try {
        await fetchJsonWithRetry(
          `${API_BASE}/players`,
          {},
          { timeoutMs: 20000, retries: 2, retryDelayMs: 1200 }
        );
        backendLastWarmTsRef.current = Date.now();
        return true;
      } catch {
        return false;
      } finally {
        if (!background) setBackendWarming(false);
        backendWarmPromiseRef.current = null;
      }
    })();

    backendWarmPromiseRef.current = run;
    return run;
  };

  const getOrCreateAnalyticsId = () => {
    try {
      // New anonymous identity for each page load (no storage persistence).
      if (sessionAnonIdRef.current) return sessionAnonIdRef.current;

      const id =
        (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
          ? globalThis.crypto.randomUUID()
          : `id_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
      sessionAnonIdRef.current = id;
      return id;
    } catch {
      // If storage APIs themselves are blocked, still ensure we return a stable id.
      if (anonIdFallbackRef.current) return anonIdFallbackRef.current;
      const id =
        (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
          ? globalThis.crypto.randomUUID()
          : `id_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
      anonIdFallbackRef.current = id;
      return id;
    }
  };

  // Generate a fresh anonymous identity on each page load.
  useEffect(() => {
    try {
      const id = getOrCreateAnalyticsId();
      setAnonId(id);
    } catch {
      setAnonId('');
    } finally {
      setIdentityInitialized(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auth: load current session + listen for changes.
  useEffect(() => {
    if (!supabase) return;
    let unsub = null;
    setAuthLoading(true);
    // Subscribe first so we don't miss one-time events triggered during getSession().
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      // Avoid "phantom sign-outs" caused by transient null sessions during init/refresh.
      // Only clear session when Supabase explicitly says it's signed out / deleted.
      const explicitSignOut = !session && (event === 'SIGNED_OUT' || event === 'USER_DELETED');
      if (session || explicitSignOut) setAuthSession(session ?? null);
      if (event === 'PASSWORD_RECOVERY' && session) {
        setPasswordRecoveryMode(true);
        setShowAccountModal(true);
        setAuthError('');
        setAuthNotice('You opened a password reset link. Choose a new password below.');
      }
      // Only clear account-local UI state on an explicit sign-out-like event.
      // Supabase can emit transient null sessions during init/refresh; clearing here would
      // incorrectly wipe local history when simply navigating/switching UI modes.
      const shouldClear =
        !session && (event === 'SIGNED_OUT' || event === 'USER_DELETED');
      if (shouldClear) {
        setAnonLinksLinkedForDevice(false);
        setPasswordRecoveryMode(false);
        setNewRecoveryPassword('');
        setNewRecoveryPassword2('');
        accountBackfillMarkerRef.current = '';
        accountBackfillInFlightRef.current = false;
        try {
          accountMantleSlotKeysRef.current.clear();
        } catch {}
        try { localStorage.removeItem(DAILY_COMPLETIONS_KEY); } catch {}
        try { localStorage.removeItem(BALL_KNOWLEDGE_DAILY_KEY); } catch {}
        try { localStorage.removeItem(IN_PROGRESS_DRAFT_KEY); } catch {}
        setDailyCompletions({});
        setBallKnowledgeDailyCompletions({});
        setSelectedDailyDetail(null);
        setSelectedBallKnowledgeDetail(null);
        setAccountDisplayName('');
        setAccountAvatarUrl('');
        setAccountIsVerified(false);
        setAuthNotice('');
        setCloudHydrateTick(0);
      }
    });
    unsub = data?.subscription || null;

    const timeoutMs = 5000;
    const withTimeout = (promise, label) =>
      Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(label)), timeoutMs)),
      ]);

    withTimeout(supabase.auth.getSession(), 'Supabase getSession timeout')
      .then(({ data }) => {
        setAuthSession(data.session ?? null);
      })
      .catch((err) => {
        // Important: do NOT clear auth session on timeout/network errors.
        // That would look like a random sign-out on mobile.
        console.warn('Supabase getSession error/timeout:', err?.message || err);
      })
      .finally(() => setAuthLoading(false));

    return () => {
      try {
        unsub?.unsubscribe?.();
      } catch {}
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // OAuth: if the user leaves for Google then hits Back (bfcache) or returns to the tab, reset the
  // "Opening Google…" button — the signInWithOAuth promise may never settle in that path.
  useEffect(() => {
    const clearGoogleAuthAction = () => {
      setEmailAuthAction((a) => (a === 'google' ? null : a));
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') clearGoogleAuthAction();
    };
    const onPageShow = () => clearGoogleAuthAction();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  const getDefaultDisplayNameForUser = (user) => {
    const md = user?.user_metadata || {};
    return (
      String(md?.name || md?.full_name || user?.email?.split('@')?.[0] || 'Player').trim() || 'Player'
    );
  };

  const getDefaultAvatarForUser = (user) => {
    const md = user?.user_metadata || {};
    return String(md?.picture || md?.avatar_url || '').trim();
  };

  // After login, link this device's anon_id to the user, then load their profile.
  // Important: do NOT overwrite an existing display_name every login.
  useEffect(() => {
    if (!supabase) return;
    if (!authSession?.user) return;
    if (!identityInitialized) return;
    if (!anonId) return;

    const userId = authSession.user.id;
    const syncKey = `${userId}:${anonId}`;
    // Prevent "Syncing..." from re-triggering endlessly during mobile token refreshes.
    if (accountDetailsSyncMarkerRef.current === syncKey && anonLinksLinkedForDevice) {
      // If we already linked and still show "Syncing...", it means we got stuck mid-flight.
      // Force-unblock the UI rather than re-running the sync.
      setAccountSaving(false);
      return;
    }
    accountDetailsSyncMarkerRef.current = syncKey;

    // Reset the gate each time we sign into a (potentially new) user or device anon_id.
    setAnonLinksLinkedForDevice(false);

    const fallbackDisplayName = getDefaultDisplayNameForUser(authSession.user);
    const fallbackAvatarUrl = getDefaultAvatarForUser(authSession.user);

    let cancelled = false;
    setAccountSaving(true);
    accountSavingStartedAtRef.current = Date.now();
    setAuthError('');

    // Safety: if any of the network/auth calls hang, the UI must not stay in "Syncing…" forever.
    // Use a ref-backed timer so it isn't cancelled/restarted by effect re-runs.
    const accountSyncKey = `${userId}:${anonId}`;
    if (accountSyncHardTimeoutRef.current.key !== accountSyncKey) {
      try {
        if (accountSyncHardTimeoutRef.current.timer) clearTimeout(accountSyncHardTimeoutRef.current.timer);
      } catch {}
      accountSyncHardTimeoutRef.current.key = accountSyncKey;
      const unblockMs = 7000;
      accountSyncHardTimeoutRef.current.timer = setTimeout(() => {
        try {
          setAccountSaving(false);
          setAnonLinksLinkedForDevice(true);
          // Show something immediately; profile will update when/if it finishes.
          setAccountDisplayName(fallbackDisplayName);
          setAccountAvatarUrl(fallbackAvatarUrl || '');
          setAccountIsVerified(false);
        } catch {}
      }, unblockMs);
    }

    (async () => {
      const timeoutMs = 5000;
      const withTimeout = (promise, label) =>
        Promise.race([
          promise,
          new Promise((_, reject) => setTimeout(() => reject(new Error(label)), timeoutMs)),
        ]);

      try {
        // Ensure the Supabase client has this JWT before RLS-checked writes.
        // React state can update before the client's auth store does → requests look like `anon` → 403 on anon_links.
        if (authSession?.access_token && authSession?.refresh_token) {
          try {
            await withTimeout(
              supabase.auth.setSession({
                access_token: authSession.access_token,
                refresh_token: authSession.refresh_token,
              }),
              'Supabase setSession timeout'
            );
          } catch (e) {
            // If setSession hangs/fails, we still attempt anon_links/profile writes below.
            console.warn('Supabase setSession failed/timeout:', e?.message || e);
          }
        }

        // 1) Link this device's anon_id to the signed-in user.
        try {
          const { error: linkErr } = await withTimeout(
            supabase
              .from('anon_links')
              .upsert(
                { anon_id: anonId, user_id: userId, created_at: new Date().toISOString() },
                { onConflict: 'anon_id' }
              ),
            'anon_links upsert timeout'
          );
          if (linkErr) console.warn('anon_links upsert:', linkErr.message || linkErr);
        } catch (e) {
          console.warn('anon_links upsert failed:', e?.message || e);
        }

        // Important: unblock cloud hydration after anon_links is at least attempted.
        // Even if linking fails, we don't want hydration stuck waiting forever.
        if (!cancelled) setAnonLinksLinkedForDevice(true);

        // Unblock UI fast. Profiles load in the background; cloud hydration depends only on anon_links.
        if (!cancelled) {
          setAccountSaving(false);
          setAccountDisplayName(fallbackDisplayName);
          setAccountAvatarUrl(fallbackAvatarUrl || '');
          setAccountIsVerified(false);
        }

        // 2) Load profile if it exists.
        let profile = null;
        try {
          const { data } = await withTimeout(
            supabase
              .from('profiles')
              .select('display_name, avatar_url, is_verified')
              .eq('user_id', userId)
              .maybeSingle(),
            'profiles select timeout'
          );
          profile = data ?? null;
        } catch {}

        // 3) If no profile yet, create one using OAuth metadata defaults.
        if (!profile) {
          try {
            await withTimeout(
              supabase
                .from('profiles')
                .upsert(
                  {
                    user_id: userId,
                    display_name: fallbackDisplayName,
                    avatar_url: fallbackAvatarUrl || null,
                    is_verified: false,
                    updated_at: new Date().toISOString(),
                  },
                  { onConflict: 'user_id' }
                ),
              'profiles upsert timeout'
            );
            profile = { display_name: fallbackDisplayName, avatar_url: fallbackAvatarUrl || null, is_verified: false };
          } catch {}
        }

        if (cancelled) return;
        const dn = typeof profile?.display_name === 'string' ? profile.display_name : fallbackDisplayName;
        const av = typeof profile?.avatar_url === 'string' ? profile.avatar_url : (fallbackAvatarUrl || '');
        const ver = !!profile?.is_verified;
        setAccountDisplayName(dn);
        setAccountAvatarUrl(av || '');
        setAccountIsVerified(ver);
      } catch (e) {
        // If network/auth calls hang, we still want to unblock the UI.
        console.warn('Account sync timeout/error:', e?.message || e);
        setAuthError(e?.message ? `Account sync failed: ${e.message}` : 'Account sync failed');
      } finally {
        if (!cancelled) setAccountSaving(false);
      }
    })();

    return () => {
      cancelled = true;
      // If this run is superseded or unmounted before the async work finishes, `finally`
      // skips clearing — without this, accountSaving stays true and Save / Sign out stay disabled.
      setAccountSaving(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authSession?.user?.id, identityInitialized, anonId]);

  const handleSignInWithEmail = async () => {
    if (!supabase) return;
    if (isLikelyGmailAddress(authEmail)) {
      setAuthNotice('');
      setAuthError(GMAIL_USE_GOOGLE_ONLY_MSG);
      return;
    }
    setEmailAuthAction('signin');
    setAuthError('');
    setAuthNotice('');
    try {
      try {
        flushInProgressDraftNowRef.current();
      } catch {
        // ignore
      }
      const timeoutMs = 12000;
      const res = await Promise.race([
        supabase.auth.signInWithPassword({ email: authEmail.trim(), password: authPassword }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Sign in timed out. Try again.')), timeoutMs)),
      ]);
      if (res.error) throw res.error;
      setAuthSession(res.data.session ?? null);
      setShowAccountModal(false);
      showAccountActivityToast('Signed in.', 'success');
    } catch (e) {
      const msg = e?.message || 'Sign in failed';
      const lower = String(msg).toLowerCase();
      if (
        isLikelyGmailAddress(authEmail) &&
        (lower.includes('invalid login credentials') ||
          lower.includes('email not confirmed') ||
          lower.includes('invalid email or password'))
      ) {
        setAuthError(
          `${msg} If this Gmail was created with Google OAuth, use "Continue with Google" instead of email/password.`
        );
      } else {
        setAuthError(msg);
      }
    } finally {
      setEmailAuthAction(null);
    }
  };

  const handleAuthFieldKeyDown = (e) => {
    if (e.key !== 'Enter') return;
    if (emailAuthAction !== null) return;
    e.preventDefault();
    void handleSignInWithEmail();
  };

  const handleSignUpWithEmail = async () => {
    if (!supabase) return;
    if (isLikelyGmailAddress(authEmail)) {
      setAuthNotice('');
      setAuthError(GMAIL_USE_GOOGLE_ONLY_MSG);
      return;
    }
    setEmailAuthAction('signup');
    setAuthError('');
    setAuthNotice('');
    try {
      const email = authEmail.trim();
      const password = authPassword;
      if (!email) throw new Error('Please enter your email.');
      if (!password) throw new Error('Please enter your password.');

      // Only provide emailRedirectTo when explicitly configured.
      // Otherwise Supabase will use its configured Site URL.
      const configuredEmailRedirectTo = import.meta.env.VITE_SUPABASE_OAUTH_REDIRECT_TO || '';
      const payload = {
        email,
        password,
      };
      if (configuredEmailRedirectTo) {
        payload.options = { emailRedirectTo: getRedirectToWithSid(configuredEmailRedirectTo) };
      }

      const res = await supabase.auth.signUp(payload);
      if (res.error) throw res.error;

      const nextSession = res.data?.session ?? null;
      setAuthSession(nextSession);
      setShowAccountModal(false);
      if (nextSession) {
        showAccountActivityToast('Account created — you are signed in.', 'success');
      } else {
        const gmailHint = isLikelyGmailAddress(email)
          ? ' If this Gmail is meant for Google OAuth, use "Continue with Google" (no confirmation email in that flow).'
          : '';
        showAccountActivityToast(
          `Check your email to confirm your account, then use Sign in here.${gmailHint}`,
          'success'
        );
      }
    } catch (e) {
      const msg = e?.message || 'Sign up failed';
      const lower = String(msg).toLowerCase();
      if (
        isLikelyGmailAddress(authEmail) &&
        (lower.includes('already') ||
          lower.includes('registered') ||
          lower.includes('exists') ||
          lower.includes('identity'))
      ) {
        setAuthError(`${msg} If this Gmail already uses Google sign-in, click "Continue with Google".`);
      } else {
        setAuthError(msg);
      }
    } finally {
      setEmailAuthAction(null);
    }
  };

  const handleResendSignupConfirmation = async () => {
    if (!supabase) return;
    const email = authEmail.trim();
    if (!email) return;
    if (isLikelyGmailAddress(email)) {
      setAuthNotice('');
      setAuthError(GMAIL_USE_GOOGLE_ONLY_MSG);
      return;
    }
    setEmailAuthAction('resend');
    setAuthError('');
    setAuthNotice('');
    try {
      const configuredEmailRedirectTo = import.meta.env.VITE_SUPABASE_OAUTH_REDIRECT_TO || '';
      const payload = {
        type: 'signup',
        email,
      };
      if (configuredEmailRedirectTo) {
        payload.options = { emailRedirectTo: getRedirectToWithSid(configuredEmailRedirectTo) };
      }

      const res = await supabase.auth.resend(payload);
      if (res.error) throw res.error;
      setAuthNotice('If the email is deliverable, you should receive another confirmation shortly.');
      showAccountActivityToast('If that address is registered, a confirmation email is on the way.', 'success');
    } catch (e) {
      setAuthError(e?.message || 'Could not resend confirmation email');
    } finally {
      setEmailAuthAction(null);
    }
  };

  const handleSignInWithGoogle = async () => {
    if (!supabase) return;
    setEmailAuthAction('google');
    setAuthError('');
    setAuthNotice('');
    try {
      try {
        flushInProgressDraftNowRef.current();
      } catch {
        // ignore
      }
      try {
        sessionStorage.setItem(OAUTH_RETURN_EXPECTED_KEY, '1');
      } catch {
        // ignore
      }
      // Supabase will use its configured Site URL / redirect rules.
      // Only provide redirectTo when explicitly configured to avoid
      // "redirect_to parameter is not allowed" failures.
      const configuredRedirectTo = import.meta.env.VITE_SUPABASE_OAUTH_REDIRECT_TO || '';
      const payload = {
        provider: 'google',
        options: {
          // Always show Google’s account picker instead of silently reusing the last session.
          queryParams: { prompt: 'select_account' },
          ...(configuredRedirectTo ? { redirectTo: getRedirectToWithSid(configuredRedirectTo) } : {}),
        },
      };

      const timeoutMs = 12000;
      const res = await Promise.race([
        supabase.auth.signInWithOAuth(payload),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Google sign-in timed out. Try again.')), timeoutMs)),
      ]);
      if (res.error) throw res.error;
    } catch (e) {
      console.error('Google sign-in error:', e);
      setAuthError(e?.message || 'Google sign-in failed');
      try {
        sessionStorage.removeItem(OAUTH_RETURN_EXPECTED_KEY);
      } catch {
        // ignore
      }
    } finally {
      setEmailAuthAction(null);
    }
  };

  const handleResetPassword = async () => {
    if (!supabase) return;
    const email = authEmail.trim();
    if (!email) {
      setAuthError('Enter the email you used to sign up.');
      return;
    }
    if (isLikelyGmailAddress(email)) {
      setAuthNotice('');
      setAuthError(GMAIL_USE_GOOGLE_ONLY_MSG);
      return;
    }
    setEmailAuthAction('reset');
    setAuthError('');
    setAuthNotice('');
    try {
      const redirectTo = getPasswordRecoveryRedirectTo();
      const timeoutMs = 12000;
      const resetPromise = redirectTo
        ? supabase.auth.resetPasswordForEmail(email, { redirectTo })
        : supabase.auth.resetPasswordForEmail(email);
      const res = await Promise.race([
        resetPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Reset request timed out. Try again.')), timeoutMs)),
      ]);
      if (res.error) throw res.error;
      setAuthNotice(
        'If that address has an account, we sent a reset link. Check your inbox and spam folder. The link opens this site so you can pick a new password.'
      );
      setShowForgotPassword(false);
      showAccountActivityToast('If that email is registered, we sent a reset link.', 'success');
    } catch (e) {
      setAuthError(e?.message || 'Reset failed');
    } finally {
      setEmailAuthAction(null);
    }
  };

  const handleRecoverySetPassword = async () => {
    if (!supabase) return;
    const p1 = newRecoveryPassword;
    const p2 = newRecoveryPassword2;
    if (p1.length < 6) {
      setAuthError('Use at least 6 characters.');
      return;
    }
    if (p1 !== p2) {
      setAuthError('Passwords do not match.');
      return;
    }
    setRecoveryBusy(true);
    setAuthError('');
    try {
      const timeoutMs = 12000;
      const res = await Promise.race([
        supabase.auth.updateUser({ password: p1 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Save password timed out. Try again.')), timeoutMs)),
      ]);
      const { error } = res ?? {};
      if (error) throw error;
      setPasswordRecoveryMode(false);
      setNewRecoveryPassword('');
      setNewRecoveryPassword2('');
      setAuthNotice('Password updated. You are signed in.');
      setShowAccountModal(false);
    } catch (e) {
      setAuthError(e?.message || 'Could not update password');
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handleSignOut = () => {
    if (!supabase) return;
    setShowAccountModal(false);
    setAuthError('');
    setAuthNotice('');
    setAnonLinksLinkedForDevice(false);
    accountDetailsSyncMarkerRef.current = '';
    setPasswordRecoveryMode(false);
    setNewRecoveryPassword('');
    setNewRecoveryPassword2('');
    setShowForgotPassword(false);
    setProfileSaveUi('idle');
    setAuthSession(null);
    try { localStorage.removeItem(DAILY_COMPLETIONS_KEY); } catch {}
    try { localStorage.removeItem(BALL_KNOWLEDGE_DAILY_KEY); } catch {}
    try { localStorage.removeItem(IN_PROGRESS_DRAFT_KEY); } catch {}
    setDailyCompletions({});
    setBallKnowledgeDailyCompletions({});
    setSelectedDailyDetail(null);
    setSelectedBallKnowledgeDetail(null);
    resetPuzzleState();
    setAccountDisplayName('');
    setAccountAvatarUrl('');
    setAccountIsVerified(false);
    setAuthEmail('');
    setAuthPassword('');
    try { localStorage.removeItem(key('nba-mantle-cloud-user-id')); } catch {}
    void (async () => {
      const { error } = await supabase.auth.signOut();
      if (error) {
        console.warn('signOut:', error.message || error);
        showAccountActivityToast(
          "Couldn't finish signing out with the server. Refresh the page if your account still looks signed in.",
          'error'
        );
        return;
      }
        showAccountActivityToast('Signed out. Guest mode on this device — sign in anytime to save progress again.', 'success');
    })();
  };

  const handleSaveDisplayName = (overrideDisplayName) => {
    if (!supabase) return;
    if (!authSession?.user) return;
    if (profileSaveUi === 'saving') return;
    // If this handler is accidentally used directly as an `onClick` handler,
    // React will pass the click event as the first argument. Guard against that.
    const candidate =
      typeof overrideDisplayName === 'string' ? overrideDisplayName : undefined;
    const displayName = String(candidate ?? accountDisplayName).trim();
    if (!displayName) {
      setAuthError('Enter a display name.');
      showAccountActivityToast('Enter a display name to save.', 'error');
      return;
    }
    const avatarUrl = accountAvatarUrl.trim() || null;
    const userId = authSession.user.id;

    setAuthError('');
    setProfileSaveUi('saving');

    void supabase
      .from('profiles')
      .update({ display_name: displayName, avatar_url: avatarUrl, updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .then(async ({ error }) => {
        if (error) {
          const msg = error.message || 'Could not save profile';
          setAuthError(msg);
          showAccountActivityToast(msg, 'error');
          setProfileSaveUi('idle');
          try {
            const { data } = await supabase
              .from('profiles')
              .select('display_name, avatar_url, is_verified')
              .eq('user_id', userId)
              .maybeSingle();
            if (data) {
              setAccountDisplayName(typeof data.display_name === 'string' ? data.display_name : '');
              setAccountAvatarUrl(typeof data.avatar_url === 'string' ? data.avatar_url : '');
              setAccountIsVerified(!!data.is_verified);
            }
          } catch {
            // ignore
          }
          return;
        }
        setAccountDisplayName(displayName);
        setProfileSaveUi('saved');
        showAccountActivityToast('Display name saved. Leaderboards will use this name.', 'success');
        window.setTimeout(() => {
          setProfileSaveUi((s) => (s === 'saved' ? 'idle' : s));
        }, 2800);
      })
      .catch((e) => {
        const msg = e?.message || 'Could not save profile';
        setAuthError(msg);
        showAccountActivityToast(msg, 'error');
        setProfileSaveUi('idle');
      });
  };

  const submitCompletionToCloud = async (
    { mode, dailyNumber, date, answer, guesses, won, guessHistory = [], top5 = [] },
    { uiNotify = false, forceGuest = false } = {}
  ) => {
    try {
      let user_id = authSession?.user?.id ? String(authSession.user.id).trim() : null;
      // Auth state often lags the UI (e.g. reveal clicked while session is still hydrating).
      // Without user_id, we write a device-anon row and leaderboards ignore it (uid IS NULL).
      if (!user_id && supabase) {
        const waits = [0, 120, 280, 450];
        for (const ms of waits) {
          if (ms) await new Promise((r) => setTimeout(r, ms));
          try {
            const { data: sess } = await supabase.auth.getSession();
            const sid = sess?.session?.user?.id;
            if (sid) {
              user_id = String(sid).trim();
              break;
            }
          } catch {}
          try {
            const { data: u, error: userErr } = await supabase.auth.getUser();
            if (!userErr && u?.user?.id) {
              user_id = String(u.user.id).trim();
              break;
            }
          } catch {}
        }
      }
      const deviceAnonId = getOrCreateAnalyticsId();
      const dn = Number(dailyNumber);
      const mantleKey = `${normalizeMantleRunMode(mode)}:${dn}`;
      const cloudSlotOccupied =
        !forceGuest && Number.isFinite(dn) && dn >= 1 && accountMantleSlotKeysRef.current.has(mantleKey);
      // Account already has a row for this puzzle (canonical user or linked guest). Use device
      // anon_id so we do not upsert over the existing user:{id} row; still set user_id on the
      // row so get_leaderboard_snapshot can attribute reveals (won=false) and non-wins to the account.
      const emulateGuest = !!user_id && (forceGuest || cloudSlotOccupied);
      // Table uniqueness is keyed by anon_id+mode+daily_number.
      const anon_id = emulateGuest || !user_id ? deviceAnonId : `user:${user_id}`;
      // Treat "unknown" as supported so we don't drop guess history on first save.
      const detailsOk = mantleRunsDetailsSupported !== false;

      if (!supabase) {
        setSupabaseDebug({ lastSubmitOk: false, lastError: 'Supabase not configured (missing VITE env vars)' });
        if (uiNotify) showAccountActivityToast('Cloud save unavailable (Supabase not configured).', 'error');
        return;
      }

      const payload = {
        anon_id,
        user_id,
        mode,
        daily_number: dailyNumber,
        date,
        answer,
        guesses,
        won,
        ...(detailsOk ? { guess_history: guessHistory, top5 } : {}),
      };

      // One row per (anon_id, mode, daily_number) — DB enforces uniqueness (e.g. mantle_runs_unique).
      // Upsert so replays / retries update instead of violating the constraint.
      const upsertMantleRun = async (body) =>
        supabase.from('mantle_runs').upsert(body, {
          onConflict: 'anon_id,mode,daily_number',
        });

      try {
        let ins = await upsertMantleRun(payload);
        // Legacy DBs: unique (user_id, mode, daily_number) conflicts with emulateGuest (device anon + user_id).
        const errStr = `${ins?.error?.message || ''} ${ins?.error?.details || ''} ${ins?.error?.hint || ''}`;
        const dupUserModeDaily =
          emulateGuest &&
          user_id &&
          ins?.error &&
          /mantle_runs_user_mode_daily|user_mode_daily/i.test(errStr);
        if (dupUserModeDaily) {
          ins = await upsertMantleRun({ ...payload, user_id: null });
        }
        if (ins?.error) throw ins.error;
      } catch (e) {
        // Fallback for older DBs that don't have detail columns yet.
        if (detailsOk) {
          const retryPayload = {
            anon_id,
            user_id,
            mode,
            daily_number: dailyNumber,
            date,
            answer,
            guesses,
            won,
          };
          try {
            let retry = await supabase.from('mantle_runs').upsert(retryPayload, {
              onConflict: 'anon_id,mode,daily_number',
            });
            const retryErrStr = `${retry?.error?.message || ''} ${retry?.error?.details || ''}`;
            if (
              retry?.error &&
              emulateGuest &&
              user_id &&
              /mantle_runs_user_mode_daily|user_mode_daily/i.test(retryErrStr)
            ) {
              retry = await supabase.from('mantle_runs').upsert(
                { ...retryPayload, user_id: null },
                { onConflict: 'anon_id,mode,daily_number' }
              );
            }
            if (!retry?.error) {
              setMantleRunsDetailsSupported(false);
            } else {
              throw retry.error;
            }
          } catch (retryErr) {
            const msg = retryErr?.message || 'Save failed';
            console.error('Supabase mantle_runs insert error:', retryErr);
            setSupabaseDebug({ lastSubmitOk: false, lastError: msg });
            if (uiNotify) showAccountActivityToast(`Cloud save failed: ${msg}`, 'error');
            return;
          }
        } else {
        const msg = e?.message || 'Save failed';
        console.error('Supabase mantle_runs insert error:', e);
        setSupabaseDebug({ lastSubmitOk: false, lastError: msg });
        if (uiNotify) showAccountActivityToast(`Cloud save failed: ${msg}`, 'error');
        return;
        }
      }

      setSupabaseDebug({ lastSubmitOk: true, lastError: '' });
      if (uiNotify) showAccountActivityToast('Saved to cloud.', 'success');

      if (user_id && !emulateGuest && Number.isFinite(dn) && dn >= 1) {
        accountMantleSlotKeysRef.current.add(mantleKey);
      }

      // After a successful write, refresh cloud completions so stats/past games update immediately.
      try {
        cloudHydrateLastTsRef.current = 0;
      } catch {}

      // Bust global-average cache and refetch so win count / avg update immediately (not stuck on 1 win / 12h cache).
      try {
        const m = mode === 'hardcore' ? 'hardcore' : 'daily';
        const cacheKey = key(`nba-mantle-global-daily-avg-v2-${m}-${dailyNumber}`);
        localStorage.removeItem(cacheKey);
      } catch {}
      void (async () => {
        try {
          const m = mode === 'hardcore' ? 'hardcore' : 'daily';
          const next = await fetchGlobalDailyAverage({ mode: m, dailyNumber, forceRefresh: true });
          setPostWinGlobalDailyAverage(next);
        } catch {}
      })();
    } catch {
      // ignore
    }
  };

  const hydrateCompletionsFromCloud = useCallback(async ({ force = false } = {}) => {
    if (!supabase) return false;
    if (!authSession?.user?.id) return false;
    if (!identityInitialized) return false;
    if (!anonId) return false;

    const now = Date.now();
    if (!force && now - cloudHydrateLastTsRef.current < 2500) return true;
    if (cloudHydrateInFlightRef.current) return true;
    cloudHydrateInFlightRef.current = true;
    cloudHydrateLastTsRef.current = now;

    try {
      const userId = authSession.user.id;
      const detailsOk = mantleRunsDetailsSupported === true;
      let mergedRows = [];

      const { data: rpcRows, error: rpcErr } = await supabase.rpc('get_my_mantle_runs');
      if (!rpcErr && Array.isArray(rpcRows)) {
        mergedRows = rpcRows;
      } else {
          const columns = detailsOk
          ? 'anon_id,mode,daily_number,date,answer,guesses,won,created_at,guess_history,top5'
          : 'anon_id,mode,daily_number,date,answer,guesses,won,created_at';
        const userQuery = supabase.from('mantle_runs').select(columns).eq('user_id', userId).limit(5000);
        let anonQuery = Promise.resolve({ data: [], error: null });
        if (anonLinksLinkedForDevice) {
          anonQuery = (async () => {
            try {
              const { data: links, error: linksErr } = await supabase
                .from('anon_links')
                .select('anon_id')
                .eq('user_id', userId)
                .limit(200);
              if (linksErr) return { data: [], error: linksErr };
              const anonIds = Array.from(
                new Set((links || []).map((r) => String(r?.anon_id || '').trim()).filter(Boolean))
              );
              if (!anonIds.length) return { data: [], error: null };
              return supabase.from('mantle_runs').select(columns).in('anon_id', anonIds).limit(5000);
            } catch (e) {
              return { data: [], error: e };
            }
          })();
        }

        const [byUserRes, byAnonRes] = await Promise.all([userQuery, anonQuery]);
        mergedRows = [
          ...(Array.isArray(byUserRes?.data) ? byUserRes.data : []),
          ...(Array.isArray(byAnonRes?.data) ? byAnonRes.data : []),
        ];
      }

      const rowMap = new Map();
      const rowScore = (row) => {
        const gh = Array.isArray(row?.guess_history) ? row.guess_history.length : 0;
        const t5 = Array.isArray(row?.top5) ? row.top5.length : 0;
        const ca = typeof row?.created_at === 'string' ? row.created_at : '';
        return { n: gh + t5, ca };
      };
      for (const r of mergedRows) {
        const normalizedMode = normalizeMantleRunMode(r?.mode);
        const dn = Number(r?.daily_number);
        if (!Number.isFinite(dn) || dn < 1) continue;
        const logicalKey = `${normalizedMode}|${dn}`;
        const prev = rowMap.get(logicalKey);
        if (!prev) {
          rowMap.set(logicalKey, r);
          continue;
        }
        const prevCanon = isCanonicalMantleUserRow(prev);
        const rCanon = isCanonicalMantleUserRow(r);
        if (prevCanon !== rCanon) {
          rowMap.set(logicalKey, rCanon ? r : prev);
          continue;
        }
        const a = rowScore(prev);
        const b = rowScore(r);
        if (b.n > a.n || (b.n === a.n && b.ca > a.ca)) rowMap.set(logicalKey, r);
      }
      const rows = Array.from(rowMap.values());

      try {
        accountMantleSlotKeysRef.current.clear();
        for (const r of rows) {
          const nm = normalizeMantleRunMode(r?.mode);
          const n = Number(r?.daily_number);
          if (Number.isFinite(n) && n >= 1) accountMantleSlotKeysRef.current.add(`${nm}:${n}`);
        }
      } catch {}

      const toCompletionMap = (modeKey) => {
        const out = {};
        for (const r of rows) {
          const normalizedMode = normalizeMantleRunMode(r?.mode);
          if (normalizedMode !== modeKey) continue;

          const n = Number(r?.daily_number);
          if (!Number.isFinite(n) || n < 1) continue;
          const keyNum = String(n);

          const dateStr = typeof r?.date === 'string' ? r.date : '';
          const completedAt = typeof r?.created_at === 'string' ? r.created_at : '';
          const guesses = typeof r?.guesses === 'number' ? r.guesses : null;
          const won = r?.won !== false;
          const answer = typeof r?.answer === 'string' ? r.answer : '';
          const guessHistory = Array.isArray(r?.guess_history) ? r.guess_history : [];
          const top5 = Array.isArray(r?.top5) ? r.top5 : [];

          const prev = out[keyNum];
          if (!prev || (completedAt && prev.completedAt && completedAt > prev.completedAt) || (!prev.completedAt && completedAt)) {
            out[keyNum] = { date: dateStr, completedAt, guesses, guessHistory, won, answer, top5 };
          }
        }
        return out;
      };

      const dailyFromCloud = toCompletionMap('daily');
      const hardcoreFromCloud = toCompletionMap('hardcore');

      const merge = (local, cloud) => {
        const next = { ...(local || {}) };
        for (const [k, v] of Object.entries(cloud || {})) {
          if (!next[k]) {
            next[k] = v;
            continue;
          }
          if (userId) {
            // Signed in: merge intelligently so a stale cloud row cannot wipe a longer in-progress run
            // (e.g. mid-game sign-in before partial rows were upserted).
            next[k] = pickBetterMantleCompletionEntry(next[k], v);
            continue;
          }
          const localEntry = next[k];
          const hasLocalDetails =
            Array.isArray(localEntry?.guessHistory) && localEntry.guessHistory.length > 0
              ? true
              : Array.isArray(localEntry?.top5) && localEntry.top5.length > 0;
          next[k] = hasLocalDetails ? { ...v, ...localEntry } : { ...localEntry, ...v };
        }
        return next;
      };

      setDailyCompletions((prev) => {
        const fromDisk = parseStoredCompletionMap(localStorage.getItem(DAILY_COMPLETIONS_KEY));
        const localBase = { ...fromDisk, ...prev };
        const merged = merge(localBase, dailyFromCloud || {});
        try {
          localStorage.setItem(DAILY_COMPLETIONS_KEY, JSON.stringify(merged));
        } catch {}
        return merged;
      });
      setBallKnowledgeDailyCompletions((prev) => {
        const fromDisk = parseStoredCompletionMap(localStorage.getItem(BALL_KNOWLEDGE_DAILY_KEY));
        const localBase = { ...fromDisk, ...prev };
        const merged = merge(localBase, hardcoreFromCloud || {});
        try {
          localStorage.setItem(BALL_KNOWLEDGE_DAILY_KEY, JSON.stringify(merged));
        } catch {}
        return merged;
      });
      setCloudHydrateTick((t) => t + 1);
      return true;
    } catch (e) {
      console.warn('Cloud hydrate failed:', e?.message || e);
      return false;
    } finally {
      cloudHydrateInFlightRef.current = false;
    }
  }, [
    anonId,
    anonLinksLinkedForDevice,
    authSession?.access_token,
    authSession?.refresh_token,
    authSession?.user?.id,
    identityInitialized,
    mantleRunsDetailsSupported,
  ]);

  const handleForceRefreshCloud = useCallback(() => {
    void hydrateCompletionsFromCloud({ force: true }).then((ok) => {
      if (ok) showAccountActivityToast('Cloud stats refreshed.', 'success');
      else showAccountActivityToast('Could not refresh cloud stats yet.', 'error');
    });
  }, [hydrateCompletionsFromCloud, showAccountActivityToast]);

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

  // (intentionally no public "test write" in production UI)

  // v2 key: older builds cached 12h from RPC that read mantle_run_attempts → stuck at "1 win".
  const GLOBAL_AVG_CACHE_TTL_MS = 1000 * 90; // 90s — stats should feel live; bust on each cloud save too.
  const readCachedGlobalDailyAverage = ({ mode, dailyNumber, allowStale = false }) => {
    const m = mode === 'hardcore' ? 'hardcore' : 'daily';
    const n = Number(dailyNumber);
    if (!Number.isFinite(n) || n < 1) return null;
    const cacheKey = key(`nba-mantle-global-daily-avg-v2-${m}-${n}`);
    try {
      const raw = localStorage.getItem(cacheKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed?.ts || typeof parsed.ts !== 'number') return null;
      if (!allowStale && Date.now() - parsed.ts > GLOBAL_AVG_CACHE_TTL_MS) return null;
      return parsed?.value ?? null;
    } catch {
      return null;
    }
  };
  const writeCachedGlobalDailyAverage = ({ mode, dailyNumber, value }) => {
    const m = mode === 'hardcore' ? 'hardcore' : 'daily';
    const n = Number(dailyNumber);
    if (!Number.isFinite(n) || n < 1) return;
    const cacheKey = key(`nba-mantle-global-daily-avg-v2-${m}-${n}`);
    try {
      localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), value }));
    } catch {}
  };

  const fetchGlobalDailyAverage = async ({ mode, dailyNumber, forceRefresh = false }) => {
    // mode: 'daily' | 'hardcore'
    const m = mode === 'hardcore' ? 'hardcore' : 'daily';
    const n = Number(dailyNumber);
    if (!Number.isFinite(n) || n < 1) return null;

    const cacheKey = key(`nba-mantle-global-daily-avg-v2-${m}-${n}`);
    if (!forceRefresh) {
      const cached = readCachedGlobalDailyAverage({ mode: m, dailyNumber: n, allowStale: false });
      if (cached != null) return cached;
    }
    const inFlight = globalDailyAvgInFlightRef.current.get(cacheKey);
    if (inFlight) return inFlight;

    // Global averages: Supabase RPC aggregates mantle_runs in SQL (see setup.sql).
    // Keep this fast: if Supabase is slow/unreachable, return quickly (UI treats it as optional).
    const RPC_TIMEOUT_MS = 2200;
    const withRpcTimeout = (promise) =>
      Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('RPC timeout')), RPC_TIMEOUT_MS)),
      ]);

    const run = (async () => {
      // Preferred: single-daily RPC (AVG + COUNT in Postgres).
      if (supabase) {
        try {
          const { data: rpcData, error: rpcErr } = await withRpcTimeout(supabase.rpc(
            'get_mantle_answer_averages_for_daily',
            { p_mode: m, p_daily_number: n }
          ));
          if (!rpcErr && Array.isArray(rpcData) && rpcData.length > 0) {
            const row = rpcData[0] ?? {};
            const avg = row?.avg == null ? null : Number(row.avg);
            const wins = row?.wins == null ? null : Number(row.wins);
            if (avg == null) {
              const value = { avg: null, wins: Number.isFinite(wins) ? wins : null };
              writeCachedGlobalDailyAverage({ mode: m, dailyNumber: n, value });
              return value;
            }
            if (Number.isFinite(avg)) {
              const value = { avg, wins: Number.isFinite(wins) ? wins : null };
              writeCachedGlobalDailyAverage({ mode: m, dailyNumber: n, value });
              return value;
            }
          }
        } catch {
          // RPC missing, slow, or old — fall back below.
        }

        // Fallback: compute from mantle_runs rows if RPC is unavailable.
        try {
          const { data: rows, error: rowsErr } = await withRpcTimeout(
            supabase
              .from('mantle_runs')
              .select('guesses')
              .eq('mode', m)
              .eq('daily_number', n)
              .eq('won', true)
              .limit(50000)
          );
          if (!rowsErr && Array.isArray(rows)) {
            const wins = rows.length;
            if (wins === 0) {
              const value = { avg: null, wins: 0 };
              writeCachedGlobalDailyAverage({ mode: m, dailyNumber: n, value });
              return value;
            }
            let total = 0;
            for (const r of rows) {
              const g = Number(r?.guesses);
              if (Number.isFinite(g)) total += g;
            }
            const avg = total / Math.max(1, wins);
            if (Number.isFinite(avg)) {
              const value = { avg, wins };
              writeCachedGlobalDailyAverage({ mode: m, dailyNumber: n, value });
              return value;
            }
          }
        } catch {}
      }
      return null;
    })();

    globalDailyAvgInFlightRef.current.set(cacheKey, run);
    try {
      return await run;
    } finally {
      globalDailyAvgInFlightRef.current.delete(cacheKey);
    }
  };

  const fetchDailyGuessPercentile = async ({ mode, dailyNumber, guesses }) => {
    const m = mode === 'hardcore' ? 'hardcore' : 'daily';
    const n = Number(dailyNumber);
    const g = Number(guesses);
    if (!Number.isFinite(n) || n < 1 || !Number.isFinite(g) || g <= 0) return null;
    if (!supabase) return null;
    try {
      const { data, error } = await supabase
        .from('mantle_runs')
        .select('guesses')
        .eq('mode', m)
        .eq('daily_number', n)
        .eq('won', true)
        .not('guesses', 'is', null)
        .limit(5000);
      if (error) return null;
      const values = (Array.isArray(data) ? data : [])
        .map((r) => Number(r?.guesses))
        .filter((v) => Number.isFinite(v) && v > 0)
        .sort((a, b) => a - b);
      if (!values.length) return null;
      let countAtOrBelow = 0;
      for (const v of values) {
        if (v <= g) countAtOrBelow++;
      }
      const pct = Math.round((countAtOrBelow / values.length) * 100);
      return Math.max(1, Math.min(99, pct));
    } catch {
      return null;
    }
  };

  // Cache player name list locally so the UI feels instant on repeat visits.
  // We still refresh from the API in the background.
  const PLAYERS_CACHE_KEY = key('nba-mantle-players-cache');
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
  // This makes Classic/Easy filtering fast even if the backend is warming up.
  const PLAYERS_DATA_CACHE_KEY = key('nba-mantle-players-data-cache-v2');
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

  // Daily # uses the shared calendar timezone (America/New_York),
  // so rollover happens at midnight in Boston/ET.
  // Keep gameplay pinned to the existing puzzle rollout.
  const DAILY_PUZZLE_INDEX_OFFSET = -1;
  const getDailyPuzzleIndex = () => getDailyPuzzleDayIndex(new Date(), DAILY_PUZZLE_INDEX_OFFSET);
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
  const [selectedDailyIndexOverride, setSelectedDailyIndexOverride] = useState(null); // number | null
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

  // (leaderboard/profile modal removed)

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
  /** Latest maps for guest→account backfill (async must not read stale render closures). */
  const dailyCompletionsRef = useRef({});
  const ballKnowledgeDailyCompletionsRef = useRef({});
  useEffect(() => {
    dailyCompletionsRef.current = dailyCompletions || {};
  }, [dailyCompletions]);
  useEffect(() => {
    ballKnowledgeDailyCompletionsRef.current = ballKnowledgeDailyCompletions || {};
  }, [ballKnowledgeDailyCompletions]);
  /** Bumped after a successful signed-in cloud hydrate so puzzle UI re-reads the canonical completion. */
  const [cloudHydrateTick, setCloudHydrateTick] = useState(0);
  const [selectedBallKnowledgeDetail, setSelectedBallKnowledgeDetail] = useState(null);
  const [selectedHardcoreHistoryNum, setSelectedHardcoreHistoryNum] = useState('');
  const ballKnowledgeDailyAlreadyPlayed =
    gameMode === 'ballKnowledgeDaily' &&
    ballKnowledgeDailyCompletions[String(activeDailyNumber)] != null &&
    !isMantleCompletionInProgress(ballKnowledgeDailyCompletions[String(activeDailyNumber)]);
  const hasExtraPanels = Object.keys(dailyCompletions).length > 0 || Object.keys(ballKnowledgeDailyCompletions).length > 0;
  const isPostGameView = gameWon || showAnswer || dailyAlreadyPlayed || ballKnowledgeDailyAlreadyPlayed;

  useEffect(() => {
    flushInProgressDraftNowRef.current = () => {
      if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
      if (gameWon || showAnswer) return;
      if (!guessHistory.length) return;
      const draft = {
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
        savedAt: new Date().toISOString(),
      };
      try {
        localStorage.setItem(IN_PROGRESS_DRAFT_KEY, JSON.stringify(draft));
      } catch {}
    };
  }, [
    gameMode,
    activeDailyIndex,
    activeDailyNumber,
    guessHistory,
    guessCount,
    gameWon,
    showAnswer,
    targetPlayer,
    targetMaxSimilar,
    prefetchedTargetTop5,
    prefetchedTargetTop5For,
    IN_PROGRESS_DRAFT_KEY,
  ]);

  const clearInProgressDraftStorage = useCallback(() => {
    try {
      localStorage.removeItem(IN_PROGRESS_DRAFT_KEY);
    } catch {}
  }, [IN_PROGRESS_DRAFT_KEY]);

  // Persist partial Daily / Hardcore runs so refresh + sign-in keep guesses (until win/reveal).
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    if (gameWon || showAnswer) return;
    const midRunDespiteDailyPlayed = guessHistory.length > 0 && dailyAlreadyPlayed;
    const midRunDespiteHardcorePlayed = guessHistory.length > 0 && ballKnowledgeDailyAlreadyPlayed;
    // Cloud hydrate can set "already played" from a short row mid-game sign-in — still persist guesses.
    if (gameMode === 'daily' && dailyAlreadyPlayed && !midRunDespiteDailyPlayed) return;
    if (gameMode === 'ballKnowledgeDaily' && ballKnowledgeDailyAlreadyPlayed && !midRunDespiteHardcorePlayed) return;
    if (guessHistory.length === 0) {
      try {
        const cur = parseMantleInProgressDraft(localStorage.getItem(IN_PROGRESS_DRAFT_KEY));
        if (cur && cur.mode === gameMode && cur.dailyNumber === activeDailyNumber) clearInProgressDraftStorage();
      } catch {}
      return;
    }
    const draft = {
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
      savedAt: new Date().toISOString(),
    };
    try {
      localStorage.setItem(IN_PROGRESS_DRAFT_KEY, JSON.stringify(draft));
    } catch {}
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
    clearInProgressDraftStorage,
    IN_PROGRESS_DRAFT_KEY,
  ]);

  // Guest + signed in: upsert partial progress to mantle_runs after each guess (debounced) so a mid-game
  // sign-in can merge from cloud; guests write under the device anon_id until they link an account.
  useEffect(() => {
    if (!supabase) return;
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    if (gameWon || showAnswer) return;
    const midRunDespiteDailyPlayed = guessHistory.length > 0 && dailyAlreadyPlayed;
    const midRunDespiteHardcorePlayed = guessHistory.length > 0 && ballKnowledgeDailyAlreadyPlayed;
    if (gameMode === 'daily' && dailyAlreadyPlayed && !midRunDespiteDailyPlayed) return;
    if (gameMode === 'ballKnowledgeDaily' && ballKnowledgeDailyAlreadyPlayed && !midRunDespiteHardcorePlayed) return;
    if (guessHistory.length === 0) return;
    const dateStr = isPastDailySelected
      ? getDisplayDateForDailyIndex(activeDailyIndex)
      : (todayYmdNY || getDisplayDateForDailyIndex(activeDailyIndex));
    const mode = gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily';
    const history = guessHistory.map((g) => ({
      name: g.name,
      score: g.score,
      ...(g?.breakdown && typeof g.breakdown === 'object' ? { breakdown: g.breakdown } : {}),
    }));
    const t = window.setTimeout(() => {
      void submitCompletionToCloud(
        {
          mode,
          dailyNumber: activeDailyNumber,
          date: dateStr,
          answer: typeof targetPlayer === 'string' ? targetPlayer : '',
          guesses: guessCount,
          won: false,
          guessHistory: history,
          top5: [],
        },
        { uiNotify: false }
      );
    }, 450);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- submitCompletionToCloud identity changes every render
  }, [
    supabase,
    gameMode,
    gameWon,
    showAnswer,
    dailyAlreadyPlayed,
    ballKnowledgeDailyAlreadyPlayed,
    guessHistory,
    guessCount,
    activeDailyNumber,
    activeDailyIndex,
    targetPlayer,
    isPastDailySelected,
    todayYmdNY,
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

  // When signed in, hydrate local daily completions from all devices linked to this account.
  useEffect(() => {
    void hydrateCompletionsFromCloud({ force: true });
  }, [hydrateCompletionsFromCloud]);

  // While signed in, periodically refresh so other-device progress shows without reload.
  useEffect(() => {
    if (!authSession?.user?.id) return;
    if (!identityInitialized) return;
    if (!anonId) return;
    const id = setInterval(() => {
      void hydrateCompletionsFromCloud();
    }, 12000);
    return () => clearInterval(id);
  }, [authSession?.user?.id, identityInitialized, anonId, hydrateCompletionsFromCloud]);

  // Right after sign-in, force a cloud hydrate immediately and once again shortly after.
  // This makes Daily/Hardcore recent guesses appear without waiting for the periodic poll.
  useEffect(() => {
    if (!authSession?.user?.id) return;
    if (!identityInitialized) return;
    if (!anonId) return;
    cloudHydrateLastTsRef.current = 0;
    void hydrateCompletionsFromCloud({ force: true });
    const t = setTimeout(() => {
      cloudHydrateLastTsRef.current = 0;
      void hydrateCompletionsFromCloud({ force: true });
    }, 1200);
    return () => clearTimeout(t);
  }, [authSession?.user?.id, identityInitialized, anonId, anonLinksLinkedForDevice, hydrateCompletionsFromCloud]);

  // Guest guesses are keyed by device anon_id until anon_links exists; RPC get_my_mantle_runs needs the link.
  useEffect(() => {
    if (!authSession?.user?.id) return;
    if (!identityInitialized) return;
    if (!anonId) return;
    if (!anonLinksLinkedForDevice) return;
    cloudHydrateLastTsRef.current = 0;
    void hydrateCompletionsFromCloud({ force: true });
  }, [authSession?.user?.id, identityInitialized, anonId, anonLinksLinkedForDevice, hydrateCompletionsFromCloud]);

  // If a user solved Daily/Hardcore while signed out, those completions exist only locally.
  // On sign-in, push local history once so it becomes available on other devices.
  // Skip any (mode, daily_number) that already exists in cloud for this account (including linked
  // guest rows) so we never overwrite an existing saved game.
  // If we cannot list existing rows after retries, skip all uploads: an empty key set would risk
  // overwriting real cloud saves on transient errors.
  useEffect(() => {
    if (!authSession?.user?.id) return;
    if (!supabase) return;
    if (!identityInitialized) return;
    if (!anonId) return;

    const userId = authSession.user.id;
    const marker = `${userId}:${anonId}`;
    if (accountBackfillMarkerRef.current === marker) return;
    if (accountBackfillInFlightRef.current) return;
    accountBackfillInFlightRef.current = true;

    const mergeLocalSnapshotsForBackfill = () => {
      const pickBetter = (a, b) => {
        if (!a || typeof a !== 'object') return b;
        if (!b || typeof b !== 'object') return a;
        const ah = Array.isArray(a.guessHistory) ? a.guessHistory.length : 0;
        const bh = Array.isArray(b.guessHistory) ? b.guessHistory.length : 0;
        if (bh !== ah) return bh > ah ? b : a;
        const ag = Number(a.guesses);
        const bg = Number(b.guesses);
        if (Number.isFinite(bg) && Number.isFinite(ag) && bg !== ag) return bg > ag ? b : a;
        const at = String(a.completedAt || '');
        const bt = String(b.completedAt || '');
        if (bt !== at) return bt > at ? b : a;
        return { ...b, ...a };
      };
      const mergeMaps = (stateMap, lsRaw) => {
        let ls = {};
        try {
          const p = JSON.parse(lsRaw || '{}');
          ls = p && typeof p === 'object' ? p : {};
        } catch {
          ls = {};
        }
        const keys = new Set([...Object.keys(stateMap || {}), ...Object.keys(ls)]);
        const out = {};
        for (const k of keys) {
          const sk = stateMap?.[k];
          const lk = ls?.[k];
          if (sk && lk) out[k] = pickBetter(sk, lk);
          else out[k] = sk || lk;
        }
        return out;
      };
      try {
        return {
          dailyLocal: mergeMaps(dailyCompletionsRef.current, localStorage.getItem(DAILY_COMPLETIONS_KEY)),
          hardcoreLocal: mergeMaps(
            ballKnowledgeDailyCompletionsRef.current,
            localStorage.getItem(BALL_KNOWLEDGE_DAILY_KEY)
          ),
        };
      } catch {
        return {
          dailyLocal: { ...(dailyCompletionsRef.current || {}) },
          hardcoreLocal: { ...(ballKnowledgeDailyCompletionsRef.current || {}) },
        };
      }
    };

    const buildExistingKeySet = (rows) => {
      const set = new Set();
      for (const r of rows || []) {
        // Linked guest rows (device anon_id, user_id null) appear in get_my_mantle_runs but do not
        // count on leaderboards until a canonical row exists. Treat only canonical rows as "already
        // uploaded" so we still upsert user:{id} after sign-in.
        if (!isCanonicalMantleUserRow(r)) continue;
        const nm = normalizeMantleRunMode(r?.mode);
        const dn = Number(r?.daily_number);
        if (Number.isFinite(dn) && dn >= 1) set.add(`${nm}:${dn}`);
      }
      return set;
    };

    const loadExistingCloudRunKeysWithRetry = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const { data: rpcRows, error: rpcErr } = await supabase.rpc('get_my_mantle_runs');
          if (!rpcErr && Array.isArray(rpcRows)) {
            return { ok: true, keys: buildExistingKeySet(rpcRows) };
          }
          const { data, error } = await supabase
            .from('mantle_runs')
            .select('mode, daily_number')
            .eq('user_id', userId)
            .limit(5000);
          if (!error) return { ok: true, keys: buildExistingKeySet(data) };
        } catch (e) {
          console.warn('Guest-to-account backfill: read existing runs attempt failed', e?.message || e);
        }
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
      }
      return { ok: false };
    };

    void (async () => {
      try {
        try {
          if (authSession?.access_token && authSession?.refresh_token) {
            await supabase.auth.setSession({
              access_token: authSession.access_token,
              refresh_token: authSession.refresh_token,
            });
          }
        } catch {
          // Best-effort: even if setSession fails, writes may still go through.
        }

        const loaded = await loadExistingCloudRunKeysWithRetry();
        if (!loaded.ok) {
          console.warn(
            'Guest-to-account backfill: could not verify existing cloud saves after retries; skipping upload (avoids overwrite).'
          );
          return;
        }
        const existingKeys = loaded.keys;

        const { dailyLocal, hardcoreLocal } = mergeLocalSnapshotsForBackfill();

        const jobs = [];
        for (const [numStr, entry] of Object.entries(dailyLocal || {})) {
          const n = Number(numStr);
          if (!Number.isFinite(n) || n < 1) continue;
          if (existingKeys.has(`daily:${n}`)) continue;
          jobs.push(
            submitCompletionToCloud({
              mode: 'daily',
              dailyNumber: n,
              date: typeof entry?.date === 'string' ? entry.date : '',
              answer: typeof entry?.answer === 'string' ? entry.answer : '',
              guesses: Number.isFinite(Number(entry?.guesses)) ? Number(entry.guesses) : 0,
              won: entry?.won !== false,
              guessHistory: Array.isArray(entry?.guessHistory) ? entry.guessHistory : [],
              top5: Array.isArray(entry?.top5) ? entry.top5 : [],
            })
          );
        }
        for (const [numStr, entry] of Object.entries(hardcoreLocal || {})) {
          const n = Number(numStr);
          if (!Number.isFinite(n) || n < 1) continue;
          if (existingKeys.has(`hardcore:${n}`)) continue;
          jobs.push(
            submitCompletionToCloud({
              mode: 'hardcore',
              dailyNumber: n,
              date: typeof entry?.date === 'string' ? entry.date : '',
              answer: typeof entry?.answer === 'string' ? entry.answer : '',
              guesses: Number.isFinite(Number(entry?.guesses)) ? Number(entry.guesses) : 0,
              won: entry?.won !== false,
              guessHistory: Array.isArray(entry?.guessHistory) ? entry.guessHistory : [],
              top5: Array.isArray(entry?.top5) ? entry.top5 : [],
            })
          );
        }

        if (jobs.length) await Promise.allSettled(jobs);
        accountBackfillMarkerRef.current = marker;
      } finally {
        accountBackfillInFlightRef.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authSession, identityInitialized, anonId, anonLinksLinkedForDevice]);
  useEffect(() => {
    // On storage version migration, wipe legacy keys then start empty. Otherwise rehydrate from
    // localStorage so OAuth redirects / full reload keep guest progress until cloud merge runs.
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
      // Guest progress is intentionally not restored from disk on load (session-only). Signed-in
      // hydration merges localStorage + cloud; OAuth return is navigate (not reload) so pending
      // guest rows in localStorage are still available for that merge.
      setDailyCompletions({});
      setBallKnowledgeDailyCompletions({});
    }
  }, []);

  // Guests: no persisted completions in the UI. Full refresh clears completion maps so a guest
  // reload starts without past wins — but we never drop IN_PROGRESS_DRAFT_KEY here: OAuth / PKCE
  // return is a full reload and session hydrates after this effect; clearing the draft raced sign-in
  // and dropped mid-game runs (React Strict Mode also consumed the OAuth preserve flag too early).
  useEffect(() => {
    if (!identityInitialized) return;
    if (authLoading) return;
    if (authSession?.user?.id) return;
    if (isPageReload()) {
      try {
        localStorage.removeItem(DAILY_COMPLETIONS_KEY);
        localStorage.removeItem(BALL_KNOWLEDGE_DAILY_KEY);
      } catch {}
    }
    setDailyCompletions({});
    setBallKnowledgeDailyCompletions({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identityInitialized, authLoading, authSession?.user?.id]);

  // Clear OAuth "about to return" marker only after session is present (avoid consuming it before hydrate).
  useEffect(() => {
    if (!authSession?.user?.id) return;
    try {
      sessionStorage.removeItem(OAUTH_RETURN_EXPECTED_KEY);
    } catch {}
  }, [authSession?.user?.id]);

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
    setPostWinGlobalDailyAverage(null);
    setPostWinGlobalDailyAverageLoading(false);
    bestPrevRef.current = null;
    setBestSoFar(null);
    setBestDelta(null);
  };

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
    if (skipNextDailySyncResetRef.current === activeDailyIndex) {
      skipNextDailySyncResetRef.current = null;
      void fetchDailyCeiling();
      return;
    }
    // If localStorage already has an in-progress draft for this exact puzzle, do not wipe React state.
    // Otherwise OAuth/sign-in + re-mount can re-run this effect and clear guesses before the draft restore effect runs.
    try {
      const raw = localStorage.getItem(IN_PROGRESS_DRAFT_KEY);
      const d = parseMantleInProgressDraft(raw);
      if (
        d &&
        d.mode === gameMode &&
        Number(d.dailyNumber) === activeDailyNumber &&
        Array.isArray(d.guessHistory) &&
        d.guessHistory.length > 0
      ) {
        void fetchDailyCeiling();
        return;
      }
    } catch {}
    // Keep daily/hardcore answers server-side (prevents casual console peeking).
    setTargetPlayer('');
    resetPuzzleState();
    fetchDailyCeiling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameMode, activeDailyIndex]);

  // Restore in-progress Daily / Hardcore (partial run) after refresh or sign-in.
  useEffect(() => {
    if (!identityInitialized) return;
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;

    // Live run in memory — never clear draft or reconcile against cloud from this effect.
    if (guessHistory.length > 0 && !gameWon && !showAnswer) return;

    const playedMap = gameMode === 'daily' ? dailyCompletions : ballKnowledgeDailyCompletions;
    let raw = null;
    try {
      raw = localStorage.getItem(IN_PROGRESS_DRAFT_KEY);
    } catch {}
    const d = parseMantleInProgressDraft(raw);
    const draftMidGame =
      d &&
      d.mode === gameMode &&
      Array.isArray(d.guessHistory) &&
      d.guessHistory.length > 0;
    const todayEntry = playedMap?.[String(activeDailyNumber)];
    const todayIsRevealOnly =
      typeof todayEntry === 'object' &&
      todayEntry != null &&
      todayEntry.won === false &&
      !isMantleCompletionInProgress(todayEntry);
    // Hydrate can attach a linked guest *reveal* row for today while this tab is still mid-guess.
    // Treat that as "not played" so we restore the draft instead of wiping it.
    let played =
      (gameMode === 'daily' ? dailyAlreadyPlayed : ballKnowledgeDailyAlreadyPlayed) &&
      !(todayIsRevealOnly && draftMidGame && d?.dailyNumber === activeDailyNumber);
    // Mid-game sign-in: cloud row may be stale (short history, or bogus win) vs this tab's draft.
    if (
      played &&
      draftMidGame &&
      d?.dailyNumber === activeDailyNumber &&
      todayEntry &&
      d.guessHistory.length > guessCountFromMantleCompletionEntry(todayEntry)
    ) {
      played = false;
    }

    if (played) {
      clearInProgressDraftStorage();
      return;
    }

    if (!d || d.mode !== gameMode) return;
    if (playedMap && playedMap[String(d.dailyNumber)] != null) {
      const ent = playedMap[String(d.dailyNumber)];
      const entryIsWin = typeof ent === 'object' && ent != null && ent.won !== false;
      if (entryIsWin) {
        const draftBeatsCloudWin =
          draftMidGame &&
          d &&
          d.dailyNumber === activeDailyNumber &&
          d.guessHistory.length > guessCountFromMantleCompletionEntry(ent);
        if (!draftBeatsCloudWin) {
          clearInProgressDraftStorage();
          return;
        }
      }
      const entryIsRevealOnly =
        typeof ent === 'object' && ent != null && ent.won === false && !isMantleCompletionInProgress(ent);
      const draftAheadOfCloud =
        draftMidGame &&
        d.dailyNumber === activeDailyNumber &&
        d.guessHistory.length > guessCountFromMantleCompletionEntry(ent);
      const keepDraft =
        (entryIsRevealOnly && draftMidGame && d.dailyNumber === activeDailyNumber) || draftAheadOfCloud;
      if (!keepDraft) {
        clearInProgressDraftStorage();
        return;
      }
    }

    if (d.activeDailyIndex !== activeDailyIndex) {
      skipNextDailySyncResetRef.current = d.activeDailyIndex;
      setSelectedDailyIndexOverride(d.activeDailyIndex === todayDailyIndex ? null : d.activeDailyIndex);
      return;
    }

    if (d.dailyNumber !== activeDailyNumber) {
      clearInProgressDraftStorage();
      return;
    }

    if (d.guessHistory.length === 0) return;

    setGuessHistory(d.guessHistory);
    setGuessCount(d.guessCount);
    if (d.targetPlayer) setTargetPlayer(d.targetPlayer);
    else setTargetPlayer('');
    if (typeof d.targetMaxSimilar === 'number') setTargetMaxSimilar(d.targetMaxSimilar);
    else setTargetMaxSimilar(null);
    if (d.prefetchedTargetTop5?.length) setPrefetchedTargetTop5(d.prefetchedTargetTop5);
    else setPrefetchedTargetTop5([]);
    setPrefetchedTargetTop5For(d.prefetchedTargetTop5For || null);

    void fetchDailyCeilingRef.current?.();
  }, [
    identityInitialized,
    gameMode,
    activeDailyNumber,
    activeDailyIndex,
    dailyAlreadyPlayed,
    ballKnowledgeDailyAlreadyPlayed,
    todayDailyIndex,
    authSession?.user?.id,
    dailyCompletions,
    ballKnowledgeDailyCompletions,
    clearInProgressDraftStorage,
    guessHistory.length,
    gameWon,
    showAnswer,
  ]);

  // If the selected daily is already completed, restore its end-state (including Top 5).
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    const completion = getActiveCompletionEntry();
    const cloudSaysWon = completion && completion.won !== false;

    let draftRawForCompletion = null;
    try {
      draftRawForCompletion = localStorage.getItem(IN_PROGRESS_DRAFT_KEY);
    } catch {}
    const draftForCompletion = parseMantleInProgressDraft(draftRawForCompletion);
    const draftMatchesPuzzle =
      draftForCompletion &&
      draftForCompletion.mode === gameMode &&
      draftForCompletion.dailyNumber === activeDailyNumber &&
      Array.isArray(draftForCompletion.guessHistory) &&
      draftForCompletion.guessHistory.length > 0;

    // Mid-game sign-in: hydrate may mark today "played" from a stale/short cloud row — still in-progress
    // if this tab (or draft) has more guesses than that row, or if a local draft exists before restore runs.
    const inProgress =
      !cloudSaysWon &&
      !gameWon &&
      !showAnswer &&
      (guessHistory.length > 0 ||
        (draftMatchesPuzzle &&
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

    // Partial in-progress (won=false, no answer yet): keep playing — do not open reveal UI.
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
  }, [
    gameMode,
    activeDailyNumber,
    dailyAlreadyPlayed,
    ballKnowledgeDailyAlreadyPlayed,
    dailyCompletions,
    ballKnowledgeDailyCompletions,
    authSession?.user?.id,
    cloudHydrateTick,
    guessHistory.length,
    gameWon,
    showAnswer,
  ]);

  // After a win (or when viewing a completed daily), show global average guesses for this daily (if available).
  // Do not gate on targetPlayer — desktop often hydrates completion state before the answer string is restored.
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    if (!gameWon && !showAnswer && !dailyAlreadyPlayed && !ballKnowledgeDailyAlreadyPlayed) return;
    let cancelled = false;
    let intervalId = null;
    const modeKey = gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily';
    const completionNow =
      gameMode === 'daily'
        ? dailyCompletions[String(activeDailyNumber)]
        : ballKnowledgeDailyCompletions[String(activeDailyNumber)];
    const finishedGuesses =
      typeof completionNow?.guesses === 'number'
        ? completionNow.guesses
        : (typeof guessCount === 'number' && guessCount > 0 ? guessCount : null);

    const fetchAndApply = async ({ forceRefresh, withLoading }) => {
      if (cancelled) return;
      // Allow forced refreshes (poll / post-save) to run even if a soft refresh is in flight.
      if (postWinGlobalAvgInFlightRef.current && !forceRefresh) return;

      const reqId = ++postWinGlobalAvgReqIdRef.current;
      postWinGlobalAvgInFlightRef.current = true;
      if (withLoading) setPostWinGlobalDailyAverageLoading(true);

      try {
        const [result, pct] = await Promise.all([
          fetchGlobalDailyAverage({
            mode: modeKey,
            dailyNumber: activeDailyNumber,
            forceRefresh,
          }),
          fetchDailyGuessPercentile({
            mode: modeKey,
            dailyNumber: activeDailyNumber,
            guesses: finishedGuesses,
          }),
        ]);
        if (cancelled) return;
        // Ignore late/stale results when active daily changes.
        if (reqId !== postWinGlobalAvgReqIdRef.current) return;
        setPostWinGlobalDailyAverage(result);
        setPostWinGuessPercentile(pct);
      } catch {
        if (cancelled) return;
        if (reqId !== postWinGlobalAvgReqIdRef.current) return;
        setPostWinGlobalDailyAverage(null);
        setPostWinGuessPercentile(null);
      } finally {
        postWinGlobalAvgInFlightRef.current = false;
        if (!cancelled && withLoading) setPostWinGlobalDailyAverageLoading(false);
      }
    };

    // Apply cached value synchronously so the UI updates immediately.
    const freshCached = readCachedGlobalDailyAverage({ mode: modeKey, dailyNumber: activeDailyNumber, allowStale: false });
    const staleCached = freshCached ?? readCachedGlobalDailyAverage({ mode: modeKey, dailyNumber: activeDailyNumber, allowStale: true });
    if (staleCached != null) {
      setPostWinGlobalDailyAverage(staleCached);
      setPostWinGlobalDailyAverageLoading(false);
      void fetchAndApply({ forceRefresh: false, withLoading: false });
    } else {
      // No cache: fetch now with loading state.
      void fetchAndApply({ forceRefresh: false, withLoading: true });
    }

    // Poll occasionally while the user is on the end screen.
    // Slower polling + single-flight makes it much less likely to feel "messed up".
    intervalId = setInterval(() => {
      void fetchAndApply({ forceRefresh: true, withLoading: false });
    }, 45 * 1000);

    return () => {
      cancelled = true;
      if (intervalId) clearInterval(intervalId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameWon, showAnswer, dailyAlreadyPlayed, ballKnowledgeDailyAlreadyPlayed, gameMode, activeDailyNumber, dailyCompletions, ballKnowledgeDailyCompletions, guessCount]);

  // Prefetch global average for the active daily so end-screen can render instantly.
  useEffect(() => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    const modeKey = gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily';
    void fetchGlobalDailyAverage({ mode: modeKey, dailyNumber: activeDailyNumber, forceRefresh: false });
  }, [gameMode, activeDailyNumber]);

  // After sign-in, warm global-average cache right away for both daily modes.
  useEffect(() => {
    if (!authSession?.user?.id) return;
    void fetchGlobalDailyAverage({ mode: 'daily', dailyNumber: activeDailyNumber, forceRefresh: false });
    void fetchGlobalDailyAverage({ mode: 'hardcore', dailyNumber: activeDailyNumber, forceRefresh: false });
  }, [authSession?.user?.id, activeDailyNumber]);

  useEffect(() => {
    if (!showLeaderboards) return;
    void loadLeaderboards(leaderboardMode, { force: true });
  }, [showLeaderboards, leaderboardMode, loadLeaderboards]);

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
        return isAllStarPlayerName(playerName);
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
    } catch (e) {
      if (reqId !== fetchTargetMaxSimilarity._reqId) return;
      setTargetMaxSimilar(null);
      setPrefetchedTargetTop5([]);
      setPrefetchedTargetTop5For(null);
    } finally {
      if (reqId !== fetchTargetMaxSimilarity._reqId) return;
      setPrefetchedTargetTop5Loading(false);
    }
  };

  const startNewGame = () => {
    let chosenPlayer;
    if (gameMode === 'daily') {
      clearInProgressDraftStorage();
      // Daily answer is server-side.
      setTargetPlayer('');
      setTargetMaxSimilar(null);
      fetchDailyCeiling();
    } else if (gameMode === 'ballKnowledgeDaily') {
      clearInProgressDraftStorage();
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
    if (gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') {
      if (!(newMode === 'daily' || newMode === 'ballKnowledgeDaily') || newMode !== gameMode) {
        clearInProgressDraftStorage();
      }
    }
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
        setBackendWarming(false);
      }

      try {
        // 2) Load player names (fast endpoint) and update UI immediately.
        // Only show warming indicator when we don't already have a warm cache render.
        if (!hasWarmCache) setBackendWarming(true);
        let playerNames = null;
        try {
          playerNames = await fetchJsonWithRetry(`${API_BASE}/players`, {}, { timeoutMs: 9000, retries: 1, retryDelayMs: 700 });
          backendLastWarmTsRef.current = Date.now();
        } catch {
          playerNames = await fetchJsonWithRetry(`${API_BASE}/player_awards`, {}, { timeoutMs: 9000, retries: 1, retryDelayMs: 700 });
        } finally {
          setBackendWarming(false);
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
              `${API_BASE}/players_data?v=2`,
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
        setBackendWarming(false);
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
  }, []);

  useEffect(() => {
    warmBackend({ background: true }).catch(() => {});
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      warmBackend({ force: true, background: true }).catch(() => {});
    }, 1000 * 60 * 4);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
          byNormalized[normalizePlayerName(name)] = entry;
        }
        setPlayerImagesMap(byNormalized);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const getPlayerImage = (name) => {
    if (!name || !playerImagesMap) return null;
    const entry = playerImagesMap[name] ?? playerImagesMap[normalizePlayerName(name)];
    return entry?.imageUrl ?? null;
  };

  const renderPlayerAvatar = (name, { size = 40, radius = 8 } = {}) => {
    const img = getPlayerImage(name);
    if (img) {
      return (
        <img
          src={img}
          alt={`${name} headshot`}
          loading="lazy"
          decoding="async"
          style={{ width: size, height: size, borderRadius: radius, objectFit: 'cover', flexShrink: 0 }}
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

  const triggerInputShake = () => {
    setShakeInput(true);
    setTimeout(() => setShakeInput(false), 440);
  };

  const fetchDailyCeiling = async () => {
    if (gameMode !== 'daily' && gameMode !== 'ballKnowledgeDaily') return;
    // Invalidate any in-flight non-daily ceiling prefetches.
    fetchTargetMaxSimilarity._reqId = (fetchTargetMaxSimilarity._reqId || 0) + 1;
    const modeKey = gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily';
    const ceilingCacheKey = key(`nba-mantle-daily-ceiling-${modeKey}-${activeDailyNumber}`);
    let cachedCeiling = null;
    // Daily answers are deterministic, so cached ceilings are safe to reuse.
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

    // If we already have a deterministic cached ceiling for this day+mode,
    // avoid re-requesting a flaky upstream and keep startup instant.
    if (typeof cachedCeiling === 'number') return;

    try {
      void warmBackend({ background: true });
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
      setTargetMaxSimilar(ceiling);
      try { localStorage.setItem(ceilingCacheKey, JSON.stringify({ ceiling })); } catch {}
    } catch {
      // Keep showing cached value when upstream is flaky.
      if (typeof cachedCeiling === 'number') {
        setTargetMaxSimilar(cachedCeiling);
      } else {
        setTargetMaxSimilar(null);
      }
    }
  };

  fetchDailyCeilingRef.current = fetchDailyCeiling;

  const makeGuess = async () => {
    if (!guess.trim()) return;
    setShowSuggestions(false);
    setSuggestions([]);
    setSelectedSuggestionIndex(-1);
    setLoading(true);
    setError('');

    try {
      const isDailyLike = gameMode === 'daily' || gameMode === 'ballKnowledgeDaily';
      void warmBackend({ background: true });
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
                clearInProgressDraftStorage();
                submitCompletionToCloud(
                  { mode: 'daily', dailyNumber: activeDailyNumber, date: dateStr, answer: answerToStore, guesses: newCount, won: true, guessHistory: fullHistory, top5: top5ToStore },
                  { uiNotify: true }
                );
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
                clearInProgressDraftStorage();
                submitCompletionToCloud(
                  { mode: 'hardcore', dailyNumber: activeDailyNumber, date: dateStr, answer: answerToStore, guesses: newCount, won: true, guessHistory: fullHistory, top5: top5ToStore },
                  { uiNotify: true }
                );
              }
            }
          }
        } else {
          setError('You have already guessed this player!');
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
      setError(backendWarming ? 'Waking up the server… try again in a moment.' : 'Connection error. Please check your internet connection and try again.');
      console.error('API Error:', err);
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
      void warmBackend({ background: true });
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
        if (revealedAnswer) setTargetPlayer(revealedAnswer);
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

    if (isDailyLike && !revealedAnswer) {
      revealedAnswer = getResolvedAnswerForModeIndex(gameMode, activeDailyIndex);
      if (revealedAnswer) setTargetPlayer(revealedAnswer);
    }
    setTop5Players(top5Now);
    
    setShowAnswer(true);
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
        clearInProgressDraftStorage();
        submitCompletionToCloud(
          { mode: 'daily', dailyNumber: activeDailyNumber, date: dateStr, answer: answerToStore, guesses: guessCount, won: false, guessHistory: history, top5: top5Now || [] },
          { uiNotify: true }
        );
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
        clearInProgressDraftStorage();
        submitCompletionToCloud(
          { mode: 'hardcore', dailyNumber: activeDailyNumber, date: dateStr, answer: answerToStore, guesses: guessCount, won: false, guessHistory: history, top5: top5Now || [] },
          { uiNotify: true }
        );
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
      setShowCopyToast(true);
      setTimeout(() => setShowCopyToast(false), 2500);
    } else {
      setError('Could not share/copy. Please copy manually.');
    }
  };

  const createShareCardBlob = async (override) => {
    const mode = override?.mode ?? gameMode;
    const dailyNumber = override?.dailyNumber ?? activeDailyNumber;
    const guesses = override?.guesses ?? guessCount;
    const answer = override?.answer ?? targetPlayer;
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
      setShowCopyToast(true);
      setTimeout(() => setShowCopyToast(false), 2500);
    } catch (e) {
      setError(e?.message || 'Could not export share card image.');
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
      {/* Copy-to-clipboard toast */}
      {showCopyToast && (
        <div
          style={{
            position: 'fixed',
            bottom: accountActivityToast ? '76px' : '20px',
            left: '50%',
            transform: 'translateX(-50%)',
            backgroundColor: '#16a34a',
            color: 'white',
            padding: '10px 18px',
            borderRadius: '999px',
            boxShadow: '0 10px 25px rgba(0,0,0,0.4)',
            fontSize: '0.9rem',
            fontWeight: 'bold',
            zIndex: 60,
            maxWidth: 'min(420px, calc(100vw - 32px))',
            textAlign: 'center',
          }}
        >
          ✅ Share message copied to clipboard
        </div>
      )}

      {accountActivityToast ? (
        <div
          role="status"
          style={{
            position: 'fixed',
            bottom: '20px',
            left: '50%',
            transform: 'translateX(-50%)',
            backgroundColor: accountActivityToast.variant === 'success' ? '#15803d' : '#b91c1c',
            color: 'white',
            padding: '12px 20px',
            borderRadius: '14px',
            boxShadow: '0 12px 28px rgba(0,0,0,0.45)',
            fontSize: '0.92rem',
            fontWeight: 700,
            zIndex: 61,
            maxWidth: 'min(420px, calc(100vw - 32px))',
            textAlign: 'center',
            lineHeight: 1.35,
          }}
        >
          {accountActivityToast.variant === 'success' ? '✓ ' : '⚠ '}
          {accountActivityToast.message}
        </div>
      ) : null}

      {confettiBurstId && <ConfettiBurst key={confettiBurstId} burstId={confettiBurstId} />}

      {confirmAction && (
        <div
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
              Data through the <strong>2024-2025</strong> NBA season (no current season info yet).
            </div>
          </div>

          <div className="header-buttons" style={{ marginTop: '2px', marginBottom: '2px' }}>
            <div className="header-buttons__account-wrap">
            <button
              type="button"
              className={`nm-header-account-btn${authSession?.user ? ' nm-header-account-btn--signed-in' : ''}`}
              onClick={() => setShowAccountModal(true)}
              title={authSession?.user ? 'Account & sign out' : 'Sign in (optional) — saves progress across devices'}
            >
              <span className="nm-header-account-btn__icon">{authSession?.user ? '✓' : '🔐'}</span>
              <span className="nm-header-account-btn__label">{authSession?.user ? 'Account' : 'Sign in'}</span>
            </button>
            </div>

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
                title="Toggle history panels"
              >
                <span>🧾</span>
                <span>{showSecondaryPanel ? 'Hide history panels' : 'Show history panels'}</span>
              </button>
            )}
            {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') && (
              <button
                onClick={() => {
                  setLeaderboardMode(gameMode === 'ballKnowledgeDaily' ? 'hardcore' : 'daily');
                  setShowLeaderboards(true);
                }}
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
                <span>🏆</span>
                <span>Leaderboards</span>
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
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' }}>
                {[
                  {
                    id: 'daily',
                    icon: '📅',
                    label: `Daily #${activeDailyNumber}`,
                    isActive: gameMode === 'daily',
                    onClick: () => handleModeChange('daily'),
                  },
                  {
                    id: 'hardcore',
                    icon: '🧠',
                    label: `Hardcore #${activeDailyNumber}`,
                    isActive: gameMode === 'ballKnowledgeDaily',
                    onClick: () => handleModeChange('ballKnowledgeDaily'),
                  },
                  {
                    id: 'freeplay',
                    icon: '🎮',
                    label: 'Free Play',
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
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px', marginTop: '6px' }}>
                  {[
                    { id: 'easy', icon: '😊', label: 'All Stars', active: gameMode === 'easy' },
                    { id: 'classic', icon: '🏆', label: 'Classic', active: gameMode === 'classic' },
                    { id: 'all', icon: '🌟', label: 'All Players', active: gameMode === 'all' },
                  ].map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      className={`nm-pill nm-pill--sub${mode.active ? ' nm-pill--active' : ''}`}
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
                <span style={{ color: '#10b981', fontWeight: 800 }}>Answer: {targetPlayer}</span>
              )}
            </div>

            {showPastDailyPicker && typeof document !== 'undefined' && createPortal((
              <div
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
                            const dailyEntry = dailyCompletions[String(num)];
                            const hardcoreEntry = ballKnowledgeDailyCompletions[String(num)];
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
                    // Display in saved order only (chronological—never sort)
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
                                  <span style={{ fontWeight: '600', color: '#f1f5f9' }}>{idx + 1}. {item.name}</span>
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
                                    <span style={{ fontWeight: 600, color: '#f1f5f9' }}>{idx + 1}. {name || 'Unknown'}</span>
                                    <span style={{ color: getScoreColor(score), fontWeight: 'bold', fontSize: '14px' }}>
                                      {Number.isFinite(Number(score)) ? `${Number(score)}/100` : '—'}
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
                                  <span style={{ fontWeight: '600', color: '#f1f5f9' }}>{idx + 1}. {item.name}</span>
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
                                    <span style={{ fontWeight: 600, color: '#f1f5f9' }}>{idx + 1}. {name || 'Unknown'}</span>
                                    <span style={{ color: getScoreColor(score), fontWeight: 'bold', fontSize: '14px' }}>
                                      {Number.isFinite(Number(score)) ? `${Number(score)}/100` : '—'}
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
            className="nm-howto-overlay"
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
              className="nm-howto-modal"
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
                        Use the <strong>breakdown</strong> to see what made them similar.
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
                    Exact scoring is intentionally a bit hidden—think of it as <strong>clues</strong>, not a formula.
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
                  <div style={{ color: '#e5e7eb', fontWeight: 700, fontSize: '0.95rem', marginBottom: '8px' }}>☁️ Cloud, streaks, leaderboards</div>
                  <div style={{ display: 'grid', gap: '6px', color: '#cbd5e1', fontSize: '0.9rem', lineHeight: 1.45 }}>
                    <div>Sign in to save Daily + Hardcore progress to the cloud (works across devices).</div>
                    <div>Live streaks only count if you solve on that puzzle&apos;s scheduled ET day.</div>
                    <div>Use <strong>Stats</strong> for your personal numbers and <strong>Leaderboards</strong> for global rankings.</div>
                  </div>
                  <div style={{ marginTop: '6px', color: '#94a3b8', fontSize: '0.82rem' }}>
                    Gmail note: if your account was made with Google OAuth, use <strong>Continue with Google</strong> (not email/password).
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
                    <div><strong>Post-game insights:</strong> quick summary of trend, best jump, and performance vs daily average.</div>
                    <div><strong>Share cards:</strong> use Share or Export Card to post your result with puzzle # and progress chart.</div>
                    <div><strong>Friend codes:</strong> add codes in Leaderboards to track a private friends ranking.</div>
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
                          title={`Daily #${r?.num ?? '—'}`}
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
                          #{r?.num ?? '—'}: {r?.guesses == null ? '—' : r.guesses}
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

        {/* Leaderboards Modal */}
        {showLeaderboards && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Leaderboards"
            className="nm-lb-overlay"
            onPointerDown={(e) => {
              leaderboardBackdropPointerDownRef.current = e.target === e.currentTarget;
            }}
            onClick={(e) => {
              if (e.target !== e.currentTarget || !leaderboardBackdropPointerDownRef.current) {
                leaderboardBackdropPointerDownRef.current = false;
                return;
              }
              leaderboardBackdropPointerDownRef.current = false;
              setShowLeaderboards(false);
            }}
          >
            <div className="nm-lb-modal" onClick={(e) => e.stopPropagation()}>
              <div className="nm-lb-modal__header">
                <h2 className="nm-lb-modal__title">Leaderboards</h2>
                <button
                  type="button"
                  className="nm-lb-modal__close"
                  onClick={() => setShowLeaderboards(false)}
                  aria-label="Close leaderboards"
                >
                  ×
                </button>
              </div>

              <div className="nm-lb-toolbar">
                {[
                  { id: 'daily', label: 'Daily' },
                  { id: 'hardcore', label: 'Hardcore' },
                ].map((opt) => {
                  const active = leaderboardMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`nm-lb-toolbar__tab${active ? ' nm-lb-toolbar__tab--active' : ''}`}
                      onClick={() => setLeaderboardMode(opt.id)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="nm-lb-toolbar__refresh"
                  onClick={() => void loadLeaderboards(leaderboardMode, { force: true })}
                >
                  Refresh
                </button>
              </div>

              <div style={{ marginBottom: '10px', padding: '10px', borderRadius: '10px', border: '1px solid rgba(100,116,139,0.45)', background: 'rgba(15,23,42,0.45)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px' }}>
                  <div style={{ color: '#e2e8f0', fontWeight: 800, fontSize: '0.9rem' }}>Friends mini-leaderboard</div>
                  <div style={{ color: '#93c5fd', fontSize: '0.8rem', fontWeight: 700 }}>
                    Your code: {toFriendCode(authSession?.user?.id || anonId) || 'Sign in to get a stable code'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <input
                    type="text"
                    value={friendCodeInput}
                    onChange={(e) => setFriendCodeInput(String(e.target.value || '').toUpperCase())}
                    placeholder="Add friend code (NBM-XXXX)"
                    style={{
                      flex: '1 1 220px',
                      minWidth: '200px',
                      background: '#0b1220',
                      border: '1px solid #334155',
                      borderRadius: '8px',
                      color: '#e2e8f0',
                      padding: '8px 10px',
                      fontSize: '0.85rem',
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const next = String(friendCodeInput || '').trim().toUpperCase();
                      if (!/^NBM-[A-Z0-9]{4,10}$/.test(next)) return;
                      persistFriendCodes([...(friendCodes || []), next]);
                      setFriendCodeInput('');
                    }}
                    style={{
                      padding: '8px 12px',
                      borderRadius: '8px',
                      border: '1px solid rgba(59,130,246,0.45)',
                      background: 'rgba(30,64,175,0.35)',
                      color: '#dbeafe',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    Add
                  </button>
                </div>
                {friendCodes.length > 0 ? (
                  <div style={{ marginTop: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {friendCodes.map((code) => (
                      <button
                        key={code}
                        type="button"
                        onClick={() => persistFriendCodes(friendCodes.filter((c) => c !== code))}
                        title="Remove friend code"
                        style={{
                          borderRadius: '999px',
                          border: '1px solid rgba(148,163,184,0.4)',
                          background: 'rgba(30,41,59,0.7)',
                          color: '#cbd5e1',
                          padding: '4px 10px',
                          fontSize: '0.75rem',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        {code} ×
                      </button>
                    ))}
                  </div>
                ) : null}
                {friendCodes.length === 0 ? (
                  <div style={{ marginTop: '8px', color: '#94a3b8', fontSize: '0.78rem' }}>
                    Add at least one friend code to unlock your private friends ranking.
                  </div>
                ) : null}
              </div>

              {leaderboardLoading && !leaderboardData ? (
                <div className="nm-lb-loading">Loading leaderboards…</div>
              ) : leaderboardError ? (
                <div className="nm-lb-error">{leaderboardError}</div>
              ) : (
                <div className="nm-lb-sections">
                  {(() => {
                    const rows = Array.isArray(leaderboardData?.entries) ? leaderboardData.entries : [];
                    const codeSet = new Set(friendCodes);
                    const myCode = toFriendCode(authSession?.user?.id || anonId);
                    const friends = rows
                      .filter((r) => codeSet.has(toFriendCode(r?.userId)))
                      .sort((a, b) => {
                        if ((b?.wins ?? 0) !== (a?.wins ?? 0)) return (b?.wins ?? 0) - (a?.wins ?? 0);
                        const aa = Number.isFinite(Number(a?.avgGuesses)) ? Number(a.avgGuesses) : Infinity;
                        const bb = Number.isFinite(Number(b?.avgGuesses)) ? Number(b.avgGuesses) : Infinity;
                        return aa - bb;
                      })
                      .slice(0, 10);
                    const myFriendRank =
                      myCode && friends.length > 0
                        ? friends.findIndex((r) => toFriendCode(r?.userId) === myCode) + 1
                        : 0;
                    if (friends.length === 0) {
                      return (
                        <section className="nm-lb-section">
                          <div className="nm-lb-section__header">
                            <h3 className="nm-lb-section__title">Friends</h3>
                            <p className="nm-lb-section__subtitle">No friend matches yet. Ask friends for their code, then add it above.</p>
                          </div>
                        </section>
                      );
                    }
                    return (
                      <section className="nm-lb-section">
                        <div className="nm-lb-section__header">
                          <h3 className="nm-lb-section__title">Friends</h3>
                          <p className="nm-lb-section__subtitle">
                            Private ranking from your saved friend codes.
                            {myFriendRank > 0 ? ` Your rank: #${myFriendRank}.` : ''}
                          </p>
                        </div>
                        <ol className="nm-lb-list">
                          {friends.map((entry, idx) => (
                            <li key={`friend-${entry?.userId || idx}`} className="nm-lb-item">
                              <span className="nm-lb-item__rank">#{idx + 1}</span>
                              <div className="nm-lb-item__main">
                                <div className="nm-lb-item__name">{entry?.user || 'Player'}</div>
                                <div className="nm-lb-item__meta">{entry?.wins ?? 0} wins · {entry?.avgGuesses ?? '—'} avg</div>
                              </div>
                            </li>
                          ))}
                        </ol>
                      </section>
                    );
                  })()}
                  {[
                    {
                      id: 'wins',
                      title: 'Most wins',
                      subtitle: 'Ranked by total wins, then lower avg guesses, then best streak.',
                      rows: Array.isArray(leaderboardData?.wins) ? leaderboardData.wins : [],
                      metric: (e) => `${e?.wins ?? 0} wins`,
                      extra: (e) => (Number.isFinite(Number(e?.avgGuesses)) ? `${Number(e.avgGuesses).toFixed(2)} avg guesses` : '—'),
                    },
                    {
                      id: 'streaks',
                      title: 'Streaks',
                      subtitle:
                        "Wins only (reveals don't count). Best = longest run of consecutive winning puzzle numbers. Active = your current winning run through the latest daily you actually won.",
                      rows: Array.isArray(leaderboardData?.streaks) ? leaderboardData.streaks : [],
                      metric: (e) => `Best ${e?.maxStreak ?? 0}`,
                      extra: (e) => `Active ${e?.currentStreak ?? 0}`,
                    },
                    {
                      id: 'completed',
                      title: 'Most days played',
                      subtitle: 'Any finish (win or reveal) counts as a completed day.',
                      rows: Array.isArray(leaderboardData?.completed) ? leaderboardData.completed : [],
                      metric: (e) => `${e?.completions ?? 0} days`,
                      extra: (e) => `${e?.wins ?? 0} wins`,
                    },
                    {
                      id: 'guesses',
                      title: 'Most guesses',
                      subtitle: 'Total guesses across all your daily attempts in this window.',
                      rows: Array.isArray(leaderboardData?.guesses) ? leaderboardData.guesses : [],
                      metric: (e) => `${e?.totalGuessesAll ?? 0} guesses`,
                      extra: (e) => `${e?.wins ?? 0} wins`,
                    },
                  ].map((section) => {
                    const lbSessionUid = authSession?.user?.id
                      ? String(authSession.user.id).trim().toLowerCase()
                      : '';
                    return (
                    <div key={section.id} className="nm-lb-card">
                      <div className="nm-lb-card__head">
                        <div className="nm-lb-card__title">{section.title}</div>
                        <div className="nm-lb-card__sub">{section.subtitle}</div>
                      </div>
                      {section.rows.length ? (
                        <div className="nm-lb-rows">
                          {section.rows.map((entry, idx) => {
                            const medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : null;
                            const rankLabel = medal || `#${idx + 1}`;
                            const rowUid = String(entry?.userId || '').trim().toLowerCase();
                            const isYou = !!lbSessionUid && !!rowUid && rowUid === lbSessionUid;
                            return (
                              <div
                                key={`${section.id}-${entry?.userId || entry?.user || idx}`}
                                className={`nm-lb-row${idx < 3 ? ` nm-lb-row--podium nm-lb-row--podium-${idx + 1}` : ''}${
                                  isYou ? ' nm-lb-row--you' : ''
                                }`}
                              >
                                <div
                                  className="nm-lb-row__rank"
                                  aria-label={medal ? `Rank ${idx + 1}` : `Rank ${idx + 1}`}
                                >
                                  {rankLabel}
                                </div>
                                <div className="nm-lb-row__main">
                                  <div className="nm-lb-row__name">
                                    {entry?.verified ? '✓ ' : ''}
                                    {entry?.user || 'Player'}
                                    {isYou ? (
                                      <span className="nm-lb-row__you-badge" aria-label="Your account">
                                        You
                                      </span>
                                    ) : null}
                                  </div>
                                  <div className="nm-lb-row__meta">{section.extra(entry)}</div>
                                </div>
                                <div className="nm-lb-row__stat">{section.metric(entry)}</div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="nm-lb-empty">No entries yet.</div>
                      )}
                    </div>
                    );
                  })}
                </div>
              )}
              <p className="nm-lb-foot">
                Puzzle days 1–{leaderboardData?.todayDailyNumber ?? '—'} · &quot;Days played&quot; counts a win or a
                reveal; streaks count wins only (consecutive puzzle numbers, not calendar dates).
              </p>
            </div>
          </div>
        )}

        {/* More games / About modal */}
        {showMoreGames && (
          <div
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
                  Hey, I&apos;m <strong>Josh</strong> — an undergrad at Northeastern studying <strong>Data Science</strong>. I built NBA Mantle because I love the NBA and stats.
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
                    Questions or bugs? DM me or email jmoy2077@gmail.com. Also—share it with friends.
                  </div>
                </div>
              </div>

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
                  href="https://nba-budget-ball.vercel.app/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="nm-more-games__title">NBA Budget Ball</span>
                  <span className="nm-more-games__desc">Build a champion on a budget: salary cap roster builder and season sim.</span>
                  <span className="nm-more-games__cta">Play →</span>
                </a>
              </div>
            </div>
          </div>
        )}

        {showAccountModal && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Account"
            onPointerDown={(e) => {
              accountModalBackdropPointerDownRef.current = e.target === e.currentTarget;
            }}
            onClick={(e) => {
              if (e.target !== e.currentTarget || !accountModalBackdropPointerDownRef.current) {
                accountModalBackdropPointerDownRef.current = false;
                return;
              }
              accountModalBackdropPointerDownRef.current = false;
              setShowForgotPassword(false);
              setShowAccountModal(false);
            }}
            style={{
              position: 'fixed',
              inset: 0,
              backgroundColor: 'rgba(15,23,42,0.88)',
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'center',
              zIndex: 55,
              padding: 'max(10px, env(safe-area-inset-top)) 16px max(14px, env(safe-area-inset-bottom))',
              overflowY: 'auto',
            }}
          >
            <div
              className="nm-account-modal"
              onClick={(e) => e.stopPropagation()}
              style={{
                width: '100%',
                maxWidth: '420px',
                maxHeight: 'calc(100dvh - max(10px, env(safe-area-inset-top)) - max(14px, env(safe-area-inset-bottom)))',
                overflowY: 'auto',
                background: 'linear-gradient(135deg, #0f172a, #1e293b)',
                borderRadius: '16px',
                padding: '22px',
                // Give extra room for the soft keyboard / safe-area inset.
                paddingBottom: 'max(22px, env(safe-area-inset-bottom))',
                border: '1px solid #334155',
                boxShadow: '0 25px 50px -12px rgba(0,0,0,0.75)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: '12px',
                  marginBottom: '18px',
                }}
              >
                <div>
                  <h2 className="nm-account-modal__title">
                    {passwordRecoveryMode && authSession?.user
                      ? 'Set a new password'
                      : authSession?.user
                        ? 'Your account'
                        : 'Sign in'}
                  </h2>
                  <div style={{ color: '#94a3b8', fontWeight: 700, fontSize: '0.8rem', marginTop: '4px' }}>
                    {passwordRecoveryMode && authSession?.user
                      ? 'Reset link'
                      : authSession?.user
                        ? 'Signed in'
                        : 'Optional — play as guest anytime'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowForgotPassword(false);
                    setShowAccountModal(false);
                  }}
                  style={{
                    border: 'none',
                    background: 'rgba(15,23,42,0.65)',
                    color: '#9ca3af',
                    cursor: 'pointer',
                    fontSize: '22px',
                    lineHeight: 1,
                    padding: '2px 10px',
                    borderRadius: '999px',
                  }}
                  aria-label="Close account dialog"
                >
                  ×
                </button>
              </div>

              {passwordRecoveryMode && authSession?.user ? (
                <div style={{ display: 'grid', gap: '14px' }}>
                  <p className="nm-account-modal__lede" style={{ marginBottom: 0 }}>
                    Pick a new password for <strong style={{ color: '#e2e8f0' }}>{authSession.user.email}</strong>.
                  </p>
                  <div className="nm-account-modal__field">
                    <label className="nm-account-modal__label" htmlFor="nm-recovery-pw1">
                      New password
                    </label>
                    <input
                      id="nm-recovery-pw1"
                      className="nm-account-modal__input"
                      value={newRecoveryPassword}
                      onChange={(e) => setNewRecoveryPassword(e.target.value)}
                      type="password"
                      autoComplete="new-password"
                      placeholder="At least 6 characters"
                    />
                  </div>
                  <div className="nm-account-modal__field">
                    <label className="nm-account-modal__label" htmlFor="nm-recovery-pw2">
                      Confirm password
                    </label>
                    <input
                      id="nm-recovery-pw2"
                      className="nm-account-modal__input"
                      value={newRecoveryPassword2}
                      onChange={(e) => setNewRecoveryPassword2(e.target.value)}
                      type="password"
                      autoComplete="new-password"
                      placeholder="Repeat password"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleRecoverySetPassword}
                    disabled={recoveryBusy}
                    style={{
                      padding: '12px 16px',
                      borderRadius: '12px',
                      border: 'none',
                      backgroundColor: '#22c55e',
                      color: 'white',
                      fontWeight: 900,
                      cursor: recoveryBusy ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {recoveryBusy ? 'Saving…' : 'Save new password'}
                  </button>
                  <button type="button" className="nm-account-modal__link-btn" onClick={handleSignOut}>
                    Cancel and sign out
                  </button>
                  {authError ? <div style={{ color: '#fecaca', fontSize: '0.9rem' }}>{authError}</div> : null}
                  {authNotice && !authError ? (
                    <div style={{ color: '#bbf7d0', fontSize: '0.9rem' }}>{authNotice}</div>
                  ) : null}
                </div>
              ) : authLoading ? (
                <div style={{ color: '#94a3b8', fontSize: '0.95rem' }}>One moment…</div>
              ) : authSession?.user ? (
                <div style={{ display: 'grid', gap: '14px' }}>
                  <p className="nm-account-modal__lede" style={{ marginBottom: 0 }}>
                    <strong style={{ color: '#bbf7d0' }}>{safeAccountDisplayName || authSession.user.email}</strong>
                    <span style={{ color: '#64748b' }}> · </span>
                    <span style={{ color: '#94a3b8' }}>{authSession.user.email}</span>
                  </p>

                  <div className="nm-account-modal__field">
                    <div className="nm-account-modal__section-title">Display name</div>
                    <input
                      className="nm-account-modal__input"
                      value={safeAccountDisplayName}
                      onChange={(e) => {
                        setProfileSaveUi((u) => (u === 'saved' ? 'idle' : u));
                        setAccountDisplayName(e.target.value);
                      }}
                      placeholder="How you appear on leaderboards"
                    />
                    <p className="nm-account-modal__muted" style={{ marginTop: '6px' }}>
                      Saved to your account in the cloud. Use a name you are okay showing on public leaderboards.
                    </p>
                  </div>

                  {accountSaving ? (
                    <p className="nm-account-modal__muted" style={{ marginTop: '-6px' }}>
                      Syncing account details...
                    </p>
                  ) : null}

                  <p className="nm-account-modal__muted" style={{ marginTop: accountSaving ? 0 : '-6px' }}>
                    Cloud saves happen when you finish a <strong>Daily</strong> or <strong>Hardcore Daily</strong> (win or reveal).
                    Other modes are local-only.
                  </p>

                  {supabaseDebug?.lastSubmitOk === false ? (
                    <div className="nm-account-modal__notice nm-account-modal__notice--error">
                      Cloud save failed: {supabaseDebug?.lastError || 'Unknown error'}
                    </div>
                  ) : null}

                  <div className="nm-account-modal__row">
                    <button
                      type="button"
                      onClick={handleForceRefreshCloud}
                      disabled={accountSaving}
                      style={{
                        padding: '12px 16px',
                        borderRadius: '12px',
                        border: '1px solid rgba(148, 163, 184, 0.55)',
                        backgroundColor: 'rgba(148, 163, 184, 0.10)',
                        color: '#e2e8f0',
                        fontWeight: 900,
                        cursor: accountSaving ? 'not-allowed' : 'pointer',
                      }}
                      title="Force refresh cloud stats (mantle_runs)"
                    >
                      Refresh cloud stats
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveDisplayName}
                      disabled={accountSaving || profileSaveUi === 'saving'}
                      style={{
                        padding: '12px 16px',
                        borderRadius: '12px',
                        border: 'none',
                        backgroundColor: profileSaveUi === 'saved' ? '#15803d' : '#3b82f6',
                        color: 'white',
                        fontWeight: 900,
                        cursor: accountSaving || profileSaveUi === 'saving' ? 'not-allowed' : 'pointer',
                      }}
                      title="Save your display name to the server"
                    >
                      {profileSaveUi === 'saving'
                        ? 'Saving…'
                        : profileSaveUi === 'saved'
                          ? 'Saved ✓'
                          : 'Save name'}
                    </button>

                    <button
                      type="button"
                      onClick={handleSignOut}
                      style={{
                        padding: '12px 16px',
                        borderRadius: '12px',
                        border: '1px solid rgba(248, 113, 113, 0.55)',
                        backgroundColor: 'rgba(127, 29, 29, 0.22)',
                        color: '#fecaca',
                        fontWeight: 900,
                        cursor: 'pointer',
                      }}
                      title="Sign out and use guest mode on this device"
                    >
                      Sign out
                    </button>
                  </div>

                  {profileSaveUi === 'saved' ? (
                    <p style={{ color: '#86efac', fontSize: '0.9rem', fontWeight: 700, margin: 0 }}>
                      Saved — leaderboards will show this name.
                    </p>
                  ) : null}
                  {authError ? <div className="nm-account-modal__notice nm-account-modal__notice--error">{authError}</div> : null}
                </div>
              ) : (
                <div style={{ display: 'grid', gap: '4px' }}>
                  <p className="nm-account-modal__lede">
                    Save your daily progress in the cloud so you can pick up on another browser or device.
                  </p>

                  {isLikelyGmailAddress(authEmail) ? (
                    <div
                      className="nm-account-modal__gmail-block-overlay"
                      role="alert"
                      aria-live="assertive"
                    >
                      <strong>Gmail — use Google sign-in</strong>
                      <span>{GMAIL_USE_GOOGLE_ONLY_MSG}</span>
                    </div>
                  ) : null}

                  <div className="nm-account-modal__field">
                    <label className="nm-account-modal__label" htmlFor="nm-auth-email">
                      Email
                    </label>
                    <input
                      id="nm-auth-email"
                      className="nm-account-modal__input"
                      value={authEmail}
                      onChange={(e) => {
                        setAuthEmail(e.target.value);
                        setAuthError('');
                        setAuthNotice('');
                      }}
                      onKeyDown={handleAuthFieldKeyDown}
                      placeholder="you@example.com"
                      type="email"
                      autoComplete="email"
                    />
                  </div>

                  <div className="nm-account-modal__field">
                    <label className="nm-account-modal__label" htmlFor="nm-auth-password">
                      Password
                    </label>
                    <input
                      id="nm-auth-password"
                      className="nm-account-modal__input"
                      value={authPassword}
                      onChange={(e) => setAuthPassword(e.target.value)}
                      onKeyDown={handleAuthFieldKeyDown}
                      placeholder="Your password"
                      type="password"
                      autoComplete="current-password"
                    />
                  </div>

                  <div className="nm-account-modal__row" style={{ marginTop: '6px' }}>
                    <button
                      type="button"
                      onClick={handleSignInWithEmail}
                      disabled={emailAuthAction !== null || isLikelyGmailAddress(authEmail)}
                      style={{
                        padding: '12px 18px',
                        borderRadius: '12px',
                        border: 'none',
                        backgroundColor: '#22c55e',
                        color: 'white',
                        fontWeight: 900,
                        cursor: emailAuthAction !== null ? 'not-allowed' : 'pointer',
                      }}
                    >
                      {emailAuthAction === 'signin' ? 'Signing in…' : 'Sign in'}
                    </button>
                    <button
                      type="button"
                      onClick={handleSignUpWithEmail}
                      disabled={emailAuthAction !== null || isLikelyGmailAddress(authEmail)}
                      style={{
                        padding: '12px 18px',
                        borderRadius: '12px',
                        border: '1px solid rgba(167, 139, 250, 0.55)',
                        backgroundColor: 'rgba(167, 139, 250, 0.12)',
                        color: '#ddd6fe',
                        fontWeight: 900,
                        cursor: emailAuthAction !== null ? 'not-allowed' : 'pointer',
                      }}
                      title="Create an account using email + password"
                    >
                      {emailAuthAction === 'signup' ? 'Creating account…' : 'Create account'}
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleSignInWithGoogle}
                    disabled={emailAuthAction !== null}
                    style={{
                      width: '100%',
                      marginTop: '6px',
                      padding: '12px 16px',
                      borderRadius: '12px',
                      border: '1px solid rgba(148, 163, 184, 0.55)',
                      backgroundColor: 'rgba(148, 163, 184, 0.10)',
                      color: '#e2e8f0',
                      fontWeight: 900,
                      cursor: emailAuthAction !== null ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {emailAuthAction === 'google' ? 'Opening Google…' : 'Continue with Google'}
                  </button>

                  <div className="nm-account-modal__divider" />

                  <button
                    type="button"
                    className="nm-account-modal__link-btn"
                    style={{ justifySelf: 'start', marginBottom: showForgotPassword ? 8 : 0 }}
                    onClick={() => setShowForgotPassword((v) => !v)}
                  >
                    {showForgotPassword ? 'Hide' : 'Forgot password?'}
                  </button>
                  {showForgotPassword ? (
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: '12px',
                        background: 'rgba(15, 23, 42, 0.6)',
                        border: '1px solid rgba(51, 65, 85, 0.75)',
                      }}
                    >
                      <p className="nm-account-modal__muted" style={{ marginTop: 0 }}>
                        We will email a link to the address above. Open it on this site to choose a new password. Add this URL in
                        Supabase → Authentication → URL configuration → Redirect URLs if the email link fails.
                      </p>
                      <button
                        type="button"
                        onClick={handleResetPassword}
                        disabled={emailAuthAction !== null || !authEmail.trim() || isLikelyGmailAddress(authEmail)}
                        style={{
                          marginTop: '10px',
                          padding: '10px 16px',
                          borderRadius: '12px',
                          border: '1px solid rgba(59, 130, 246, 0.55)',
                          backgroundColor: 'rgba(59, 130, 246, 0.2)',
                          color: '#dbeafe',
                          fontWeight: 900,
                          cursor: emailAuthAction !== null || !authEmail.trim() ? 'not-allowed' : 'pointer',
                        }}
                      >
                        {emailAuthAction === 'reset' ? 'Sending…' : 'Email me a reset link'}
                      </button>
                    </div>
                  ) : null}

                  <p className="nm-account-modal__muted">
                    <button
                      type="button"
                      className="nm-account-modal__link-btn"
                      onClick={handleResendSignupConfirmation}
                      disabled={emailAuthAction !== null || !authEmail.trim() || isLikelyGmailAddress(authEmail)}
                    >
                      {emailAuthAction === 'resend' ? 'Sending…' : 'Resend signup confirmation'}
                    </button>
                    <span style={{ color: '#475569' }}> · </span>
                    <span>if you did not get the first email.</span>
                  </p>

                  {authError && !isLikelyGmailAddress(authEmail) ? (
                    <div className="nm-account-modal__notice nm-account-modal__notice--error">{authError}</div>
                  ) : authNotice ? (
                    <div className="nm-account-modal__notice nm-account-modal__notice--success">{authNotice}</div>
                  ) : null}
                </div>
              )}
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
                  guesses: end.guesses ?? guessCount,
                  globalAverage: postWinGlobalDailyAverage?.avg,
                  percentileVsAverage: postWinGuessPercentile,
                });
                const difficultyBadge = (() => {
                  const avg = Number(postWinGlobalDailyAverage?.avg);
                  if (!Number.isFinite(avg)) return null;
                  if (avg <= 5) return 'Easy';
                  if (avg <= 8) return 'Medium';
                  return 'Hard';
                })();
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
                          {gameMode === 'daily' ? 'Daily' : gameMode === 'ballKnowledgeDaily' ? 'Hardcore Daily' : 'Game'} #{activeDailyNumber}{displayDate ? ` (${displayDate})` : ''} — you got it in <strong>{end.guesses ?? '?'}</strong> guesses! The answer was <strong>{end.answer}</strong>.
                        </p>
                      ) : (
                        <p style={{ margin: 0, fontSize: '1rem', color: 'white' }}>
                          The answer was <strong>{end.answer}</strong>
                        </p>
                      )}

                      {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') &&
                        (end.state === 'won' || end.state === 'revealed') && (
                        <div style={{ marginTop: '10px', fontSize: '0.95rem', opacity: 0.95, color: 'white' }}>
                          {postWinGlobalDailyAverageLoading ? (
                            <span>Fetching global daily average…</span>
                          ) : postWinGlobalDailyAverage?.avg != null ? (
                            <span>
                              Global daily average: <strong>{Number(postWinGlobalDailyAverage.avg).toFixed(2)}</strong> guesses
                              {postWinGlobalDailyAverage?.wins != null ? (
                                <span style={{ opacity: 0.9 }}> ({postWinGlobalDailyAverage.wins} win{postWinGlobalDailyAverage.wins === 1 ? '' : 's'})</span>
                              ) : null}
                            </span>
                          ) : (
                            <span style={{ opacity: 0.9 }}>Global daily average: —</span>
                          )}
                        </div>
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
                            {' · '}Vs avg <strong>{insights.percentileVsAverage == null ? '—' : `${insights.percentileVsAverage}th pct`}</strong>
                          </div>
                        </div>
                      ) : null}

                      {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') ? (
                        <div style={{ marginTop: '8px', color: '#cbd5e1', fontSize: '0.8rem', display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span>Daily recap:</span>
                          <span><strong>{end.guesses ?? guessCount}</strong> guesses</span>
                          {insights ? <span>best leap <strong>+{insights.bestLeap}</strong></span> : null}
                          {difficultyBadge ? <span>difficulty <strong>{difficultyBadge}</strong></span> : null}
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
                      {(gameMode === 'daily' || gameMode === 'ballKnowledgeDaily') && !authLoading && !authSession?.user && (
                        <button
                          type="button"
                          onClick={() => setShowAccountModal(true)}
                          className="nm-sign-in-save-btn"
                          style={{
                            padding: '10px 16px',
                            borderRadius: '8px',
                            border: '1px solid rgba(255, 255, 255, 0.42)',
                            backgroundColor: 'rgba(255, 255, 255, 0.1)',
                            color: '#f8fafc',
                            fontWeight: '800',
                            cursor: 'pointer',
                            fontSize: '0.9rem',
                          }}
                        >
                          Sign in to save
                        </button>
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
                          const normQuery = normalizePlayerName(value);
                          const filtered = allPlayers.filter(name =>
                            !name.includes('?') &&
                            normalizePlayerName(name).includes(normQuery)
                          ).slice(0, 8);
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

          {/* Guess history — always visible so new guesses appear immediately */}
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
                      title="Show highest scores first"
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
                      title="Show guesses in the order you made them"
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
                                return (
                                  <div
                                    key={key}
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
      </div>
    </div>

  );
};

export default NBAGuessGame;
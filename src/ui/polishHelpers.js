import { useCallback, useEffect, useRef, useState } from 'react';

/* ---------------- Similarity breakdown explanations ----------------
 * Plain-language notes for the breakdown chips on each guess card.
 * Point values mirror api/_mantle.js (computeSimilarity); text only, no scoring here.
 */
export const BREAKDOWN_TIPS = {
  shared_seasons: 'Seasons they spent on the same team at the same time. The biggest clue (up to 60).',
  shared_teammates: 'Teammates they have in common, even if they never played together (up to 5).',
  shared_teams: 'Franchises they both played for at some point (up to 10).',
  position_match: 'Same listed position scores 10, a neighboring position scores 5.',
  era_similarity: 'How close their first seasons are. Same rookie year scores 10.',
  career_length_similarity: 'How similar their career lengths are (up to 6).',
  all_star_overlap: 'Both were All-Stars in the same season.',
  all_nba_overlap: 'Both made the same All-NBA team in the same season.',
  all_defense_overlap: 'Both made the same All-Defensive team in the same season.',
  all_rookie_overlap: 'Both made the same All-Rookie team in the same season.',
  award_overlap: 'Both won the same major award (MVP, DPOY, ROY and so on).',
  // Legacy keys from older saved games
  shared_streak_bonus: 'Bonus for consecutive seasons together.',
  team_tenure: 'Bonus for long stints with the same team.',
  start_year_diff: 'How close their draft eras are.',
  shared_all_star: 'Both made All-Star teams.',
  shared_all_team: 'Both made All-League teams.',
  all_team_overlap: 'Both made All-League teams.',
  shared_awards: 'Both picked up major awards.',
};

/* ---------------- Toasts ---------------- */

let toastSeq = 0;

export function useToasts() {
  const [toasts, setToasts] = useState([]);
  const timers = useRef(new Map());

  const dismissToast = useCallback((id) => {
    setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
    const t = setTimeout(() => {
      setToasts((prev) => prev.filter((x) => x.id !== id));
      timers.current.delete(`rm-${id}`);
    }, 220);
    timers.current.set(`rm-${id}`, t);
  }, []);

  const pushToast = useCallback(
    (message, variant = 'info', duration = 2800) => {
      if (!message) return;
      const id = ++toastSeq;
      setToasts((prev) => {
        // Same message already showing: replace it so spam-clicking doesn't stack copies.
        const rest = prev.filter((t) => t.message !== message).slice(-2);
        return [...rest, { id, message, variant, leaving: false }];
      });
      const t = setTimeout(() => dismissToast(id), duration);
      timers.current.set(id, t);
    },
    [dismissToast]
  );

  useEffect(() => {
    const map = timers.current;
    return () => {
      map.forEach((t) => clearTimeout(t));
      map.clear();
    };
  }, []);

  return { toasts, pushToast, dismissToast };
}

/* ---------------- Modal shell ---------------- */

export function useEscapeToClose(open, onClose) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
}

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscapeToClose } from './polishHelpers';

/**
 * UI-only helpers: toasts, a floating tooltip, and the end-of-game results popup.
 * Nothing in here touches scoring or game state; it only renders what App passes in.
 */

const TOAST_ICON = { success: '✓', error: '!', info: 'i' };

export function ToastStack({ toasts, onDismiss }) {
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div className="nm-toast-stack" role="status" aria-live="polite">
      {toasts.map((t) => (
        <button
          type="button"
          key={t.id}
          className={`nm-toast nm-toast--${t.variant}${t.leaving ? ' is-leaving' : ''}`}
          onClick={() => onDismiss?.(t.id)}
        >
          <span className="nm-toast__icon" aria-hidden="true">{TOAST_ICON[t.variant] || 'i'}</span>
          <span className="nm-toast__msg">{t.message}</span>
        </button>
      ))}
    </div>,
    document.body
  );
}

/* ---------------- Floating tooltip ----------------
 * Any element with a data-tip attribute gets a tooltip.
 * Mouse: hover. Keyboard: focus. Touch: tap a non-button element (chips) to toggle.
 * Rendered fixed to the viewport so scroll containers can't clip it.
 */

export function FloatingTip() {
  const [tip, setTip] = useState(null); // { text, rect }
  const [pos, setPos] = useState(null); // { left, top, below, arrowLeft }
  const bubbleRef = useRef(null);
  const showTimer = useRef(null);
  const hideTimer = useRef(null);
  const currentEl = useRef(null);

  useEffect(() => {
    const findTipEl = (node) => (node && node.closest ? node.closest('[data-tip]') : null);
    const clearTimers = () => {
      clearTimeout(showTimer.current);
      clearTimeout(hideTimer.current);
    };
    const show = (el, delay = 0) => {
      clearTimers();
      const text = el.getAttribute('data-tip');
      if (!text) return;
      const run = () => {
        currentEl.current = el;
        setTip({ text, rect: el.getBoundingClientRect() });
      };
      if (delay) showTimer.current = setTimeout(run, delay);
      else run();
    };
    const hide = () => {
      clearTimers();
      currentEl.current = null;
      setTip(null);
    };

    const onOver = (e) => {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      const el = findTipEl(e.target);
      if (!el || el === currentEl.current) return;
      show(el, 140);
    };
    const onOut = (e) => {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      const el = findTipEl(e.target);
      if (!el) return;
      if (el.contains(e.relatedTarget)) return;
      hide();
    };
    const onFocusIn = (e) => {
      const el = findTipEl(e.target);
      if (el && e.target.matches?.(':focus-visible')) show(el);
    };
    const onFocusOut = () => hide();
    const onPointerUp = (e) => {
      if (e.pointerType === 'mouse') return;
      const el = findTipEl(e.target);
      // Buttons/links keep their normal tap action; only plain chips toggle a tip on touch.
      if (el && !el.closest('button, a, input, select, textarea')) {
        if (currentEl.current === el) {
          hide();
        } else {
          show(el);
          hideTimer.current = setTimeout(hide, 3200);
        }
        return;
      }
      if (currentEl.current) hide();
    };
    const onScroll = () => {
      if (currentEl.current) hide();
    };
    const onKey = (e) => {
      if (e.key === 'Escape' && currentEl.current) hide();
    };

    document.addEventListener('pointerover', onOver);
    document.addEventListener('pointerout', onOut);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('pointerup', onPointerUp);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      clearTimers();
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('pointerout', onOut);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('pointerup', onPointerUp);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || !bubbleRef.current) {
      setPos(null);
      return;
    }
    const b = bubbleRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const margin = 10;
    const centerX = tip.rect.left + tip.rect.width / 2;
    let left = centerX - b.width / 2;
    left = Math.max(margin, Math.min(left, vw - b.width - margin));
    const below = tip.rect.top - b.height - 12 < margin;
    const top = below ? tip.rect.bottom + 10 : tip.rect.top - b.height - 10;
    const arrowLeft = Math.max(12, Math.min(b.width - 12, centerX - left));
    setPos({ left, top, below, arrowLeft });
  }, [tip]);

  if (!tip || typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={bubbleRef}
      role="tooltip"
      className={`nm-tip${pos ? ' is-on' : ''}${pos?.below ? ' is-below' : ''}`}
      style={{
        left: pos ? pos.left : -9999,
        top: pos ? pos.top : -9999,
        ['--arrow-left']: pos ? `${pos.arrowLeft}px` : '50%',
      }}
    >
      {tip.text}
    </div>,
    document.body
  );
}

/* ---------------- Results popup ---------------- */

/**
 * @param {object} props
 * @param {'won'|'revealed'} props.state
 * @param {string} props.kicker e.g. "Daily #272"
 * @param {string} props.answer
 * @param {number|null} props.guesses
 * @param {{name:string,score:number}[]} props.history chronological guesses
 * @param {(score:number)=>string} props.scoreColor
 * @param {React.ReactNode} props.avatar
 * @param {string|null} props.countdown "Next in ..." for dailies
 * @param {string|null} props.footnote optional small line under the stats
 */
export function ResultsModal({
  state,
  kicker,
  answer,
  guesses,
  history,
  scoreColor,
  avatar,
  countdown,
  footnote,
  canShare,
  onShare,
  onExport,
  onShowTop5,
  onClose,
}) {
  const [closing, setClosing] = useState(false);
  const close = useCallback(() => {
    setClosing(true);
    setTimeout(() => onClose?.(), 180);
  }, [onClose]);
  useEscapeToClose(true, close);

  const won = state === 'won';
  const scores = (history || []).map((g) => Number(g?.score)).filter((s) => Number.isFinite(s));
  const nonWinning = scores.filter((s) => s < 100);
  const best = nonWinning.length ? Math.max(...nonWinning) : null;
  let bestLeap = 0;
  for (let i = 1; i < scores.length; i++) bestLeap = Math.max(bestLeap, scores[i] - scores[i - 1]);

  const headline = won
    ? guesses === 1
      ? 'First try. Ridiculous.'
      : guesses != null && guesses <= 4
      ? 'You got it. Fast.'
      : 'You got it!'
    : 'Answer revealed';

  if (typeof document === 'undefined') return null;
  // Portaled to <body> so page-level stacking rules (e.g. the holiday theme) can't pin it in the page flow.
  return createPortal(
    <div
      className={`nm-overlay nm-results-overlay${closing ? ' is-closing' : ''}`}
      onClick={close}
      role="dialog"
      aria-modal="true"
      aria-labelledby="nm-results-title"
    >
      <div className={`nm-dialog nm-results${won ? ' is-won' : ' is-revealed'}`} onClick={(e) => e.stopPropagation()}>
        <button type="button" className="nm-results__x" onClick={close} aria-label="Close results">
          ×
        </button>
        <div className="nm-results__kicker">{kicker}</div>
        <h2 id="nm-results-title" className="nm-results__title">{headline}</h2>

        <div className="nm-results__player">
          <div className="nm-results__avatar">{avatar}</div>
          <div className="nm-results__answer">
            <small>{won ? 'The answer was' : 'Mystery player'}</small>
            <strong>{answer || '???'}</strong>
          </div>
        </div>

        <div className="nm-results__stats">
          <div className="nm-results__stat">
            <b>{won ? guesses ?? scores.length : scores.length}</b>
            <span>guesses</span>
          </div>
          <div className="nm-results__stat">
            <b>{best != null ? best : '-'}</b>
            <span>best miss</span>
          </div>
          <div className="nm-results__stat">
            <b>{bestLeap > 0 ? `+${bestLeap}` : '-'}</b>
            <span>best jump</span>
          </div>
        </div>

        {scores.length > 0 && (
          <div className="nm-results__trail" aria-label="Your guesses in order">
            {(history || []).map((g, i) => {
              const s = Number(g?.score);
              return (
                <span
                  key={`${g?.name}-${i}`}
                  className="nm-results__pip"
                  data-tip={`${i + 1}. ${g?.name}: ${s}/100`}
                  style={{
                    ['--pip']: scoreColor(s),
                    ['--h']: `${Math.max(12, Math.min(100, s))}%`,
                    animationDelay: `${Math.min(i, 30) * 28}ms`,
                  }}
                />
              );
            })}
          </div>
        )}

        {countdown ? <div className="nm-results__next">Next puzzle in {countdown} ET</div> : null}
        {footnote ? <div className="nm-results__note">{footnote}</div> : null}

        <div className="nm-results__actions">
          {canShare ? (
            <>
              <button type="button" className="nm-btn nm-btn--primary nm-btn--wide" onClick={onShare}>
                <svg className="nm-btn__icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    d="M12 3v12M7 8l5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                Share result
              </button>
              <button type="button" className="nm-btn nm-btn--ghost" onClick={onExport}>
                Export card
              </button>
            </>
          ) : null}
          <button type="button" className="nm-btn nm-btn--ghost" onClick={() => { onShowTop5?.(); close(); }}>
            See top 5
          </button>
          <button type="button" className="nm-btn nm-btn--ghost" onClick={close}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ---------------- Motion layer ----------------
 * Ported from Starting Five's js/ui-motion.js:
 *  - magnetic primary buttons (mouse only): the button leans toward the cursor
 *  - tap pill glide: one highlight slides between the options of a segmented control
 */
export function MotionLayer() {
  useEffect(() => {
    const fine = window.matchMedia?.('(pointer: fine)').matches;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const cleanups = [];

    if (fine && !reduce) {
      const MAG_SEL = '.nm-submit:not(:disabled), .nm-btn--primary';
      let mag = null;
      const onMove = (e) => {
        const b = e.target.closest?.(MAG_SEL);
        if (mag && mag !== b) {
          mag.style.translate = '';
          mag.classList.remove('nm-mag');
          mag = null;
        }
        if (!b) return;
        const r = b.getBoundingClientRect();
        const x = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
        const y = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
        mag = b;
        b.classList.add('nm-mag');
        b.style.translate = `${(clamp(x, -1, 1) * 6).toFixed(1)}px ${(clamp(y, -1, 1) * 4).toFixed(1)}px`;
      };
      const onLeave = () => {
        if (mag) {
          mag.style.translate = '';
          mag.classList.remove('nm-mag');
          mag = null;
        }
      };
      document.addEventListener('pointermove', onMove, { passive: true });
      document.addEventListener('pointerleave', onLeave);
      cleanups.push(() => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerleave', onLeave);
      });
    }

    // Glide: containers marked .nm-glide get a pill that follows the child with .nm-pill--active.
    const placePill = (c) => {
      const pill = c._nmPill;
      if (!pill) return;
      const on = c.querySelector(':scope > .nm-pill--active');
      if (!on || !on.offsetWidth) {
        pill.style.opacity = '0';
        return;
      }
      pill.style.opacity = '1';
      pill.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
      pill.style.width = `${on.offsetWidth}px`;
      pill.style.height = `${on.offsetHeight}px`;
    };
    const ro = window.ResizeObserver ? new ResizeObserver((list) => list.forEach((x) => placePill(x.target))) : null;
    const observers = [];
    const glide = (c) => {
      if (c._nmPill) return;
      const pill = document.createElement('span');
      pill.className = 'nm-glide__pill';
      pill.setAttribute('aria-hidden', 'true');
      c._nmPill = pill;
      c.insertBefore(pill, c.firstChild);
      placePill(c);
      requestAnimationFrame(() => requestAnimationFrame(() => c.classList.add('nm-glide--ready')));
      const mo = new MutationObserver(() => placePill(c));
      mo.observe(c, { attributes: true, subtree: true, attributeFilter: ['class'] });
      observers.push(mo);
      ro?.observe(c);
    };
    const scan = () => document.querySelectorAll('.nm-glide').forEach(glide);
    scan();
    // Sub-mode rows mount and unmount with Free Play, so keep looking for new ones.
    const bodyObs = new MutationObserver(scan);
    bodyObs.observe(document.body, { childList: true, subtree: true });
    const onResize = () => document.querySelectorAll('.nm-glide').forEach(placePill);
    window.addEventListener('resize', onResize);
    cleanups.push(() => {
      bodyObs.disconnect();
      observers.forEach((o) => o.disconnect());
      ro?.disconnect();
      // Remove the pills too, so a remount (React StrictMode) wires them up again.
      document.querySelectorAll('.nm-glide').forEach((c) => {
        c._nmPill?.remove();
        delete c._nmPill;
        c.classList.remove('nm-glide--ready');
      });
      window.removeEventListener('resize', onResize);
    });

    return () => cleanups.forEach((f) => f());
  }, []);
  return null;
}

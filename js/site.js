/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  ISOLATED CONTAINER ARCHITECTURE  —  FULL SITE
 *  ─────────────────────────────────────────────────────────────────────────
 *  §1  AppController       — owns ALL global input, routes to containers
 *  §2  PageChrome          — progress bar, custom cursor, body.ready, veil,
 *                            nav scrolled state, section indicator,
 *                            scroll reveal, anchor nav, theme, hamburger,
 *                            logo scramble, copyright year
 *  §3  Hero3DContainer     — model-viewer hero section
 *  §4  CarouselContainer   — projects / carousel section
 *  §5  AboutContainer      — about scroll-lock panel stack
 *  §6  Bootstrap           — instantiates + wires everything
 *
 *  BOUNDARY RULES
 *  ─────────────────────────────────────────────────────────────────────────
 *  AppController  — SOLE interpreter of raw wheel/keyboard/touch on window
 *  PageChrome     — document-level mouse listeners + page chrome only
 *  Containers     — fully input-agnostic; receive only onScroll(+1|-1)
 *                   all DOM queries scoped to their own root element
 *                   communicate upward only via this._app.setSection()
 * ═══════════════════════════════════════════════════════════════════════════
 */

'use strict';

/* ─────────────────────────────────────────────────────────────────────────
   BACKGROUND-PRELOAD GATE
   Idle-time About-panel preloads used to start as soon as the MAIN THREAD was
   idle — which is not the same as the NETWORK being idle — so ~2 MB of About
   images raced the ~6 MB hero model on first load. They now wait for the model.
   (The carousel is deliberately NOT gated: visitors often reach it before the
   model lands, and its idle preload is only ~0.6 MB.) whenModelSettled() resolves true once the hero model has loaded (or
   errored, or 15 s have passed), and false on Save-Data / 2G connections, where
   background preloading is skipped entirely (images then load on demand).
   window.__preloadGate: 'wait' (initial) → 'open' | 'skip'.
   ───────────────────────────────────────────────────────────────────────── */
window.__preloadGate = 'wait';
const whenModelSettled = (() => {
  let promise = null;
  return function whenModelSettled() {
    if (promise) return promise;
    promise = new Promise(resolve => {
      if (window.__specOK === false) { window.__preloadGate = 'open'; resolve(true); return; }
      const c = navigator.connection;
      if (c && (c.saveData || /(^|-)2g$/.test(c.effectiveType || ''))) {
        window.__preloadGate = 'skip';
        resolve(false);
        return;
      }
      const v = document.getElementById('mini-viewer');
      let timer = 0;
      const finish = () => {
        clearTimeout(timer);
        if (v) { v.removeEventListener('load', finish); v.removeEventListener('error', finish); }
        window.__preloadGate = 'open';
        resolve(true);
      };
      if (!v || v.loaded) { finish(); return; }
      v.addEventListener('load',  finish);
      v.addEventListener('error', finish);
      timer = setTimeout(finish, 15000);
    });
    return promise;
  };
})();

/* ─────────────────────────────────────────────────────────────────────────
   §1  APP CONTROLLER
   ─────────────────────────────────────────────────────────────────────────
   Single owner of:
     • wheel / keyboard / touch listeners on window
     • which container is active
     • scroll direction dispatch
     • transition lock (prevents skipping sections mid-animation)

   SCROLL ENGINE — Intent Classifier Model
   ────────────────────────────────────────
   The old velocity-accumulator model required 3+ mouse notches to fire and
   produced a sticky, laggy feel on trackpads due to aggressive decay fighting
   legitimate swipe intent. This engine uses a two-path classifier instead:

   MOUSE PATH  (large discrete impulses, deltaY ≥ MOUSE_THRESHOLD per event)
     One notch fires immediately. The event itself IS the intent.
     A post-fire cooldown (MOUSE_COOLDOWN_MS) prevents double-fire from
     mechanical bounce, but is short enough to feel instant.

   TRACKPAD PATH  (many small continuous deltas)
     Events are bucketed into a rolling window. The window's net displacement
     must exceed TRACKPAD_THRESH before firing. After firing, the settle window
     (SETTLE_MS) absorbs the inertia tail so it cannot chain into the next slide.
     The key insight: we measure net displacement in a short time window, NOT
     a velocity accumulator with exponential decay. This is more intuitive and
     does not penalise users with slower deliberate swipes.

   Both paths share the same settle window so the system cannot double-fire
   regardless of input device.
   ───────────────────────────────────────────────────────────────────────── */

// ── Tuning constants (all at module scope for easy adjustment) ────────────
// MOUSE: raw |deltaY| >= this → treat as a discrete mouse wheel notch
const MOUSE_THRESHOLD   = 60;   // px; typical notch is 100–120, even scaled-down is 60+
// MOUSE: min ms between consecutive fires in the SAME direction (prevents mechanical double-tick)
const MOUSE_COOLDOWN_MS = 350;
// MOUSE: min ms between fires in OPPOSITE directions — much shorter since reversal is unambiguous
const MOUSE_REVERSAL_MS = 80;
// TRACKPAD: fire once net displacement in rolling window exceeds this
const TRACKPAD_THRESH   = 55;   // px net; comfortable flick without requiring a hard shove
// TRACKPAD: rolling window duration — events older than this are discarded
const TRACKPAD_WINDOW_MS= 180;  // ms; wide enough for a natural swipe, short for inertia rejection
// TRACKPAD: ignore individual events below this (sub-pixel jitter filter)
const TRACKPAD_MIN_DELTA= 1.5;  // px
// POST-FIRE: absorb inertia/bounce in the SAME direction as the last fire
const SETTLE_MS         = 440;  // ms; covers trackpad inertia tail without feeling slow
// POST-FIRE: settle window for the OPPOSITE direction — near-zero so reversals feel instant.
// A small non-zero value (40ms) prevents a stray simultaneous event on the wrong path
// from double-firing, without making reversal feel sluggish.
const SETTLE_REVERSAL_MS = 40;
// GLOBAL LOCK: hard lock between section changes — must be ≥ largest container TRANS_MS
// About panels animate for 850ms; 950ms gives full clearance with a small margin.
const LOCK_MS           = 950;

class AppController {

  constructor(chrome = null) {
    this._chrome     = chrome;
    this._containers = new Map();
    this._activeKey  = null;
    this._locked     = false;

    // ── Settle window (shared by both input paths) ─────────────────────
    this._settleUntil   = 0;

    // ── Last fire direction — used to make settle + cooldowns direction-aware ──
    // A reversal (opposite dir) gets a much shorter settle/cooldown than a
    // continuation (same dir), making the engine feel responsive to intentional
    // direction changes without compromising inertia rejection.
    this._lastFireDir   = 0; // 0 = no fire yet, +1 = last fired down, -1 = last fired up

    // ── Mouse path state ───────────────────────────────────────────────
    this._mouseLastFire = 0; // timestamp of last mouse-path fire

    // ── Trackpad path state ────────────────────────────────────────────
    // Fixed-size ring buffer: avoids allocating a new array on every wheel
    // event (the old filter() approach). Size is generous — at 60 fps and
    // TRACKPAD_WINDOW_MS=180ms you see at most ~11 events; 32 slots is ample.
    this._tpBuf     = new Array(32);
    this._tpHead    = 0; // write pointer (next slot to overwrite)
    this._tpCount   = 0; // how many slots are currently valid

    // ── Touch mid-gesture reversal tracking ────────────────────────────
    // touchstart sets the origin; touchmove watches for a direction flip
    // past a minimum threshold and resets the origin to the reversal point.
    // This prevents a downward swipe followed by an upward recovery within
    // the same touch gesture from reporting a near-zero net dy at touchend.
    this._touchLastDir  = 0; // direction of the most recent touchmove segment

    // ── Global listeners — ONLY place in the codebase ─────────────────
    window.addEventListener('wheel', (e) => {
      // All sections are scroll-locked; the engine always intercepts wheel events.
      e.preventDefault();

      // Normalise delta to pixels regardless of deltaMode
      const raw = e.deltaMode === 1 ? e.deltaY * 32
                : e.deltaMode === 2 ? e.deltaY * window.innerHeight
                : e.deltaY;
      if (raw === 0) return;

      const now    = performance.now();
      const dir    = raw > 0 ? +1 : -1;
      const absRaw = Math.abs(raw);

      // ── POST-FIRE SETTLE: direction-aware ────────────────────────────
      const isReversal = this._lastFireDir !== 0 && dir !== this._lastFireDir;
      const effectiveSettle = isReversal ? SETTLE_REVERSAL_MS : SETTLE_MS;
      if (now < this._settleUntil) {
        const settleStart = this._settleUntil - SETTLE_MS;
        if (!isReversal || now < settleStart + effectiveSettle) return;
      }

      // ── CLASSIFY: mouse vs trackpad ──────────────────────────────────
      const isMouse = absRaw >= MOUSE_THRESHOLD;

      if (isMouse) {
        const sinceLastFire = now - this._mouseLastFire;
        const cooldown = isReversal ? MOUSE_REVERSAL_MS : MOUSE_COOLDOWN_MS;
        if (sinceLastFire < cooldown) return;
        // Use _fireSoft when locked: a rejected setSection call shouldn't
        // cost 440ms of settle. The full _fire settle is still armed on a
        // successful transition (inside _activateDirect / enter()).
        if (this._locked) { this._fireSoft(dir); } else { this._fire(dir); }
      } else {
        if (absRaw < TRACKPAD_MIN_DELTA) return;

        // Direction-reversal flush
        if (this._tpCount > 0) {
          let existingNet = 0;
          const bufLen0 = this._tpBuf.length;
          for (let i = 0; i < this._tpCount; i++) {
            const slot = this._tpBuf[(this._tpHead - 1 - i + bufLen0) % bufLen0];
            if (now - slot.t > TRACKPAD_WINDOW_MS) break;
            existingNet += slot.dy;
          }
          if (existingNet !== 0 && Math.sign(existingNet) !== Math.sign(raw)) {
            this._tpHead = 0; this._tpCount = 0;
          }
        }

        this._tpBuf[this._tpHead] = { t: now, dy: raw };
        this._tpHead = (this._tpHead + 1) % this._tpBuf.length;
        if (this._tpCount < this._tpBuf.length) this._tpCount++;

        // Net displacement across entries still within the rolling window
        let net = 0;
        const bufLen = this._tpBuf.length;
        for (let i = 0; i < this._tpCount; i++) {
          const slot = this._tpBuf[(this._tpHead - 1 - i + bufLen) % bufLen];
          if (now - slot.t > TRACKPAD_WINDOW_MS) break;
          net += slot.dy;
        }

        if (Math.abs(net) >= TRACKPAD_THRESH) {
          const fireDir = net > 0 ? +1 : -1;
          this._tpHead = 0; this._tpCount = 0;
          if (this._locked) { this._fireSoft(fireDir); } else { this._fire(fireDir); }
        }
      }
    }, { passive: false });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'PageDown') {
        e.preventDefault();
        const now = performance.now();
        if (now >= this._settleUntil) this._fire(+1);
      }
      if (e.key === 'ArrowUp' || e.key === 'PageUp') {
        e.preventDefault();
        const now = performance.now();
        if (now >= this._settleUntil) this._fire(-1);
      }
      // Left/Right arrows navigate the about carousel when it is engaged.
      // Route through the fire path (settle window + transitioning guard)
      // so key-repeat cannot double-fire a panel advance.
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const about = this._containers.get('about');
        if (about?._active) {
          e.preventDefault();
          const now = performance.now();
          if (now >= this._settleUntil) this._fire(e.key === 'ArrowRight' ? 1 : -1);
        }
      }
      if (e.key === 'Escape') {
        const active = this._containers.get(this._activeKey);
        if (active?.onEscape) active.onEscape();
      }
    });

    let _ty0 = 0, _tx0 = 0, _tTime0 = 0;
    window.addEventListener('touchstart', (e) => {
      _ty0 = e.touches[0].clientY;
      _tx0 = e.touches[0].clientX;
      _tTime0 = performance.now();
      this._touchLastDir = 0; // reset mid-gesture direction tracking on new touch
    }, { passive: true });
    window.addEventListener('touchmove', (e) => {
      const currentY = e.touches[0].clientY;
      const currentX = e.touches[0].clientX;
      const dy = Math.abs(currentY - _ty0);
      const dx = Math.abs(currentX - _tx0);
      if (dy > dx && dy > 10) {
        const touchDir = (currentY - _ty0) > 0 ? -1 : +1;
        e.preventDefault();

        // ── Mid-gesture reversal reset ──────────────────────────────────
        // If the user reverses direction mid-gesture (e.g. starts scrolling
        // down then pulls back up), reset the origin to the current point.
        // Without this, touchend measures dy from the original origin and sees
        // a small or wrong-sign net, causing the gesture to misfire or drop.
        // Only reset after a minimum displacement (12px) in the new direction
        // to avoid flipping on micro-jitter at the turn-around point.
        if (this._touchLastDir !== 0 && touchDir !== this._touchLastDir) {
          const reversalDy = Math.abs(currentY - _ty0);
          if (reversalDy > 12) {
            _ty0    = currentY;
            _tx0    = currentX;
            _tTime0 = performance.now();
          }
        }
        this._touchLastDir = touchDir;
      }
    }, { passive: false });
    window.addEventListener('touchend', (e) => {
      const dy     = _ty0 - e.changedTouches[0].clientY;
      const dx     = Math.abs(e.changedTouches[0].clientX - _tx0);
      const dt     = Math.max(1, performance.now() - _tTime0);
      const vel    = Math.abs(dy) / dt;
      const locked = Math.abs(dy) > dx * 1.2;
      const valid  = (vel >= 0.25 && Math.abs(dy) >= 18) || Math.abs(dy) >= 40;
      if (locked && valid) {
        const dir = dy > 0 ? +1 : -1;
        const now = performance.now();
        // Direction-aware settle for touch too: reversals pass through faster
        const isReversal = this._lastFireDir !== 0 && dir !== this._lastFireDir;
        const settleStart = this._settleUntil - SETTLE_MS;
        const effectiveSettle = isReversal ? SETTLE_REVERSAL_MS : SETTLE_MS;
        if (now < this._settleUntil) {
          if (!isReversal || now < settleStart + effectiveSettle) return;
        }
        this._fire(dir);
      }
    }, { passive: true });

    // ── Visibility change — phone lock/unlock recovery ─────────────────
    // When the screen turns off mid-scroll, in-flight touch events are
    // silently cancelled and the settle/lock timers keep running but their
    // setTimeout callbacks fire while the page is hidden. On resume the
    // settle window may still be non-zero (blocking all input) and
    // _mouseLastFire may be stale, leaving the scroll engine locked.
    // Fix: flush all transient per-gesture state on visibility restore.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        this._settleUntil   = 0;
        this._mouseLastFire = 0;
        this._lastFireDir   = 0;
        this._touchLastDir  = 0;
        this._tpHead = 0; this._tpCount = 0;
        this._locked = false;
        if (this._activeKey) {
          this._chrome?.notifySection?.(this._activeKey);
        }
      }
    });
  }

  /**
   * Common fire path for both mouse and trackpad.
   * Arms the settle window and dispatches to the active container.
   * @param {number} dir  +1 | -1
   */
  _fire(dir) {
    // Arm settle window BEFORE dispatch so any inertia burst that arrives
    // synchronously during the dispatch is already gated out.
    // Always arm with the full SETTLE_MS — the direction-aware check in the
    // wheel handler computes the effective window at read-time using _lastFireDir,
    // so we only need to record the ceiling here.
    const now = performance.now();
    this._settleUntil   = now + SETTLE_MS;
    this._mouseLastFire = now;
    this._lastFireDir   = dir;
    // Clear trackpad buffer so the settle period starts clean
    this._tpHead = 0; this._tpCount = 0;
    this._dispatchScroll(dir);
  }

  /**
   * Like _fire but does NOT re-arm the settle window.
   * Used when the container wants to attempt a section change that may be
   * rejected by _locked — we don't want a failed setSection call to cost
   * the user 440ms of frozen input.
   */
  _fireSoft(dir) {
    const now = performance.now();
    this._mouseLastFire = now;
    this._lastFireDir   = dir;
    this._tpHead = 0; this._tpCount = 0;
    this._dispatchScroll(dir);
  }

  register(name, container) {
    if (this._containers.has(name)) console.warn(`[AppController] "${name}" already registered — overwriting.`);
    this._containers.set(name, container);
  }

  init(rootMap, startSection) {
    for (const [name, container] of this._containers) {
      const root = rootMap[name];
      if (!root) { console.error(`[AppController] No root element for "${name}".`); continue; }
      container.init(root);
    }
    this._activateDirect(startSection);
  }

  setSection(name, fromDirection = 0, force = false) {
    if (this._locked && !force)     return;
    if (name === this._activeKey)   return;
    if (!this._containers.has(name)) { console.warn(`[AppController] setSection("${name}") — not registered.`); return; }
    this._locked = true;
    if (force) {
      // Forced nav (e.g. from a nav anchor click): clear any active settle window
      // so the first scroll in the target section isn't eaten.
      this._settleUntil   = 0;
      this._mouseLastFire = 0;
      this._lastFireDir   = 0;
      this._touchLastDir  = 0;
      this._tpHead = 0; this._tpCount = 0;
    }
    this._activateDirect(name, fromDirection);
    setTimeout(() => { this._locked = false; }, LOCK_MS);
  }

  _activateDirect(name, fromDirection = 0) {
    const next = this._containers.get(name);
    if (!next) return;
    if (this._activeKey) this._containers.get(this._activeKey)?.exit();
    this._activeKey = name;
    // Flush trackpad buffer — stale events from the old section must not
    // bleed into the new one.
    this._tpHead = 0; this._tpCount = 0;
    // Extend the settle window to cover the full lock period so a single scroll
    // gesture cannot simultaneously trigger the section change AND the first
    // advance in the new section.
    const settleEnd = performance.now() + LOCK_MS;
    if (settleEnd > this._settleUntil) this._settleUntil = settleEnd;
    // notifySection fires BEFORE enter() so that enter() → _setPanel() →
    // notifyAboutPanel() can override nav--about with nav--contact when
    // re-entering the about section already at the contact panel. If notifySection
    // fired after, it would clobber the nav--contact class set by notifyAboutPanel.
    this._chrome?.notifySection?.(name);
    next.enter(fromDirection);
  }

  _dispatchScroll(direction) {
    if (!this._activeKey) return;
    const active = this._containers.get(this._activeKey);
    if (active?.onScroll) active.onScroll(direction);
  }

  /** Navigate directly to the contact panel (last About panel). */
  goToContactPanel() {
    const about = this._containers.get('about');
    // Wait for the section-change LOCK_MS to clear before jumping to the
    // last panel, so the panel jump is never swallowed by the lock guard.
    if (about) setTimeout(() => about.goToLastPanel(), LOCK_MS);
  }
}


/* ─────────────────────────────────────────────────────────────────────────
   §2  PAGE CHROME
   ─────────────────────────────────────────────────────────────────────────
   Owns ALL page-level ambient UI that belongs to no single section:
     • Progress bar, custom cursor, body.ready, page veil
     • Nav scrolled state + section indicator
     • IntersectionObserver scroll reveal (.rev / .rev-stagger)
     • Smooth anchor nav (click delegation)
     • Theme toggle
     • Hamburger / mobile drawer
     • Logo scramble
     • Copyright year

   ONLY object besides AppController that may attach document-level listeners.
   Attaches: mousemove, mousedown, mouseup, mouseleave, mouseenter, click.
   Does NOT attach wheel, scroll, keydown, or touch — AppController owns those.
   ───────────────────────────────────────────────────────────────────────── */
class PageChrome {

  constructor() {
    // AppController reference — set via setApp() after bootstrap wires everything
    this._app     = null;

    // Cursor — positions initialised in init() once elements exist
    this._cur     = null;
    this._curR    = null;
    this._mx      = 0;
    this._my      = 0;
    this._rx      = 0;
    this._ry      = 0;
    this._isDown  = false;
    this._inLink  = false;
    this._inProj  = false;

    // Section indicator
    this._secInd  = null;
    this._navEl   = null;
    // Theme
    this._currentTheme = 'dark';
    this._SVG_SUN  = '<circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="2" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>';
    this._SVG_MOON = '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
  }

  /** Called by bootstrap after AppController is created */
  setApp(app) { this._app = app; }

  init() {
    // ── Cursor + progress bar ──────────────────────────────────────────
    this._cur   = document.getElementById('cur');
    this._curR  = document.getElementById('cur-r');
    this._navEl = document.getElementById('nav');
    this._secInd= document.getElementById('section-indicator');
    // Initialise cursor position to viewport centre now that elements exist
    this._mx = this._rx = window.innerWidth  / 2;
    this._my = this._ry = window.innerHeight / 2;

    // ── Veil + body ready ──────────────────────────────────────────────
    const veil = document.getElementById('veil');
    const onReady = (fn) => {
      if (document.readyState !== 'loading') fn();
      else document.addEventListener('DOMContentLoaded', fn);
    };
    onReady(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.body.classList.add('ready');
        if (veil) veil.classList.add('gone');
      }));
    });
    window.addEventListener('pageshow', (e) => {
      if (e.persisted && veil) {
        veil.style.transition = 'none';
        veil.style.transform = 'translateX(-100%)';
        veil.style.pointerEvents = 'none';
        // Use a double-rAF instead of offsetWidth to flush styles without
        // forcing a synchronous layout read mid-script.
        requestAnimationFrame(() => requestAnimationFrame(() => { if (veil) { veil.style.transition = ''; } }));
      }
    });

    // ── Document-level mouse ───────────────────────────────────────────
    document.addEventListener('mousemove', e => {
      // Only store raw position — DOM writes happen inside the rAF loop below.
      // Writing style.left/top directly here (outside rAF) caused the dot to
      // update at arbitrary points mid-frame, fighting model-viewer's render
      // loop and producing visible jitter.
      this._mx = e.clientX; this._my = e.clientY;
    });
    document.addEventListener('mousedown',  () => { this._isDown = true;  this._apply(); });
    document.addEventListener('mouseup',    () => { this._isDown = false; this._apply(); });
    document.addEventListener('mouseleave', () => {
      if (this._curR) this._curR.style.opacity = '0';
    });
    document.addEventListener('mouseenter', () => {
      if (this._curR) this._curR.style.opacity = '1';
    });

    // Single delegated listeners instead of one per element — same outcome,
    // no per-element allocation at init time, and automatically covers any
    // anchors or buttons added to the DOM after init.
    // mouseover/mouseout bubble; we check relatedTarget to avoid toggling
    // the flag when moving between children of the same link or proj card.
    document.addEventListener('mouseover', e => {
      if (e.target.closest('a, button')) { this._inLink = true;  this._apply(); }
      if (e.target.closest('.proj'))     { this._inProj = true;  this._apply(); }
    });
    document.addEventListener('mouseout', e => {
      const link = e.target.closest('a, button');
      if (link && !link.contains(e.relatedTarget)) { this._inLink = false; this._apply(); }
      const proj = e.target.closest('.proj');
      if (proj && !proj.contains(e.relatedTarget)) { this._inProj = false; this._apply(); }
    });

    // Cursor follower — only the corner-bracket ring (#cur-r) needs rAF tracking.
    // The crosshair arms are now a native CSS cursor, tracked at OS level.
    //
    // The loop runs CONTINUOUSLY (not just on mousemove) so the bracket
    // position is always current even when the section changes under the
    // cursor without mouse movement. A higher lerp factor (0.32 vs 0.18)
    // reduces the visible lag — the bracket now catches up in ~3 frames
    // instead of ~8 at 60fps. The loop self-throttles via requestAnimationFrame
    // so it never fires faster than the display refresh rate.
    if (window.matchMedia('(pointer:fine)').matches) {
      const curR = this._curR;
      const loop = () => {
        const rxN = this._rx + (this._mx - this._rx) * 0.32;
        const ryN = this._ry + (this._my - this._ry) * 0.32;
        const stillMoving = Math.abs(rxN - this._rx) > 0.08 || Math.abs(ryN - this._ry) > 0.08;
        this._rx = stillMoving ? rxN : this._mx;
        this._ry = stillMoving ? ryN : this._my;
        if (curR) curR.style.transform = `translate(${this._rx}px,${this._ry}px) translate(-50%,-50%) scale(var(--cur-scale,1))`;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    }
    this._apply();

    // ── Scroll reveal ──────────────────────────────────────────────────
    const io = new IntersectionObserver(entries => entries.forEach(e => {
      if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
    }), { threshold: 0.06 });
    document.querySelectorAll('.rev, .rev-stagger').forEach(r => {
      // Skip elements inside the About scroll-lock stage and the Carousel fixed
      // overlay — these are revealed by their own enter() logic, not by scroll
      // position. Observing them causes spurious style recalcs mid-transition.
      if (r.closest('#about-stage, .projects')) return;
      io.observe(r);
    });

    // ── Anchor nav — routes through AppController so the scroll-lock
    //    container system stays in sync instead of fighting window.scrollTo.
    //    Mapping: anchor hash → registered section key.
    //    Falls back to window.scrollTo for any hash not in the map
    //    (e.g. in-page sub-anchors the container system doesn't own).
    const ANCHOR_SECTION_MAP = {
      '#top':     'hero',
      '#work':    'carousel',
      '#about':   'about',
      '#contact': 'about',  // contact is now the last panel of about
    };
    document.addEventListener('click', e => {
      const a = e.target.closest('a[href]');
      if (!a) return;
      const href = a.getAttribute('href');
      if (!href) return;
      if (href.startsWith('#')) {
        e.preventDefault();
        const sectionKey = ANCHOR_SECTION_MAP[href];
        if (sectionKey && this._app) {
          this._app.setSection(sectionKey, 0, true);
          // #contact jumps to the last About panel — ask the app to do it cleanly
          if (href === '#contact') this._app.goToContactPanel();
        } else {
          // Fallback for anchors outside the container system
          const targetId = href.slice(1);
          const t = document.getElementById(targetId) || document.querySelector(href);
          if (t) window.scrollTo({ top: Math.round(t.getBoundingClientRect().top + window.scrollY), behavior: 'smooth' });
        }
        return;
      }
      if (href.startsWith('http') || href.startsWith('mailto') || href.endsWith('.pdf')) return;
    });

    // ── Theme toggle ───────────────────────────────────────────────────
    const savedTheme = (() => { try { return localStorage.getItem('theme'); } catch(e) { return null; } })();
    this._setTheme(savedTheme === 'light' ? 'light' : 'dark');
    const themeBtn = document.getElementById('theme-btn');
    if (themeBtn) themeBtn.onclick = () => this._setTheme(this._currentTheme === 'dark' ? 'light' : 'dark');

    // ── Hamburger / drawer ─────────────────────────────────────────────
    const hamburger = document.getElementById('hamburger');
    const navDrawer = document.getElementById('nav-drawer');
    if (hamburger && navDrawer) {
      hamburger.addEventListener('click', () => {
        const isOpen = document.body.classList.toggle('menu-open');
        hamburger.setAttribute('aria-expanded', String(isOpen));
        hamburger.setAttribute('aria-label', isOpen ? 'Close menu' : 'Open menu');
        navDrawer.setAttribute('aria-hidden', String(!isOpen));
      });
      // Close drawer when any nav drawer link is tapped.
      // The anchor click then bubbles to the document delegation handler which
      // routes via app.setSection() — order is correct (close first, then navigate).
      navDrawer.addEventListener('click', (e) => {
        if (e.target.closest('a')) {
          document.body.classList.remove('menu-open');
          hamburger.setAttribute('aria-expanded', 'false');
          hamburger.setAttribute('aria-label', 'Open menu');
          navDrawer.setAttribute('aria-hidden', 'true');
        }
      });
    }

    // ── Logo scramble ──────────────────────────────────────────────────
    const logo     = document.querySelector('.n-logo');
    const logoLast = logo && logo.querySelector('.logo-last');
    const CHARS    = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ·—';
    let scrambling = false;
    if (logo && logoLast) {
      // Pre-split once at definition time — avoids creating two new arrays on
      // every rAF tick during the scramble (~18 allocations at 60fps that
      // overlap with the hero entrance animation and model-viewer render loop).
      const TARGET_CHARS = [...'Green'];
      const TARGET_LEN   = TARGET_CHARS.length;
      const TARGET_STR   = 'Green';
      const scramble = () => {
        if (scrambling) return; scrambling = true;
        let iter = 0;
        // Advance iter by this amount per frame. Calibrated against a ~60fps
        // display — 0.38 per frame at 60fps resolves one letter roughly every
        // 2-3 frames, matching the original 26ms setInterval cadence without
        // drifting or firing mid-frame.
        const STEP     = 0.38;
        let lastTs     = 0;
        const tick = (ts) => {
          // Cap delta so a long frame (tab switch, GC pause) doesn't skip
          // multiple letters at once — max one frame's worth of advance.
          const dt = Math.min(ts - lastTs, 32);
          lastTs   = ts;
          // Scale step by actual elapsed time so it's frame-rate independent.
          iter += STEP * (dt / 16.67);
          const floor = Math.floor(iter);
          logoLast.textContent = TARGET_CHARS.map((c, i) =>
            i < floor ? c : CHARS[Math.floor(Math.random() * CHARS.length)]
          ).join('');
          if (floor >= TARGET_LEN) {
            logoLast.textContent = TARGET_STR;
            scrambling = false;
            return; // stop the loop
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      };
      logo.addEventListener('mouseenter', scramble);
      logo.addEventListener('focus', () => { if (!scrambling) scramble(); });
    }

    // ── Nav scrolled + hero counter hide on scroll ─────────────────────
    const heroCounterEl = document.getElementById('hero-counter');
    window.addEventListener('scroll', () => {
      const y = window.scrollY;
      if (this._navEl) this._navEl.classList.toggle('scrolled', y > 40);
      if (heroCounterEl) heroCounterEl.classList.toggle('hide', y > 60);
    }, { passive: true });

    // ── Resize ─────────────────────────────────────────────────────────
    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (window.innerWidth > 768) {
          document.body.classList.remove('menu-open');
          const h = document.getElementById('hamburger');
          const d = document.getElementById('nav-drawer');
          if (h) { h.setAttribute('aria-expanded', 'false'); h.setAttribute('aria-label', 'Open menu'); }
          if (d) d.setAttribute('aria-hidden', 'true');
        }
      }, 150);
    }, { passive: true });

    // ── Copyright year ─────────────────────────────────────────────────
    const copyYear = document.getElementById('copy-year');
    if (copyYear) copyYear.textContent = new Date().getFullYear();
  }

  // Cursor state is expressed as body classes so CSS owns all appearance.

  /**
   * Called by AppController._activateDirect whenever the active section changes.
   * Sets body[data-section] so CSS nav active-state rules fire correctly.
   * The vertical section-indicator element has been removed — the navbar
   * now serves as the active-section indicator via CSS attribute selectors.
   * @param {string} sectionKey  'hero' | 'carousel' | 'about'
   */
  notifySection(key) {
    document.body.dataset.section = key;
    // Clear about-panel marker when we leave the about section so stale
    // data-about-panel="contact" cannot affect nav highlighting on other sections.
    if (key !== 'about') delete document.body.dataset.aboutPanel;

    // Apply a class directly on the nav element so the active-link CSS rules
    // are scoped to nav rather than body — the browser only needs to re-evaluate
    // against nav's subtree on each section change instead of the entire DOM.
    if (this._navEl) {
      this._navEl.classList.remove('nav--work', 'nav--about', 'nav--contact');
      if (key === 'carousel') this._navEl.classList.add('nav--work');
      else if (key === 'about') this._navEl.classList.add('nav--about');
      // 'contact' is set by AboutContainer via notifyAboutPanel below
    }
  }

  /**
   * Called by AboutContainer when the active panel changes.
   * Updates both body[data-about-panel] (existing) and the nav class (new).
   */
  notifyAboutPanel(panelKey) {
    document.body.dataset.aboutPanel = panelKey;
    if (this._navEl) {
      this._navEl.classList.remove('nav--about', 'nav--contact');
      this._navEl.classList.add(panelKey === 'contact' ? 'nav--contact' : 'nav--about');
    }
  }

  // Cursor state is expressed as body classes so CSS owns all appearance.
  // Priority: click > link > proj > default (matches original _state() logic).
  _apply() {
    const b = document.body;
    b.classList.toggle('cur-click', this._isDown);
    b.classList.toggle('cur-link',  !this._isDown && this._inLink);
    b.classList.toggle('cur-proj',  !this._isDown && !this._inLink && this._inProj);
  }

  _setTheme(t) {
    this._currentTheme = t;
    document.documentElement.setAttribute('data-theme', t);
    const btn  = document.getElementById('theme-btn');
    const icon = btn && btn.querySelector('svg');
    if (icon) icon.innerHTML = t === 'dark' ? this._SVG_SUN : this._SVG_MOON;
    if (btn)  btn.setAttribute('aria-label', t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    try { localStorage.setItem('theme', t); } catch(e) {}
  }
}


/* ─────────────────────────────────────────────────────────────────────────
   §3  HERO 3D CONTAINER
   ─────────────────────────────────────────────────────────────────────────
   Root element: <section class="hero">
   ───────────────────────────────────────────────────────────────────────── */
class Hero3DContainer {

  constructor(app, nextSection = 'carousel') {
    this._app         = app;
    this._nextKey     = nextSection;
    this._root        = null;
    this._viewer      = null;
    this._heroText    = null;
    this._modelLabel  = null;
    this._modelHint   = null;
    this._errorEl     = null;
    this._nav         = null;
    this._active      = false;
    this._hintDone    = false;
    this._hintReady   = false;
    this._rotateTimer = null;
    this._hintTimer   = null;  // tracks the 18s auto-dismiss timer so it can be cancelled
    this._t0y         = 0;
    this._t0x         = 0;
    this._tScrolling  = null;
    this._poster      = null;
    this._posterGone  = false;
    this._envReady    = false;
    this._firstEnter  = true;

    // ── Performance monitor state ──────────────────────────────────────
    // Two separate fallback strategies depending on platform:
    //
    // DESKTOP — PerformanceObserver 'longtask': zero rAF cost, fires when the
    //   main thread blocks ≥ 50 ms. FPS_STRIKE_COUNT consecutive long tasks
    //   after the grace period triggers the static fallback.
    //
    // MOBILE — rAF-based actual frame timing: longtask is unreliable on
    //   mobile Safari/Chrome because the browser throttles or omits entries.
    //   Instead we measure real inter-frame deltas post-load; if the rolling
    //   average drops below FPS_MOBILE_MIN for FPS_MOBILE_BAD_FRAMES in a
    //   row (after the grace period) we degrade. The rAF loop is stopped
    //   immediately on degrade / exit so it doesn't compete with model-viewer.

    this._isMobile        = window.matchMedia('(pointer: coarse)').matches;

    // ── Static-fallback thresholds — tune these ─────────────────────────
    // The hero swaps to the static image only if the SMOOTHED frame rate stays
    // below _FPS_MIN continuously for _FPS_BAD_MS. One-off hitches (texture
    // uploads, image decodes, tab switches) never count. Lower _FPS_MIN or raise
    // _FPS_BAD_MS to make the 3D model stick around on slower devices; set
    // _FPS_MIN = 0 to disable the fallback entirely.
    this._FPS_GRACE_MS    = this._isMobile ? 8000 : 5000;   // settle time AFTER the model + lighting have loaded
    this._FPS_MIN         = this._isMobile ? 8 : 12;        // fps (originally 18 on mobile; desktop used long-task strikes)
    this._FPS_BAD_MS      = this._isMobile ? 12000 : 10000; // how long it must stay below _FPS_MIN
    this._FPS_RESUME_MS   = 6000;   // extra settle time after the device/tab wakes (sleep, screen lock, tab switch)
    this._fpsRestoreTried = false;  // the 3D view gets ONE automatic second chance after a wake
    this._FPS_HITCH_MS    = 250;                           // frames longer than this are one-off hitches and are ignored...
    this._FPS_HITCH_RUN   = 6;                             // ...unless this many arrive back-to-back (then it's genuinely slow)
    this._fpsSmoothDt     = 0;   // exponentially smoothed frame time (ms)
    this._fpsBadSince     = 0;   // timestamp when smoothed fps first dropped below _FPS_MIN
    this._fpsHitchRun     = 0;   // consecutive hitch frames
    this._fpsReadyAt      = 0;   // when the model / environment last finished loading
    this._fpsEnterTime    = 0;
    this._fpsDegraded     = false;
    this._fpsViewerLoaded = false;
    this._fpsFallbackEl   = null;

    // Legacy longtask observer (no longer used — see _fpsMeasure). Kept so
    // _stopFpsObserver() stays a harmless no-op.
    this._fpsObserver     = null;

    // rAF frame-timing loop (all platforms)
    this._fpsMobileRafId       = 0;   // cancelAnimationFrame handle
    this._fpsMobileLastTs      = 0;   // timestamp of previous rAF tick

    this._fpsMeasure      = this._fpsMeasure.bind(this);
    this._fpsMobileTick   = this._fpsMobileTick.bind(this);

    this._onViewerCameraChange = this._onViewerCameraChange.bind(this);
    this._onViewerError        = this._onViewerError.bind(this);
    this._onViewerLoad         = this._onViewerLoad.bind(this);
    this._onViewerEnvChange    = this._onViewerEnvChange.bind(this);
    this._onVisibilityChange   = this._onVisibilityChange.bind(this);
    this._onResume             = this._onResume.bind(this);
    this._onMouseDown          = this._onMouseDown.bind(this);
    this._onMouseUp            = this._onMouseUp.bind(this);
    this._onMouseLeave         = this._onMouseLeave.bind(this);
    this._onTouchStart         = this._onTouchStart.bind(this);
    this._onTouchEnd           = this._onTouchEnd.bind(this);
    this._onRootWheel          = this._onRootWheel.bind(this);
    this._onRootTouchStart     = this._onRootTouchStart.bind(this);
    this._onRootTouchMove      = this._onRootTouchMove.bind(this);
  }

  init(root) {
    this._root        = root;
    this._viewer      = root.querySelector('model-viewer');
    this._heroText    = root.querySelector('#hero-text');
    this._heroCounter = root.querySelector('#hero-counter');
    this._mobile360   = root.querySelector('#hero-mobile-360'); // mobile 360 badge
    this._modelLabel  = root.querySelector('#model-label');
    this._modelHint   = root.querySelector('#model-hint');
    this._errorEl     = root.querySelector('#model-error');
    this._poster      = root.querySelector('.hero-poster');
    this._nav         = document.getElementById('nav'); // documented exception

    if (this._viewer) {
      const isMobile = window.matchMedia('(pointer: coarse)').matches;

      if (isMobile) {
        // ── Mobile memory optimisations ────────────────────────────────
        // Touch devices get a lighter setup: the inline script in index.html (right
        // after <model-viewer>) already swapped in the 1K lighting map and the 4K
        // backdrop before model-viewer started loading. The skybox is deliberately
        // kept — the old code stripped it only because the 4K HDR cost ~130 MB of
        // GPU memory; the 4K JPEG costs ~45 MB.
      }
      // Desktop: model-viewer fetches env_2k.hdr + sky_4k.jpg itself. The old
      // no-cors "warm-up" fetch was removed — it could not be reused by the
      // CORS request model-viewer makes, so it risked a duplicate download.
    }

    // ── Custom AR button ─────────────────────────────────────────────────────
    // Native model-viewer AR button is suppressed via CSS ::part(default-ar-button).
    // Wire our custom button to model-viewer's activateAR() instead.
    // If the viewer degraded to the static fallback, restore the src first so
    // model-viewer can run the AR session (it re-fetches the GLB on demand).
    const arBtn = document.getElementById('hero-ar-btn');
    if (arBtn && this._viewer) {
      arBtn.addEventListener('click', () => {
        if (this._fpsDegraded) {
          // Viewer src was cleared when degrading — restore it for the AR session.
          // The viewer stays hidden (the AR overlay takes the full screen).
          this._viewer.src = window.__GLB || 'assets/models/minisite.glb';
          this._viewer.addEventListener('load', () => {
            if (this._viewer.canActivateAR) this._viewer.activateAR();
          }, { once: true });
        } else if (this._viewer.canActivateAR) {
          this._viewer.activateAR();
        }
      });
    }

    if (this._viewer) {
      this._viewer.addEventListener('camera-change', this._onViewerCameraChange);
      this._viewer.addEventListener('error',         this._onViewerError);
      this._viewer.addEventListener('load',          this._onViewerLoad);
      this._viewer.addEventListener('environment-change', this._onViewerEnvChange);
      // Sleep / screen-lock / tab-switch recovery: the GPU and the rAF clock both
      // stall while the device is asleep, and the first seconds after waking are
      // slow while textures are re-uploaded. That must never read as "bad device".
      document.addEventListener('visibilitychange', this._onVisibilityChange);
      document.addEventListener('resume', this._onResume);   // Page Lifecycle: frozen tab thawed
      window.addEventListener('pageshow', (e) => { if (e.persisted) this._onResume(); });
      this._viewer.addEventListener('mousedown',     this._onMouseDown);
      this._viewer.addEventListener('mouseup',       this._onMouseUp);
      this._viewer.addEventListener('mouseleave',    this._onMouseLeave);
      this._viewer.addEventListener('touchstart',    this._onTouchStart,  { passive: true });
      this._viewer.addEventListener('touchend',      this._onTouchEnd,    { passive: true });
    }

    // Intercept wheel/touch on root so model-viewer doesn't eat them
    this._root.addEventListener('wheel',      this._onRootWheel,      { passive: false });
    this._root.addEventListener('touchstart', this._onRootTouchStart, { passive: true  });
    this._root.addEventListener('touchmove',  this._onRootTouchMove,  { passive: false });

    // Still image only: either the spec check failed, or the model never arrived.
    const stayStatic = () => {
      this._fpsViewerLoaded = true;   // lets _fpsDegrade run
      this._fpsRestoreTried = true;   // no retry on wake
      this._fpsDegrade();
    };
    window.addEventListener('hero-failed', stayStatic);
    if (window.__specOK === false || root.querySelector('#hero-loading[data-failed]')) stayStatic();

    this._root.style.visibility = 'hidden';
    this._root.style.opacity    = '0';
  }

  enter() {
    if (!this._root) return;
    this._active = true;
    // Reset hint state so re-entry always shows the 360° hint again
    this._hintDone  = false;
    this._hintReady = false;
    // scrollTo first — layout is still clean here, no prior writes to flush.
    // Moving it before the classList write avoids a forced layout caused by
    // the browser needing to resolve the new style before computing scroll position.
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (this._nav) this._nav.classList.remove('scrolled');
    this._root.style.visibility = 'visible';
    this._root.style.transition = 'opacity 0.5s cubic-bezier(0.16,1,0.3,1)';
    this._root.style.opacity    = '1';
    // Clear any inline opacity and hide-class set by the scroll listener so the CSS transition plays correctly
    if (this._heroCounter) { this._heroCounter.style.opacity = ''; this._heroCounter.classList.remove('hide'); }
    // Force a clean re-reveal: strip classes first so re-adding them in the
    // next frame always triggers the entrance transition even on re-entry.
    // First visit: the inline boot script already revealed #hero-text; don't blink it.
    (this._firstEnter
      ? [this._heroCounter, this._mobile360, this._modelLabel, this._modelHint]
      : [this._heroText, this._heroCounter, this._mobile360, this._modelLabel, this._modelHint])
      .forEach(el => el?.classList.remove('is-revealed'));
    this._firstEnter = false;
    // Re-enable auto-rotate and resume the render loop (was paused on exit).
    if (this._viewer && !this._fpsDegraded) {
      try { this._viewer.play(); } catch(e) { /* non-fatal */ }
      // auto-rotate disabled: studio auto-camera drives the orbit
    }
    // Start (or restart) the performance monitor for this visit.
    // Reset counters on re-entry so stale strikes from a previous visit don't carry over.
    this._fpsSmoothDt         = 0;
    this._fpsBadSince         = 0;
    this._fpsHitchRun         = 0;
    this._fpsMobileLastTs     = 0;
    this._fpsEnterTime        = performance.now();
    this._stopFpsObserver();
    this._stopMobileFpsTick();
    if (!this._fpsDegraded) this._fpsMeasure();
    requestAnimationFrame(() => this._revealHero());

    // Preload carousel images during hero idle time so they're decoded before
    // the user scrolls to the carousel. NOT gated on the hero model: visitors often
    // reach the carousel before the model has finished downloading, and these are
    // only three small slides (~0.6 MB). requestIdleCallback avoids competing with
    // the hero entrance animation; the setTimeout fallback covers Safari.
    if ('requestIdleCallback' in window) {
      requestIdleCallback(
        () => this._app._containers.get('carousel')?.preload(),
        { timeout: 3000 }
      );
    } else {
      setTimeout(() => this._app._containers.get('carousel')?.preload(), 1500);
    }
  }

  exit() {
    if (!this._root) return;
    this._active = false;
    // Cancel any pending auto-rotate resume so it cannot fire after we've left.
    if (this._rotateTimer) { clearTimeout(this._rotateTimer); this._rotateTimer = null; }
    // Cancel the hint auto-dismiss timer — it will be re-armed on next load event.
    if (this._hintTimer) { clearTimeout(this._hintTimer); this._hintTimer = null; }
    // Restore the hint element so it will be visible on re-entry.
    this._modelHint?.classList.remove('hidden');
    this._root.style.transition = 'opacity 0.4s ease';
    this._root.style.opacity    = '0';
    // Strip reveal classes so re-entering Hero re-plays the entrance animation.
    [this._heroText, this._heroCounter, this._mobile360, this._modelLabel, this._modelHint]
      .forEach(el => el?.classList.remove('is-revealed'));
    // Pause model-viewer when offscreen to stop the GPU render loop entirely.
    // pauseAllAnimations() halts the internal rAF loop; removing auto-rotate
    // prevents delta accumulation. On mobile we also reset the camera so
    // re-entry always shows the correct angle.
    if (this._viewer) {
      this._viewer.removeAttribute('auto-rotate');
      try { this._viewer.pauseAllAnimations(); } catch(e) { /* non-fatal */ }
      if (window.matchMedia('(pointer: coarse)').matches) {
      }
    }
    setTimeout(() => { if (!this._active) this._root.style.visibility = 'hidden'; }, 420);
    // Stop both performance monitors — no need to watch while hero is offscreen.
    this._stopFpsObserver();
    this._stopMobileFpsTick();
  }

  onScroll(direction) {
    if (!this._active) return;
    if (direction === +1) this._app.setSection(this._nextKey, +1);
  }

  _revealHero() {
    if (!this._active) return;
    [this._heroText, this._heroCounter, this._mobile360, this._modelLabel, this._modelHint]
      .forEach(el => el?.classList.add('is-revealed'));
  }

  _onViewerCameraChange() { this._dismissHint(); }
  _onViewerError() {
    console.warn('[Hero3DContainer] model-viewer error:', this._viewer?.src);
    // Degrade to static fallback rather than showing "Model unavailable".
    window.__heroFail?.(); // only shows if the loader is still up
    this._fpsViewerLoaded = true; // allow _fpsDegrade to run
    this._fpsDegrade();
  }

  _onVisibilityChange() {
    if (document.hidden) { this._stopMobileFpsTick(); return; }
    this._onResume();
  }

  /** Device / tab woke up. Restart the settle window, and give a previously
   *  degraded hero ONE chance to bring the 3D model back. */
  _onResume() {
    if (!this._active) return;
    if (this._fpsDegraded) { this._fpsRestore(); return; }
    if (!this._fpsViewerLoaded) return;
    this._fpsReadyAt = performance.now() + this._FPS_RESUME_MS;
    this._fpsSmoothDt = 0; this._fpsBadSince = 0; this._fpsHitchRun = 0;
    this._stopMobileFpsTick();
    this._startMobileFpsTick();
  }

  /** Undo _fpsDegrade() — once per page load, and only after a wake. */
  _fpsRestore() {
    if (!this._fpsDegraded || this._fpsRestoreTried || !this._viewer) return;
    this._fpsRestoreTried = true;
    this._fpsDegraded     = false;
    this._fpsViewerLoaded = false;   // the 'load' event will restart the monitor
    if (this._fpsFallbackEl) this._fpsFallbackEl.style.display = 'none';
    if (this._modelLabel) this._modelLabel.style.display = '';
    if (this._modelHint)  this._modelHint.style.display  = '';
    const m360 = this._root?.querySelector('#hero-mobile-360');
    if (m360) m360.style.display = '';
    this._viewer.addEventListener('camera-change', this._onViewerCameraChange);
    this._viewer.style.display = '';
    try { this._viewer.src = window.__GLB || 'assets/models/minisite.glb'; } catch(e) { /* non-fatal */ }
  }

  /** Lighting / backdrop finished loading — restart the settle window so the
   *  GPU texture upload isn't judged as poor rendering performance. */
  _onViewerEnvChange() {
    this._fpsReadyAt = performance.now();
    this._envReady = true;
    this._maybeHidePoster();
  }

  _maybeHidePoster() {
    if (this._fpsViewerLoaded && this._envReady) this._hidePoster();
  }

  _dismissLoader() {
    this._root?.querySelector('#hero-loading:not([data-failed])')?.classList.add('is-hidden'); // a failure message times itself out
  }

  _hidePoster() {
    this._dismissLoader();
    const p = this._poster;
    if (!p || this._posterGone) return;
    this._posterGone = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      p.classList.add('is-hidden');
      setTimeout(() => p.remove(), 1000);
    }));
  }

  async _onViewerLoad() {
    this._fpsViewerLoaded = true;
    this._fpsReadyAt = performance.now();
    try { await this._viewer.updateComplete; } catch(e) { /* non-fatal */ }
    this._viewer.jumpCameraToGoal();
    this._maybeHidePoster();
    setTimeout(() => this._hidePoster(), 4000);
    // Open the dismiss gate after the fadeUp animation has had time to play
    // so camera-change on init doesn't hide the hint before it appears.
    setTimeout(() => { this._hintReady = true; }, 1800);
    // Auto-dismiss after 18s — tracked so exit() can cancel it.
    if (this._hintTimer) clearTimeout(this._hintTimer);
    this._hintTimer = setTimeout(() => {
      this._hintTimer = null;
      if (!this._active) return; // navigated away — don't touch DOM
      this._hintReady = true;
      this._dismissHint();
    }, 18000);
    // GLB Keyshot materials are used as-is — no JS overrides applied.

    // Now that the model is confirmed loaded, start the rAF FPS monitor (all
    // platforms). We waited until here rather than enter() because WebGL init
    // and GLB decode produce legitimate long frames that should not count
    // against the device — we only measure rendering performance.
    if (!this._fpsDegraded) this._startMobileFpsTick();
  }

  _onMouseDown()   { this._viewer?.removeAttribute('auto-rotate'); }
  _onMouseUp()     { this._scheduleRotateResume(); }
  _onMouseLeave()  { this._scheduleRotateResume(); }
  _onTouchStart()  { this._viewer?.removeAttribute('auto-rotate'); }
  _onTouchEnd()    { this._scheduleRotateResume(); }

  _scheduleRotateResume() {
    if (this._rotateTimer) clearTimeout(this._rotateTimer);
    // auto-rotate resume disabled: studio auto-camera drives the orbit
  }

  _dismissHint() {
    if (!this._hintReady || this._hintDone) return;
    this._hintDone = true;
    this._modelHint?.classList.add('hidden');
  }

  /**
   * Start the appropriate performance monitor for the current platform.
   *
   * DESKTOP — PerformanceObserver 'longtask'
   *   Zero rAF overhead. Fires when the main thread blocks ≥ 50 ms.
   *   FPS_STRIKE_COUNT consecutive long tasks (post grace period) → degrade.
   *
   * MOBILE — rAF-based actual FPS measurement
   *   'longtask' entries are throttled / omitted on mobile Safari and Chrome,
   *   making them an unreliable signal on the devices most likely to struggle.
   *   Instead, we measure real inter-frame wall-clock deltas after the model
   *   loads. If FPS_MOBILE_BAD_FRAMES consecutive frames each take longer than
   *   1000/FPS_MOBILE_MIN ms, the device is genuinely unable to render the
   *   model smoothly and we swap to the static fallback.
   *   The rAF loop is cancelled immediately on degrade or exit, so it never
   *   competes with model-viewer for frame budget in the steady state.
   */
  _fpsMeasure() {
    if (this._fpsDegraded) return;
    // One rAF-based monitor for every platform. The old desktop path counted
    // PerformanceObserver 'longtask' entries, but its "consecutive" counter could
    // never reset (long tasks are by definition >= 50 ms), so any three stray long
    // tasks over a whole visit — image decodes, texture uploads, the YouTube
    // iframe — triggered the static fallback even on fast machines.
    // If the model hasn't loaded yet, _onViewerLoad starts the tick itself.
    if (this._fpsViewerLoaded) this._startMobileFpsTick();
  }

  /** Start the mobile rAF FPS tick loop (idempotent). */
  _startMobileFpsTick() {
    if (this._fpsMobileRafId || this._fpsDegraded) return;
    this._fpsMobileLastTs   = performance.now();
    this._fpsMobileBadCount = 0;
    this._fpsMobileRafId    = requestAnimationFrame(this._fpsMobileTick);
  }

  /** Single rAF tick of the frame-rate monitor (all platforms). */
  _fpsMobileTick(ts) {
    this._fpsMobileRafId = 0; // will be re-armed below unless stopping
    if (!this._active || this._fpsDegraded) return; // don't re-arm

    const dt = ts - (this._fpsMobileLastTs || ts);
    this._fpsMobileLastTs = ts;
    if (dt > 1500) {
      // The frame clock stalled for >1.5 s with no visibility event (laptop lid,
      // OS sleep, devtools pause…). Treat it exactly like a wake-up.
      this._fpsReadyAt = ts + this._FPS_RESUME_MS;
      this._fpsSmoothDt = 0; this._fpsBadSince = 0; this._fpsHitchRun = 0;
      this._fpsMobileRafId = requestAnimationFrame(this._fpsMobileTick);
      return;
    }
    const settleFrom = Math.max(this._fpsEnterTime, this._fpsReadyAt);

    if (document.hidden || ts - settleFrom < this._FPS_GRACE_MS || dt <= 0) {
      // Hidden tab, or still settling after load / environment change / re-entry.
      this._fpsSmoothDt = 0; this._fpsBadSince = 0; this._fpsHitchRun = 0;
    } else {
      let count = true;
      if (dt >= this._FPS_HITCH_MS) {
        // A single very long frame is a hitch (decode, GC, upload), not a trend.
        this._fpsHitchRun++;
        if (this._fpsHitchRun < this._FPS_HITCH_RUN) count = false;
      } else {
        this._fpsHitchRun = 0;
      }
      if (count) {
        this._fpsSmoothDt = this._fpsSmoothDt ? this._fpsSmoothDt * 0.9 + dt * 0.1 : dt;
        const fps = 1000 / this._fpsSmoothDt;
        if (fps < this._FPS_MIN) {
          if (!this._fpsBadSince) this._fpsBadSince = ts;
          else if (ts - this._fpsBadSince >= this._FPS_BAD_MS) {
            this._fpsDegrade();
            return; // don't re-arm
          }
        } else {
          this._fpsBadSince = 0; // recovered
        }
      }
    }

    // Re-arm for next frame
    this._fpsMobileRafId = requestAnimationFrame(this._fpsMobileTick);
  }

  /** Cancel the rAF tick loop. */
  _stopMobileFpsTick() {
    if (this._fpsMobileRafId) {
      cancelAnimationFrame(this._fpsMobileRafId);
      this._fpsMobileRafId = 0;
    }
  }

  _stopFpsObserver() {
    if (this._fpsObserver) {
      try { this._fpsObserver.disconnect(); } catch(e) { /* non-fatal */ }
      this._fpsObserver = null;
    }
  }

  /**
   * Swap out the model-viewer for a static fallback image.
   * Called once when sustained low FPS is detected while the hero is active.
   */
  _fpsDegrade() {
    if (this._fpsDegraded) return;
    // Never degrade before the model has successfully loaded — longtask bursts
    // during WebGL init and GLB parsing are expected, not a sign of a bad device.
    if (!this._fpsViewerLoaded) return;
    this._fpsDegraded = true;
    this._dismissLoader(); // static image from here on: nothing is loading

    // Disable the model-viewer: stop its render loop, hide it visually.
    if (this._viewer) {
      this._viewer.removeAttribute('auto-rotate');
      // Disconnect camera-change listener so it can't fire after removal.
      this._viewer.removeEventListener('camera-change', this._onViewerCameraChange);
      this._viewer.style.display = 'none';
      // Destroy the WebGL context by clearing the src — this releases GPU memory.
      try { this._viewer.src = ''; } catch(e) { /* non-fatal */ }
    }

    // Hide hint / label UI elements that only make sense with the 3D model.
    if (this._modelLabel) this._modelLabel.style.display = 'none';
    if (this._modelHint)  this._modelHint.style.display  = 'none';
    const mobile360 = this._root?.querySelector('#hero-mobile-360');
    if (mobile360) mobile360.style.display = 'none';

    // Build and insert the static fallback <img> if it doesn't exist yet.
    if (!this._fpsFallbackEl) {
      const img = document.createElement('img');
      img.src      = 'assets/images/miniheroheader.webp';
      img.alt      = 'Kieran Green — Industrial Designer hero image';
      img.className = 'hero-fps-fallback';
      // Insert before the vignette overlay so the vignette still renders on top.
      const vignette = this._root?.querySelector('.hero-vignette');
      if (vignette) {
        this._root.insertBefore(img, vignette);
      } else {
        this._root?.appendChild(img);
      }
      this._fpsFallbackEl = img;
    } else {
      this._fpsFallbackEl.style.display = '';
    }
  }

  _onRootWheel(e) {
    if (!this._active) return;
    if (e.ctrlKey || e.metaKey) return;
    // preventDefault stops the browser from scrolling the page.
    // stopPropagation is intentionally NOT called — the window-level
    // wheel listener in AppController must receive this event to
    // accumulate velocity and dispatch scroll when threshold is met.
    e.preventDefault();
  }

  _onRootTouchStart(e) {
    if (e.touches.length === 1) {
      this._t0y = e.touches[0].clientY; this._t0x = e.touches[0].clientX; this._tScrolling = null;
    }
  }

  _onRootTouchMove(e) {
    if (!this._active || e.touches.length !== 1) return;
    const dy = this._t0y - e.touches[0].clientY;
    const dx = this._t0x - e.touches[0].clientX;
    if (this._tScrolling === null) {
      if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
      this._tScrolling = Math.abs(dy) > Math.abs(dx) * 1.4;
    }
    if (this._tScrolling) {
      e.preventDefault();
      // Don't call this.onScroll() directly — AppController's touchend
      // handler owns the dispatch for touch events.
      // NOTE: do NOT reset _t0y/_t0x here — the origin must remain fixed
      // so AppController.touchend can measure total swipe displacement.
    }
  }
}


/* ─────────────────────────────────────────────────────────────────────────
   §4  CAROUSEL CONTAINER
   ─────────────────────────────────────────────────────────────────────────
   Root element: <section class="projects">
   ───────────────────────────────────────────────────────────────────────── */
class CarouselContainer {

  constructor(app, nextSection = 'about', prevSection = 'hero') {
    this._app      = app;
    this._nextKey  = nextSection;
    this._prevKey  = prevSection;
    this._root     = null;
    this._dotsEl   = null;
    this._dotWraps = [];
    this._projs    = [];
    this._chSpans  = []; // cached .ch spans per slide, populated in init()
    this._N        = 0;
    this._active        = false;
    this._activeIdx     = 0;
    this._transitioning = false;
    this._lastAdvanceAt = 0;
    this._lastAdvDir    = 0;
    this._TRANS_MS      = 720; // carousel CSS: 0.68s transform + margin
    this._nextArrow     = null; // c-next-arrow element
    this._tiltRafIds    = []; // per-proj pending tilt rAF ids; flushed on slide advance
    this._preloaded     = false; // true once preload() has dispatched <link rel="preload"> tags
  }

  init(root) {
    this._root   = root;

    this._projs = Array.from(root.querySelectorAll(':scope .proj'));
    this._N     = this._projs.length;
    if (!this._N) return;
    this._tiltRafIds = new Array(this._N).fill(0);

    // Character-by-character title animation prep — also cache the spans so
    // _setPositions never runs querySelectorAll on every advance.
    this._chSpans = []; // parallel array to this._projs
    this._projs.forEach(p => {
      const title = p.querySelector('.proj-title');
      if (!title) { this._chSpans.push([]); return; }
      const text = title.textContent.trim();
      title.innerHTML = '';
      const spans = [];
      [...text].forEach(ch => {
        const s = document.createElement('span');
        s.className = 'ch'; s.textContent = ch === ' ' ? '\u00a0' : ch;
        title.appendChild(s);
        spans.push(s);
      });
      this._chSpans.push(spans);
    });

    // Dot nav — reuse the static #c-dots already in the HTML (documented exception).
    // The HTML has a placeholder <nav id="c-dots"> for z-index stacking; we
    // populate it here rather than creating a duplicate element.
    this._dotsEl = document.getElementById('c-dots');
    if (!this._dotsEl) {
      // #c-dots is expected in the HTML. This fallback appends to body as a
      // last resort, which places it outside the projects section — visible
      // but potentially mis-styled. Log a warning so it surfaces in dev.
      console.warn('[CarouselContainer] #c-dots element not found in HTML; appending fallback to document.body.');
      this._dotsEl = document.createElement('nav');
      this._dotsEl.id = 'c-dots';
      this._dotsEl.setAttribute('aria-label', 'Project navigation');
      document.body.appendChild(this._dotsEl);
    }
    this._dotsEl.innerHTML = ''; // clear any existing dots
    this._dotsEl.style.opacity = '0';
    this._dotWraps = [];
    this._projs.forEach((p, i) => {
      const label = p.querySelector('h2')?.textContent.trim() ?? `0${i + 1}`;
      const wrap  = document.createElement('div'); wrap.className = 'c-dot-wrap';
      const lbl   = document.createElement('span'); lbl.className = 'c-dot-label sr-only'; lbl.textContent = label;
      const dot   = document.createElement('span'); dot.className = 'c-dot';
      wrap.appendChild(lbl); wrap.appendChild(dot);
      this._dotsEl.appendChild(wrap);
      this._dotWraps.push(wrap);
    });

    // Create the next-section arrow and append it to the dots container AFTER
    // innerHTML is cleared — so it always exists and is never wiped.
    const arrowEl = document.createElement('div');
    arrowEl.className = 'c-next-arrow';
    arrowEl.id = 'c-next-arrow';
    arrowEl.setAttribute('aria-hidden', 'true');
    arrowEl.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 6 9" fill="none"><line x1="3" y1="0" x2="3" y2="6" stroke="currentColor" stroke-width="1" stroke-linecap="round"/><polyline points="1,4 3,7 5,4" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>';
    if (this._dotsEl) this._dotsEl.appendChild(arrowEl);
    this._nextArrow = arrowEl;
    if (!window.matchMedia('(pointer:coarse)').matches) {
      const rectCache = new WeakMap(); // avoids hanging non-standard properties on DOM nodes
      this._projs.forEach((proj, pi) => {
        const img = proj.querySelector('.proj-img');
        if (!img) return;
        proj.addEventListener('mouseenter', () => { rectCache.set(proj, proj.getBoundingClientRect()); });
        proj.addEventListener('mousemove',  e => {
          // Cache is always populated by mouseenter before mousemove fires,
          // so no fallback getBoundingClientRect() read is needed here.
          const r  = rectCache.get(proj);
          if (!r) return;
          const nx = (e.clientX - r.left) / r.width  - 0.5;
          const ny = (e.clientY - r.top)  / r.height - 0.5;
          // Batch the style write into a rAF — mousemove fires faster than
          // display refresh on high-DPI trackpads, so cap at one write per frame.
          if (this._tiltRafIds[pi]) cancelAnimationFrame(this._tiltRafIds[pi]);
          this._tiltRafIds[pi] = requestAnimationFrame(() => {
            this._tiltRafIds[pi] = 0;
            img.style.transform = `scale(1.04) rotateY(${nx * 3}deg) rotateX(${-ny * 1.5}deg)`;
          });
        });
        proj.addEventListener('mouseleave', () => {
          rectCache.delete(proj);
          if (this._tiltRafIds[pi]) { cancelAnimationFrame(this._tiltRafIds[pi]); this._tiltRafIds[pi] = 0; }
          img.style.transform = '';
        });
      });
    }

    this._setPositions(0, false);
    this._root.style.visibility = 'hidden';
    this._root.classList.remove('carousel-active');
  }

  /**
   * Warm the browser image cache for all carousel slides using Image()
   * objects. Called during hero idle time so images are fully fetched and
   * decoded before the user ever reaches the carousel, eliminating the jank
   * + cursor lag caused by on-demand image loads.
   *
   * Using new Image() instead of <link rel="preload"> avoids the
   * "preloaded but not used within a few seconds" console warning that fired
   * when the user hadn't yet scrolled to the carousel by the time the
   * browser's ~3 s preload consumption window expired.
   * Safe to call multiple times — guarded by this._preloaded.
   */
  preload() {
    if (this._preloaded) return;
    this._preloaded = true;
    this._projs.forEach(p => {
      const img = p.querySelector('.proj-img');
      if (img?.dataset.bg) {
        // img.decode() queues the actual decode off the main thread, guaranteeing
        // no paint cost on the display frame (McMaster pattern).
        // new Image().src starts the fetch but doesn't gate on decode completion.
        const preloadImg = new Image();
        preloadImg.src = img.dataset.bg;
        preloadImg.decode().catch(() => {});
      }
    });
  }

  enter(fromDirection = 0) {
    if (!this._root || !this._N) return;
    this._active = true;
    // Safety net: if the user got here before the hero's idle callback fired,
    // start fetching the remaining slides now (guarded — no-op if already done).
    this.preload();
    // If arriving from below (scrolling up), land on the last card.
    // Any other direction (including direct nav jump = 0) resets to first card.
    if (fromDirection === -1) this._activeIdx = this._N - 1;
    else                      this._activeIdx = 0;
    // Hold _transitioning true until the double-rAF entrance animation fires.
    // Releasing it here (before rAF) would allow a rapid second scroll to
    // advance the carousel before the entrance animation completes.
    this._transitioning  = true;
    this._lastAdvanceAt  = 0;
    this._lastAdvDir     = 0;
    this._root.style.visibility = 'visible';
    this._root.classList.add('carousel-active');
    if (this._dotsEl) this._dotsEl.style.opacity = '1';
    this._projs[this._activeIdx].dataset.pos = fromDirection === -1 ? 'prev' : 'next';
    requestAnimationFrame(() => requestAnimationFrame(() => {
      this._setPositions(this._activeIdx, true);
      // Release lock AFTER positions are applied so the first advance is always clean.
      setTimeout(() => { this._transitioning = false; }, this._TRANS_MS);
    }));
    // During carousel idle time, preload about section images so they're
    // decoded before the user scrolls to the about section.
    // Staggered 1.5s after enter so carousel's own entrance animation finishes first.
    if ('requestIdleCallback' in window) {
      requestIdleCallback(
        () => this._app._containers.get('about')?.preload(),
        { timeout: 4000 }
      );
    } else {
      setTimeout(() => this._app._containers.get('about')?.preload(), 2500);
    }

    // Background images for data-bg slides are no longer swapped here.
    // They are set one slide ahead inside _setPositions() when a slide reaches
    // data-pos="next", giving the browser a full ~680ms transition duration to
    // decode before the image is visible. Swapping on enter() caused a decode+paint
    // hit on the exact same frame as the CSS transform transition fired (CRIT fix).
  }

  exit() {
    if (!this._root) return;
    this._active = false;
    this._root.classList.remove('carousel-active');
    if (this._dotsEl) this._dotsEl.style.opacity = '0';
    if (this._nextArrow) this._nextArrow.classList.remove('visible');
    setTimeout(() => { if (!this._active) this._root.style.visibility = 'hidden'; }, 400);
  }

  onScroll(direction) {
    if (!this._active) return;
    this._advance(direction);
  }

  _setPositions(idx, animate) {
    const TRANS_MS = this._TRANS_MS;
    this._projs.forEach((p, i) => {
      const delta = i - idx;
      const spans = this._chSpans[i] || [];
      const prevPos = p.dataset.pos;

      if      (delta < -1)   p.dataset.pos = 'far-above';
      else if (delta === -1) p.dataset.pos = 'prev';
      else if (delta === 0)  p.dataset.pos = 'active';
      else if (delta === 1)  p.dataset.pos = 'next';
      else                   p.dataset.pos = 'far-below';

      // ── content-visibility management ────────────────────────────────
      // far-above/far-below get content-visibility:hidden via CSS (skips subtree
      // style recalc). When a slide transitions into prev or next, we must remove
      // the inline override so the subtree is re-evaluated before it becomes visible.
      if (delta >= -1 && delta <= 1) {
        // Clear content-visibility for active + adjacent slides so they render.
        // far-above/far-below keep content-visibility:hidden from CSS.
        p.style.contentVisibility = '';
      }

      // ── Background-image preload: set one slide ahead ─────────────────
      // CRITICAL FIX: apply data-bg → background-image when the slide reaches
      // data-pos="next" (one full transition ahead), NOT in enter(). This gives
      // the browser ~680ms to decode the image before it's ever visible, preventing
      // the decode+paint hit from landing on the same frame as the CSS transform.
      if (delta === 1) {
        const bgEl = p.querySelector('.proj-img');
        if (bgEl && bgEl.dataset.bg) {
          const url = bgEl.dataset.bg;
          // Queue decode off main thread before setting the CSS property.
          const decodeImg = new Image();
          decodeImg.src = url;
          decodeImg.decode().catch(() => {});
          bgEl.style.backgroundImage = `url('${url}')`;
          delete bgEl.dataset.bg;
        }
        // Also decode the img for the slide that just became "next" (delta===1).
        // Mirrors the _preloadPanel pattern for <img data-src> elements.
        p.querySelectorAll('img[data-src]').forEach(img => {
          const src = img.dataset.src;
          if (src && img.src !== src) {
            img.src = src;
            img.removeAttribute('data-src');
            img.decode().catch(() => {});
          }
        });
      }

      // ── Character stagger animation ───────────────────────────────────
      if (delta === 0 && animate) {
        // PERF FIX: batch .ch class-adds AFTER the slide transition completes
        // (~680ms) rather than mid-transition. Doing 10-15 DOM writes + class
        // toggles concurrently with the compositor transition competes for frame
        // budget. Delaying by TRANS_MS lets the transition finish cleanly first.
        setTimeout(() => {
          // Guard: only apply if this slide is still active
          if (p.dataset.pos !== 'active') return;
          spans.forEach((s, ci) => {
            s.style.transitionDelay = `${ci * 20}ms`;
            s.classList.add('show');
          });
        }, TRANS_MS);
      }
      if (delta !== 0) {
        spans.forEach(s => { s.style.transitionDelay = '0ms'; s.classList.remove('show'); });
      }
    });
    this._dotWraps.forEach((w, i) => w.classList.toggle('on', i === idx));
    // Show next-section arrow only on the last slide
    if (this._nextArrow) this._nextArrow.classList.toggle('visible', idx === this._N - 1);
  }

  _advance(dir) {
    if (this._transitioning) return;
    const now = performance.now();

    // Cancel any pending tilt rAF on all slides — a queued transform write
    // landing mid-transition interrupts the CSS slide animation.
    // Placed before the boundary checks so it covers section-handoff paths too.
    this._tiltRafIds.forEach((id, i) => {
      if (id) { cancelAnimationFrame(id); this._tiltRafIds[i] = 0; }
    });

    // PERF FIX: set will-change:auto on all .proj-img at slide-advance start.
    // The tilt effect writes style.transform on .proj-img — the same element
    // the CSS animates via scale(1.06). A JS inline transform overrides the CSS
    // rule entirely, causing the browser to re-composite the layer on every
    // mousemove even during a transition. Clearing will-change here forces a
    // clean compositor layer split; restore it after the transition completes.
    const activeImg = this._projs[this._activeIdx]?.querySelector('.proj-img');
    if (activeImg) activeImg.style.willChange = 'auto';

    const next = this._activeIdx + dir;
    if (next < 0) {
      // Lock out further _advance calls while we hand off to the previous section.
      // Without this, rapid trackpad ticks during the handoff (before AppController's
      // LOCK_MS engages) can re-enter _advance and double-fire setSection, causing the
      // "sticky on scroll-up" symptom on the Sabretta pen slide.
      this._transitioning = true;
      this._app.setSection(this._prevKey, -1);
      // Safety net: clear _transitioning if enter() never fires to reset it.
      setTimeout(() => { this._transitioning = false; }, this._TRANS_MS);
      return;
    }
    if (next >= this._N) {
      this._transitioning = true;
      if (this._nextKey) {
        this._app.setSection(this._nextKey, +1);
      }
      // Safety net: clear _transitioning after TRANS_MS in case setSection is
      // blocked (e.g. LOCK_MS guard) and enter() never fires to reset it.
      setTimeout(() => { this._transitioning = false; }, this._TRANS_MS);
      return;
    }
    this._transitioning = true;
    this._lastAdvanceAt = now;
    this._lastAdvDir    = dir;
    this._activeIdx     = next;
    this._setPositions(this._activeIdx, true);
    setTimeout(() => {
      this._transitioning = false;
      // Restore will-change on the new active slide's proj-img so CSS hover
      // scale transitions are compositor-promoted again after the advance.
      const newActiveImg = this._projs[this._activeIdx]?.querySelector('.proj-img');
      if (newActiveImg) newActiveImg.style.willChange = '';
    }, this._TRANS_MS);
  }
}


/* ─────────────────────────────────────────────────────────────────────────
   §5  ABOUT CONTAINER
   ─────────────────────────────────────────────────────────────────────────
   Root element: #about-stage (fixed fullscreen overlay)

   ISOLATION NOTES
   • _spacer (.about-spacer) — sibling of the stage. Located via
     document.querySelector — the one permitted exception, documented.
   • All other queries scoped to this._root.
   ───────────────────────────────────────────────────────────────────────── */
class AboutContainer {

  constructor(app, nextSection = null, prevSection = 'carousel') {
    this._app     = app;
    this._nextKey = nextSection;
    this._prevKey = prevSection;
    this._root    = null;
    this._spacer  = null;
    this._spacerTop = 0;
    this._panels  = [];
    this._dots    = [];
    this._hint    = null;
    this._moreBelow = null;
    this._N       = 0;
    this._active        = false;
    this._activeIdx     = 0;
    this._transitioning = false;
    this._lastAdvanceAt = 0;
    this._lastAdvDir    = 0;
    this._TRANS_MS      = 900; // about panel CSS: 0.85s transform + margin
    // Index of the contact panel (last panel) — set in init() once panels are counted
    this._contactPanelIdx  = -1;
    // Index of the personal-statement panel (second-to-last) — YouTube iframe is
    // injected lazily the first time this panel becomes active.
    this._statementPanelIdx = -1;
    this._iframeInjected    = false;
    this._resizeTopTimer    = null; // debounce handle for _calcSpacerTop after resize
    this._preloaded         = false; // true once preload() has run

    this._onResize = () => {
      clearTimeout(this._resizeTopTimer);
      // Both _sizeSpacer (style write) and _calcSpacerTop (rect read) are
      // debounced together — running _sizeSpacer immediately on every resize
      // event forces a style flush on each tick, then the separate debounced
      // _calcSpacerTop would read stale geometry anyway.
      this._resizeTopTimer = setTimeout(() => {
        this._sizeSpacer();
        this._calcSpacerTop();
      }, 220);
    };
  }

  init(root) {
    this._root   = root;
    this._spacer = document.querySelector('.about-spacer'); // documented exception

    this._panels   = Array.from(root.querySelectorAll('[data-panel]'));
    this._dots     = Array.from(root.querySelectorAll('.prog-dot-wrap'));
    this._announcer = document.getElementById('about-announcer'); // cached — queried on every panel advance otherwise
    this._hint     = null;
    this._N        = this._panels.length;
    // The last panel is the contact panel — track its index so we can
    // update the section indicator label and suppress its dot.
    this._contactPanelIdx   = this._N - 1;
    this._statementPanelIdx = this._N - 2;

    if (!this._spacer || !this._N) {
      console.warn('[AboutContainer] Missing spacer or panels — check DOM.');
      return;
    }

    this._sizeSpacer();
    // Defer the rect read to a rAF so it doesn't immediately follow the height
    // write above — getBoundingClientRect() after a style write forces layout.
    requestAnimationFrame(() => this._calcSpacerTop());
    window.addEventListener('resize', this._onResize, { passive: true });

    this._setPanel(0);
    // Preload panels 0 and 1 once the hero model has landed — the user is very
    // likely to scroll to them, and it's cheaper to fetch while the hero is idle
    // than on first advance. (_setPanel(0) above skips them while the gate is
    // closed, so they no longer race the GLB.)
    whenModelSettled().then(ok => {
      if (!ok) return;
      this._preloadPanel(0);
      this._preloadPanel(1);
    });
    this._root.classList.remove('engaged');
  }

  enter(fromDirection = 0) {
    if (!this._root || !this._N) return;
    this._active = true;
    // Restore spacer height before engaging so layout is correct when the
    // stage becomes visible (was collapsed to 0 on exit to prevent gap).
    this._sizeSpacer();
    // Do NOT read getBoundingClientRect() here — _sizeSpacer() just wrote
    // a new height, so reading immediately forces a synchronous layout flush.
    // The double-rAF below re-caches _spacerTop after paint; that value is
    // what actually gets used for scroll-position calculations during the session.
    // Arrive on last panel when scrolling back up from below.
    // Any other direction (including direct nav = 0) resets to first panel.
    if (fromDirection === -1) this._activeIdx = this._N - 1;
    else                      this._activeIdx = 0;
    // Reset debounce state so the first scroll in any direction is never blocked.
    this._lastAdvDir    = 0;
    this._lastAdvanceAt = 0;
    this._transitioning = false;
    this._setPanel(this._activeIdx);
    this._root.classList.add('engaged');
    // Re-cache after layout has fully flushed (spacer height change triggers a
    // layout pass that may not be stable until the next paint frame).
    requestAnimationFrame(() => requestAnimationFrame(() => this._calcSpacerTop()));
  }

  exit() {
    if (!this._root) return;
    this._active = false;
    this._root.classList.remove('engaged');
    // Collapse the spacer so no raw document gap is visible if a native-scroll
    // event slips through while the about-stage is hidden (visibility:hidden).
    // It is restored in enter() before the stage becomes visible again.
    if (this._spacer) this._spacer.style.height = '0px';
  }

  onScroll(direction) {
    if (!this._active) return;
    this._advance(direction);
  }

  /** Called by AppController.goToContactPanel() when a nav link targets #contact. */
  goToLastPanel() {
    if (this._active) this._setPanel(this._N - 1);
  }

  _sizeSpacer() {
    if (this._spacer) this._spacer.style.height = `${this._N * window.innerHeight}px`;
  }

  _calcSpacerTop() {
    if (this._spacer) this._spacerTop = Math.round(this._spacer.getBoundingClientRect().top + window.scrollY);
  }

  _setPanel(idx) {
    this._activeIdx = idx;
    this._panels.forEach((el, i) => {
      el.classList.remove('is-active', 'is-after', 'is-below');
      if      (i < idx)  el.classList.add('is-after');
      else if (i === idx) {
        // Clear content-visibility before adding is-active so the browser
        // doesn't skip painting the panel on the frame it becomes visible.
        // The CSS is-active rule also sets content-visibility:visible but
        // an inline clear here ensures the paint path is open one rAF earlier.
        el.style.contentVisibility = '';
        el.classList.add('is-active');
      }
      else               el.classList.add('is-below');
      // Hide off-screen panels from AT — they are visually hidden and their
      // links/text should not be reachable by keyboard or screen reader
      el.setAttribute('aria-hidden', i === idx ? 'false' : 'true');
    });
    // Announce the newly active panel to screen readers via the polite live region
    if (this._announcer) {
      const label = this._panels[idx]?.getAttribute('aria-label') || '';
      this._announcer.textContent = label;
    }
    // Drive progress dots (desktop — mobile hides them via CSS)
    this._dots.forEach((d, i) => d.classList.toggle('on', i === idx));

    // Drive body[data-about-panel] and nav class so CSS nav active rules can
    // differentiate the contact panel (highlights "Contact" nav link) from other about panels.
    const isLast = idx === this._contactPanelIdx;
    this._app._chrome?.notifyAboutPanel(isLast ? 'contact' : 'about');

    // Reveal contact panel content — .contact-inner carries .rev-stagger which is
    // intentionally excluded from the global IntersectionObserver (it lives inside
    // #about-stage). Drive the .in class here instead so the entrance animation fires
    // when the contact panel becomes active, and resets when it leaves.
    const contactPanel = this._panels[this._contactPanelIdx];
    if (contactPanel) {
      contactPanel.querySelectorAll('.rev-stagger').forEach(el => {
        el.classList.toggle('in', idx === this._contactPanelIdx);
      });
    }
    // Inject the YouTube iframe the first time panel 3 (personal statement) becomes
    // active. Keeping it out of the DOM until then prevents the browser from
    // initiating the YouTube connection (DNS, TLS, iframe JS) during earlier panel
    // transitions, which was a primary contributor to sluggishness mid-slideshow.
    if (idx >= this._statementPanelIdx && !this._iframeInjected) {
      const stmtPanel = this._panels[this._statementPanelIdx];
      const frameWrap = stmtPanel?.querySelector('.stmt-video-frame');
      const placeholder = frameWrap?.querySelector('iframe[data-src]');
      if (placeholder) {
        // Remove pointer-events shield once iframe is fully loaded so the
        // cursor doesn't freeze when hovering over it mid-load.
        placeholder.addEventListener('load', () => {
          frameWrap.classList.add('iframe-ready');
        }, { once: true });
        placeholder.src = placeholder.dataset.src;
        placeholder.removeAttribute('data-src');
        this._iframeInjected = true;
      }
    }
    // Preload images for this panel AND the next — so they're decoded before arrival.
    this._preloadPanel(idx);
    this._preloadPanel(idx + 1);
  }

  /**
   * Flush data-src → src on all <img data-src> inside a panel so the
   * browser starts fetching while the panel transition is still running.
   * Safe to call multiple times — img.src assignment is a no-op if the
   * src is already set to the same value.
   */
  _preloadPanel(idx) {
    // Background preloads wait for the hero model (or are skipped on Save-Data).
    // When the About section is actually active, always load immediately.
    if (!this._active && window.__preloadGate !== 'open') return;
    const panel = this._panels[idx];
    if (!panel) return;
    panel.querySelectorAll('img[data-src]').forEach(img => {
      const src = img.dataset.src;
      if (src && img.src !== src) {
        img.src = src;
        img.removeAttribute('data-src');
        // decode() queues the actual raster decode off the main thread so the
        // image is ready to paint without a jank spike on first composite.
        img.decode().catch(() => {});
      }
    });
  }

  /**
   * Eagerly warm the browser cache for all about panel images using
   * Image() objects + decode(). Called during carousel idle time so
   * images are fully fetched and decoded before the user reaches the
   * about section. Safe to call multiple times — guarded by _preloaded.
   */
  preload() {
    if (this._preloaded) return;
    this._preloaded = true;
    // Gather all data-src images across all panels and stagger their
    // fetches using requestIdleCallback slices so we don't flood the
    // network in one burst and compete with any in-flight carousel assets.
    const imgs = [];
    this._panels.forEach(panel => {
      panel.querySelectorAll('img[data-src]').forEach(img => {
        if (img.dataset.src) imgs.push(img);
      });
    });
    const scheduleNext = (i) => {
      if (i >= imgs.length) return;
      const doLoad = () => {
        const img = imgs[i];
        const src = img.dataset.src;
        if (src && img.src !== src) {
          img.src = src;
          img.removeAttribute('data-src');
          img.decode().catch(() => {});
        }
        scheduleNext(i + 1);
      };
      if ('requestIdleCallback' in window) {
        requestIdleCallback(doLoad, { timeout: 5000 });
      } else {
        setTimeout(doLoad, 200 * i);
      }
    };
    scheduleNext(0);
  }

  _advance(dir) {
    if (this._transitioning) return;
    const now = performance.now();

    const next = this._activeIdx + dir;
    if (next < 0) {
      // Lock out further _advance calls while we hand off to the previous section.
      // Without this, rapid trackpad ticks during the handoff re-enter _advance
      // (transitioning is false, debounce doesn't match) and fire setSection again.
      this._transitioning = true;
      if (this._prevKey) this._app.setSection(this._prevKey, -1);
      // Safety net: clear _transitioning if enter() never fires to reset it.
      setTimeout(() => { this._transitioning = false; }, this._TRANS_MS);
      return;
    }
    if (next >= this._N) {
      this._transitioning = true;
      if (this._nextKey) {
        this._app.setSection(this._nextKey, +1);
      }
      // Safety net: clear _transitioning after TRANS_MS in case setSection is
      // blocked (e.g. LOCK_MS guard) and enter() never fires to reset it.
      setTimeout(() => { this._transitioning = false; }, this._TRANS_MS);
      return;
    }
    this._transitioning = true;
    this._lastAdvanceAt = now;
    this._lastAdvDir    = dir;
    this._setPanel(next);
    setTimeout(() => { this._transitioning = false; }, this._TRANS_MS);
  }
}


/* ─────────────────────────────────────────────────────────────────────────
   §6  BOOTSTRAP
   ─────────────────────────────────────────────────────────────────────────
   The ONLY block that:
     • instantiates all classes
     • encodes section order (via constructor args)
     • maps section names to DOM elements
   ───────────────────────────────────────────────────────────────────────── */

// ── model-viewer global performance configuration ─────────────────────────
// Must be set before any <model-viewer> element is rendered.
// minimumRenderScale: on mobile we allow the renderer to drop to 35% of
//   native resolution — GPU memory is the bottleneck on iOS/Android, not
//   visual quality, so we let model-viewer trade pixels for stability.
//   Desktop keeps 50% as the floor.
// powerPreference: 'high-performance' hints the browser/OS to prefer the
//   discrete GPU on multi-GPU systems. On mobile this is typically a no-op
//   (single GPU) but costs nothing to set.
const _mvIsMobile = window.matchMedia('(pointer: coarse)').matches;
const _applyMVConfig = (MV) => {
  if (!MV) return;
  if (typeof MV.minimumRenderScale === 'number')
    MV.minimumRenderScale = _mvIsMobile ? 0.75 : 1;   // matches the studio: stops model-viewer dropping resolution (soft/blurry) under load
  if ('powerPreference' in MV)
    MV.powerPreference = 'high-performance';
};
if (window.customElements && customElements.get('model-viewer') === undefined) {
  customElements.whenDefined('model-viewer').then(() => {
    _applyMVConfig(customElements.get('model-viewer'));
  });
} else if (window.customElements) {
  _applyMVConfig(customElements.get('model-viewer'));
}

(function bootstrap() {
  const chrome   = new PageChrome();
  const app      = new AppController(chrome);

  // Give PageChrome a reference to app so nav anchor clicks can call
  // app.setSection() instead of window.scrollTo (which fights the scroll lock).
  chrome.setApp(app);

  const hero     = new Hero3DContainer(app,   /* next */ 'carousel');
  const carousel = new CarouselContainer(app, /* next */ 'about',    /* prev */ 'hero');
  // About is now the terminal section — contact is embedded as its final panel.
  const about    = new AboutContainer(app,    /* next */ null,        /* prev */ 'carousel');

  app.register('hero',     hero);
  app.register('carousel', carousel);
  app.register('about',    about);

  app.init(
    {
      hero:     document.querySelector('.hero'),
      carousel: document.querySelector('.projects'),
      about:    document.getElementById('about-stage'),
    },
    'hero'
  );

  chrome.init();
})();

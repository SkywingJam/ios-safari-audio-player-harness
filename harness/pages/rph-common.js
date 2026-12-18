/* Player harness: page side of the command channel (see CONTROL_INTERFACE.md).
   The runner puts a command in window.__rph.next with WebDriver "execute script", then clicks the
   #rph-go button with WebDriver "element click", so every command runs inside a real user gesture
   (autoplay rules) and its page time is taken at the start of the click handler.
   Nothing here reports playback quality: scores come only from the recording. */
(function () {
  'use strict';
  // Loaded twice (injected by the harness and by the page) for the same document: keep the first.
  // A different document (e.g. re-parsed after a late <meta charset>) gets a fresh channel.
  if (window.__rph && window.__rph.doc === document) return;
  const now = () => performance.timeOrigin + performance.now();
  let res = Infinity;
  for (let i = 0, a = performance.now(); i < 20000; i++) { const b = performance.now(); if (b > a) { res = Math.min(res, b - a); a = b; } }
  const R = window.__rph = { version: 1, doc: document, log: [], next: null, seq: 0, now, timerResolutionMs: res, errors: [] };
  window.addEventListener('error', (e) => R.errors.push({ t: now(), msg: String(e.message) }));
  window.addEventListener('unhandledrejection', (e) => R.errors.push({ t: now(), msg: String(e.reason) }));
  /* Command entry without a click (iOS automation never completes a tap): run inside one WebDriver
     "execute script" call; needs a session with webkit:alwaysAllowAutoplay. */
  R.run = function (cmd) { R.next = cmd; R.go(); const l = R.log[R.log.length - 1]; return l && l.err ? { err: l.err } : { t: l && l.t }; };
  R.go = function () {
    const t = now(), c = R.next;
    R.next = null;
    if (!c) { R.log.push({ t, err: 'no command queued' }); return; }
    const rec = { seq: c.seq, type: c.type, args: c.args, t };
    R.log.push(rec);
    const ctl = window.playerControl;
    /* loadPlay: load(url, opts) and play() the moment its promise settles, without waiting for the page
       to be ready (a start from a saved position with an early play, iPhone report 16f83a42). The play
       gets its own log entry (seq "<seq>:play") with its page time. */
    if (c.type === 'loadPlay') {
      try {
        if (!ctl || typeof ctl.load !== 'function' || typeof ctl.play !== 'function') throw new Error('playerControl.load/play missing');
        const r = Promise.resolve(ctl.load.apply(ctl, c.args || []));
        rec.ret = now();
        r.then(() => {
          const p = { seq: c.seq + ':play', type: 'play', args: [], t: now() };
          rec.done = p.t; R.log.push(p);
          try { const x = ctl.play(); p.ret = now(); if (x && typeof x.then === 'function') x.then(() => { p.done = now(); }, (e) => { p.err = String(e && e.message || e); }); else p.done = p.ret; }
          catch (e) { p.err = String(e && e.message || e); }
        }, (e) => { rec.err = String(e && e.message || e); });
      } catch (e) { rec.err = String(e && e.message || e); }
      return;
    }
    try {
      if (!ctl || typeof ctl[c.type] !== 'function') throw new Error('playerControl.' + c.type + ' missing');
      const r = ctl[c.type].apply(ctl, c.args || []);
      rec.ret = now();
      if (r && typeof r.then === 'function') r.then(() => { rec.done = now(); }, (e) => { rec.err = String(e && e.message || e); });
      else rec.done = rec.ret;
    } catch (e) { rec.err = String(e && e.message || e); }
  };
  function mount() {
    if (document.getElementById('rph-go')) return;
    const b = document.createElement('button');
    b.id = 'rph-go'; b.type = 'button'; b.textContent = '▶';
    b.setAttribute('aria-label', 'harness command');
    // In normal flow at the top of the page: iOS automation mis-targets taps on position:fixed
    // elements. Relative positioning + max z-index keeps it above page overlays.
    b.style.cssText = 'position:relative;display:block;width:100%;height:48px;z-index:2147483647;opacity:.7;font:16px sans-serif;padding:0;margin:0 0 8px;border:0;background:#c33;color:#fff';
    b.addEventListener('click', (e) => { e.stopPropagation(); R.go(); }, true);
    document.body.insertBefore(b, document.body.firstChild);
  }
  // Mount as soon as <body> exists; poll as well as listen (event listeners alone were seen not to fire
  // for a script injected into <head> of an external page in Safari 27).
  const tryMount = () => { (R.trace ||= []).push([Math.round(performance.now()), !!document.body, !!document.getElementById('rph-go')]); if (R.trace.length > 40) R.trace.shift(); if (document.body && !document.getElementById('rph-go')) { try { mount(); } catch (e) { R.errors.push({ t: now(), msg: 'mount: ' + e.message }); } } return !!document.getElementById('rph-go'); };
  // lock-screen test in an ordinary tab: load the agent (it bootstraps itself from the URL)
  if (/[?&]rphlock=/.test(location.search) && !document.getElementById('rph-lock-agent')) { const sc = document.createElement('script'); sc.id = 'rph-lock-agent'; sc.src = '/h/rph-lock.js'; (document.head || document.documentElement).appendChild(sc); }
  if (!tryMount()) {
    document.addEventListener('DOMContentLoaded', tryMount);
    window.addEventListener('load', tryMount);
    const iv = setInterval(() => { if (tryMount()) clearInterval(iv); }, 50);
  }
})();

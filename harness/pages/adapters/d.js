/* Adapter: route D prototype (harness/pages/prototypes/d.html), injected by the harness server.
   Settings from the URL query (fmt=aac|fpcm, peq=off|A|B, peqMode=immediate|seamless, leadMs) are
   written to the prototype's localStorage key before its script runs. Transport goes through its
   Media Session handlers, PEQ and loading through its buttons. The prototype is reported on, not fixed. */
(function () {
  'use strict';
  const q = new URLSearchParams(location.search);
  const settings = { peq: q.get('peq') || 'A', fmt: q.get('fmt') || 'aac', leadMs: +(q.get('leadMs') || 450), xfadeMs: 40, track: 0, keepBehind: false, peqMode: q.get('peqMode') || 'immediate', peqModeV: 2 };
  try { localStorage.setItem('proto.playerD.settings', JSON.stringify(settings)); } catch (e) {}
  const handlers = {};
  // Patch the prototype: Safari ignores an own-property override on navigator.mediaSession.
  if (window.MediaSession && MediaSession.prototype.setActionHandler) {
    const orig = MediaSession.prototype.setActionHandler;
    MediaSession.prototype.setActionHandler = function (k, fn) { handlers[k] = fn; try { return orig.call(this, k, fn); } catch (e) {} };
  }
  const need = (k) => { if (!handlers[k]) throw new Error('prototype has not registered Media Session handler ' + k); return handlers[k]; };
  const D = () => window.__D;
  const bufferedAhead = () => { const d = D(); if (!d || !d.sb || !d.el) return 0; const b = d.sb.buffered; for (let i = 0; i < b.length; i++) if (d.el.currentTime >= b.start(i) - 0.01 && d.el.currentTime <= b.end(i)) return b.end(i) - d.el.currentTime; return 0; };
  window.playerControl = {
    version: 1,
    capabilities: { peq: true, profiles: ['off', 'A', 'B'] },
    pageReady() { const b = document.querySelector('[data-act="load"]'); return !!(b && !b.disabled && D() && D().tracks && D().tracks.length); },
    load() {
      document.querySelector('[data-act="load"]').click();
      return new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
          if (D() && D().el && D().sb && bufferedAhead() >= 2) return resolve();
          if (Date.now() - t0 > 60000) return reject(new Error('D did not become ready'));
          setTimeout(tick, 50);
        };
        tick();
      });
    },
    play() { need('play')(); },
    pause() { need('pause')(); },
    seek(t) { need('seekto')({ action: 'seekto', seekTime: t }); },
    setPeq(id) { const b = document.querySelector('#peqSeg [data-peq="' + id + '"]'); if (!b) throw new Error('no PEQ button ' + id); b.click(); },
    state() { const d = D(), el = d && d.el; return { ready: !!(el && d.sb && bufferedAhead() >= 2), paused: el ? el.paused : true, currentTime: el ? el.currentTime : null, duration: d && d.frames ? d.frames / 48000 : null, fmt: settings.fmt, mms: !!window.ManagedMediaSource, encoder: typeof AudioEncoder !== 'undefined' }; }
  };
})();

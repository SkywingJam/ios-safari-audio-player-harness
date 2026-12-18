/* Adapter: route A+ prototype (harness/pages/prototypes/index.html), injected by the harness server.
   Settings come from the page URL query (seekMode=reload|direct|duck, pauseFlush=1|0, peq=off|A|B)
   and are written to the prototype's own localStorage key before its script runs. Transport goes
   through the prototype's Media Session handlers (exact seek targets), PEQ through its buttons. */
(function () {
  'use strict';
  const q = new URLSearchParams(location.search);
  const settings = { peq: q.get('peq') || 'A', seekMode: q.get('seekMode') || 'reload', duckMs: 500, fadeMs: 15, xfadeMs: 40, curve: 'linear', hint: 'playback', autoRecover: true, track: 0, rate: 1, pauseFlush: q.get('pauseFlush') !== '0', rewindMs: 0, settleMs: 40 };
  try { localStorage.setItem('proto.player.settings', JSON.stringify(settings)); } catch (e) {}
  const handlers = {};
  // Patch the prototype: Safari ignores an own-property override on navigator.mediaSession.
  if (window.MediaSession && MediaSession.prototype.setActionHandler) {
    const orig = MediaSession.prototype.setActionHandler;
    MediaSession.prototype.setActionHandler = function (k, fn) { handlers[k] = fn; try { return orig.call(this, k, fn); } catch (e) {} };
  }
  const OrigAudio = window.Audio;
  let el = null;
  window.Audio = function () { const a = new OrigAudio(...arguments); el = a; return a; };
  window.Audio.prototype = OrigAudio.prototype;
  const need = (k) => { if (!handlers[k]) throw new Error('prototype has not registered Media Session handler ' + k); return handlers[k]; };
  window.playerControl = {
    version: 1,
    capabilities: { peq: true, profiles: ['off', 'A', 'B'] },
    pageReady() { const b = document.getElementById('unlockBtn'); return !!(b && !b.disabled); },
    load() {
      document.getElementById('unlockBtn').click();
      return new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
          if (document.getElementById('unlock').hidden && el && el.readyState >= 3) return resolve();
          if (Date.now() - t0 > 15000) return reject(new Error('A+ did not become ready'));
          setTimeout(tick, 50);
        };
        tick();
      });
    },
    play() { need('play')(); },
    pause() { need('pause')(); },
    seek(t) { need('seekto')({ action: 'seekto', seekTime: t }); },
    setPeq(id) { const b = document.querySelector('#peqSeg [data-peq="' + id + '"]'); if (!b) throw new Error('no PEQ button ' + id); b.click(); },
    state() { return { ready: !!(el && document.getElementById('unlock').hidden && el.readyState >= 3), paused: el ? el.paused : true, currentTime: el ? el.currentTime : null, duration: el ? el.duration : null }; }
  };
})();

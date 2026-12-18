/* Player harness: lock-screen agent (see README, "锁屏场景").

   Two parts:
   - hooks (installed as soon as this script runs, before the page's own scripts when the harness
     injects it): visibility / pagehide / pageshow / freeze / resume, every HTMLMediaElement.play()
     call and whether its promise was rejected, media element events, ManagedMediaSource lifecycle and
     startstreaming / endstreaming, Media Session action handler calls (handlers are wrapped when the
     page registers them; the page's code is not changed), mediaSession.playbackState / metadata;
   - window.__rphLockAgent(schedule, pushUrl, lsKey, meta): runs the commands of `schedule` on the
     page's own timers, counted from the moment the page becomes hidden (the phone locked); 1 s ticks
     with the player's state; everything mirrored to localStorage and pushed to pushUrl every 2 s.

   Opened with ?rphlock=1 in an ordinary (not automated) tab, the page bootstraps itself: it loads the
   test tone (or a playlist), shows a big start button, and playback starts from the user's own tap.
   Nothing here reports playback quality: the page log says what the page did, not what was heard. */
(function () {
  'use strict';
  if (window.__rphLockLoaded) return;
  window.__rphLockLoaded = true;
  const now = () => performance.timeOrigin + performance.now();
  const H = window.__rphLockHooks = { t0: now(), vis: [], plays: [], media: [], mms: [], session: [], errors: [] };
  const cap = (arr, x, max = 4000) => { if (arr.length < max) arr.push(x); };

  // ---- hooks ----
  H.vis.push({ t: now(), dn: Date.now(), s: document.visibilityState });
  const visEv = (s) => () => { cap(H.vis, { t: now(), dn: Date.now(), s: s || document.visibilityState }); if (H.onVis) H.onVis(s || document.visibilityState); };
  document.addEventListener('visibilitychange', visEv(null));
  window.addEventListener('pagehide', visEv('pagehide'));
  window.addEventListener('pageshow', visEv('pageshow'));
  document.addEventListener('freeze', visEv('freeze'));
  document.addEventListener('resume', visEv('resume'));
  window.addEventListener('error', (e) => cap(H.errors, { t: now(), msg: String(e.message) }));
  window.addEventListener('unhandledrejection', (e) => cap(H.errors, { t: now(), msg: 'unhandled rejection: ' + String(e.reason && e.reason.message || e.reason) }));

  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const rec = { t: now(), vis: document.visibilityState, ct: this.currentTime, src: (this.currentSrc || '').slice(0, 60) };
    cap(H.plays, rec);
    let p;
    try { p = origPlay.apply(this, arguments); } catch (e) { rec.err = 'threw ' + e.name + ': ' + e.message; throw e; }
    if (p && typeof p.then === 'function') p.then(() => { rec.resolved = now(); }, (e) => { rec.err = (e && e.name) + ': ' + (e && e.message); rec.rejected = now(); });
    return p;
  };
  for (const ev of ['play', 'playing', 'pause', 'waiting', 'stalled', 'suspend', 'ended', 'error', 'emptied', 'abort', 'seeking', 'seeked', 'canplay', 'loadstart', 'durationchange', 'ratechange'])
    // t = dispatch time; et = the event's own timestamp (when it was created, which can be earlier if the
    // page was suspended and the event delivered on wake); dn = Date.now at dispatch
    document.addEventListener(ev, (e) => { if (e.target instanceof HTMLMediaElement) cap(H.media, { t: now(), et: e.timeStamp ? performance.timeOrigin + e.timeStamp : null, dn: Date.now(), ev, ct: e.target.currentTime, rs: e.target.readyState, paused: e.target.paused, vis: document.visibilityState }); }, true);

  // ManagedMediaSource (and MediaSource): lifecycle and streaming hints, without changing behaviour
  for (const name of ['ManagedMediaSource', 'MediaSource']) {
    const Orig = window[name];
    if (typeof Orig !== 'function') continue;
    const Wrapped = class extends Orig {
      constructor(...a) {
        super(...a);
        const id = H.mms.filter((x) => x.ev === 'created').length + 1;
        this.__rphId = id; H.lastMms = this;
        cap(H.mms, { t: now(), ev: 'created', kind: name, id, vis: document.visibilityState });
        for (const ev of ['sourceopen', 'sourceended', 'sourceclose', 'startstreaming', 'endstreaming'])
          this.addEventListener(ev, () => cap(H.mms, { t: now(), ev, kind: name, id, streaming: this.streaming, vis: document.visibilityState }));
      }
    };
    try { Object.defineProperty(Wrapped, 'name', { value: name }); window[name] = Wrapped; } catch (e) { cap(H.errors, { t: now(), msg: 'cannot wrap ' + name + ': ' + e.message }); }
  }

  // Media Session: wrap handlers as the page registers them; record metadata and playbackState changes
  const ms = navigator.mediaSession;
  if (ms && typeof ms.setActionHandler === 'function') {
    const origSet = ms.setActionHandler.bind(ms);
    ms.setActionHandler = (action, handler) => {
      cap(H.session, { t: now(), ev: 'register', action, set: !!handler });
      return origSet(action, handler ? function (details) {
        cap(H.session, { t: now(), dn: Date.now(), ev: 'action', action, seekTime: details && details.seekTime, fastSeek: details && details.fastSeek, vis: document.visibilityState });
        if (H.push) H.push();
        return handler.apply(this, arguments);
      } : handler);
    };
    try {
      const proto = Object.getPrototypeOf(ms);
      for (const prop of ['playbackState', 'metadata']) {
        const d = Object.getOwnPropertyDescriptor(proto, prop);
        if (d && d.set) Object.defineProperty(ms, prop, { configurable: true, get() { return d.get.call(ms); }, set(v) { cap(H.session, { t: now(), ev: 'set', prop, value: prop === 'metadata' ? (v && v.title) || null : v }); d.set.call(ms, v); } });
      }
      if (typeof ms.setPositionState === 'function') { const o = ms.setPositionState.bind(ms); let n = 0; ms.setPositionState = (st) => { if (++n % 10 === 1) cap(H.session, { t: now(), ev: 'positionState', st }); return o(st); }; }
    } catch (e) { cap(H.errors, { t: now(), msg: 'mediaSession props: ' + e.message }); }
  } else cap(H.session, { t: now(), ev: 'no mediaSession API' });

  // ---- agent: schedule on the page's own timers, ticks, mirror and push ----
  window.__rphLockAgent = function (schedule, pushUrl, lsKey, meta) {
    const R = window.__rph;
    if (R.lock) return true;
    const L = R.lock = { meta: meta || null, hiddenAt: null, vis: H.vis, ticks: [], plays: H.plays, media: H.media, mms: H.mms, session: H.session, hookErrors: H.errors, cmds: [], pushes: 0, pushErrors: 0 };
    const el = () => document.querySelector('audio,video');
    const st = () => {
      const o = {};
      try { const s = window.playerControl.state(); Object.assign(o, { ct: s.currentTime, paused: s.paused, ready: s.ready, peq: s.peq, track: s.track ?? s.index, dur: s.duration, ...(s.ended !== undefined ? { ended: s.ended } : {}), ...(s.status !== undefined ? { status: s.status } : {}) }); } catch (e) { o.err = String(e); }
      // the engine's own element (not in the document) when the page exposes it (demo: window.__player):
      // its clock and WebKit's decoded-audio byte counter, which keeps rising only while WebKit actually
      // decodes for output (tells "WebKit rendered nothing" from "the AirPlay sender sent nothing")
      const m = el() || (window.__player && window.__player.el) || null;
      if (m) Object.assign(o, { rs: m.readyState, elPaused: m.paused, elCt: m.currentTime, ...(typeof m.webkitAudioDecodedByteCount === 'number' ? { adb: m.webkitAudioDecodedByteCount } : {}) });
      // variant C's keep-alive context (engine field keepCtx): state, output latency, its clock
      try { const k = window.__player && window.__player.keepCtx; if (k && k.ctx) Object.assign(o, { ctxState: k.ctx.state, ctxOut: k.ctx.outputLatency, ctxT: +k.ctx.currentTime.toFixed(3) }); } catch (e) {}
      if (H.lastMms) Object.assign(o, { mmsStreaming: H.lastMms.streaming, mmsState: H.lastMms.readyState });
      if (navigator.mediaSession) o.msState = navigator.mediaSession.playbackState;
      return o;
    };
    const save = () => { try { localStorage.setItem(lsKey, JSON.stringify({ t: now(), log: R.log, errors: R.errors, lock: L })); L.saved = (L.saved || 0) + 1; } catch (e) { L.saveErr = String(e); } };
    // the page's own trace (playerControl.trace(), e.g. the engine's trackchange / gap / peq.deferred /
    // drain / play.error), collected incrementally so nothing is lost to the trace's own size limit
    L.trace = []; const seenTrace = new WeakSet();
    const grabTrace = () => { try { const tr = window.playerControl.trace && window.playerControl.trace(); if (!Array.isArray(tr)) return; for (const e of tr) if (e && typeof e === 'object' && !seenTrace.has(e)) { seenTrace.add(e); if (L.trace.length < 6000) L.trace.push({ ...e, tPage: e.t != null ? performance.timeOrigin + e.t : null }); } } catch (e) { L.traceErr = String(e); } };
    L.grabTrace = grabTrace;
    const push = H.push = () => { grabTrace(); L.pushes++; try { fetch(pushUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ t: now(), log: R.log, errors: R.errors, lock: L }) }).catch(() => { L.pushErrors++; }); } catch (e) { L.pushErrors++; } };
    let seq = 1000;
    const runCmd = (c) => {
      const s = st(), ct = s.ct || 0;
      let args = [];
      if (c.type === 'seek') {
        let to = c.rel === 'deep' ? ((s.track || 0) >= 2 ? 6340 : ct + 45) : c.rel === 'near' ? ct + 6 : c.rel === 'plus' ? ct + c.delta : c.rel === 'far45' ? ct + 45 : c.rel === 'far' ? (ct < 60 ? ct + 40 : ct - 40) : c.rel === 'start' ? 10 : c.rel === 'fromEnd' ? (s.dur || 0) - c.back : c.to;
        if (s.dur && to > s.dur - 5 && c.rel !== 'fromEnd') to = Math.max(0, s.dur - 5);   // stay inside the current track
        if (to > 115 && to < 127) to = 128;
        args = [+to.toFixed(3)];
      } else if (c.type === 'setPeq') { const cyc = { A: 'B', B: 'C', C: 'A' }; L.peq = cyc[L.peq || 'A'] || 'B'; args = [L.peq]; }
      if (c.type === 'mark') { L.cmds.push({ i: c.i, label: c.label, type: 'mark', t: now(), due: L.hiddenAt + c.at * 1000, lateMs: Math.round(now() - (L.hiddenAt + c.at * 1000)), vis: document.visibilityState, before: s }); save(); push(); return; }
      R.next = { seq: ++seq, type: c.type, args };
      R.go();
      const rec = R.log[R.log.length - 1];
      L.cmds.push({ i: c.i, label: c.label, seq, type: c.type, args, t: rec.t, due: L.hiddenAt + c.at * 1000, lateMs: Math.round(rec.t - (L.hiddenAt + c.at * 1000)), vis: document.visibilityState, before: s });
      const my = seq;
      setTimeout(() => { const x = L.cmds.find((y) => y.seq === my); if (x) { x.after1s = st(); x.after1sAt = now(); } push(); }, 1000);
      setTimeout(() => { const x = L.cmds.find((y) => y.seq === my); if (x) { x.after5s = st(); x.after5sAt = now(); } save(); }, 5000);
      save(); push();
    };
    const due = () => { if (L.hiddenAt === null) return; const t = now(); for (const c of schedule) if (!c.done && t >= L.hiddenAt + c.at * 1000) { c.done = true; runCmd(c); } };
    const arm = () => { if (L.hiddenAt !== null) return; L.hiddenAt = now(); for (const c of schedule) setTimeout(due, c.at * 1000 + 5); };
    L.arm = arm;   // dry runs only: start the schedule without locking
    H.onVis = (s) => { if (s === 'hidden' && L.hiddenAt === null) arm(); save(); push(); };
    setInterval(() => { L.ticks.push({ t: now(), dn: Date.now(), vis: document.visibilityState, ...st() }); due(); save(); if (L.ticks.length % 2 === 0) push(); }, 1000);
    L.done = () => schedule.every((c) => c.done);
    if (document.visibilityState === 'hidden') arm();
    save(); push();
    return true;
  };

  // ---- ordinary-tab bootstrap (?rphlock=1&rphname=...&rphplan=v2|v1&rphlong=0|1&rphplaylist=/media/0,/media/1) ----
  const q = new URLSearchParams(location.search);
  if (!q.get('rphlock')) return;
  // v2 (default): risk from low to high, so the step after which the page gets suspended is visible:
  // continuous play (no commands), automatic next track (the page's own playlist, around +320 s),
  // seeks, a window for the user's own lock-screen controls, and last the operations that stop playback.
  const V2 = [
    { at: 300, type: 'mark', label: '连续播放 5 分钟结束（期间无命令）' },
    { at: 345, type: 'seek', rel: 'near', label: '跳转（近）' },
    { at: 355, type: 'seek', rel: 'far', label: '跳转（远）' },
    { at: 370, type: 'mark', label: '锁屏界面手动操作窗口开始（暂停、约 5 s 后播放、拖进度条）' },
    { at: 430, type: 'mark', label: '手动操作窗口结束' },
    { at: 440, type: 'pause', label: '暂停（定时器）' },
    { at: 442, type: 'play', label: '2 s 后恢复（定时器）' },
    { at: 452, type: 'pause', label: '暂停（定时器）' },
    { at: 482, type: 'play', label: '30 s 后恢复（定时器）' },
    { at: 492, type: 'pause', label: '结束' }
  ];
  const V1 = [
    { at: 30, type: 'seek', rel: 'near', label: '跳转（近）' },
    { at: 40, type: 'seek', rel: 'far', label: '跳转（远）' },
    { at: 50, type: 'setPeq', label: 'PEQ 切换', peqOnly: true },
    { at: 60, type: 'pause', label: '暂停' },
    { at: 62, type: 'play', label: '2 s 后恢复' },
    { at: 72, type: 'pause', label: '暂停' },
    { at: 102, type: 'play', label: '30 s 后恢复' },
    ...(q.get('rphlong') === '1' ? [{ at: 112, type: 'seek', rel: 'start', label: '跳到 10 s（5 分钟连续播放开始）' }, { at: 412, type: 'pause', label: '结束' }] : [{ at: 112, type: 'pause', label: '结束' }])
  ];
  // v3 (2026-11-16, engine with playlist + Media Session): continuous play through two automatic track
  // switches, a timer-driven PEQ change while hidden (the engine should defer it), then the user's own
  // lock-screen controls (prompted by the harness operator; the page records when they happen)
  const V3 = [
    { at: 300, type: 'setPeq', label: 'PEQ 切换（定时器；页面在后台，引擎应推迟）', peqOnly: true },
    { at: 590, type: 'mark', label: '用户锁屏界面操作开始（暂停、1 分钟后播放、拖进度、下一首、暂停、5 分钟后播放）' }
  ];
  // v4 (engine keep-alive while paused): no timer commands at all; every step is the user's own
  // lock-screen control, prompted by the harness operator; the page records what arrives and when
  const V4 = [{ at: 20, type: 'mark', label: '锁屏 20 s：之后全部是用户在锁屏界面的操作' }];
  // lsoak (unattended lock-screen soak, about 30 min after the lock): uninterrupted play across the
  // automatic switches, then timer-driven seeks and pauses; the user just locks, leaves, and unlocks later
  const VLSOAK = [
    { at: 600, type: 'seek', rel: 'near', label: '跳转（近，定时器）' },
    { at: 900, type: 'pause', label: '暂停（定时器）' },
    { at: 903, type: 'play', label: '3 s 后恢复（定时器）' },
    { at: 1200, type: 'pause', label: '暂停（定时器）' },
    { at: 1260, type: 'play', label: '60 s 后恢复（定时器）' },
    { at: 1500, type: 'seek', rel: 'far45', label: '跳转（远，+45 s，定时器）' },
    { at: 1800, type: 'mark', label: '30 分钟：时间表结束，之后照常播放直到解锁' }
  ];
  // lsoakpcm: as lsoak, but the far seek goes deep into the long file (track 3: local 6340 s = source 7000 s)
  const VLSOAKPCM = VLSOAK.map((c) => (c.rel === 'far45' ? { ...c, rel: 'deep', label: '深处跳转（长文件内 2 小时附近，定时器）' } : c));
  // lsoakpcm + rphnight=1: overnight (2026-11-16), most important first, riskiest last: 25 min of
  // uninterrupted play across both switches, then near seek, 3 s and 60 s pauses, a seek 300 s ahead (past
  // the ~150 s buffered) in the long file, the deep seek to local 6340 s, a far seek back to 3600 s, then
  // uninterrupted play to the end of the long file (about 2 h 55 min after the lock) or the unlock
  const VLNIGHT = [
    { at: 1500, type: 'seek', rel: 'near', label: '跳转（近，定时器）' },
    { at: 1620, type: 'pause', label: '暂停（定时器）' },
    { at: 1623, type: 'play', label: '3 s 后恢复（定时器）' },
    { at: 1740, type: 'pause', label: '暂停（定时器）' },
    { at: 1800, type: 'play', label: '60 s 后恢复（定时器）' },
    { at: 1920, type: 'seek', rel: 'plus', delta: 300, label: '跳转（+300 s，已缓冲范围之外，长文件内，定时器）' },
    { at: 2100, type: 'seek', rel: 'deep', label: '深处跳转（长文件内 6340 s，定时器）' },
    { at: 3300, type: 'seek', to: 3600, label: '远距离后跳（长文件内 3600 s，定时器）' },
    { at: 3360, type: 'mark', label: '时间表结束，之后连续播放到曲终或解锁' }
  ];
  // lday (daytime, variant C, 2026-11-17): after the start-from-saved-position check (visible, before the
  // lock; rphstart/rphpre), unattended under the lock: the automatic switch into the long file, then
  // timer-driven near seek, pauses of 3 s, 60 s, 5 min, a seek while paused, a 9.5 min pause, a seek past
  // the buffered audio, a deep seek, and last a seek 120 s before the end of the playlist so it ends by
  // itself (ended / paused under the lock; the user's lock-screen ▶ and ⏮ come after, with the user there)
  const VLDAY = [
    { at: 600, type: 'seek', rel: 'near', label: '跳转（近，定时器）' },
    { at: 660, type: 'pause', label: '暂停（定时器）' },
    { at: 663, type: 'play', label: '3 s 后恢复（定时器）' },
    { at: 780, type: 'pause', label: '暂停（定时器）' },
    { at: 840, type: 'play', label: '60 s 后恢复（定时器）' },
    { at: 960, type: 'pause', label: '暂停（定时器）' },
    { at: 1260, type: 'play', label: '5 分钟后恢复（定时器）' },
    { at: 1380, type: 'pause', label: '暂停（定时器）' },
    { at: 1390, type: 'seek', rel: 'plus', delta: 120, label: '暂停中跳转 +120 s（定时器）' },
    { at: 1400, type: 'play', label: '暂停中跳转后恢复（定时器）' },
    { at: 1500, type: 'pause', label: '暂停（定时器）' },
    { at: 2070, type: 'play', label: '9.5 分钟后恢复（定时器）' },
    { at: 2190, type: 'seek', rel: 'plus', delta: 300, label: '跳转（+300 s，已缓冲范围之外，定时器）' },
    { at: 2400, type: 'seek', to: 2600, label: '深处跳转（长文件内 2600 s，定时器）' },
    { at: 3000, type: 'seek', rel: 'fromEnd', back: 120, label: '跳到列表末尾前 120 s（之后自然曲终）' },
    { at: 3200, type: 'mark', label: '曲终后：之后锁屏界面由用户操作（▶ 重播、⏮）' }
  ];
  // lps (minimal repro of the 2026-11-17 silence, variant C): under the lock, six cycles of pause, a seek
  // +60 s while paused, play 10 s later, 30 s of play; between them three control cycles without the seek
  // timings: 'A' = pause, 10 s, seek +60 s, 10 s, play (the 2026-11-17 failure); 'B' = pause, 3 s, seek
  // +60 s, 9 s, play (the engine thread's sequence); 'C' = control (pause, 13 s, play, no seek)
  const VLPS = [];
  for (let k = 0, at = 30; k < 9; k++) {
    const kind = ['A', 'B', 'C'][k % 3];
    const toSeek = kind === 'A' ? 10 : 3, toPlay = kind === 'A' ? 20 : kind === 'B' ? 12 : 13;
    VLPS.push({ at, type: 'pause', label: `周期 ${k + 1}（${kind === 'C' ? '对照' : '暂停中跳转 ' + kind}）：暂停` });
    if (kind !== 'C') VLPS.push({ at: at + toSeek, type: 'seek', rel: 'plus', delta: 60, label: '暂停中跳转 +60 s' });
    VLPS.push({ at: at + toPlay, type: 'play', label: '播放（' + (kind === 'C' ? '对照' : '跳转后') + '）' });
    at += 50;
  }
  VLPS.push({ at: 490, type: 'mark', label: '时间表结束' });
  const SCHEDULE = q.get('rphplan') === 'lps' ? VLPS : q.get('rphplan') === 'lday' ? VLDAY : q.get('rphplan') === 'lsoakpcm' && q.get('rphnight') === '1' ? VLNIGHT : q.get('rphplan') === 'lsoakpcm' ? VLSOAKPCM : q.get('rphplan') === 'lsoak' ? VLSOAK : q.get('rphplan') === 'v1' ? V1 : q.get('rphplan') === 'v3' ? V3 : ['v4', 'v5', 'v6'].includes(q.get('rphplan')) ? V4 : V2;
  const playlist = (q.get('rphplaylist') || '').split(',').filter(Boolean);
  const sid = Math.random().toString(36).slice(2, 10);
  const name = q.get('rphname') || location.pathname;
  const ready = () => window.__rph && window.playerControl && (!window.playerControl.pageReady || window.playerControl.pageReady()) && document.body;
  const btn = document.createElement('button');
  btn.id = 'rph-lock-start';
  btn.style.cssText = 'position:fixed;left:16px;right:16px;bottom:24px;height:120px;z-index:2147483647;font:bold 26px -apple-system,sans-serif;border:0;border-radius:18px;background:#888;color:#fff';
  btn.textContent = '载入中…';
  btn.disabled = true;
  let started = false;
  const boot = () => {
    if (!ready()) return setTimeout(boot, 200);
    document.body.appendChild(btn);
    const R = window.__rph, ctl = window.playerControl;
    const peq = !!(ctl.capabilities && ctl.capabilities.peq);
    const sched = SCHEDULE.filter((c) => peq || !c.peqOnly).map((c, i) => ({ ...c, i }));
    // a playlist goes to the page's own playlist entry if it has one (proposed: playerControl.loadPlaylist(urls));
    // pages that read the list from their own URL parameter just load the first track here
    // rphstart=<index>:<seconds>: nothing is loaded before the tap; the tap loads the playlist at that track
    // and position and plays the moment load() resolves (the trial page's start from a saved position,
    // iPhone report 16f83a42); rphpre=<s>,<s>,...: then, while still visible, seeks while playing to those
    // track positions 2.2-3 s apart, and only after them the button asks for the lock
    const startOpt = q.get('rphstart') ? (([i, t]) => ({ startIndex: +i, startAt: +t }))(q.get('rphstart').split(':')) : null;
    const pre = (q.get('rphpre') || '').split(',').filter(Boolean).map(Number);
    if (startOpt) { btn.disabled = false; btn.style.background = '#1a7f37'; btn.textContent = '开始（点后先别锁屏，等按钮提示）'; }
    else {
      if (playlist.length > 1 && typeof ctl.loadPlaylist === 'function') { R.next = { seq: 1, type: 'loadPlaylist', args: [playlist] }; R.go(); }
      else { R.next = { seq: 1, type: 'load', args: [playlist[0] || '/media/0'] }; R.go(); }
      const wait = () => { let s = null; try { s = ctl.state(); } catch (e) {} if (s && s.ready) { btn.disabled = false; btn.style.background = '#1a7f37'; btn.textContent = '开始（点后立刻按侧边键锁屏）'; } else setTimeout(wait, 300); };
      wait();
    }
    btn.addEventListener('click', () => {
      if (started || btn.disabled) return;
      started = true;
      window.__rphLockAgent(sched, '/rph-log', 'rph-lock-' + name + '-' + sid, { mode: 'ordinary tab', plan: q.get('rphplan') || 'v2', name, sid, ua: navigator.userAgent, peq, playlist, href: location.href, mediaSession: !!navigator.mediaSession, mms: typeof window.ManagedMediaSource === 'function' });
      if (startOpt) {
        R.next = { seq: 2, type: 'loadPlay', args: [playlist[0] || '/media/0', startOpt] }; R.go();   // inside the user's tap
        btn.style.background = '#b54708'; btn.textContent = '起播检查中，请保持屏幕亮着，先别锁屏（约 30 秒）';
        const L = R.lock, gaps = [2.5, 2.2, 2.8, 3];
        const t0 = now(); let prev = null, k = 0;
        const lockNow = () => { btn.style.background = '#b42318'; btn.textContent = '现在请按侧边键锁屏'; };
        const seekNext = () => {
          if (k >= pre.length) { L.preDone = now(); setTimeout(lockNow, 2000); return; }
          const to = pre[k];
          R.next = { seq: 10 + k, type: 'seek', args: [to] }; R.go();
          const rec = R.log[R.log.length - 1];
          L.cmds.push({ i: 'pre' + k, label: '起播检查：播放中跳到 ' + to + ' s', seq: 10 + k, type: 'seek', args: [to], t: rec.t, due: null, lateMs: null, vis: document.visibilityState, pre: true, before: (() => { try { const s = ctl.state(); return { ct: s.currentTime, paused: s.paused, track: s.index, dur: s.duration }; } catch (e) { return null; } })() });
          if (H.push) H.push();
          setTimeout(seekNext, gaps[k++ % gaps.length] * 1000);
        };
        // wait for a moving page clock (at most 10 s), then 3 s more, then the seeks
        const clk = setInterval(() => {
          let s = null; try { s = ctl.state(); } catch (e) {}
          const moving = s && !s.paused && prev !== null && s.currentTime > prev + 0.1;
          prev = s && !s.paused ? s.currentTime : null;
          if (moving || now() - t0 > 10000) { clearInterval(clk); L.preClock = { moving: !!moving, afterMs: Math.round(now() - t0), at: s ? s.currentTime : null }; setTimeout(seekNext, 3000); }
        }, 200);
      } else {
        R.next = { seq: 2, type: 'play', args: [] }; R.go();   // inside the user's tap
        const nVis = +(q.get('rphvis') || 0);
        if (!nVis) { btn.style.background = '#b42318'; btn.textContent = '已开始：请立刻按侧边键锁屏'; }
        else {
          // rphvis=N: N cycles of pause, seek +60 s while paused, play, with the page still visible, before
          // the button asks for the lock (same timings as the locked cycles A and B)
          btn.style.background = '#b54708'; btn.textContent = '亮屏检查中，请保持屏幕亮着，先别锁屏（约 ' + Math.round(10 + nVis * 45) + ' 秒）';
          const L = R.lock; let sq = 20;
          const cmd = (type, args, label) => { R.next = { seq: ++sq, type, args }; R.go(); const rec = R.log[R.log.length - 1]; let st0 = null; try { const s0 = ctl.state(); st0 = { ct: s0.currentTime, paused: s0.paused, track: s0.index, dur: s0.duration }; } catch (e) {} L.cmds.push({ i: 'vis' + sq, label, seq: sq, type, args, t: rec.t, due: null, lateMs: null, vis: document.visibilityState, pre: true, before: st0 }); if (H.push) H.push(); };
          const seekTo = () => { let s0 = null; try { s0 = ctl.state(); } catch (e) {} return [+(((s0 && s0.currentTime) || 0) + 60).toFixed(3)]; };
          let t = 10;
          for (let k = 0; k < nVis; k++) {
            const A = k % 2 === 0, toSeek = A ? 10 : 3, toPlay = A ? 20 : 12;
            setTimeout(() => cmd('pause', [], `亮屏周期 ${k + 1}：暂停`), t * 1000);
            setTimeout(() => cmd('seek', seekTo(), '亮屏：暂停中跳转 +60 s'), (t + toSeek) * 1000);
            setTimeout(() => cmd('play', [], '亮屏：播放（跳转后）'), (t + toPlay) * 1000);
            t += toPlay + 20;
          }
          setTimeout(() => { L.preDone = now(); btn.style.background = '#b42318'; btn.textContent = '现在请按侧边键锁屏'; }, t * 1000);
        }
      }
      let unlockedAt = null;
      const done = setInterval(() => {
        const L = R.lock; if (!L || !L.hiddenAt || document.visibilityState !== 'visible') return;
        if (!unlockedAt) { unlockedAt = Date.now(); btn.style.background = '#b54708'; btn.textContent = '已解锁，正在收尾（约 15 秒）'; }
        if (Date.now() - unlockedAt >= 15000) {
          clearInterval(done);
          L.grabTrace();
          L.endedByHarness = { t: now(), state: (() => { try { return ctl.state(); } catch (e) { return null; } })() };
          R.next = { seq: 3, type: 'pause', args: [] }; R.go();
          setTimeout(() => { L.afterEnd = (() => { try { return ctl.state(); } catch (e) { return null; } })(); if (H.push) H.push(); btn.style.background = '#444'; btn.textContent = '完成，可以后退'; }, 1500);
        }
      }, 1000);
    }, true);
  };
  boot();
})();

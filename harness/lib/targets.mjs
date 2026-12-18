// Pages the Mac runner can drive. `controls` documents what each target is for.
export const TARGETS = {
  'native': {
    url: '/h/native.html', peq: false, role: 'negative control',
    about: 'Plain <audio>, no Web Audio, currentTime written directly. Must not show stale audio after seeks or resumes.',
    notApplicable: ['peq.latency_ms', 'peq.silence_ms', 'peq.position_jumps']
  },
  'native-plain': {
    url: '/h/native-plain.html', peq: false, role: 'lock-screen control',
    about: 'Plain <audio> in the document with native controls; no Media Session action handlers (metadata only), so the system drives the element from the lock screen.',
    notApplicable: ['peq.latency_ms', 'peq.silence_ms', 'peq.position_jumps']
  },
  'aplus-direct': {
    url: '/proto/index.html?seekMode=direct&pauseFlush=0&peq=A', peq: true, role: 'positive control',
    about: 'Route A+ page with its "direct" seek mode and pause flush off: MediaElementSource capture, so WebKit 294248 should replay ~300 ms of old audio after seeks.'
  },
  'aplus': {
    url: '/proto/index.html?seekMode=reload&pauseFlush=1&peq=A', peq: true, role: 'report',
    about: 'Route A+ page with its defaults (load() rebuild on seek and on pause).'
  },
  'd-aac': {
    url: '/proto/d.html?fmt=aac&peq=A&peqMode=immediate', peq: true, role: 'baseline (report only)', needs: ['mms', 'encoder'],
    about: 'Route D page: JS PEQ -> WebCodecs AAC 256k -> fMP4 -> ManagedMediaSource -> <audio>.'
  },
  'd-fpcm': {
    url: '/proto/d.html?fmt=fpcm&peq=A&peqMode=immediate', peq: true, role: 'baseline (report only)', needs: ['mms'],
    about: 'Route D page with float PCM segments instead of AAC.'
  }
};

/**
 * A page outside the harness (e.g. the front-end engine's test page).
 *  page: a file path (served by the harness: its directory, or `root`, becomes /ext/) or an http(s) URL
 *        (served by someone else; the test tone is then passed to load() as an absolute URL with CORS)
 *  peq:  true/false to override the page's own playerControl.capabilities.peq
 */
import path from 'node:path';
import fs from 'node:fs';
export function externalTarget({ page, name, peq, root }) {
  if (/^https?:\/\//i.test(page)) return { name: name || 'ext', absUrl: page, external: true, peqOverride: peq, role: 'external' };
  const abs = path.resolve(page);
  if (!fs.existsSync(abs)) throw new Error('page not found: ' + abs);
  const r = path.resolve(root || path.dirname(abs));
  if (!(abs + path.sep).startsWith(r + path.sep) && abs !== r) throw new Error('page ' + abs + ' is not inside --page-root ' + r);
  const rel = path.relative(r, abs).split(path.sep).join('/');
  return { name: name || 'ext-' + path.basename(abs).replace(/\.[^.]+$/, ''), extRoot: r, url: '/ext/' + rel, page: abs, external: true, peqOverride: peq, role: 'external' };
}

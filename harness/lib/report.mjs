// Climbing-friendly output: one compact table per target (median / max over repeats, limit, tier,
// headroom) and the change against the previous different commit for the same target, judged
// against run-to-run noise. Deliberately no single overall score.
import fs from 'node:fs';
import { median } from './dsp.mjs';

/** Number of unmeasured events (or 1 for an unmeasured whole-run value) in one check result. */
export const missingOf = (c) => (c.missingEvents ? c.missingEvents.length : 0) || c.unmeasured || (c.status === 'fail' && (c.value === null || c.value === undefined) ? 1 : 0);

/** Per-run compact check values: {"id@tier": {v, s, l, m}} (value, status, limit, unmeasured events). */
export function compactChecks(sc) {
  const o = {};
  for (const c of sc.checks) o[c.id + '@' + c.tier] = { v: c.value ?? null, s: c.status, l: c.limit ?? null, m: missingOf(c), ...(c.tier === 'report' ? { sum: c.sum ?? null } : {}) };
  return o;
}

const floorFor = (id) => /_ms$/.test(id) ? 15 : /ppm$/.test(id) ? 20 : /^pops\.boundary/.test(id) ? 0.15 : 0.5;
const range = (a) => a.length ? Math.max(...a) - Math.min(...a) : 0;

/** Aggregate one target's runs (score objects) into rows. */
export function targetRows(scores) {
  const rows = new Map();
  for (const sc of scores) for (const c of sc.checks) {
    const k = c.id + '@' + c.tier;
    if (!rows.has(k)) rows.set(k, { id: c.id, tier: c.tier, agg: c.agg, values: [], sums: [], missing: [], statuses: [], limit: c.limit ?? null, kind: c.kind, baseline: c.baseline ? c.baseline.value : undefined, confirmed: c.confirmed, notes: new Set() });
    const r = rows.get(k);
    r.values.push(c.value ?? null); r.sums.push(c.sum ?? null); r.missing.push(missingOf(c)); r.statuses.push(c.status);
    if (c.limit !== undefined && c.limit !== null) r.limit = c.limit;
    if (c.note) r.notes.add(c.note);
  }
  return [...rows.values()].map((r) => {
    const v = r.values.filter((x) => typeof x === 'number');
    const abs = /absM/.test(r.id) || /pos_error/.test(r.id);
    const vv = abs ? v.map(Math.abs) : v;
    const pass = r.statuses.filter((s) => s === 'pass').length, na = r.statuses.filter((s) => s === 'n/a' || s === 'info').length;
    const worst = vv.length ? Math.max(...vv) : null;
    return {
      id: r.id, tier: r.tier, kind: r.kind, agg: r.agg, values: r.values, missingPerRun: r.missing, medianRaw: vv.length ? median(vv) : null, median: vv.length ? +median(vv).toFixed(1) : null, max: worst === null ? null : +worst.toFixed(1), range: +range(vv).toFixed(1),
      limit: r.limit, baseline: r.baseline, headroom: r.limit !== null && worst !== null ? +(r.limit - worst).toFixed(1) : null,
      runs: r.statuses.length, pass, fail: r.statuses.length - pass - na, na, status: r.tier === 'report' ? (r.statuses.includes('info') ? 'info' : 'n/a') : na === r.statuses.length ? 'n/a' : pass + na === r.statuses.length ? 'pass' : 'fail',
      ...(r.tier === 'report' ? { sums: r.sums, sumMax: r.sums.some((x) => typeof x === 'number') ? Math.max(...r.sums.filter((x) => typeof x === 'number')) : null } : {}),
      confirmed: r.confirmed, note: [...r.notes].join(' / ') || undefined
    };
  });
}

/** Previous different commit's lines for the same target/engine from runs.jsonl. */
export function previousLines(jsonlPath, { target, engine, commit, before, machine = null }) {
  if (!fs.existsSync(jsonlPath)) return null;
  // the same machine only (lines from before machines were recorded count as the MacBook's)
  const sameMachine = (x) => !machine || (x.machine || 'macbook') === machine || (!x.machine && !/mini/i.test(machine));
  const lines = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } })
    .filter((x) => x && x.mode === 'mac' && x.target === target && (x.engine || 'safari') === engine && x.checks && x.commit && x.commit !== commit && (!before || x.at < before) && sameMachine(x));
  if (!lines.length) return null;
  const last = lines[lines.length - 1].commit;
  return { commit: last, lines: lines.filter((x) => x.commit === last) };
}

/**
 * Attach deltas (better / worse / same) against previous lines. Lower is better for every check.
 * Only fully measured sides are compared; losing measurements counts as worse. The noise band comes
 * from the previous commit's spread (and a per-unit floor), so a noisy new run cannot widen it.
 */
export function attachDeltas(rows, prev) {
  if (!prev) return rows.map((r) => ({ ...r, delta: null }));
  return rows.map((r) => {
    const k = r.id + '@' + r.tier;
    const pAll = prev.lines.map((l) => l.checks[k] ? l.checks[k].v : undefined).filter((x) => x !== undefined);
    if (!pAll.length) return { ...r, delta: null };
    const pv = pAll.filter((x) => typeof x === 'number').map((x) => (/pos_error/.test(r.id) ? Math.abs(x) : x));
    // a run counts as incompletely measured if its value is missing or any of its events was unmeasured
    const curMissing = r.values ? r.values.filter((x, i) => typeof x !== 'number' || (r.missingPerRun && r.missingPerRun[i] > 0)).length : 0;
    const prevMissing = prev.lines.filter((l) => l.checks[k] && (typeof l.checks[k].v !== 'number' || (l.checks[k].m || 0) > 0)).length;
    const base = { prevCommit: prev.commit.slice(0, 7), prev: pv.length ? +median(pv).toFixed(1) : null, prevRuns: pAll.length, prevMissing, curMissing };
    if (curMissing / Math.max(1, r.values ? r.values.length : r.runs) > prevMissing / pAll.length) return { ...r, delta: { ...base, verdict: 'worse', why: 'fewer runs measured than before' } };
    if (curMissing || prevMissing || r.medianRaw === null || !pv.length) return { ...r, delta: { ...base, verdict: 'incomparable', why: 'unmeasured runs on one side' } };
    const pm = median(pv);
    const noise = Math.max(floorFor(r.id), range(pv), 0.1 * Math.abs(pm));
    const d = r.medianRaw - pm;   // unrounded; rounding is for display only
    return { ...r, delta: { ...base, change: +d.toFixed(1), noise: +noise.toFixed(1), verdict: d < -noise ? 'better' : d > noise ? 'worse' : 'same' } };
  });
}

/** Human-readable table (also printed to stderr). */
export function markdown(targets, meta) {
  const out = [`# verify --mac ${meta.at}`, '', `commit ${meta.commit ? meta.commit.slice(0, 7) : '?'}${meta.dirty ? ' (dirty)' : ''} · engine ${meta.engine} · seed ${meta.seed} · repeat ${meta.repeat}`, ''];
  if (meta.baseline) out.push('Native baseline (median of ' + meta.baseline.runs + ' run(s)): ' + Object.entries(meta.baseline.values).map(([k, v]) => k + ' ' + (v.median ?? v.perEvent)).join(', '), '');
  for (const [name, t] of Object.entries(targets)) {
    out.push(`## ${name}: ${t.okRuns}/${t.runs} runs ok${t.invalidRuns ? `, ${t.invalidRuns} invalid` : ''}${t.hiddenRuns ? `, page hidden in ${t.hiddenRuns} (PEQ and native-relative gates n/a there)` : ''}`, '');
    out.push('Per run the check value is its `agg` over that run\'s events; median / max are taken over the runs.', '', '| check | tier | agg | median | max | limit | headroom | runs pass | vs prev | note |', '|---|---|---|---|---|---|---|---|---|---|');
    for (const r of t.rows) {
      if (r.status === 'n/a') continue;
      const lim = r.tier === 'report' ? `pending; sum max ${r.sumMax ?? '—'}` : r.limit === null ? '—' : (r.kind === 'relative' ? `${r.limit} (native ${+(+r.baseline).toFixed(3)}+)` : r.limit);
      const dl = !r.delta ? '—' : r.delta.noise !== undefined ? `${r.delta.verdict} (${r.delta.prev}→${r.median}, ±${r.delta.noise})` : `${r.delta.verdict}: ${r.delta.why}`;
      out.push(`| ${r.id} | ${r.tier}${r.tier === 'report' ? '' : r.status === 'fail' ? ' ✗' : ' ✓'} | ${r.agg || ''} | ${r.median ?? '—'} | ${r.max ?? '—'} | ${lim} | ${r.headroom ?? (r.note ? 'n/m' : '—')} | ${r.pass}/${r.runs - r.na} | ${dl} | ${r.note ? r.note.slice(0, 90) : ''} |`);
    }
    out.push('');
  }
  return out.join('\n');
}

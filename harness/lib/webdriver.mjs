// Minimal W3C WebDriver client (safaridriver, or tools/wkdriver.swift for development).
export const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

export class WebDriver {
  constructor(base) { this.base = base.replace(/\/$/, ''); this.sid = null; }
  async req(method, path, body) {
    const r = await fetch(this.base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || (j.value && j.value.error)) { const e = new Error('WebDriver ' + method + ' ' + path + ': ' + (j.value ? (j.value.error + ': ' + j.value.message) : r.status)); e.wd = j.value; throw e; }
    return j.value;
  }
  async status() { return this.req('GET', '/status'); }
  async newSession(caps = { browserName: 'safari' }) {
    // Safari needs a moment to release the previous automation session.
    for (let i = 0; ; i++) {
      try { const v = await this.req('POST', '/session', { capabilities: { alwaysMatch: caps } }); this.sid = v.sessionId; this.caps = v.capabilities; return v; }
      catch (e) { if (i < 15 && /already paired|could not be used:\s*$/i.test(e.message)) { await new Promise((r) => setTimeout(r, 2000)); continue; } throw e; }
    }
  }
  s(p) { return '/session/' + this.sid + p; }
  navigate(url) { return this.req('POST', this.s('/url'), { url }); }
  execute(script, args = []) { return this.req('POST', this.s('/execute/sync'), { script, args }); }
  executeAsync(script, args = []) { return this.req('POST', this.s('/execute/async'), { script, args }); }
  async find(css) { const v = await this.req('POST', this.s('/element'), { using: 'css selector', value: css }); return v[ELEMENT]; }
  click(id) { return this.req('POST', this.s('/element/' + encodeURIComponent(id) + '/click'), {}); }
  setTimeouts(t) { return this.req('POST', this.s('/timeouts'), t); }
  minimize() { return this.req('POST', this.s('/window/minimize'), {}); }
  setRect(r) { return this.req('POST', this.s('/window/rect'), r); }
  /** Delete the session (closes its window). Resolves true when there is no session left. */
  async close() { if (!this.sid) return true; try { await this.req('DELETE', this.s('')); this.sid = null; return true; } catch (e) { return false; } }
}

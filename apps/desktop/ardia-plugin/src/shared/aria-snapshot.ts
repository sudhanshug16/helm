/**
 * Tags interactive / landmark elements with `data-helm-ref` handles and
 * returns a YAML-ish ARIA outline. Runs in the page.
 *
 * Skips content a user cannot see or reach: inert / aria-hidden subtrees,
 * closed `<dialog>`s, transparent elements, and fixed-position UI (slide-out
 * drawers) translated fully outside the viewport. Links carry a compact
 * `[href=...]` (relative for same-origin). Native `<select>`s carry their
 * current `[value=...]` (never of a card or code field) and a capped `[options=...]` list for the `select` action.
 */
export const SNAPSHOT_SCRIPT = `(() => {
  const interactive = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=switch],[role=combobox],[role=textbox],[contenteditable=true]';
  const structural = 'h1,h2,h3,h4,h5,h6,main,nav,header,footer,form,dialog,[role=dialog],[role=alert],label,p,li,img[alt]';
  const roleOf = (el) => el.getAttribute('role') || ({A:'link',BUTTON:'button',INPUT:(el.type==='checkbox'?'checkbox':el.type==='radio'?'radio':el.type==='submit'||el.type==='button'?'button':'textbox'),SELECT:'combobox',TEXTAREA:'textbox',SUMMARY:'button',H1:'heading',H2:'heading',H3:'heading',H4:'heading',H5:'heading',H6:'heading',MAIN:'main',NAV:'navigation',HEADER:'banner',FOOTER:'contentinfo',FORM:'form',DIALOG:'dialog',LABEL:'label',P:'paragraph',LI:'listitem',IMG:'img'})[el.tagName] || el.tagName.toLowerCase();
  const offscreen = (r) => r.right <= 0 || r.left >= innerWidth || r.bottom <= 0 || r.top >= innerHeight;
  const inFixed = (el) => { for (let n = el; n && n !== document.documentElement; n = n.parentElement) if (getComputedStyle(n).position === 'fixed') return true; return false; };
  const visible = (el) => {
    const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    if (!(r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0')) return false;
    if (el.closest('[inert], [aria-hidden="true"], dialog:not([open])')) return false;
    return !(offscreen(r) && inFixed(el));
  };
  const hrefOf = (el) => {
    if (el.tagName !== 'A' || !el.hasAttribute('href')) return '';
    const raw = el.getAttribute('href').trim();
    if (!raw || raw === '#' || /^javascript:/i.test(raw)) return '';
    let u; try { u = new URL(el.href); } catch { return ''; }
    const same = u.origin === location.origin && (u.protocol === 'http:' || u.protocol === 'https:');
    return (same ? u.pathname + u.search : u.href).slice(0, 120);
  };
  const buttonLabel = (el) => el.tagName === 'INPUT' && ['submit', 'reset', 'button'].includes(el.type) ? el.value : '';
  const nameOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder') || (el.labels && el.labels[0] && el.labels[0].innerText) || (el.tagName === 'SELECT' ? '' : el.innerText) || buttonLabel(el) || '').replace(/\\s+/g,' ').trim().slice(0,120);
  const optionText = (o) => ((o.label || o.textContent || '') + '').replace(/\\s+/g,' ').trim();
  const selectInfo = (el) => {
    let out = '';
    const all = Array.from(el.options || []);
    const current = all.find((o) => o.selected);
    const card = /(^|\\s)(one-time-code|cc-[a-z-]+)(\\s|$)/i.test(el.getAttribute('autocomplete') || '');
    if (current && !card) { const v = optionText(current) || current.value; if (v) out += ' [value=' + JSON.stringify(v.slice(0, 120)) + ']'; }
    const seen = new Set(), names = [];
    for (const o of all) { if (o.disabled) continue; const t = (optionText(o) || o.value || '').slice(0, 80); if (t && !seen.has(t)) { seen.add(t); names.push(t); } }
    if (!names.length) return out;
    let shown = [], len = 0;
    for (const t of names) { if (shown.length >= 20 || (shown.length && len + t.length + 2 > 280)) break; shown.push(t); len += t.length + 2; }
    const rest = names.length - shown.length;
    return out + ' [options=' + JSON.stringify(shown.join(', ') + (rest ? ', … (+' + rest + ' more)' : '')) + ']';
  };
  document.querySelectorAll('[data-helm-ref]').forEach(e => e.removeAttribute('data-helm-ref'));
  const lines = []; let n = 0;
  for (const el of document.querySelectorAll(interactive + ',' + structural)) {
    if (!visible(el)) continue;
    const isInteractive = el.matches(interactive);
    const name = nameOf(el);
    if (!isInteractive && !name) continue;
    let line = '- ' + roleOf(el) + (name ? ' ' + JSON.stringify(name) : '');
    if (isInteractive) { const ref = 'e' + (++n); el.setAttribute('data-helm-ref', ref); line += ' [ref=' + ref + ']'; }
    const href = hrefOf(el);
    if (href) line += ' [href=' + JSON.stringify(href) + ']';
    if (el.tagName === 'SELECT') line += selectInfo(el);
    if (el.tagName.match(/^H[1-6]$/)) line += ' [level=' + el.tagName[1] + ']';
    if (el.checked) line += ' [checked]';
    if (el.disabled) line += ' [disabled]';
    lines.push(line);
    if (lines.length >= 1500) break;
  }
  return lines.join('\\n');
})()`;

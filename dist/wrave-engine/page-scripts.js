/**
 * In-page JavaScript snippets shared by the CDP engine.
 * Each export is source text meant to be embedded in a Runtime.evaluate expression.
 */
/**
 * `function(sel) -> Element | null`
 * Resolves an element from:
 *   - "@12"            ref assigned by the last snapshot
 *   - "text:Sign in"   first visible, clickable element whose text / aria-label / placeholder matches
 *   - any CSS selector
 */
export const RESOLVE_FN = `function wraveLabel(e) {
  // An editable field is labelled by its aria-label / placeholder / title, never by what has been typed into it.
  const tag = e.tagName;
  const btnInput = tag === 'INPUT' && /^(button|submit|reset)$/i.test(e.type);
  const field = (tag === 'INPUT' && !btnInput) || tag === 'TEXTAREA' || tag === 'SELECT' || e.isContentEditable;
  const own = btnInput ? (e.value || '') : field ? '' : (e.innerText || '');
  return (own + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('placeholder') || e.getAttribute('aria-placeholder') || '') + ' ' + (e.getAttribute('title') || '') + ' ' + (e.getAttribute('alt') || '')).trim().replace(/\\s+/g, ' ').toLowerCase();
}
function wraveResolve(sel) {
  if (!sel) return null;
  if (sel.startsWith('@')) return document.querySelector('[data-wrave-ref="' + sel + '"]');
  if (/^text[:=]/i.test(sel)) {
    const q = sel.replace(/^text[:=]/i, '').trim().replace(/\\s+/g, ' ').toLowerCase();
    const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const clickable = Array.from(document.querySelectorAll('a, button, input, textarea, select, label, summary, [role], [onclick], [contenteditable="true"], [tabindex]')).filter(visible);
    const labels = new Map(clickable.map((e) => [e, wraveLabel(e)]));
    const exact = clickable.find((e) => labels.get(e) === q);
    if (exact) return exact;
    // Most specific (shortest label) element containing the text, so wrappers like role="main" never win.
    let best = null, bestLen = Infinity;
    for (const e of clickable) {
      const l = labels.get(e);
      if (l.includes(q) && l.length < bestLen) { best = e; bestLen = l.length; }
    }
    if (best) return best;
    return Array.from(document.querySelectorAll('body *')).filter((e) => e.children.length === 0 && visible(e)).find((e) => wraveLabel(e).includes(q)) || null;
  }
  try { return document.querySelector(sel); } catch (e) { throw new Error('Invalid selector: ' + sel); }
}`;
/**
 * `function(opts) -> { title, url, elements, total, truncated, scroll }`
 * Indexes visible interactive elements with fresh @refs (stale refs are cleared first so they never point at the wrong node).
 */
export const SNAPSHOT_FN = `function wraveSnapshot(opts) {
  opts = opts || {};
  const max = opts.maxElements || 80;
  const viewportOnly = !!opts.viewportOnly;
  const vh = window.innerHeight, vw = window.innerWidth;
  const tokens = String(opts.filter || '').toLowerCase().split(/s+/).filter(Boolean);

  if (opts.dismissDialogs) {
    const dismiss = ['not now', 'close', 'dismiss', 'no thanks', 'accept cookies', 'reject all', 'decline optional cookies', 'got it'];
    for (const btn of document.querySelectorAll('[role="dialog"] button, [aria-modal="true"] button, [role="dialog"] [role="button"], [aria-modal="true"] [role="button"]')) {
      const txt = (btn.innerText || '').trim().toLowerCase();
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      if (dismiss.includes(txt) || aria === 'close' || aria === 'dismiss') { try { btn.click(); } catch (e) {} }
    }
  }

  for (const old of document.querySelectorAll('[data-wrave-ref]')) old.removeAttribute('data-wrave-ref');

  const candidates = document.querySelectorAll('a[href], button, input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"], [onclick], [tabindex="0"]');
  const elements = [];
  let total = 0, refIdx = 1;
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const inView = rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
    if (viewportOnly && !inView) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.opacity === '0') continue;
    const tag = el.tagName.toLowerCase();
    const text = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').substring(0, 80);
    const ariaLabel = el.getAttribute('aria-label') || undefined;
    const placeholder = el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || undefined;
    const title = el.getAttribute('title') || undefined;
    if (!text && !placeholder && !ariaLabel && !title && tag === 'div' && el.querySelector('button, a, input, textarea')) continue;
    if (tokens.length) {
      const hay = (text + ' ' + (ariaLabel || '') + ' ' + (placeholder || '') + ' ' + (title || '') + ' ' + (el.getAttribute('name') || '') + ' ' + (el.value || '')).toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) continue;
    }
    total++;
    if (elements.length >= max) continue;
    const ref = '@' + (refIdx++);
    el.setAttribute('data-wrave-ref', ref);
    const item = {
      ref, tag,
      role: el.getAttribute('role') || (el.isContentEditable ? 'textbox' : undefined),
      type: el.getAttribute('type') || undefined,
      text: text || undefined, ariaLabel, placeholder, title,
      name: el.getAttribute('name') || undefined,
      href: tag === 'a' ? (el.getAttribute('href') || undefined) : undefined,
      box: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
      offscreen: inView ? undefined : true,
    };
    if (tag === 'input' || tag === 'textarea') {
      if (el.type === 'checkbox' || el.type === 'radio') item.checked = el.checked;
      else if (el.value && el.type !== 'password') item.value = String(el.value).substring(0, 60);
    }
    if (tag === 'select') {
      item.value = el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : '';
      item.options = Array.from(el.options).slice(0, 15).map((o) => o.text.trim());
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
    if (el.getAttribute('aria-checked')) item.checked = el.getAttribute('aria-checked') === 'true';
    if (el.getAttribute('aria-expanded')) item.expanded = el.getAttribute('aria-expanded') === 'true';
    elements.push(item);
  }
  window.__wraveRefSeq = refIdx - 1;
  const se = document.scrollingElement || document.documentElement;
  return {
    title: document.title,
    url: location.href,
    filter: opts.filter || undefined,
    elements,
    total,
    truncated: total > elements.length,
    scroll: { y: Math.round(se.scrollTop), height: Math.round(se.scrollHeight), viewport: vh },
  };
}`;
/**
 * `function(quietMs, maxMs) -> Promise<number>`
 * Resolves once the DOM has had no mutations for `quietMs`, or after `maxMs`. Returns elapsed ms.
 */
export const SETTLE_FN = `function wraveSettle(quietMs, maxMs) {
  return new Promise((resolve) => {
    const start = performance.now();
    let timer;
    const done = () => { obs.disconnect(); clearTimeout(timer); clearTimeout(hard); resolve(Math.round(performance.now() - start)); };
    const obs = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, quietMs); });
    obs.observe(document, { subtree: true, childList: true, characterData: true });
    timer = setTimeout(done, quietMs);
    const hard = setTimeout(done, maxMs);
  });
}`;
/**
 * `function(maxChars, sel) -> { title, url, text, truncated }`
 * Readable page text (or of one element), blank lines collapsed.
 */
export const TEXT_FN = `function wraveText(maxChars, sel) {
  const root = sel ? wraveResolve(sel) : document.body;
  if (!root) throw new Error('Element not found: ' + sel);
  let text = (root.innerText || root.textContent || '').replace(/[ \\t]+/g, ' ').replace(/\\n\\s*\\n+/g, '\\n').trim();
  const truncated = text.length > maxChars;
  if (truncated) text = text.substring(0, maxChars);
  return { title: document.title, url: location.href, text, truncated };
}`;
/**
 * `function(query, limit) -> { title, url, query, matches, total }`
 * Finds visible elements whose text / aria-label / placeholder / title / alt contains every word of `query`
 * (case-insensitive), maps each hit to its nearest clickable ancestor, ranks exact > prefix > contains
 * and on-screen first. New refs continue after the last snapshot's numbering, so earlier refs stay valid.
 */
export const FIND_FN = `function wraveFind(query, limit) {
  const q = String(query).toLowerCase().replace(/\\s+/g, ' ').trim();
  const tokens = q.split(' ').filter(Boolean);
  const vh = innerHeight, vw = innerWidth;
  const CLICKABLE = 'a[href], button, input, textarea, select, summary, label, [role="button"], [role="link"], [role="option"], [role="tab"], [role="menuitem"], [role="listitem"], [role="row"], [role="gridcell"], [role="treeitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="textbox"], [role="searchbox"], [role="combobox"], [contenteditable="true"], [onclick], [tabindex]';
  const attrs = (e) => [e.getAttribute('aria-label'), e.getAttribute('placeholder'), e.getAttribute('aria-placeholder'), e.getAttribute('title'), e.getAttribute('alt'), e.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(e.type) ? e.value : ''].filter(Boolean).join(' ');
  const isField = (e) => (e.tagName === 'INPUT' && !/^(button|submit|reset)$/i.test(e.type)) || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT' || e.isContentEditable;
  const norm = (t) => String(t || '').replace(/\\s+/g, ' ').trim();
  const hits = new Map();
  const all = document.body ? document.body.querySelectorAll('*') : [];
  let order = 0;
  for (const el of all) {
    order++;
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'svg') continue;
    let ownText = '';
    for (const n of el.childNodes) if (n.nodeType === 3) ownText += n.nodeValue;
    const interactive = el.matches(CLICKABLE);
    const label = norm((isField(el) ? '' : interactive ? (el.innerText || '') : ownText) + ' ' + attrs(el));
    if (!label || label.length > 300) continue;
    const lc = label.toLowerCase();
    if (!tokens.every((t) => lc.includes(t))) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.opacity === '0') continue;
    const target = (interactive ? el : el.closest(CLICKABLE)) || el;
    const tr = target.getBoundingClientRect();
    const inView = tr.bottom > 0 && tr.top < vh && tr.right > 0 && tr.left < vw;
    const score = (lc === q ? 30 : lc.startsWith(q) ? 20 : lc.includes(q) ? 12 : 6) + (inView ? 5 : 0) + (target !== el || interactive ? 3 : 0);
    const prev = hits.get(target);
    if (!prev || prev.score < score) hits.set(target, { target, score, order, matched: label, inView, rect: tr });
  }
  const ranked = Array.from(hits.values()).sort((a, b) => b.score - a.score || a.order - b.order);
  let seq = window.__wraveRefSeq || document.querySelectorAll('[data-wrave-ref]').length;
  const matches = ranked.slice(0, limit).map((h) => {
    const t = h.target;
    let ref = t.getAttribute('data-wrave-ref');
    if (!ref) { ref = '@' + (++seq); t.setAttribute('data-wrave-ref', ref); }
    const tg = t.tagName.toLowerCase();
    const text = norm(t.innerText || t.textContent).substring(0, 100);
    return {
      ref, tag: tg,
      role: t.getAttribute('role') || (t.isContentEditable ? 'textbox' : undefined),
      type: t.getAttribute('type') || undefined,
      text: text || undefined,
      ariaLabel: t.getAttribute('aria-label') || undefined,
      placeholder: t.getAttribute('placeholder') || t.getAttribute('aria-placeholder') || undefined,
      href: tg === 'a' ? (t.getAttribute('href') || undefined) : undefined,
      matched: h.matched !== text ? h.matched.substring(0, 100) : undefined,
      box: [Math.round(h.rect.x), Math.round(h.rect.y), Math.round(h.rect.width), Math.round(h.rect.height)],
      offscreen: h.inView ? undefined : true,
    };
  });
  window.__wraveRefSeq = seq;
  return { title: document.title, url: location.href, query: String(query), matches, total: ranked.length };
}`;
//# sourceMappingURL=page-scripts.js.map
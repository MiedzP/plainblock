const api = globalThis.browser ?? globalThis.chrome;
const F = globalThis.PBFilters;
const A = globalThis.PBAnalyze;
const $ = (id) => document.getElementById(id);

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) e.append(kid);
  return e;
}

let tab, host;
const store = {
  async get() {
    const s = await api.storage.local.get(['userFilters', 'disabledSites', 'autoLearnSites']);
    return { filters: s.userFilters || [], disabled: s.disabledSites || [], learn: s.autoLearnSites || [] };
  },
  async setFilters(filters) { await api.storage.local.set({ userFilters: filters }); await api.runtime.sendMessage({ type: 'sync' }); },
};

const relevant = (line) => {
  const p = F.parseLine(line);
  if (!p) return false;
  if (p.kind === 'cosmetic') return p.inc.some((d) => F.hostMatches(host, d));
  if (p.kind === 'network') {
    if (p.inc.some((d) => F.hostMatches(host, d))) return true;
    const m = /^\|\|([^/^*]+)/.exec(p.pattern);
    return !!m && F.hostMatches(host, m[1]);
  }
  return false;
};

async function renderRules() {
  const { filters } = await store.get();
  const list = $('rules');
  list.replaceChildren();
  const mine = filters.filter(relevant);
  $('norules').hidden = mine.length > 0;
  for (const line of mine) {
    list.append(h('li', {}, h('code', { text: line }), h('button', {
      title: 'Remove this rule', text: '✕',
      onclick: async () => { await store.setFilters((await store.get()).filters.filter((l) => l !== line)); api.tabs.reload(tab.id); window.close(); },
    })));
  }
  $('custom').value = filters.join('\n');
}

function status(msg) { $('status').textContent = msg || ''; }

function groupBlocked(blocked) {
  const cats = new Map();
  for (const b of blocked) {
    const cat = A.classifyUrl(b.url, b.type);
    let host2 = '';
    try { host2 = new URL(b.url).hostname; } catch { /* ignore */ }
    const c = cats.get(cat) || { n: 0, hosts: new Map() };
    c.n++;
    c.hosts.set(host2, (c.hosts.get(host2) || 0) + 1);
    cats.set(cat, c);
  }
  return [...cats.entries()].sort((a, b) => b[1].n - a[1].n);
}

function renderReport(dom, net) {
  const out = $('report');
  out.hidden = false;
  out.replaceChildren();
  const blocked = net.blocked || [];
  const popups = net.popups || [];

  // The page's resource list also contains requests we blocked, so only report a host as "got through"
  // if it was loaded more often than it was blocked.
  const blockedByHost = new Map();
  for (const b of blocked) {
    try { const k = new URL(b.url).hostname; blockedByHost.set(k, (blockedByHost.get(k) || 0) + 1); } catch { /* ignore */ }
  }
  const findings = (dom.findings || []).filter((f) => {
    if (f.kind !== 'thirdparty') return true;
    const nb = blockedByHost.get(f.selector) || 0;
    if (f.count <= nb) return false;
    f.count -= nb;
    return true;
  });

  // summary chips
  const byKind = new Map();
  for (const f of findings) byKind.set(f.kind, (byKind.get(f.kind) || 0) + (f.kind === 'popup' || f.kind === 'thirdparty' ? 1 : f.count));
  const chips = h('div', { class: 'chips' });
  chips.append(h('span', { class: 'chip' }, h('b', { text: String(blocked.length) }), ' requests blocked'));
  if (popups.length) chips.append(h('span', { class: 'chip' }, h('b', { text: String(popups.filter((p) => p.blocked).length) }), ` of ${popups.length} popups stopped`));
  for (const [k, n] of byKind) chips.append(h('span', { class: 'chip' }, h('b', { text: String(n) }), ' ' + A.KINDS[k].toLowerCase()));
  out.append(chips);

  // what the network layer already handled
  const cats = groupBlocked(blocked);
  if (cats.length) {
    out.append(h('h2', { text: 'Already handled by the network layer' }));
    const max = cats[0][1].n;
    const bars = h('div', { class: 'bars' });
    for (const [cat, c] of cats) {
      const top = [...c.hosts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k).join(', ');
      bars.append(h('div', { class: 'bar' }, h('span', { text: cat }), h('b', { text: String(c.n) }),
        h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${Math.max(4, (c.n / max) * 100)}%` })),
        h('div', { class: 'hosts', text: top })));
    }
    out.append(bars);
  }

  // what is still visible
  out.append(h('h2', { text: findings.length ? 'Still on the page' : 'Nothing ad-like left on the page' }));
  const boxes = [];
  for (const f of findings) {
    const apply = f.applicable && f.filters && f.filters.length;
    const box = h('input', { type: 'checkbox' });
    box.checked = !!apply && f.confidence !== 'low' && !f.fragile;
    box.disabled = !apply;
    boxes.push([box, f]);
    const row = h('div', { class: 'finding' },
      box,
      h('div', {}, h('div', { class: 't', text: `${f.label}${f.count > 1 ? ` ×${f.count}` : ''}` }), h('code', { text: f.kind === 'popup' || f.kind === 'thirdparty' ? f.selector : f.selector })),
      h('span', { class: 'badge ' + f.confidence, text: f.confidence }),
      h('div', { class: 'meta', text: [f.note, f.fragile ? 'selector may break when the page changes' : '', f.samples[0]].filter(Boolean).join(' · ') }));
    if (f.applicable && f.kind !== 'popup' && f.kind !== 'thirdparty') {
      row.addEventListener('mouseenter', () => api.tabs.sendMessage(tab.id, { type: 'highlight', selector: f.selector }).catch(() => {}));
    }
    out.append(row);
  }

  if (boxes.some(([b]) => !b.disabled)) {
    const btn = h('button', { class: 'primary', text: 'Apply selected rules' });
    btn.addEventListener('click', async () => {
      const lines = [];
      for (const [b, f] of boxes) if (b.checked && !b.disabled) lines.push(...f.filters);
      const valid = [...new Set(lines)].filter((l) => { const p = F.parseLine(l); return p && p.kind !== 'unsupported' && !p.unsupported; });
      if (!valid.length) { status('Nothing to apply.'); return; }
      const cur = (await store.get()).filters;
      const add = valid.filter((l) => !cur.includes(l));
      await store.setFilters(cur.concat(add));
      // instant feedback for plain hide rules
      const css = add.map((l) => F.parseLine(l)).filter((p) => p && p.kind === 'cosmetic' && !p.proc && !p.exception)
        .flatMap((p) => F.splitSelectorList(p.selector)).map((s) => s + '{display:none!important}').join('\n');
      if (css) { try { await api.scripting.insertCSS({ target: { tabId: tab.id }, css, origin: 'USER' }); } catch { /* ignore */ } }
      status(`Applied ${add.length} rule${add.length === 1 ? '' : 's'}. Reload the page for network and popup rules.`);
      await renderRules();
    });
    out.append(h('div', { class: 'apply' }, btn));
  }
}

async function analyze() {
  status('Scanning…');
  $('analyze').disabled = true;
  try {
    const [net, dom] = await Promise.all([
      api.runtime.sendMessage({ type: 'tabInfo', tabId: tab.id }),
      api.tabs.sendMessage(tab.id, { type: 'analyze' }).catch(() => null),
    ]);
    if (!dom || dom.error) { status('Could not scan this page. Reload it once so the extension can attach, then try again.'); return; }
    status(`Scanned ${dom.stats.scanned} elements.`);
    renderReport(dom, net || { blocked: [], popups: [] });
  } finally { $('analyze').disabled = false; }
}

(async () => {
  [tab] = await api.tabs.query({ active: true, currentWindow: true });
  try {
    const u = new URL(tab.url);
    if (!/^https?:$/.test(u.protocol)) throw new Error('not web');
    host = u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    $('host').textContent = 'Not available on this page';
    $('main').hidden = true; $('on').disabled = true;
    return;
  }
  $('host').textContent = host;
  const s = await store.get();
  const off = s.disabled.some((d) => F.hostMatches(host, d));
  $('on').checked = !off;
  $('sub').textContent = off ? 'Blocking is off here' : 'Blocking is on';
  $('learn').checked = s.learn.some((d) => F.hostMatches(host, d));
  await renderRules();

  $('on').addEventListener('change', async () => {
    const cur = await store.get();
    const set = new Set(cur.disabled);
    if ($('on').checked) { for (const d of [...set]) if (F.hostMatches(host, d)) set.delete(d); } else set.add(host);
    await api.storage.local.set({ disabledSites: [...set] });
    await api.runtime.sendMessage({ type: 'sync' });
    api.tabs.reload(tab.id);
    window.close();
  });
  $('learn').addEventListener('change', async () => {
    const cur = await store.get();
    const set = new Set(cur.learn);
    if ($('learn').checked) set.add(host); else for (const d of [...set]) if (F.hostMatches(host, d)) set.delete(d);
    await api.storage.local.set({ autoLearnSites: [...set] });
    status($('learn').checked ? 'Auto-learn on. Reload the site; rules appear a few seconds after it loads.' : 'Auto-learn off.');
  });
  $('analyze').addEventListener('click', analyze);
  $('saveCustom').addEventListener('click', async () => {
    const lines = $('custom').value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const bad = lines.filter((l) => { const p = F.parseLine(l); return p && (p.kind === 'unsupported' || p.unsupported); });
    await store.setFilters(lines);
    $('customMsg').textContent = bad.length ? `Saved. ${bad.length} line${bad.length === 1 ? ' uses' : 's use'} unsupported syntax and will be ignored.` : 'Saved.';
    await renderRules();
  });
})();

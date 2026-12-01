// Plainblock service worker / event page.
// Responsibilities: cosmetic rule lookup for pages, popup blocking, user filters -> dynamic rules,
// per-site on/off, and collecting what was blocked on each tab (for Analyze).
if (typeof importScripts === 'function') { try { importScripts('lib/filters.js'); } catch (e) { console.error(e); } }

const api = globalThis.browser ?? globalThis.chrome;
const F = globalThis.PBFilters;
const SHARDS = 64;

// ---------- lazy data ----------
const once = (fn) => { let p; return () => (p ||= fn()); };
const getJSON = async (p) => (await fetch(api.runtime.getURL(p))).json();
const loadGeneric = once(() => getJSON('data/generic.json'));
const loadEntities = once(() => getJSON('data/entities.json'));
const loadFlags = once(async () => {
  const d = await getJSON('data/flags.json');
  return { noCosmetic: new Set(d.noCosmetic), noGeneric: new Set(d.noGeneric) };
});
const loadPopups = once(async () => {
  const d = await getJSON('data/popups.json');
  return {
    domains: new Set(d.domains), allow: new Set(d.allowDomains),
    rules: d.rules.map((r) => ({ ...r, re: r.re ? new RegExp(r.re, 'i') : null })),
  };
});
const shardCache = new Map();
const loadShard = (n) => { if (!shardCache.has(n)) shardCache.set(n, getJSON(`data/specific-${n}.json`)); return shardCache.get(n); };

// ---------- user state ----------
let userState = null;
async function loadUser() {
  if (userState) return userState;
  const s = await api.storage.local.get(['userFilters', 'disabledSites', 'autoLearnSites']);
  const st = {
    filters: s.userFilters || [], disabled: s.disabledSites || [], learn: s.autoLearnSites || [],
    cosmetic: [], network: [], popupHosts: new Set(), popupAllow: new Set(), popupRules: [],
  };
  for (const line of st.filters) {
    const p = F.parseLine(line);
    if (!p) continue;
    if (p.kind === 'cosmetic') st.cosmetic.push(p);
    else if (p.kind === 'network') {
      if (p.popup) {
        const r = F.popupRule(p);
        if (r.host) (r.allow ? st.popupAllow : st.popupHosts).add(r.host);
        else if (r.rule) st.popupRules.push({ ...r.rule, re: r.rule.re ? new RegExp(r.rule.re, 'i') : null });
      } else st.network.push(p);
    }
  }
  userState = st;
  return st;
}
api.storage.onChanged.addListener((_c, area) => { if (area === 'local') userState = null; });

// ---------- cosmetic lookup ----------
async function siteRules(host) {
  const hide = [], proc = [], exc = new Set();
  const take = (rule) => {
    const [sel, fl, x] = rule;
    if (x && x.some((d) => F.hostMatches(host, d))) return;
    if (fl & 2) exc.add(sel); else if (fl & 1) proc.push(sel); else hide.push(sel);
  };
  const chain = F.domainChain(host);
  const ids = [...new Set(chain.map((d) => F.shardOf(d, SHARDS)))];
  const shards = new Map();
  await Promise.all(ids.map(async (id) => shards.set(id, await loadShard(id))));
  for (const d of chain) {
    const sh = shards.get(F.shardOf(d, SHARDS));
    if (Object.hasOwn(sh, d)) sh[d].forEach(take);
  }
  const ents = await loadEntities();
  const labels = host.split('.');
  labels.forEach((l, i) => {
    const n = labels.length - i - 1;
    if (n >= 1 && n <= 2 && Object.hasOwn(ents, l)) ents[l].forEach(take);
  });
  const u = await loadUser();
  for (const c of u.cosmetic) {
    if (!F.matchesDomains(host, c.inc, c.exc)) continue;
    const sels = c.proc ? [c.selector] : F.splitSelectorList(c.selector);
    for (const s of sels) take([s, (c.proc ? 1 : 0) | (c.exception ? 2 : 0)]);
  }
  return { hide: hide.filter((s) => !exc.has(s)), proc: proc.filter((s) => !exc.has(s)), exc: [...exc] };
}

const cssFor = (sels) => sels.map((s) => s + '{display:none!important}').join('\n');
async function inject(sender, sels) {
  if (!sels.length || !sender.tab) return;
  try {
    await api.scripting.insertCSS({
      target: { tabId: sender.tab.id, frameIds: [sender.frameId] },
      css: cssFor(sels), origin: 'USER',
    });
  } catch { /* tab gone */ }
}

// ---------- tab bookkeeping (for Analyze) ----------
const tabs = new Map();
const fresh = () => ({ blocked: [], popups: [] });
const saveTimers = new Map();
function persist(id) {
  if (!api.storage.session) return;
  clearTimeout(saveTimers.get(id));
  saveTimers.set(id, setTimeout(() => {
    const t = tabs.get(id);
    if (t) api.storage.session.set({ ['tab' + id]: t }).catch(() => {});
  }, 800));
}
async function getTab(id) {
  if (tabs.has(id)) return tabs.get(id);
  let t = fresh();
  try {
    if (api.storage.session) { const o = await api.storage.session.get('tab' + id); if (o['tab' + id]) t = o['tab' + id]; }
  } catch { /* none */ }
  if (!tabs.has(id)) tabs.set(id, t);
  return tabs.get(id);
}

const BLOCK_ERR = /BLOCKED_BY_CLIENT|NS_ERROR_(ABORT|BLOCKED)/;
api.webRequest.onErrorOccurred.addListener(async (d) => {
  if (d.tabId < 0 || !BLOCK_ERR.test(d.error || '')) return;
  const t = await getTab(d.tabId);
  if (t.blocked.length < 2000) { t.blocked.push({ url: d.url, type: d.type, kind: 'blocked' }); persist(d.tabId); }
}, { urls: ['<all_urls>'] });
api.webRequest.onBeforeRedirect.addListener(async (d) => {
  if (d.tabId < 0 || !(d.redirectUrl || '').startsWith(api.runtime.getURL(''))) return;
  const t = await getTab(d.tabId);
  if (t.blocked.length < 2000) { t.blocked.push({ url: d.url, type: d.type, kind: 'redirected' }); persist(d.tabId); }
}, { urls: ['<all_urls>'] });

// ---------- popup blocking ----------
const openers = new Map();
const base = (h) => h.split('.').slice(-2).join('.');

async function popupVerdict(url, srcHost) {
  const pd = await loadPopups();
  const u = await loadUser();
  if (srcHost && u.disabled.some((d) => F.hostMatches(srcHost, d))) return false;
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  const chain = F.domainChain(host);
  if (chain.some((d) => pd.allow.has(d) || u.popupAllow.has(d))) return false;
  const third = !srcHost || base(host) !== base(srcHost);
  const rules = pd.rules.concat(u.popupRules);
  const applies = (r) => (r.third === null || r.third === third) && F.matchesDomains(srcHost, r.inc, r.exc) && (!r.re || r.re.test(url));
  if (rules.some((r) => r.allow && applies(r))) return false;
  if (chain.some((d) => pd.domains.has(d) || u.popupHosts.has(d))) return true;
  return rules.some((r) => !r.allow && applies(r));
}

api.webNavigation.onCreatedNavigationTarget.addListener((d) => { openers.set(d.tabId, d.sourceTabId); });
api.webNavigation.onBeforeNavigate.addListener(async (d) => {
  if (d.frameId !== 0) return;
  const src = openers.get(d.tabId);
  if (src === undefined) {
    tabs.set(d.tabId, fresh());
    return;
  }
  if (!/^https?:/.test(d.url)) return;
  let srcHost = '';
  try { srcHost = new URL((await api.tabs.get(src)).url).hostname.toLowerCase(); } catch { /* unknown */ }
  const verdict = await popupVerdict(d.url, srcHost);
  const t = await getTab(src);
  t.popups.push({ url: d.url, blocked: verdict });
  persist(src);
  if (verdict) api.tabs.remove(d.tabId).catch(() => {});
});
api.tabs.onRemoved.addListener((id) => { tabs.delete(id); openers.delete(id); api.storage.session?.remove('tab' + id).catch(() => {}); });

// ---------- dynamic rules + page-world script registration ----------
async function syncDynamic() {
  const st = await loadUser();
  const rules = [];
  let id = 1;
  for (const d of st.disabled) {
    rules.push({ id: id++, priority: F.PRIO.SITE_OFF, action: { type: 'allowAllRequests' }, condition: { requestDomains: [d], resourceTypes: ['main_frame'] } });
  }
  for (const p of st.network) {
    const r = F.toDNR(p);
    if (r.rule) rules.push({ id: id++, ...r.rule });
  }
  const old = await api.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = old.map((r) => r.id);
  try {
    await api.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules: rules });
  } catch {
    // One invalid user rule must not take the others down: add them one by one.
    await api.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules: [] });
    for (const r of rules) { try { await api.declarativeNetRequest.updateDynamicRules({ addRules: [r] }); } catch { /* drop it */ } }
  }
}

async function syncScripts() {
  const st = await loadUser();
  const excludeMatches = st.disabled.flatMap((d) => [`*://${d}/*`, `*://*.${d}/*`]);
  try { await api.scripting.unregisterContentScripts({ ids: ['pb-main'] }); } catch { /* not registered */ }
  try {
    await api.scripting.registerContentScripts([{
      id: 'pb-main', js: ['scriptlets-main.js'], matches: ['http://*/*', 'https://*/*'], excludeMatches,
      runAt: 'document_start', world: 'MAIN', allFrames: true, persistAcrossSessions: true,
    }]);
  } catch (e) { console.warn('scriptlets not registered', e); }
}

let queue = Promise.resolve();
const syncAll = () => (queue = queue.then(async () => { userState = null; await syncDynamic(); await syncScripts(); }).catch((e) => console.warn(e)));

api.runtime.onInstalled.addListener(syncAll);
api.runtime.onStartup.addListener(syncAll);

// ---------- messages ----------
const HANDLERS = {
  async init(msg, sender) {
    const host = String(msg.host || '').toLowerCase();
    const st = await loadUser();
    if (st.disabled.some((d) => F.hostMatches(host, d))) return { enabled: false };
    const flags = await loadFlags();
    const chain = F.domainChain(host);
    const autoLearn = st.learn.some((d) => F.hostMatches(host, d));
    if (chain.some((d) => flags.noCosmetic.has(d))) return { enabled: true, cosmetic: false, autoLearn };
    const noGeneric = chain.some((d) => flags.noGeneric.has(d));
    const site = await siteRules(host);
    const generic = await loadGeneric();
    const excSet = new Set(site.exc);
    const hide = site.hide.slice();
    if (!noGeneric) for (const s of generic.always) if (!excSet.has(s)) hide.push(s);
    await inject(sender, hide);
    return {
      enabled: true, cosmetic: true, generic: !noGeneric, autoLearn,
      proc: site.proc.concat(noGeneric ? [] : generic.proc), exc: site.exc,
    };
  },

  async keys(msg, sender) {
    const generic = await loadGeneric();
    const exc = new Set(msg.exc || []);
    const out = [];
    for (const k of msg.keys || []) {
      if (!Object.hasOwn(generic.keys, k)) continue;
      for (const s of generic.keys[k]) if (!exc.has(s)) out.push(s);
    }
    await inject(sender, out);
    return out.length;
  },

  async sync() { await syncAll(); return true; },

  async tabInfo(msg) {
    const t = await getTab(msg.tabId);
    return { blocked: t.blocked, popups: t.popups };
  },

  async 'popup-attempt'(msg, sender) {
    if (!sender.tab) return false;
    const t = await getTab(sender.tab.id);
    if (!t.popups.some((p) => p.url === msg.url)) t.popups.push({ url: msg.url, blocked: false, script: true });
    persist(sender.tab.id);
    return true;
  },

  // Auto-learn: content script found high-confidence ad elements on a site that has learning switched on.
  async learn(msg, sender) {
    const host = String(msg.host || '').replace(/^www\./, '');
    const st = await loadUser();
    if (!st.learn.some((d) => F.hostMatches(host, d))) return false;
    const lines = (msg.selectors || []).map((s) => `${host}##${s}`).filter((l) => F.parseLine(l)?.kind === 'cosmetic' && !st.filters.includes(l));
    if (!lines.length) return false;
    await api.storage.local.set({ userFilters: st.filters.concat(lines) });
    await inject(sender, lines.map((l) => l.slice(host.length + 2)));
    return lines.length;
  },
};

api.runtime.onMessage.addListener((msg, sender, send) => {
  const h = msg && HANDLERS[msg.type];
  if (!h) return undefined;
  h(msg, sender).then(send, (e) => send({ error: String(e) }));
  return true;
});

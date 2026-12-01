// Builds everything the extension ships from lists/*.txt:
//   extension/rules/{easylist,privacy,ubo}.json   declarativeNetRequest static rulesets
//   extension/data/generic.json                   generic cosmetic selectors, indexed by id/class
//   extension/data/specific-N.json (N<64)         site-specific cosmetic rules, sharded by domain hash
//   extension/data/entities.json                  site-specific rules for "example.*" style domains
//   extension/data/popups.json                    $popup rules
//   extension/data/flags.json                     sites that opt out of cosmetic filtering
//   extension/scriptlets-main.js                  page-world scriptlets + their per-site data
//
// Usage: node build/convert.mjs

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const F = require('../extension/lib/filters.js');

const ROOT = path.resolve(import.meta.dirname, '..');
const LISTS = path.join(ROOT, 'lists');
const OUT = path.join(ROOT, 'extension');
const SHARDS = 64;
const MAX_REGEX_RULES = 1000; // Chrome: MAX_NUMBER_OF_REGEX_RULES
const DOMAINS_PER_RULE = 4000;

const NET_GROUPS = {
  easylist: ['easylist_general_block', 'easylist_thirdparty', 'easylist_adservers', 'easylist_specific_block', 'easylist_allowlist', 'builtin'],
  privacy: ['easyprivacy_general', 'easyprivacy_trackingservers', 'ub_privacy'],
  ubo: ['ub_filters', 'ub_filters-2025', 'ub_filters-2026', 'ub_quick-fixes', 'ub_unbreak', 'ub_badware', 'ub_resource-abuse'],
};
const POPUP_LISTS = ['easylist_adservers_popup', 'easylist_general_block_popup', 'easylist_thirdparty_popup', 'easylist_specific_block_popup', 'easylist_allowlist_popup'];
const COSMETIC_LISTS = [
  'easylist_general_hide', 'easylist_specific_hide', 'easylist_allowlist_general_hide',
  'ub_filters', 'ub_filters-2025', 'ub_filters-2026', 'ub_quick-fixes', 'ub_unbreak', 'ub_privacy', 'ub_badware', 'ub_resource-abuse', 'builtin',
];

const SC_ALIASES = {
  'set': 'set', 'set-constant': 'set',
  'aopr': 'aopr', 'abort-on-property-read': 'aopr',
  'aopw': 'aopw', 'abort-on-property-write': 'aopw',
  'acs': 'acs', 'abort-current-script': 'acs', 'abort-current-inline-script': 'acs', 'acis': 'acs',
  'aost': 'aost', 'abort-on-stack-trace': 'aost',
  'json-prune': 'jp', 'json-prune-fetch-response': 'jpf',
  'nostif': 'nostif', 'no-setTimeout-if': 'nostif', 'setTimeout-defuser': 'nostif', 'prevent-setTimeout': 'nostif',
  'nosiif': 'nosiif', 'no-setInterval-if': 'nosiif', 'setInterval-defuser': 'nosiif', 'prevent-setInterval': 'nosiif',
  'nano-stb': 'nano-stb', 'nano-setTimeout-booster': 'nano-stb', 'nano-sib': 'nano-sib', 'nano-setInterval-booster': 'nano-sib',
  'aeld': 'aeld', 'addEventListener-defuser': 'aeld', 'prevent-addEventListener': 'aeld',
  'nowoif': 'nowoif', 'no-window-open-if': 'nowoif', 'window.open-defuser': 'nowoif',
  'rmnt': 'rmnt', 'remove-node-text': 'rmnt', 'rpnt': 'rpnt', 'replace-node-text': 'rpnt',
  'ra': 'ra', 'remove-attr': 'ra', 'rc': 'rc', 'remove-class': 'rc',
  'no-fetch-if': 'nofetch', 'prevent-fetch': 'nofetch',
  'set-local-storage-item': 'slsi', 'set-session-storage-item': 'sssi', 'set-cookie': 'setcookie',
};

// ---------- reading ----------
const cache = new Map();
function lines(name) {
  if (!cache.has(name)) {
    const p = path.join(LISTS, `${name}.txt`);
    cache.set(name, fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split(/\r?\n/) : []);
  }
  return cache.get(name);
}
const ALL = [...new Set([...Object.values(NET_GROUPS).flat(), ...POPUP_LISTS, ...COSMETIC_LISTS])];

const badfilters = new Set();
for (const n of ALL) {
  for (const l of lines(n)) {
    const t = l.trim();
    if (!t || t[0] === '!' || !t.includes('badfilter')) continue;
    badfilters.add(t.replace(/,badfilter|badfilter,/, '').replace(/\$badfilter$/, ''));
  }
}

const skipped = {};
const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };

// ---------- network ----------
const groups = {};
for (const g of Object.keys(NET_GROUPS)) groups[g] = { pure: new Map(), single: new Map(), regex: [], rp: new Map() };

const popups = { domains: new Set(), allowDomains: new Set(), rules: [] };
const flags = { noCosmetic: new Set(), noGeneric: new Set() };

function addPopup(p) {
  const r = F.popupRule(p);
  if (r.skip) skip(r.skip);
  else if (r.host) (r.allow ? popups.allowDomains : popups.domains).add(r.host);
  else popups.rules.push(r.rule);
}

function addFlags(p, f) {
  const doms = [];
  const m = /^\|\|([a-z0-9.-]+)/i.exec(p.pattern);
  if (m) doms.push(m[1].toLowerCase());
  doms.push(...p.inc);
  for (const d of doms) {
    if (f.doc || f.elemhide) flags.noCosmetic.add(d);
    else if (f.generichide) flags.noGeneric.add(d);
  }
}

function addNetwork(group, p) {
  const r = F.toDNR(p);
  if (r.skip) { skip(r.skip); return; }
  if (r.popup) { addPopup(p); return; }
  if (r.flags) addFlags(p, r.flags);
  if (!r.rule) return;
  const g = groups[group];

  if (r.pure) {
    const x = r.pure;
    const key = JSON.stringify([x.allow, x.important, x.types, x.notTypes, x.domainType]);
    if (!g.pure.has(key)) g.pure.set(key, { ...x, domains: new Set() });
    g.pure.get(key).domains.add(x.host);
    return;
  }
  const rule = r.rule;
  const t = rule.action.redirect && rule.action.redirect.transform;
  if (t && Object.keys(rule.condition).every((k) => k === 'resourceTypes')) {
    const key = JSON.stringify(rule.condition.resourceTypes);
    if (!g.rp.has(key)) g.rp.set(key, new Set());
    g.rp.get(key).add(t.queryTransform.removeParams[0]);
    return;
  }
  if (rule.condition.regexFilter) { g.regex.push(rule); return; }
  g.single.set(JSON.stringify(rule), rule);
}

// ---------- cosmetic + scriptlets ----------
const generic = new Set(), genericExc = new Set(), genericProc = new Set();
const spec = new Map(), ent = new Map();
const specSeen = new Set();
const scriptlets = { d: {}, e: {}, g: [] };
const scSeen = new Set();
const unsupportedSc = {};

function addCosmeticRule(map, key, rule) {
  const k = key + '\u0000' + JSON.stringify(rule);
  if (specSeen.has(k)) return;
  specSeen.add(k);
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(rule);
}

function addCosmetic(c) {
  if (!c.inc.length) {
    if (c.exc.length) { skip('cosmetic:generic-with-exclusions'); return; }
    if (c.exception) { genericExc.add(c.selector); return; }
    if (c.proc) genericProc.add(c.selector);
    else for (const s of F.splitSelectorList(c.selector)) generic.add(s);
    return;
  }
  const sels = c.proc ? [c.selector] : F.splitSelectorList(c.selector);
  const fl = (c.proc ? 1 : 0) | (c.exception ? 2 : 0);
  for (const s of sels) {
    const rule = c.exc.length ? [s, fl, c.exc] : [s, fl];
    for (const d of c.inc) {
      if (d.endsWith('.*')) {
        const label = d.slice(0, -2);
        if (label.includes('.')) { skip('cosmetic:multi-label entity'); continue; }
        addCosmeticRule(ent, label, rule);
      } else addCosmeticRule(spec, d, rule);
    }
  }
}

function addScriptlet(c) {
  const name = c.args[0];
  const canon = SC_ALIASES[name];
  if (!canon) { unsupportedSc[name] = (unsupportedSc[name] || 0) + 1; return; }
  const entry = c.exc.length ? [canon, c.args.slice(1), c.exc] : [canon, c.args.slice(1)];
  if (!c.inc.length) {
    const k = JSON.stringify(entry);
    if (!scSeen.has('g' + k)) { scSeen.add('g' + k); scriptlets.g.push(entry); }
    return;
  }
  for (const d of c.inc) {
    const k = d + JSON.stringify(entry);
    if (scSeen.has(k)) continue;
    scSeen.add(k);
    const bucket = d.endsWith('.*') ? scriptlets.e : scriptlets.d;
    const key = d.endsWith('.*') ? d.slice(0, -2) : d;
    (bucket[key] ||= []).push(entry);
  }
}

// ---------- single pass over every list ----------
const netGroupOf = {};
for (const [g, names] of Object.entries(NET_GROUPS)) for (const n of names) netGroupOf[n] = g;

for (const name of ALL) {
  const isNet = !!netGroupOf[name];
  const isPopupList = POPUP_LISTS.includes(name);
  const isCos = COSMETIC_LISTS.includes(name);
  for (const raw of lines(name)) {
    const t = raw.trim();
    if (!t || t[0] === '!') continue;
    if (badfilters.has(t)) { skip('badfilter-target'); continue; }
    const p = F.parseLine(t);
    if (!p) continue;
    if (p.kind === 'unsupported') { skip(p.why); continue; }
    if (p.kind === 'cosmetic') { if (isCos) addCosmetic(p); continue; }
    if (p.kind === 'scriptlet') { if (isCos) addScriptlet(p); continue; }
    if (p.kind === 'network') {
      if (isPopupList) { if (p.popup) addPopup(p); else skip('popup-list:non-popup'); continue; }
      if (isNet) addNetwork(netGroupOf[name], p);
    }
  }
}

// ---------- emit rulesets ----------
fs.mkdirSync(path.join(OUT, 'rules'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'data'), { recursive: true });
for (const f of ['rules/ads.json', 'cosmetic-data.js']) fs.rmSync(path.join(OUT, f), { force: true });

let regexLeft = MAX_REGEX_RULES, regexDropped = 0, total = 0, unsafe = 0;
const rulesetStats = {};

for (const name of Object.keys(NET_GROUPS)) {
  const g = groups[name];
  const rules = [];

  for (const x of g.pure.values()) {
    const doms = [...x.domains].sort();
    for (let i = 0; i < doms.length; i += DOMAINS_PER_RULE) {
      const condition = { requestDomains: doms.slice(i, i + DOMAINS_PER_RULE) };
      if (x.types.length) condition.resourceTypes = x.types;
      else if (x.notTypes.length) condition.excludedResourceTypes = x.notTypes;
      if (x.domainType) condition.domainType = x.domainType;
      rules.push({
        priority: x.allow ? F.PRIO.ALLOW : x.important ? F.PRIO.IMPORTANT : F.PRIO.BLOCK,
        action: { type: x.allow ? 'allow' : 'block' },
        condition,
      });
    }
  }
  for (const [key, params] of g.rp) {
    rules.push({
      priority: F.PRIO.REDIRECT,
      action: { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: [...params].sort() } } } },
      condition: { resourceTypes: JSON.parse(key) },
    });
  }
  rules.push(...g.single.values());
  for (const r of g.regex) {
    if (regexLeft > 0) { rules.push(r); regexLeft--; } else regexDropped++;
  }
  rules.forEach((r, i) => { r.id = i + 1; });
  fs.writeFileSync(path.join(OUT, 'rules', `${name}.json`), JSON.stringify(rules));
  const u = rules.filter((r) => r.action.type === 'redirect' || r.action.type === 'modifyHeaders').length;
  unsafe += u; total += rules.length;
  rulesetStats[name] = {
    rules: rules.length, packedDomains: [...g.pure.values()].reduce((a, x) => a + x.domains.size, 0),
    regex: rules.filter((r) => r.condition.regexFilter).length, redirectOrHeaders: u,
    removeparams: [...g.rp.values()].reduce((a, s) => a + s.size, 0),
  };
}

// ---------- emit cosmetic data ----------
for (const s of genericExc) generic.delete(s);

function indexKey(sel) {
  let depth = 0, last = 0;
  const scan = (str, onTop) => {
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      if (c === '\\') { if (onTop === null) return null; i++; continue; }
      if (c === '"' || c === "'") { i++; while (i < str.length && str[i] !== c) { if (str[i] === '\\') i++; i++; } continue; }
      if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') depth--;
      else if (depth === 0) { const r = onTop(c, i); if (r !== undefined) return r; }
    }
    return undefined;
  };
  scan(sel, (c, i) => { if (c === ' ' || c === '>' || c === '+' || c === '~') last = i + 1; });
  const cmp = sel.slice(last);
  depth = 0;
  const r = scan(cmp, (c, i) => {
    if (c === '#' || c === '.') { const m = /^[\w-]+/.exec(cmp.slice(i + 1)); return m ? c + m[0] : null; }
  });
  return r === undefined ? null : r;
}

const idx = { always: [], keys: {}, proc: [...genericProc] };
for (const s of generic) {
  const k = indexKey(s);
  if (k) (idx.keys[k] ||= []).push(s);
  else idx.always.push(s);
}
fs.writeFileSync(path.join(OUT, 'data', 'generic.json'), JSON.stringify(idx));

const shards = Array.from({ length: SHARDS }, () => ({}));
for (const [d, rules] of spec) shards[F.shardOf(d, SHARDS)][d] = rules;
for (let i = 0; i < SHARDS; i++) {
  fs.writeFileSync(path.join(OUT, 'data', `specific-${i}.json`), JSON.stringify(shards[i]));
}
fs.writeFileSync(path.join(OUT, 'data', 'entities.json'), JSON.stringify(Object.fromEntries(ent)));
fs.writeFileSync(path.join(OUT, 'data', 'popups.json'), JSON.stringify({
  domains: [...popups.domains].sort(), allowDomains: [...popups.allowDomains].sort(), rules: popups.rules,
}));
fs.writeFileSync(path.join(OUT, 'data', 'flags.json'), JSON.stringify({
  noCosmetic: [...flags.noCosmetic].sort(), noGeneric: [...flags.noGeneric].sort(),
}));

const tpl = fs.readFileSync(path.join(ROOT, 'build', 'scriptlets.template.js'), 'utf8');
if (!tpl.includes('/*__DATA__*/null')) throw new Error('template marker missing');
fs.writeFileSync(path.join(OUT, 'scriptlets-main.js'), tpl.replace('/*__DATA__*/null', () => JSON.stringify(scriptlets)));

// ---------- report ----------
const kb = (f) => (fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0) + ' KB';
console.log('rulesets', rulesetStats);
console.log(`static rules ${total} (Chrome guarantees 30000) | redirect/modifyHeaders ${unsafe} (limit 5000) | regex dropped over cap: ${regexDropped}`);
console.log('cosmetic', {
  generic: generic.size, indexedKeys: Object.keys(idx.keys).length, always: idx.always.length, genericProcedural: genericProc.size,
  specificDomains: spec.size, entityLabels: ent.size,
});
console.log('scriptlets', { domains: Object.keys(scriptlets.d).length, entities: Object.keys(scriptlets.e).length, generic: scriptlets.g.length });
console.log('popups', { domains: popups.domains.size, allow: popups.allowDomains.size, patterns: popups.rules.length });
console.log('flags', { noCosmetic: flags.noCosmetic.size, noGeneric: flags.noGeneric.size });
console.log('files', { 'generic.json': kb('data/generic.json'), 'scriptlets-main.js': kb('scriptlets-main.js'), 'rules/easylist.json': kb('rules/easylist.json'), 'rules/privacy.json': kb('rules/privacy.json'), 'rules/ubo.json': kb('rules/ubo.json') });
const top = Object.entries(skipped).sort((a, b) => b[1] - a[1]).slice(0, 12);
console.log('top skipped', Object.fromEntries(top));
const topSc = Object.entries(unsupportedSc).sort((a, b) => b[1] - a[1]).slice(0, 10);
console.log('unsupported scriptlets (top)', Object.fromEntries(topSc));

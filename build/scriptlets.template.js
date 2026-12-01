/* Plainblock scriptlets. Injected in the page's own JS world at document_start.
 * Build step replaces the DATA literal. Do not edit extension/scriptlets-main.js directly. */
(() => {
  'use strict';
  const DATA = /*__DATA__*/null;
  if (!DATA) return;

  const host = location.hostname.toLowerCase();
  const labels = host.split('.');

  const hostMatches = (d) => {
    if (d.endsWith('.*')) {
      const base = d.slice(0, -2);
      const i = labels.join('.').search(new RegExp('(^|\\.)' + base.replace(/\./g, '\\.') + '\\.[a-z]{2,3}(\\.[a-z]{2})?$'));
      return i >= 0;
    }
    return host === d || host.endsWith('.' + d);
  };

  // ---- pick the rules for this host ----
  const picked = [];
  const take = (list) => {
    if (!list) return;
    for (const r of list) {
      const exc = r[2];
      if (exc && exc.some(hostMatches)) continue;
      picked.push(r);
    }
  };
  if (labels.length === 1) take(DATA.d[host]);
  else for (let i = 0; i <= labels.length - 2; i++) take(DATA.d[labels.slice(i).join('.')]);
  for (let i = 0; i < labels.length; i++) {
    const e = DATA.e[labels[i]];
    if (e && labels.length - i - 1 >= 1 && labels.length - i - 1 <= 2) take(e);
  }
  take(DATA.g);

  // ---- helpers (captured before page scripts can tamper) ----
  const defProp = Object.defineProperty;
  const getDesc = Object.getOwnPropertyDescriptor;
  const fnToString = Function.prototype.toString;
  const O_JSON_parse = JSON.parse;
  const O_JSON_stringify = JSON.stringify;
  const O_fetch = window.fetch;

  const matcher = (raw) => {
    if (raw === undefined || raw === '') return () => true;
    let neg = false;
    if (raw[0] === '!') { neg = true; raw = raw.slice(1); }
    const m = /^\/(.+)\/([a-z]*)$/i.exec(raw);
    let test;
    if (m) {
      let re;
      try { re = new RegExp(m[1], m[2].replace(/[gy]/g, '')); } catch { return () => false; }
      test = (s) => re.test(s);
    } else test = (s) => s.includes(raw);
    return (s) => test(String(s)) !== neg;
  };
  const toRegexGlobal = (raw) => {
    const m = /^\/(.+)\/([a-z]*)$/i.exec(raw || '');
    try {
      if (m) return new RegExp(m[1], m[2].includes('g') ? m[2] : m[2] + 'g');
      return new RegExp((raw || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    } catch { return null; }
  };
  const delayMatcher = (raw) => {
    if (raw === undefined || raw === '' || raw === '*') return () => true;
    let neg = false;
    if (raw[0] === '!') { neg = true; raw = raw.slice(1); }
    const n = Number(raw);
    if (Number.isNaN(n)) return () => true;
    return (d) => (Number(d || 0) === n) !== neg;
  };

  function parseValue(raw) {
    switch (raw) {
      case 'undefined': return { v: undefined };
      case 'false': return { v: false };
      case 'true': return { v: true };
      case 'null': return { v: null };
      case 'emptyObj': case '{}': return { v: {} };
      case 'emptyArr': case '[]': return { v: [] };
      case "''": case '': case 'emptyStr': return { v: '' };
      case 'noopFunc': return { v: () => {} };
      case 'trueFunc': return { v: () => true };
      case 'falseFunc': return { v: () => false };
      case 'noopPromiseResolve': return { v: () => Promise.resolve() };
      case 'throwFunc': return { v: () => { throw new Error('blocked'); } };
      default:
        if (/^-?\d+(\.\d+)?$/.test(raw)) return { v: Number(raw) };
        if (/^(yes|no|on|off|accept|reject|allow|deny)$/i.test(raw)) return { v: raw };
        return null;
    }
  }

  // Walk a dotted property chain, installing accessors so late assignments are caught too.
  // Several chains can share a prefix (ytInitialPlayerResponse.a, ytInitialPlayerResponse.b), so each
  // hooked property keeps a list of continuations instead of being hooked once per chain.
  const isObj = (o) => o !== null && (typeof o === 'object' || typeof o === 'function');
  const hooked = new WeakMap();
  const descendInto = (o, sub) => { if (isObj(o)) trap(o, sub[0], sub[1]); };
  function trap(owner, props, onFinal) {
    const prop = props[0];
    if (props.length === 1) { onFinal(owner, prop); return; }
    const sub = [props.slice(1), onFinal];
    let byProp = hooked.get(owner);
    if (!byProp) { byProp = new Map(); hooked.set(owner, byProp); }
    let entry = byProp.get(prop);
    if (entry) { entry.subs.push(sub); descendInto(entry.val, sub); return; }
    let val;
    try { val = owner[prop]; } catch { return; }
    const desc = getDesc(owner, prop);
    if (desc && (desc.configurable === false || desc.get || desc.set)) { descendInto(val, sub); return; }
    entry = { val, subs: [sub] };
    byProp.set(prop, entry);
    descendInto(val, sub);
    try {
      defProp(owner, prop, {
        configurable: true, enumerable: desc ? desc.enumerable : true,
        get() { return entry.val; },
        set(v) { entry.val = v; for (const s of entry.subs) descendInto(v, s); },
      });
    } catch { /* leave it */ }
  }

  // ---- scriptlets ----
  const S = {};

  S.set = (chain, raw) => {
    const pv = parseValue(raw);
    if (!chain || !pv) return;
    trap(window, chain.split('.'), (o, p) => {
      try { defProp(o, p, { configurable: true, enumerable: true, get: () => pv.v, set: () => {} }); } catch { /* ignore */ }
    });
  };

  const abortMsg = () => 'pb' + Math.random().toString(36).slice(2);
  S.aopr = (chain) => {
    const msg = abortMsg();
    trap(window, chain.split('.'), (o, p) => {
      let v = o[p];
      try { defProp(o, p, { configurable: true, get() { throw new ReferenceError(msg); }, set(n) { v = n; } }); } catch { /* ignore */ }
    });
  };
  S.aopw = (chain) => {
    const msg = abortMsg();
    trap(window, chain.split('.'), (o, p) => {
      let v = o[p];
      try { defProp(o, p, { configurable: true, get() { return v; }, set() { throw new ReferenceError(msg); } }); } catch { /* ignore */ }
    });
  };
  const guarded = (chain, shouldAbort) => {
    const msg = abortMsg();
    trap(window, chain.split('.'), (o, p) => {
      let v = o[p];
      try {
        defProp(o, p, {
          configurable: true,
          get() { if (shouldAbort()) throw new ReferenceError(msg); return v; },
          set(n) { if (shouldAbort()) throw new ReferenceError(msg); v = n; },
        });
      } catch { /* ignore */ }
    });
  };
  S.acs = (chain, needle) => {
    const test = matcher(needle);
    guarded(chain, () => {
      const cs = document.currentScript;
      if (!cs) return false;
      if (!needle) return true;
      return test(cs.src ? cs.src : cs.textContent) || (cs.src ? test(cs.textContent) : false);
    });
  };
  S.aost = (chain, needle) => {
    const test = matcher(needle);
    guarded(chain, () => test(new Error().stack || ''));
  };

  // JSON pruning
  function walkPath(o, parts, del) {
    if (!o || typeof o !== 'object') return false;
    const k = parts[0], rest = parts.slice(1);
    if (k === '[]' || k === '*') {
      let hit = false;
      for (const key of Object.keys(o)) {
        if (rest.length === 0) { if (del) { delete o[key]; } hit = true; }
        else hit = walkPath(o[key], rest, del) || hit;
      }
      return hit;
    }
    if (rest.length === 0) { if (k in o) { if (del) delete o[k]; return true; } return false; }
    return walkPath(o[k], rest, del);
  }
  const makePruner = (rawPaths, rawNeedles) => {
    const paths = (rawPaths || '').split(/ +/).filter(Boolean).map((s) => s.split('.'));
    const needles = (rawNeedles || '').split(/ +/).filter(Boolean).map((s) => s.split('.'));
    return (obj) => {
      if (!obj || typeof obj !== 'object') return false;
      if (needles.length && !needles.every((n) => walkPath(obj, n, false))) return false;
      let changed = false;
      for (const p of paths) changed = walkPath(obj, p, true) || changed;
      return changed;
    };
  };
  S.jp = (rawPaths, rawNeedles) => {
    const prune = makePruner(rawPaths, rawNeedles);
    JSON.parse = new Proxy(O_JSON_parse, {
      apply(t, th, args) {
        const r = Reflect.apply(t, th, args);
        try { prune(r); } catch { /* ignore */ }
        return r;
      },
    });
  };
  const propMatcher = (str) => {
    if (!str) return () => true;
    if (!/(^|\s)(url|method|body):/.test(str)) { const t = matcher(str); return (r) => t(r.url); }
    const tests = [];
    const re = /(url|method|body):(\/(?:\\.|[^/])+\/[a-z]*|\S+)/g;
    let m;
    while ((m = re.exec(str))) { const t = matcher(m[2]); const key = m[1]; tests.push((r) => t(r[key] || '')); }
    return (r) => tests.every((t) => t(r));
  };
  const reqInfo = (input, init) => {
    const isReq = typeof Request !== 'undefined' && input instanceof Request;
    return {
      url: isReq ? input.url : String(input),
      method: ((init && init.method) || (isReq && input.method) || 'GET').toUpperCase(),
      body: init && typeof init.body === 'string' ? init.body : '',
    };
  };
  S.jpf = (rawPaths, rawNeedles, ...rest) => {
    const i = rest.indexOf('propsToMatch');
    const pm = propMatcher(i >= 0 ? rest[i + 1] : '');
    const prune = makePruner(rawPaths, rawNeedles);
    window.fetch = new Proxy(O_fetch, {
      apply(t, th, args) {
        const p = Reflect.apply(t, th, args);
        let info;
        try { info = reqInfo(args[0], args[1]); } catch { return p; }
        if (!pm(info)) return p;
        return p.then(async (resp) => {
          try {
            const text = await resp.clone().text();
            const obj = O_JSON_parse(text);
            if (!prune(obj)) return resp;
            return new Response(O_JSON_stringify(obj), { status: resp.status, statusText: resp.statusText, headers: resp.headers });
          } catch { return resp; }
        });
      },
    });
  };
  S.nofetch = (props) => {
    const pm = propMatcher(props);
    window.fetch = new Proxy(O_fetch, {
      apply(t, th, args) {
        try { if (pm(reqInfo(args[0], args[1]))) return Promise.resolve(new Response('', { status: 200, statusText: 'OK' })); } catch { /* fall through */ }
        return Reflect.apply(t, th, args);
      },
    });
  };

  // timers
  const fnText = (f) => { try { return typeof f === 'function' ? fnToString.call(f) : String(f); } catch { return ''; } };
  const noTimer = (name) => (needle, delay) => {
    const orig = window[name];
    const test = matcher(needle), dm = delayMatcher(delay);
    window[name] = new Proxy(orig, {
      apply(t, th, args) { if (test(fnText(args[0])) && dm(args[1])) return undefined; return Reflect.apply(t, th, args); },
    });
  };
  S.nostif = noTimer('setTimeout');
  S.nosiif = noTimer('setInterval');
  const boost = (name) => (needle, delay, mult) => {
    const orig = window[name];
    const test = matcher(needle), dm = delayMatcher(delay === undefined || delay === '' ? '1000' : delay);
    const k = mult === undefined || mult === '' ? 0.05 : Number(mult);
    window[name] = new Proxy(orig, {
      apply(t, th, args) {
        if (test(fnText(args[0])) && dm(args[1])) args[1] = Number(args[1] || 0) * k;
        return Reflect.apply(t, th, args);
      },
    });
  };
  S['nano-stb'] = boost('setTimeout');
  S['nano-sib'] = boost('setInterval');

  S.aeld = (typeRaw, handlerRaw) => {
    const tt = matcher(typeRaw), ht = matcher(handlerRaw);
    const orig = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = new Proxy(orig, {
      apply(t, th, args) {
        try {
          const h = args[1];
          const text = typeof h === 'function' ? fnText(h) : h && typeof h.handleEvent === 'function' ? fnText(h.handleEvent) : String(h);
          if (tt(String(args[0])) && ht(text)) return undefined;
        } catch { /* fall through */ }
        return Reflect.apply(t, th, args);
      },
    });
  };

  S.nowoif = (pattern) => {
    const test = matcher(pattern || '');
    const orig = window.open;
    window.open = new Proxy(orig, {
      apply(t, th, args) {
        const url = String(args[0] === undefined ? '' : args[0]);
        if (!pattern || test(url)) return null;
        return Reflect.apply(t, th, args);
      },
    });
  };

  // DOM text/attribute edits
  const observe = (fn, stay) => {
    let queued = false;
    const run = () => { queued = false; try { fn(); } catch { /* ignore */ } };
    const mo = new MutationObserver(() => { if (!queued) { queued = true; setTimeout(run, 50); } });
    mo.observe(document, { childList: true, subtree: true, attributes: true });
    run();
    if (!stay) document.addEventListener('DOMContentLoaded', () => setTimeout(() => mo.disconnect(), 4000), { once: true });
  };
  S.ra = (attrs, selector, behavior) => {
    const list = (attrs || '').split('|').filter(Boolean);
    const sel = selector || list.map((a) => `[${a}]`).join(',');
    observe(() => { for (const el of document.querySelectorAll(sel)) for (const a of list) el.removeAttribute(a); }, /stay/.test(behavior || ''));
  };
  S.rc = (classes, selector, behavior) => {
    const list = (classes || '').split('|').filter(Boolean);
    const sel = selector || list.map((c) => '.' + c).join(',');
    observe(() => { for (const el of document.querySelectorAll(sel)) el.classList.remove(...list); }, /stay/.test(behavior || ''));
  };

  const replaceNodeText = (nodeName, pattern, replacement, ...extra) => {
    const opts = {};
    for (let i = 0; i + 1 < extra.length; i += 2) opts[extra[i]] = extra[i + 1];
    const nameTest = matcher(nodeName && nodeName[0] === '/' ? nodeName : '');
    const wantName = (nodeName || '').toLowerCase();
    const patRe = toRegexGlobal(pattern);
    if (!patRe) return;
    const cond = opts.condition ? matcher(opts.condition) : null;
    const excl = opts.excludes ? matcher(opts.excludes) : null;
    const incl = opts.includes ? matcher(opts.includes) : null;
    const limit = Number(opts.sedCount || 0);
    const seen = new WeakSet();
    const handle = (node) => {
      if (!node || seen.has(node)) return;
      const nn = node.nodeName.toLowerCase();
      if (wantName[0] === '/' ? !nameTest(nn) : nn !== wantName) return;
      const txt = node.textContent;
      if (!txt) return;
      if (cond && !cond(txt)) return;
      if (excl && excl(txt)) return;
      if (incl && !incl(txt)) return;
      patRe.lastIndex = 0;
      if (!patRe.test(txt)) return;
      patRe.lastIndex = 0;
      let n = 0;
      const out = txt.replace(patRe, (...m) => {
        n++;
        if (limit && n > limit) return m[0];
        return replacement.replace(/\$(\d)/g, (_, d) => (typeof m[+d] === 'string' ? m[+d] : ''));
      });
      seen.add(node);
      if (out !== txt) node.textContent = out;
    };
    const mo = new MutationObserver((muts) => { for (const m of muts) for (const n of m.addedNodes) handle(n); });
    mo.observe(document, { childList: true, subtree: true });
    if (wantName[0] !== '#' && wantName[0] !== '/') for (const el of document.getElementsByTagName(wantName)) handle(el);
  };
  S.rpnt = replaceNodeText;
  S.rmnt = (nodeName, pattern, ...extra) => replaceNodeText(nodeName, pattern, '', ...extra);

  const STORE_OK = /^(true|false|undefined|null|yes|no|on|off|accept|accepted|reject|rejected|allow|allowed|deny|denied|dismiss|0|1|emptyArr|emptyObj|)$/i;
  const storeVal = (v) => (v === 'emptyArr' ? '[]' : v === 'emptyObj' ? '{}' : v);
  S.slsi = (k, v) => { if (k && STORE_OK.test(v)) { try { localStorage.setItem(k, storeVal(v)); } catch { /* ignore */ } } };
  S.sssi = (k, v) => { if (k && STORE_OK.test(v)) { try { sessionStorage.setItem(k, storeVal(v)); } catch { /* ignore */ } } };
  S.setcookie = (name, v, path) => {
    if (!name || !STORE_OK.test(v)) return;
    try { document.cookie = encodeURIComponent(name) + '=' + encodeURIComponent(storeVal(v)) + '; path=' + (path && path !== '/' ? path : '/') + '; SameSite=Lax'; } catch { /* ignore */ }
  };

  // ---- run ----
  const done = new Set();
  for (const [name, args] of picked) {
    const key = name + '\u0000' + args.join('\u0000');
    if (done.has(key)) continue;
    done.add(key);
    try { if (S[name]) S[name](...args); } catch { /* one bad rule must not stop the rest */ }
  }

  // Report window.open attempts to the content script (used by Analyze). Installed last so it sees every call.
  try {
    const O_open = window.open;
    window.open = new Proxy(O_open, {
      apply(t, th, args) {
        try { window.dispatchEvent(new CustomEvent('__pb_open', { detail: String(args[0] === undefined ? '' : args[0]) })); } catch { /* ignore */ }
        return Reflect.apply(t, th, args);
      },
    });
  } catch { /* ignore */ }
})();

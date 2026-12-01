/* Shared filter parsing. Runs in Node (build), the service worker, content scripts and the popup.
 * Exposes PBFilters (globalThis) or module.exports. */
(function (root) {
  'use strict';
  const F = {};

  F.PRIO = { BLOCK: 10, REDIRECT: 11, ALLOW: 20, IMPORTANT: 30, DOC: 40, SITE_OFF: 100 };

  const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
  F.HOST_RE = HOST_RE;

  // ---------- domains ----------
  F.fnv = function (s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h >>> 0;
  };
  F.shardOf = (d, n) => F.fnv(d) % n;

  F.domainChain = function (host) {
    const labels = host.split('.');
    if (labels.length === 1) return [host];
    const out = [];
    for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join('.'));
    return out;
  };

  const entityCache = new Map();
  F.hostMatches = function (host, d) {
    if (d.endsWith('.*')) {
      let re = entityCache.get(d);
      if (!re) {
        const base = d.slice(0, -2).replace(/[.+?^${}()|[\]\\]/g, '\\$&');
        re = new RegExp('(^|\\.)' + base + '\\.[a-z]{2,3}(\\.[a-z]{2})?$');
        entityCache.set(d, re);
      }
      return re.test(host);
    }
    return host === d || host.endsWith('.' + d);
  };
  F.matchesDomains = function (host, inc, exc) {
    if (exc && exc.length && exc.some((d) => F.hostMatches(host, d))) return false;
    if (!inc || !inc.length) return true;
    return inc.some((d) => F.hostMatches(host, d));
  };

  F.parseDomains = function (s, sep) {
    const inc = [], exc = [];
    let bad = false;
    for (let d of (s || '').split(sep || ',')) {
      d = d.trim().toLowerCase();
      if (!d) continue;
      let neg = false;
      if (d[0] === '~') { neg = true; d = d.slice(1); }
      if (!/^[a-z0-9][a-z0-9.-]*(\.\*)?$/.test(d) || (d !== '*' && d.includes('*') && !d.endsWith('.*'))) { bad = true; continue; }
      (neg ? exc : inc).push(d);
    }
    return { inc, exc, bad: bad && !inc.length && !exc.length };
  };

  // ---------- low-level string scanning ----------
  function skipQuoted(s, i) {
    const q = s[i];
    let j = i + 1;
    while (j < s.length) {
      if (s[j] === '\\') { j += 2; continue; }
      if (s[j] === q) return j + 1;
      j++;
    }
    return s.length;
  }
  function findClose(s, open) {
    let d = 0;
    for (let i = open; i < s.length; i++) {
      const c = s[i];
      if (c === '\\') { i++; continue; }
      if (c === '(') d++;
      else if (c === ')') { d--; if (d === 0) return i; }
    }
    return -1;
  }

  F.splitSelectorList = function (sel) {
    const out = [];
    let depth = 0, cur = '';
    for (let i = 0; i < sel.length; i++) {
      const c = sel[i];
      if (c === '\\') { cur += sel.substr(i, 2); i++; continue; }
      if (c === '"' || c === "'") { const j = skipQuoted(sel, i); cur += sel.slice(i, j); i = j - 1; continue; }
      if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') depth--;
      if (c === ',' && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  F.splitScriptletArgs = function (inner) {
    const out = [];
    let cur = '', quote = null;
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c === '\\' && inner[i + 1] === ',') { cur += ','; i++; continue; }
      if (quote) { cur += c; if (c === quote) quote = null; continue; }
      if ((c === '"' || c === "'" || c === '`') && cur.trim() === '') { quote = c; cur += c; continue; }
      if (c === ',') { out.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    out.push(cur.trim());
    return out.map((a) => {
      const m = /^(['"`])([\s\S]*)\1$/.exec(a);
      return m ? m[2] : a;
    });
  };

  // ---------- procedural cosmetic selectors ----------
  const PROC = {
    'has-text': 'has-text', '-abp-contains': 'has-text', 'contains': 'has-text',
    'xpath': 'xpath', 'upward': 'upward', 'nth-ancestor': 'upward',
    'remove': 'remove', 'style': 'style',
    'matches-css': 'matches-css', 'matches-css-before': 'matches-css-before', 'matches-css-after': 'matches-css-after',
    'min-text-length': 'min-text', 'matches-path': 'path',
  };
  const REWRITE = { '-abp-has': 'has', 'if': 'has', 'if-not': 'not' };
  const BAD_OPS = new Set(['matches-attr', 'matches-prop', 'matches-media', 'others', 'watch-attr', 'matches-property']);
  const NESTED_RE = /:(has-text|-abp-contains|contains|xpath|upward|nth-ancestor|remove|style|matches-[a-z-]+|min-text-length|others|watch-attr)\(/;

  F.compileProcedural = function (sel) {
    const steps = [];
    let cur = '', i = 0, proc = false, rewritten = false;
    while (i < sel.length) {
      const c = sel[i];
      if (c === '\\') { cur += sel.substr(i, 2); i += 2; continue; }
      if (c === '[') {
        let j = i + 1;
        while (j < sel.length && sel[j] !== ']') { if (sel[j] === '"' || sel[j] === "'") j = skipQuoted(sel, j); else j++; }
        cur += sel.slice(i, j + 1); i = j + 1; continue;
      }
      if (c === ':') {
        const m = /^:([a-zA-Z-]+)\(/.exec(sel.slice(i, i + 40));
        if (m) {
          const name = m[1];
          const open = i + m[0].length - 1;
          const close = findClose(sel, open);
          if (close < 0) return { bad: 'unbalanced' };
          const arg = sel.slice(open + 1, close);
          if (BAD_OPS.has(name)) return { bad: name };
          if (PROC[name]) {
            if (cur || !steps.length) steps.push({ t: 'css', s: cur });
            steps.push({ t: PROC[name], a: arg });
            cur = ''; proc = true; i = close + 1; continue;
          }
          if (NESTED_RE.test(arg)) return { bad: 'nested' };
          if (REWRITE[name]) { cur += ':' + REWRITE[name] + '(' + arg + ')'; rewritten = true; i = close + 1; continue; }
          cur += sel.slice(i, close + 1); i = close + 1; continue;
        }
      }
      cur += c; i++;
    }
    if (!proc) return { native: rewritten ? cur : sel };
    if (cur) steps.push({ t: 'css', s: cur });
    for (let k = 0; k < steps.length; k++) {
      if ((steps[k].t === 'remove' || steps[k].t === 'style') && k !== steps.length - 1) return { bad: 'terminal-op' };
    }
    return { steps };
  };

  // ---------- cosmetic / scriptlet lines ----------
  const COS_RE = /^([\w.*~,\-]*)(#@?[?$%]?#)(.*)$/;

  F.parseCosmetic = function (line) {
    const m = COS_RE.exec(line);
    if (!m) return null;
    const dom = m[1], sep = m[2];
    const body = m[3].trim();
    if (!body) return null;
    if (/[$%]/.test(sep)) return { kind: 'unsupported', why: 'snippet' };
    const d = F.parseDomains(dom);
    if (d.bad) return { kind: 'unsupported', why: 'domain' };
    const exception = sep[1] === '@';

    if (body.startsWith('+js(')) {
      if (exception || !body.endsWith(')')) return { kind: 'unsupported', why: 'js-form' };
      return { kind: 'scriptlet', inc: d.inc, exc: d.exc, args: F.splitScriptletArgs(body.slice(4, -1)) };
    }

    const r = F.compileProcedural(body);
    if (r.bad) return { kind: 'unsupported', why: 'procedural:' + r.bad };
    // Procedural selectors run through querySelectorAll, so their arguments can't inject CSS.
    if (r.steps) return { kind: 'cosmetic', inc: d.inc, exc: d.exc, exception, proc: true, selector: body };
    // Plain selectors end up inside a stylesheet: refuse anything that could close the rule.
    if (/[{};]|\/\*/.test(r.native)) return { kind: 'unsupported', why: 'unsafe-selector' };
    return { kind: 'cosmetic', inc: d.inc, exc: d.exc, exception, proc: false, selector: r.native };
  };

  // ---------- network lines ----------
  const TYPES = {
    script: 'script', image: 'image', stylesheet: 'stylesheet', css: 'stylesheet',
    object: 'object', 'object-subrequest': 'object',
    xmlhttprequest: 'xmlhttprequest', xhr: 'xmlhttprequest',
    subdocument: 'sub_frame', frame: 'sub_frame',
    ping: 'ping', beacon: 'ping', media: 'media', font: 'font', websocket: 'websocket', other: 'other',
  };
  const OPT_RE = /^~?[a-z][a-z0-9_-]*(=[^,]*)?(,~?[a-z][a-z0-9_-]*(=[^,]*)?)*$/i;

  F.parseNetwork = function (line0) {
    let line = line0.trim();
    if (!line) return null;
    const p = {
      kind: 'network', raw: line0, allow: false, pattern: '', isRegex: false,
      types: [], notTypes: [], third: null, inc: [], exc: [], to: [], notTo: [], denyallow: [],
      methods: [], notMethods: [], matchCase: false, important: false, redirect: null,
      removeparam: undefined, csp: null, popup: false, doc: false, elemhide: false,
      generichide: false, badfilter: false, unsupported: null,
    };
    if (line.startsWith('@@')) { p.allow = true; line = line.slice(2); }
    let pat = line, optStr = '';
    const di = line.lastIndexOf('$');
    if (di !== -1 && OPT_RE.test(line.slice(di + 1))) { pat = line.slice(0, di); optStr = line.slice(di + 1); }
    p.pattern = pat;
    if (pat.length > 2 && pat[0] === '/' && pat[pat.length - 1] === '/') p.isRegex = true;

    for (const raw of optStr.split(',')) {
      let t = raw.trim();
      if (!t) continue;
      let neg = false;
      if (t[0] === '~') { neg = true; t = t.slice(1); }
      const eq = t.indexOf('=');
      const name = (eq < 0 ? t : t.slice(0, eq)).toLowerCase();
      const val = eq < 0 ? '' : t.slice(eq + 1);
      const bad = (why) => { if (!p.unsupported) p.unsupported = why || ('option:' + name); };
      switch (name) {
        case 'third-party': case '3p': case 'strict3p': p.third = !neg; break;
        case 'first-party': case '1p': case 'strict1p': p.third = neg; break;
        case 'match-case': p.matchCase = true; break;
        case 'important': p.important = true; break;
        case 'badfilter': p.badfilter = true; break;
        case 'all': break;
        case 'popup': case 'popunder': neg ? bad() : (p.popup = true); break;
        case 'document': case 'doc': neg ? bad() : (p.doc = true); break;
        case 'elemhide': case 'ehide': neg ? bad() : (p.elemhide = true); break;
        case 'generichide': case 'ghide': neg ? bad() : (p.generichide = true); break;
        case 'domain': case 'from': {
          const d = F.parseDomains(val, '|');
          if (d.bad || d.inc.concat(d.exc).some((x) => x.endsWith('.*'))) bad('domain-option');
          p.inc.push(...d.inc); p.exc.push(...d.exc); break;
        }
        case 'to': {
          const d = F.parseDomains(val, '|');
          if (d.bad || d.inc.concat(d.exc).some((x) => x.endsWith('.*'))) bad('to-option');
          p.to.push(...d.inc); p.notTo.push(...d.exc); break;
        }
        case 'denyallow': {
          const d = F.parseDomains(val, '|');
          if (d.bad || d.inc.some((x) => x.endsWith('.*'))) bad('denyallow'); else p.denyallow.push(...d.inc); break;
        }
        case 'method': {
          for (let m of val.toLowerCase().split('|')) {
            let n = false; if (m[0] === '~') { n = true; m = m.slice(1); }
            if (!/^(connect|delete|get|head|options|patch|post|put)$/.test(m)) { bad('method'); break; }
            (n ? p.notMethods : p.methods).push(m);
          }
          break;
        }
        case 'redirect': neg || !val ? bad() : (p.redirect = val); break;
        case 'removeparam':
          if (neg || !val || val[0] === '/' || val[0] === '~' || /[|*]/.test(val)) bad('removeparam-form'); else p.removeparam = val;
          break;
        case 'csp': !val || neg ? bad('csp-empty') : (p.csp = val); break;
        default:
          if (TYPES[name]) (neg ? p.notTypes : p.types).push(TYPES[name]);
          else bad();
      }
    }
    p.types = [...new Set(p.types)].sort();
    p.notTypes = [...new Set(p.notTypes)].filter((t) => !p.types.includes(t)).sort();
    return p;
  };

  F.parseLine = function (line) {
    line = line.trim();
    if (!line || line[0] === '!' || line[0] === '[' || line.startsWith('# ')) return null;
    const c = F.parseCosmetic(line);
    if (c) return c;
    if (/#@?[?$%]?#/.test(line) && !/^[|@/]/.test(line)) return { kind: 'unsupported', why: 'cosmetic-syntax' };
    return F.parseNetwork(line);
  };

  // ---------- network -> declarativeNetRequest ----------
  F.normalizePattern = function (pattern) {
    let f = pattern.replace(/\*+$/, '');
    if (f.startsWith('||')) {
      if (f[2] === '*' || f[2] === '|') return { skip: 'odd anchor' };
    } else {
      f = f.replace(/^\*+/, '');
    }
    if (/[^\x21-\x7e]/.test(f)) return { skip: 'non-ascii' };
    if (f !== '' && f.replace(/[|^*]/g, '').length < 3) return { skip: 'too short' };
    return { f };
  };

  F.regexOk = (b) => b.length <= 250 && !/\(\?[=!<>]|\\[1-9]|\\k<|\\u[0-9a-f]{4}|\\p\{|[*+?}]\+/i.test(b);

  const REDIRECTS = {
    'noop.js': 'noop.js', 'noopjs': 'noop.js', 'noop.html': 'noop.html', 'noopframe': 'noop.html',
    'noop.txt': 'noop.txt', 'nooptext': 'noop.txt', 'noop.css': 'noop.css',
    '1x1.gif': '1x1.gif', '1x1-transparent.gif': '1x1.gif',
    '2x2.png': '2x2.png', '2x2-transparent.png': '2x2.png',
    '3x2.png': '3x2.png', '3x2-transparent.png': '3x2.png',
    '32x32.png': '32x32.png', '32x32-transparent.png': '32x32.png',
    'noop-0.1s.mp3': 'noop-0.1s.mp3', 'noopmp3-0.1s': 'noop-0.1s.mp3',
    'noop-1s.mp4': 'noop-1s.mp4', 'noopmp4-1s': 'noop-1s.mp4',
    'google-ima.js': 'google-ima.js', 'google-ima3': 'google-ima.js',
    'googletagservices_gpt.js': 'googletagservices_gpt.js', 'googletagservices.com/gpt.js': 'googletagservices_gpt.js',
    'googlesyndication_adsbygoogle.js': 'googlesyndication_adsbygoogle.js', 'googlesyndication.com/adsbygoogle.js': 'googlesyndication_adsbygoogle.js',
    'google-analytics_analytics.js': 'google-analytics_analytics.js', 'google-analytics.com/analytics.js': 'google-analytics_analytics.js',
    'googletagmanager_gtm.js': 'googletagmanager_gtm.js', 'googletagmanager.com/gtm.js': 'googletagmanager_gtm.js',
    'fingerprint2.js': 'fingerprint2.js', 'amazon_apstag.js': 'amazon_apstag.js',
  };
  F.redirectFile = (name) => REDIRECTS[name.replace(/:\d+$/, '').toLowerCase()] || null;

  /* Returns { skip } | { popup } | { flags?, rule?, pure? } */
  F.toDNR = function (p) {
    if (p.unsupported) return { skip: p.unsupported };
    if (p.badfilter) return { skip: 'badfilter' };
    if (p.popup) return { popup: true };

    // `||bad.example^$doc` blocks the page itself (used by the badware lists).
    if (p.doc && !p.allow && !p.elemhide && !p.generichide) {
      p = Object.assign({}, p, { doc: false, types: ['main_frame', 'sub_frame'], notTypes: [] });
    }

    const res = {};
    const flags = p.doc || p.elemhide || p.generichide ? { doc: p.doc, elemhide: p.elemhide, generichide: p.generichide } : null;
    if (flags) {
      if (!p.allow) return { skip: 'non-allow flag' };
      res.flags = flags;
      if (!p.doc) return res;
    }

    const cond = {};
    if (p.isRegex) {
      const body = p.pattern.slice(1, -1);
      if (!F.regexOk(body)) return { skip: 'regex-unsupported' };
      cond.regexFilter = body;
    } else {
      const n = F.normalizePattern(p.pattern);
      if (n.skip) return { skip: n.skip };
      if (n.f) cond.urlFilter = n.f;
    }

    if (p.types.length) cond.resourceTypes = p.types;
    else if (p.notTypes.length) cond.excludedResourceTypes = p.notTypes;
    if (p.third !== null) cond.domainType = p.third ? 'thirdParty' : 'firstParty';

    const isCsp = p.csp !== null;
    if (isCsp) {
      if (p.inc.length) cond.requestDomains = p.inc.slice();
      if (p.exc.length) cond.excludedRequestDomains = p.exc.slice();
    } else {
      if (p.inc.length) cond.initiatorDomains = p.inc.slice();
      if (p.exc.length) cond.excludedInitiatorDomains = p.exc.slice();
    }
    if (p.to.length) { if (cond.requestDomains) return { skip: 'to+domain' }; cond.requestDomains = p.to.slice(); }
    const excReq = [...(cond.excludedRequestDomains || []), ...p.notTo, ...p.denyallow];
    if (excReq.length) cond.excludedRequestDomains = excReq;
    if (p.methods.length) cond.requestMethods = p.methods;
    else if (p.notMethods.length) cond.excludedRequestMethods = p.notMethods;
    if (p.matchCase) cond.isUrlFilterCaseSensitive = true;

    let action, priority;
    if (flags && p.doc) {
      action = { type: 'allowAllRequests' };
      cond.resourceTypes = ['main_frame'];
      delete cond.excludedResourceTypes;
      priority = F.PRIO.DOC;
    } else if (isCsp) {
      if (p.allow) return { skip: 'csp-allow' };
      action = { type: 'modifyHeaders', responseHeaders: [{ header: 'Content-Security-Policy', operation: 'append', value: p.csp }] };
      cond.resourceTypes = ['main_frame', 'sub_frame'];
      delete cond.excludedResourceTypes;
      priority = F.PRIO.REDIRECT;
    } else if (p.removeparam !== undefined) {
      if (p.allow) return { skip: 'removeparam-allow' };
      action = { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: [p.removeparam] } } } };
      if (!cond.resourceTypes && !cond.excludedResourceTypes) cond.resourceTypes = ['main_frame', 'sub_frame', 'xmlhttprequest'];
      priority = F.PRIO.REDIRECT;
    } else if (p.redirect) {
      if (p.allow) return { skip: 'redirect-allow' };
      const file = F.redirectFile(p.redirect);
      if (!file) return { skip: 'redirect:unknown' };
      action = { type: 'redirect', redirect: { extensionPath: '/resources/' + file } };
      priority = p.important ? F.PRIO.IMPORTANT + 1 : F.PRIO.REDIRECT;
    } else {
      action = { type: p.allow ? 'allow' : 'block' };
      priority = p.allow ? F.PRIO.ALLOW : p.important ? F.PRIO.IMPORTANT : F.PRIO.BLOCK;
    }

    const hasMatcher = cond.urlFilter || cond.regexFilter || cond.requestDomains || cond.initiatorDomains;
    const isGlobalRemoveparam = p.removeparam !== undefined && !p.allow;
    if (!hasMatcher && !isGlobalRemoveparam) return { skip: 'too broad' };

    res.rule = { priority, action, condition: cond };

    const pm = /^\|\|([a-z0-9.-]+)\^?$/i.exec(p.pattern);
    if (pm && !p.isRegex && HOST_RE.test(pm[1].toLowerCase()) && action.type !== 'modifyHeaders' && !flags && p.removeparam === undefined && !p.redirect && !p.csp &&
        !p.inc.length && !p.exc.length && !p.to.length && !p.notTo.length && !p.denyallow.length && !p.methods.length && !p.notMethods.length && !p.matchCase) {
      res.pure = {
        host: pm[1].toLowerCase(), allow: p.allow, important: p.important,
        types: p.types, notTypes: p.notTypes, domainType: cond.domainType || null,
      };
    }
    return res;
  };

  // $popup rules: { host, allow } for plain domains, { rule } for patterns, { skip } otherwise
  F.popupRule = function (p) {
    const pm = /^\|\|([a-z0-9.-]+)\^?$/i.exec(p.pattern);
    if (pm && HOST_RE.test(pm[1].toLowerCase()) && !p.inc.length && !p.exc.length && p.third === null && !p.isRegex) {
      return { host: pm[1].toLowerCase(), allow: p.allow };
    }
    if (p.isRegex) return { skip: 'popup:regex' };
    const n = F.normalizePattern(p.pattern);
    if (n.skip) return { skip: 'popup:' + n.skip };
    if (!n.f && !p.inc.length) return { skip: 'popup:too broad' };
    return { rule: { re: n.f ? F.patternToRegex(n.f) : '', allow: p.allow, third: p.third, inc: p.inc, exc: p.exc } };
  };

  // ABP pattern -> JS RegExp source (popup matching)
  F.patternToRegex = function (pat) {
    let prefix = '', suffix = '';
    if (pat.startsWith('||')) { prefix = '^[a-z][a-z0-9+.-]*:\\/\\/(?:[^/?#]*\\.)?'; pat = pat.slice(2); }
    else if (pat.startsWith('|')) { prefix = '^'; pat = pat.slice(1); }
    if (pat.endsWith('|')) { suffix = '$'; pat = pat.slice(0, -1); }
    let re = '';
    for (const c of pat) {
      if (c === '*') re += '.*';
      else if (c === '^') re += '(?:[^\\w%.-]|$)';
      else re += c.replace(/[.+?${}()|[\]\\/]/g, '\\$&');
    }
    return prefix + re + suffix;
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = F;
  else root.PBFilters = F;
})(typeof globalThis !== 'undefined' ? globalThis : this);

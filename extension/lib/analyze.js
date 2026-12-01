/* Ad-type analysis. scan() runs inside the page (content script); classifyUrl() is also used by the popup. */
(function (root) {
  'use strict';
  const A = {};

  A.KINDS = {
    banner: 'Display banners',
    adslot: 'Ad containers',
    native: 'Sponsored / native',
    video: 'Video ads',
    overlay: 'Overlays & interstitials',
    sticky: 'Sticky ad bars',
    antiadblock: 'Ad-blocker walls',
    popup: 'Popup attempts',
    thirdparty: 'Ad requests that got through',
  };

  const IAB = [[300, 250], [336, 280], [728, 90], [970, 90], [970, 250], [160, 600], [300, 600], [320, 50], [320, 100],
    [468, 60], [300, 50], [250, 250], [120, 600], [234, 60], [180, 150], [300, 1050], [970, 66], [728, 15]];
  const isIab = (w, h) => IAB.some(([a, b]) => Math.abs(w - a) <= 6 && Math.abs(h - b) <= 6);

  const KNOWN_AD_HOST = /(doubleclick|googlesyndication|googleadservices|adservice\.google|adsystem|amazon-adsystem|adnxs|adsrvr|criteo|taboola|outbrain|revcontent|mgid|pubmatic|rubiconproject|openx|casalemedia|indexww|smartadserver|adform|yieldmo|teads|sharethrough|media\.net|bidswitch|moatads|2mdn|zedo|exoclick|propellerads|popads|popcash|juicyads|trafficjunky|adsterra|adcash|zergnet|nativo|adroll|quantcast|lijit|sovrn|triplelift|33across|gumgum|connatix|primis|vidazoo)/i;
  const AD_URL = new RegExp(KNOWN_AD_HOST.source + '|(^|[./])(ads?|adserver|adservice|banners?)\\.|/(ads?|adv|adserve|banners?|pagead|sponsored)/|[?&/_-](vast|vmap|prebid|adunit)\\b', 'i');
  const EMBED_OK = /(youtube|youtu\.be|vimeo|spotify|soundcloud|google\.com\/maps|maps\.google|recaptcha|hcaptcha|stripe|paypal|twitter|x\.com|facebook\.com\/plugins|instagram|tiktok|disqus|typeform|calendly|codepen|datawrapper|flourish|giphy|twitch)/i;

  const tokensOf = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const ADWORD = new Set(['ad', 'ads', 'adv', 'advert', 'adverts', 'advertisement', 'advertisements', 'advertising', 'adunit', 'adslot', 'adslots',
    'adbox', 'adbanner', 'adwrap', 'adwrapper', 'adcontainer', 'adframe', 'adsense', 'sponsored', 'sponsor', 'sponsors', 'promoted', 'dfp', 'gpt']);
  const COMPOUND = /^(ad|ads|adv)(box|banner|wrap|wrapper|container|frame|slot|unit|label|holder|space|spot|zone|placeholder|top|bottom|side|sidebar|inner|content|block|area|leaderboard|rectangle|skyscraper)s?$/;
  const adish = (s) => { for (const t of tokensOf(s)) { if (ADWORD.has(t) || COMPOUND.test(t) || t.startsWith('adsbygoogle')) return true; } return false; };
  const STRONG = /adsbygoogle|div-gpt-ad|google_ads|googlesyndication|dfp-ad|adslot|ad-slot|ad_slot|adunit|ad-unit|ad_unit|advertisement|taboola|outbrain/i;

  const SPONSOR_RE = /^(sponsored( content| post| link| links)?|promoted( post| content| by .{1,30})?|advertisement|advertising|ad|ads|paid partnership|paid content|partner content|suggested post|sponsored by .{1,30})$/i;
  const ANTI_A = /ad[\s-]?block(er|ing)?|blocking (our )?ads|block(ing)? ads|ad[\s-]?filter/i;
  const ANTI_B = /(disable|turn off|pause|whitelist|allow ?list|allow|detected|support us|please|deactivate|exception|switch off)/i;

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'BR', 'HR', 'PATH', 'SVG', 'SOURCE', 'TRACK']);
  const STRUCT = new Set(['BODY', 'HTML', 'MAIN', 'ARTICLE', 'HEADER', 'NAV', 'FOOTER', 'SECTION', 'FORM', 'ASIDE']);

  const base = (h) => h.split('.').slice(-2).join('.');

  // ---------- network classification (also used by the popup) ----------
  A.classifyUrl = function (url, type) {
    if (/(vast|vmap|ima3|preroll|midroll|get_midroll|\/ads?\/[^?]*\.(mp4|m3u8|webm))/i.test(url) || (type === 'media' && AD_URL.test(url))) return 'Video ads';
    if (/(popads|popcash|propeller|exoclick|juicyads|trafficjunky|adsterra|onclickads|clickadu|hilltopads|popunder|pushwhy|push-?notification)/i.test(url)) return 'Popup / push networks';
    if (/(taboola|outbrain|revcontent|mgid|zergnet|nativo|sharethrough|teads|content-?recommendation)/i.test(url)) return 'Native / sponsored';
    if (/(analytics|tracking|tracker|\/pixel|beacon|telemetry|metrics|\/collect|segment\.|mixpanel|hotjar|clarity\.ms|fullstory|facebook\.com\/tr|googletagmanager|gtm\.js|\/gtag\/|scorecardresearch|chartbeat|quantserve|comscore|newrelic|sentry)/i.test(url)) return 'Trackers & analytics';
    if (AD_URL.test(url)) return 'Display ads';
    return 'Other blocked requests';
  };

  // ---------- selector generation ----------
  const UNSTABLE = /\d{5,}|[0-9a-f]{9,}|^(css|sc|jsx|svelte|emotion|styled|chakra|tw|_)[-_]?[a-z0-9]{4,}$/i;
  A.selectorFor = function (el, doc) {
    const q = (s) => { try { return doc.querySelectorAll(s); } catch { return []; } };
    const esc = (s) => ((doc.defaultView.CSS && doc.defaultView.CSS.escape) ? doc.defaultView.CSS.escape(s) : s.replace(/[^\w-]/g, '\\$&'));
    const contains = (s) => { const l = q(s); return l.length && Array.prototype.includes.call(l, el) ? l.length : 0; };
    const tag = el.tagName.toLowerCase();

    if (el.id) {
      if (!UNSTABLE.test(el.id)) {
        const s = '#' + esc(el.id);
        if (contains(s) === 1) return { selector: s, fragile: false };
      } else {
        const m = /^([A-Za-z][A-Za-z_-]{3,}?[_-])(?=\w*\d)/.exec(el.id) || /^([A-Za-z_-]{4,})(?=\d)/.exec(el.id);
        if (m) { const s = `${tag}[id^="${m[1]}"]`; const n = contains(s); if (n && n <= 30) return { selector: s, fragile: false }; }
      }
    }
    const cls = Array.from(el.classList || []).filter((c) => c.length <= 40 && !UNSTABLE.test(c))
      .sort((a, b) => (adish(b) ? 1 : 0) - (adish(a) ? 1 : 0));
    for (let n = 1; n <= Math.min(3, cls.length); n++) {
      const s = tag + cls.slice(0, n).map((c) => '.' + esc(c)).join('');
      const cnt = contains(s);
      if (cnt && (cnt <= 3 || (cnt <= 30 && adish(s)))) return { selector: s, fragile: false };
    }
    if (tag === 'iframe') {
      try {
        const h = new URL(el.getAttribute('src') || '', doc.baseURI).hostname;
        if (h) { const s = `iframe[src*="${h}"]`; const cnt = contains(s); if (cnt && cnt <= 30) return { selector: s, fragile: false }; }
      } catch { /* fall through */ }
    }
    for (const a of el.getAttributeNames ? el.getAttributeNames() : []) {
      const v = el.getAttribute(a);
      if (/^data-(ad|google|slot|testid|component|type)/.test(a) && v && v.length <= 60 && !/["\\]/.test(v)) {
        const s = `${tag}[${a}="${v}"]`; const cnt = contains(s);
        if (cnt && cnt <= 10) return { selector: s, fragile: false };
      }
    }
    const parts = [];
    let cur = el;
    for (let d = 0; d < 5 && cur && cur !== doc.body; d++) {
      if (cur.id && !UNSTABLE.test(cur.id)) { parts.unshift('#' + esc(cur.id)); break; }
      const parent = cur.parentElement;
      let part = cur.tagName.toLowerCase();
      if (parent) {
        const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return { selector: parts.join(' > '), fragile: true };
  };

  // ---------- DOM scan ----------
  A.scan = function (doc, opts) {
    opts = opts || {};
    const win = doc.defaultView;
    const host = (opts.host || doc.location.hostname).replace(/^www\./, '');
    const siteBase = base(host);
    const vw = win.innerWidth, vh = win.innerHeight;
    const groups = new Map();
    const claimed = [];
    const isClaimed = (el) => claimed.some((c) => c === el || c.contains(el));
    const rectOf = (el) => el.getBoundingClientRect();
    const visible = (el, r) => {
      const s = win.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && r.width > 1 && r.height > 1;
    };
    const CONF = { high: 3, medium: 2, low: 1 };
    const describe = (el, r) => `${el.tagName.toLowerCase()} ${Math.round(r.width)}×${Math.round(r.height)}`;

    function record(kind, el, conf, o) {
      o = o || {};
      const sel = o.selector ? { selector: o.selector, fragile: false } : A.selectorFor(el, doc);
      const key = kind + '|' + sel.selector;
      let f = groups.get(key);
      if (!f) {
        f = {
          id: key, kind, label: A.KINDS[kind], confidence: conf, selector: sel.selector, fragile: sel.fragile,
          applicable: o.applicable !== false, count: 0, samples: [], note: o.note || '',
          filters: o.filters || [`${host}##${sel.selector}`],
        };
        groups.set(key, f);
      }
      if (CONF[conf] > CONF[f.confidence]) f.confidence = conf;
      f.count++;
      if (o.sample && f.samples.length < 3) f.samples.push(o.sample);
      return f;
    }

    // Hide the wrapper too when it only exists to hold the ad (avoids blank gaps).
    function wrapperOf(el) {
      let cur = el;
      for (let d = 0; d < 3; d++) {
        const p = cur.parentElement;
        if (!p || STRUCT.has(p.tagName) || p === doc.body) break;
        if (p.children.length !== 1 || (p.textContent || '').trim().replace(/\s+/g, '') !== (cur.textContent || '').trim().replace(/\s+/g, '')) break;
        const pr = rectOf(p), cr = rectOf(cur);
        if (pr.width > cr.width + 60 || pr.height > cr.height + 60) break;
        cur = p;
      }
      return cur;
    }

    function cardOf(el) {
      let cur = el;
      for (let d = 0; d < 6; d++) {
        const p = cur.parentElement;
        if (!p || p === doc.body || STRUCT.has(p.tagName) && p.tagName !== 'ARTICLE') break;
        if (p.tagName === 'LI' || p.tagName === 'ARTICLE' || /^(article|listitem)$/.test(p.getAttribute('role') || '')) return p;
        const sibs = Array.from(p.children).filter((c) => c.tagName === cur.tagName);
        if (sibs.length >= 3 && cur !== el) return cur;
        cur = p;
      }
      return cur;
    }

    let scanned = 0;
    if (doc.body) {
      const all = doc.body.getElementsByTagName('*');
      const limit = Math.min(all.length, 8000);
      for (let i = 0; i < limit; i++) {
        const el = all[i];
        try {
          if (SKIP_TAGS.has(el.tagName) || el instanceof win.SVGElement) continue;
          scanned++;
          if (isClaimed(el)) continue;
          const tag = el.tagName;
          const cn = typeof el.className === 'string' ? el.className : '';
          const idc = (el.id || '') + ' ' + cn;

          // 1. labelled sponsored content
          if (!el.children.length) {
            const tx = (el.textContent || '').trim();
            const al = (el.getAttribute('aria-label') || '').trim();
            if ((tx && tx.length <= 40 && SPONSOR_RE.test(tx)) || (al && al.length <= 40 && SPONSOR_RE.test(al))) {
              const r0 = rectOf(el);
              if (visible(el, r0)) {
                const card = cardOf(el);
                const r = rectOf(card);
                if (r.height <= vh * 0.9 && r.width * r.height <= vw * vh * 0.5 && !isClaimed(card)) {
                  record('native', card, 'medium', { note: `labelled “${tx || al}”`, sample: describe(card, r) });
                  claimed.push(card);
                  continue;
                }
              }
            }
          }

          // 2. iframes
          if (tag === 'IFRAME') {
            const r = rectOf(el);
            if (!visible(el, r)) continue;
            const src = el.getAttribute('src') || el.getAttribute('data-src') || '';
            let h = '';
            try { h = new URL(src, doc.baseURI).hostname; } catch { /* about:blank etc */ }
            const third = h && base(h) !== siteBase;
            if (third && EMBED_OK.test(h + src)) continue;
            const adUrl = AD_URL.test(h + ' ' + src);
            const adId = adish(idc) || /google_ads|gpt|ad_iframe|aswift/i.test(idc);
            const iab = isIab(r.width, r.height);
            let conf = null;
            if (adUrl) conf = 'high';
            else if (adId && iab) conf = 'high';
            else if (adId) conf = 'medium';
            else if (iab && third && src) conf = 'medium';
            if (!conf) continue;
            const target = wrapperOf(el);
            record('banner', target, conf, { sample: `${describe(el, r)}${h ? ' → ' + h : ''}` });
            claimed.push(target);
            continue;
          }

          // 3. known ad containers
          const dataAd = el.hasAttribute('data-ad-slot') || el.hasAttribute('data-ad-client') || el.hasAttribute('data-google-query-id') ||
            el.hasAttribute('data-ad-unit') || el.hasAttribute('data-ad');
          const strong = STRONG.test(idc) || dataAd || (tag === 'INS' && /adsbygoogle/.test(idc));
          const weak = !strong && adish(idc);
          if (!strong && !weak) continue;
          if (STRUCT.has(tag)) continue;
          const r = rectOf(el);
          if (!visible(el, r)) continue;
          if (r.height > vh * 1.2 || r.width * r.height > vw * vh * 0.6) continue;
          if ((el.textContent || '').length > 800 && !el.querySelector('iframe, ins, img')) continue;
          if (el.querySelector('article, main, h1, form')) continue;
          const iab = isIab(r.width, r.height);
          const hasFrame = !!el.querySelector('iframe, ins.adsbygoogle');
          let conf = strong ? 'high' : (iab || hasFrame) ? 'medium' : null;
          if (!conf) continue;
          const kind = (iab || hasFrame || el.querySelector('img, a, video')) ? 'banner' : 'adslot';
          const target = wrapperOf(el);
          record(kind, target, conf, { sample: describe(el, r) });
          claimed.push(target);
        } catch { /* skip odd element */ }
      }
    }

    // 4. video ad UI
    const VIDEO_STATE = ['.html5-video-player.ad-showing', '.html5-video-player.ad-interrupting', '.jw-flag-ads', '.vjs-ad-playing'];
    const VIDEO_UI = ['.ytp-ad-module', '.ytp-ad-player-overlay', '.video-ads', '.ima-ad-container', '.videoAdUi', '[class*="video-ad" i]', '[class*="preroll" i]', '[id*="preroll" i]'];
    for (const s of VIDEO_STATE) {
      let el = null;
      try { el = doc.querySelector(s); } catch { /* ignore */ }
      if (el) record('video', el, 'high', { selector: s, applicable: false, note: 'a video ad is playing: the built-in skipper handles this one', filters: [], sample: s });
    }
    for (const s of VIDEO_UI) {
      let list = [];
      try { list = Array.from(doc.querySelectorAll(s)); } catch { /* ignore */ }
      for (const el of list) {
        const r = rectOf(el);
        if (!visible(el, r) || isClaimed(el)) continue;
        record('video', el, 'high', { selector: s, sample: describe(el, r) });
      }
    }

    // 5. overlays, sticky bars, ad-blocker walls
    const cand = [];
    if (doc.body) for (const c of doc.body.children) { cand.push(c); for (const g of c.children) cand.push(g); }
    let antiFound = false;
    const backdrops = [];
    for (const el of cand.slice(0, 400)) {
      try {
        if (SKIP_TAGS.has(el.tagName) || isClaimed(el)) continue;
        const s = win.getComputedStyle(el);
        if (s.position !== 'fixed' && s.position !== 'sticky') continue;
        const r = rectOf(el);
        if (!visible(el, r)) continue;
        const z = parseInt(s.zIndex, 10) || 0;
        const cover = (r.width * r.height) / (vw * vh);
        const text = (el.textContent || '').trim();
        const hasFrame = !!el.querySelector('iframe');
        const idc = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '');
        const adWords = adish(idc);
        if (text.length <= 700 && ANTI_A.test(text) && ANTI_B.test(text) && (cover >= 0.08 || z >= 100)) {
          record('antiadblock', el, 'high', { note: 'asks you to disable your ad blocker', sample: describe(el, r) });
          claimed.push(el); antiFound = true;
        } else if (cover >= 0.9 && text.length === 0 && z >= 100) {
          backdrops.push([el, r]);
        } else if (cover >= 0.35) {
          const conf = hasFrame || adWords ? 'medium' : 'low';
          record('overlay', el, conf, { note: conf === 'low' ? 'a modal or overlay: not necessarily an ad' : 'overlay with ad content', sample: describe(el, r) });
          claimed.push(el);
        } else if (r.width >= vw * 0.6 && r.height <= vh * 0.25 && (r.top <= 2 || r.bottom >= vh - 2) && (hasFrame || adWords || isIab(r.width, r.height))) {
          record('sticky', el, 'medium', { sample: describe(el, r) });
          claimed.push(el);
        }
      } catch { /* skip */ }
    }
    if (antiFound) {
      for (const [el, r] of backdrops) record('antiadblock', el, 'medium', { note: 'dimming layer behind the wall', sample: describe(el, r) });
      const locked = (el) => { const o = win.getComputedStyle(el).overflow; return o === 'hidden' || o === 'clip'; };
      if (doc.body && (locked(doc.body) || locked(doc.documentElement))) {
        const f = record('antiadblock', doc.body, 'high', {
          selector: 'body', applicable: true, note: 'page scrolling is locked',
          filters: [`${host}##body:style(overflow: auto !important)`, `${host}##html:style(overflow: auto !important)`],
          sample: 'scroll lock',
        });
        f.label = 'Ad-blocker walls';
      }
    }

    // 6. popups opened by scripts
    const pops = new Map();
    for (const u of opts.popups || []) {
      let h = '';
      try { h = new URL(u, doc.baseURI).hostname; } catch { /* ignore */ }
      if (!h) continue;
      pops.set(h, (pops.get(h) || 0) + 1);
    }
    for (const [h, n] of pops) {
      const f = record('popup', doc.body || doc.documentElement, 'high', { selector: h, applicable: !!h && h !== host, filters: h === host ? [] : [`||${h}^$popup`], note: 'opened a new window', sample: 'window.open → ' + h });
      f.count = n;
    }

    // 7. ad-looking third-party requests that were NOT blocked
    try {
      const byHost = new Map();
      for (const e of win.performance.getEntriesByType('resource').slice(0, 3000)) {
        let u;
        try { u = new URL(e.name); } catch { continue; }
        if (!/^https?:$/.test(u.protocol) || base(u.hostname) === siteBase) continue;
        if (!AD_URL.test(u.hostname + u.pathname)) continue;
        const rec = byHost.get(u.hostname) || { n: 0, strong: false, sample: u.pathname.slice(0, 40) };
        rec.n++;
        rec.strong = rec.strong || KNOWN_AD_HOST.test(u.hostname);
        byHost.set(u.hostname, rec);
      }
      for (const [h, rec] of byHost) {
        const f = record('thirdparty', doc.documentElement, rec.strong ? 'high' : 'medium', {
          selector: h, filters: [`||${h}^$domain=${host}`], note: 'loaded on this page and not blocked', sample: h + rec.sample,
        });
        f.count = rec.n;
      }
    } catch { /* performance API unavailable */ }

    // finalise: counts of what currently matches
    const findings = [];
    for (const f of groups.values()) {
      if (f.kind !== 'popup' && f.kind !== 'thirdparty' && f.applicable) {
        try {
          const n = doc.querySelectorAll(f.selector).length;
          if (n) f.count = n;
        } catch { /* keep */ }
      }
      findings.push(f);
    }
    const order = { high: 0, medium: 1, low: 2 };
    findings.sort((a, b) => order[a.confidence] - order[b.confidence] || b.count - a.count);
    return { findings, stats: { scanned, host, viewport: [vw, vh] } };
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = A;
  else root.PBAnalyze = A;
})(typeof globalThis !== 'undefined' ? globalThis : this);

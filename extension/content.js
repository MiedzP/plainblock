// Per-frame content script: cosmetic filtering, procedural filters, video-ad skipping, Analyze.
(() => {
  'use strict';
  if (!/^https?:$/.test(location.protocol)) return;
  const api = globalThis.browser ?? globalThis.chrome;
  const F = globalThis.PBFilters;
  const A = globalThis.PBAnalyze;
  const isTop = window === window.top;
  const host = location.hostname.toLowerCase();
  const send = async (m) => { try { return await api.runtime.sendMessage(m); } catch { return null; } };

  let state = null;
  const popupLog = [];

  // popups attempted from page scripts (reported by the page-world script)
  window.addEventListener('__pb_open', (e) => {
    const url = String(e.detail);
    popupLog.push(url);
    send({ type: 'popup-attempt', url });
  });

  // ---------- procedural cosmetic filters ----------
  const done = new WeakSet();
  const compiled = [];

  const qsa = (root, sel) => { try { return Array.from(root.querySelectorAll(sel)); } catch { return []; } };
  const textMatcher = (arg) => {
    const m = /^\/(.+)\/([a-z]*)$/i.exec(arg);
    if (m) {
      try { const re = new RegExp(m[1], m[2].replace(/[gy]/g, '')); return (s) => re.test(s); } catch { return () => false; }
    }
    const low = arg.toLowerCase();
    return (s) => s.toLowerCase().includes(low);
  };

  function runSteps(steps) {
    let nodes = null, final = null;
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      if (st.t === 'css') {
        if (nodes === null) {
          nodes = st.s ? qsa(document, st.s) : (steps[i + 1] && steps[i + 1].t === 'xpath' ? [document] : qsa(document, '*'));
        } else {
          const rel = /^\s*[>+~]/.test(st.s) ? st.s : ' ' + st.s;
          const out = new Set();
          for (const n of nodes) for (const m of qsa(n, ':scope' + rel)) out.add(m);
          nodes = [...out];
        }
        continue;
      }
      if (nodes === null) nodes = qsa(document, '*');
      switch (st.t) {
        case 'has-text': { const t = textMatcher(st.a); nodes = nodes.filter((n) => t(n.textContent || '')); break; }
        case 'min-text': { const k = +st.a || 0; nodes = nodes.filter((n) => (n.textContent || '').length >= k); break; }
        case 'upward': {
          const k = /^\d+$/.test(st.a.trim()) ? parseInt(st.a, 10) : -1;
          nodes = nodes.map((n) => {
            if (k >= 0) { let e = n; for (let j = 0; j < k && e; j++) e = e.parentElement; return e; }
            return n.parentElement ? n.parentElement.closest(st.a) : null;
          }).filter(Boolean);
          break;
        }
        case 'xpath': {
          const out = [];
          for (const n of nodes) {
            try {
              const r = document.evaluate(st.a, n, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
              for (let j = 0; j < r.snapshotLength; j++) { const e = r.snapshotItem(j); if (e.nodeType === 1) out.push(e); }
            } catch { /* bad xpath */ }
          }
          nodes = out;
          break;
        }
        case 'matches-css': case 'matches-css-before': case 'matches-css-after': {
          const pseudo = st.t === 'matches-css-before' ? '::before' : st.t === 'matches-css-after' ? '::after' : null;
          const c = st.a.indexOf(':');
          const prop = st.a.slice(0, c).trim();
          const t = textMatcher(st.a.slice(c + 1).trim());
          nodes = nodes.filter((n) => n.nodeType === 1 && t(getComputedStyle(n, pseudo).getPropertyValue(prop)));
          break;
        }
        case 'path': { if (!textMatcher(st.a)(location.pathname + location.search)) nodes = []; break; }
        case 'remove': case 'style': final = st; break;
        default: break;
      }
    }
    return { nodes: nodes || [], final };
  }

  function applyResult(res) {
    for (const n of res.nodes) {
      if (!(n instanceof Element) || done.has(n)) continue;
      const style = res.final && res.final.t === 'style';
      if (!style && (n === document.documentElement || n === document.body)) continue;
      done.add(n);
      if (res.final && res.final.t === 'remove') n.remove();
      else if (style) n.style.cssText += ';' + res.final.a;
      else n.style.setProperty('display', 'none', 'important');
    }
  }

  let procTimer = 0, lastProc = 0;
  function scheduleProc() {
    if (!compiled.length || procTimer) return;
    const wait = Math.max(0, 250 - (Date.now() - lastProc));
    procTimer = setTimeout(() => {
      procTimer = 0; lastProc = Date.now();
      for (const steps of compiled) { try { applyResult(runSteps(steps)); } catch { /* ignore */ } }
    }, wait);
  }

  // ---------- generic selectors, looked up by the ids/classes actually present ----------
  const seen = new Set();
  let queue = new Set(), keyTimer = 0;

  function harvest(node) {
    if (!node || node.nodeType !== 1) return;
    const add = (el) => {
      if (el.id) { const k = '#' + el.id; if (!seen.has(k)) { seen.add(k); queue.add(k); } }
      const cl = el.classList;
      if (cl) for (let i = 0; i < cl.length; i++) { const k = '.' + cl[i]; if (!seen.has(k)) { seen.add(k); queue.add(k); } }
    };
    add(node);
    const all = node.querySelectorAll('[id],[class]');
    for (let i = 0; i < all.length; i++) add(all[i]);
  }
  function flushKeys() {
    keyTimer = 0;
    if (!queue.size || !state || !state.generic) return;
    const keys = [...queue];
    queue = new Set();
    for (let i = 0; i < keys.length; i += 4000) send({ type: 'keys', keys: keys.slice(i, i + 4000), exc: state.exc || [] });
  }

  // ---------- video ad skipper (YouTube-style players) ----------
  function skipVideoAds() {
    const p = document.querySelector('.html5-video-player.ad-showing, .html5-video-player.ad-interrupting');
    if (!p) return;
    for (const b of document.querySelectorAll('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-overlay-close-button')) b.click();
    const v = p.querySelector('video');
    if (v && isFinite(v.duration) && v.duration > 0 && v.currentTime < v.duration - 0.1) { v.muted = true; v.currentTime = v.duration; }
  }

  // ---------- Analyze / highlight requests from the popup ----------
  api.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg) return undefined;
    if (msg.type === 'analyze') {
      if (!isTop) return undefined;
      try { reply(A.scan(document, { host: host.replace(/^www\./, ''), popups: popupLog })); } catch (e) { reply({ error: String(e) }); }
      return undefined;
    }
    if (msg.type === 'highlight') {
      if (!isTop) return undefined;
      const els = qsa(document, msg.selector || '').slice(0, 5);
      els.forEach((el, i) => {
        if (i === 0) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        const old = el.style.outline, off = el.style.outlineOffset;
        el.style.setProperty('outline', '3px solid #e5484d', 'important');
        el.style.setProperty('outline-offset', '2px', 'important');
        setTimeout(() => { el.style.outline = old; el.style.outlineOffset = off; }, 1800);
      });
      reply(els.length);
    }
    return undefined;
  });

  // ---------- start ----------
  (async () => {
    state = await send({ type: 'init', host });
    if (!state || !state.enabled) return;

    if (state.cosmetic) {
      for (const sel of state.proc || []) {
        const c = F.compileProcedural(sel);
        if (c.steps) compiled.push(c.steps);
      }
      const mo = new MutationObserver((muts) => {
        for (const m of muts) {
          if (m.type === 'attributes') harvest(m.target);
          else for (const n of m.addedNodes) harvest(n);
        }
        if (!keyTimer) keyTimer = setTimeout(flushKeys, 80);
        scheduleProc();
        if (/youtube(-nocookie)?\.com$/.test(host)) skipVideoAds();
      });
      mo.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'id'] });
      if (document.documentElement) harvest(document.documentElement);
      flushKeys();
      const isYT = /youtube(-nocookie)?\.com$/.test(host);
      document.addEventListener('DOMContentLoaded', () => {
        if (document.documentElement) harvest(document.documentElement);
        flushKeys(); scheduleProc();
        if (isYT) skipVideoAds();
      }, { once: true });
      scheduleProc();
      skipVideoAds();
      if (isYT) setInterval(skipVideoAds, 700);
    }

    if (state.autoLearn && isTop) {
      window.addEventListener('load', () => {
        setTimeout(() => {
          try {
            const res = A.scan(document, { host: host.replace(/^www\./, ''), popups: popupLog });
            const sels = res.findings
              .filter((f) => f.confidence === 'high' && f.applicable && !f.fragile && (f.kind === 'banner' || f.kind === 'adslot' || f.kind === 'sticky'))
              .map((f) => f.selector);
            if (sels.length) send({ type: 'learn', host: host.replace(/^www\./, ''), selectors: sels });
          } catch { /* ignore */ }
        }, 3000);
      }, { once: true });
    }
  })();
})();

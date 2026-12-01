// Chrome rejects regex rules that compile to too much memory (RE2 limit) and only warns about them.
// This step asks Chrome itself which ones it accepts and drops the rest, so the extension loads clean.
//
// Needs: npm install (puppeteer-core) and a Chrome/Chromium binary (CHROME_PATH or /usr/bin/google-chrome).
// If either is missing the step is skipped; the extension still works, Chrome just ignores those rules.
//
// Usage: node build/prune-regex.mjs

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT = path.join(ROOT, 'extension');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

let puppeteer;
try { puppeteer = (await import('puppeteer-core')).default; } catch {
  console.log('prune-regex: puppeteer-core not installed, skipping (run `npm install`).'); process.exit(0);
}
if (!fs.existsSync(CHROME)) { console.log(`prune-regex: no Chrome at ${CHROME}, skipping (set CHROME_PATH).`); process.exit(0); }

const sets = ['easylist', 'privacy', 'ubo'];
const files = Object.fromEntries(sets.map((n) => [n, JSON.parse(fs.readFileSync(path.join(EXT, 'rules', `${n}.json`), 'utf8'))]));
const regexes = [...new Set(Object.values(files).flat().filter((r) => r.condition.regexFilter).map((r) => r.condition.regexFilter))];

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new',
  args: ['--no-sandbox', `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});
try {
  const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'), { timeout: 20000 });
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  const verdict = await page.evaluate(async (all) => {
    const bad = [];
    for (const regex of all) {
      const s = await chrome.declarativeNetRequest.isRegexSupported({ regex, isCaseSensitive: false });
      if (!s.isSupported) bad.push(regex);
    }
    return bad;
  }, regexes);
  const bad = new Set(verdict);
  let dropped = 0;
  for (const n of sets) {
    const kept = files[n].filter((r) => !(r.condition.regexFilter && bad.has(r.condition.regexFilter)));
    dropped += files[n].length - kept.length;
    kept.forEach((r, i) => { r.id = i + 1; });
    fs.writeFileSync(path.join(EXT, 'rules', `${n}.json`), JSON.stringify(kept));
  }
  console.log(`prune-regex: checked ${regexes.length} regexes, dropped ${dropped} rules Chrome would reject`);
} finally {
  await browser.close();
}

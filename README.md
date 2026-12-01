# Plainblock 0.2

A Manifest V3 ad blocker for Chrome and Firefox, built on EasyList, EasyPrivacy and uBlock Origin's filters.

## What it does
- **Network blocking** with `declarativeNetRequest`: ~47k ad-server domains packed into a few rules, plus pattern, regex, `$redirect` (neutered stubs), `$removeparam`, `$csp` and `$document` rules.
- **Cosmetic filtering**: generic and per-site hide rules, procedural filters (`:has-text`, `:upward`, `:xpath`, `:matches-css`, `:remove`, `:style`).
- **Scriptlets** in the page world (set-constant, json-prune, json-prune-fetch-response, no-fetch-if, no-setTimeout-if, nowoif, and others).
- **Popup blocking**: closes new tabs opened to listed ad domains.
- **YouTube**: the filters strip ad fields from the player response, and a skipper clicks Skip and fast-forwards ads that still play.
- **Per-site switch**, and your own filters (EasyList syntax) in the popup.

## Analyze
Open the popup and press **Analyze this page**. It scans the page and reports what it finds by type: display banners, ad slots, sponsored/native cards, video ad UI, overlays, sticky bars, ad-blocker walls and scroll locks, script popups, and ad requests that got through. It also shows what was blocked, by category. Tick the findings you want and **Apply selected rules** to save them as rules for that site. Auto-learn can apply high-confidence ones on its own.

## Install
- Chrome: `chrome://extensions` → Developer mode → Load unpacked → pick `extension/`.
- Firefox 128+: `about:debugging` → Load Temporary Add-on → `extension/manifest.json`. Grant "access to all websites" in the add-on's permissions, or nothing will filter.

## Rebuild
`npm install && bash build/update-lists.sh`

## Limits
- Firefox and live YouTube are untested here. YouTube changes often, so treat it as best-effort.
- Unsupported scriptlets: no-xhr-if, href-sanitizer, remove-cookie, nowebrtc, trusted-*.
- Filter lists are GPLv3 / CC BY-SA. Keep their licenses if you redistribute.

#!/usr/bin/env bash
# Re-downloads the filter lists, then rebuilds the rulesets.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p lists
E=https://raw.githubusercontent.com/easylist/easylist/master/easylist
P=https://raw.githubusercontent.com/easylist/easylist/master/easyprivacy
U=https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters
for f in easylist_general_block easylist_general_hide easylist_thirdparty easylist_adservers \
         easylist_specific_block easylist_specific_hide easylist_allowlist easylist_allowlist_general_hide \
         easylist_general_block_popup easylist_thirdparty_popup easylist_adservers_popup \
         easylist_specific_block_popup easylist_allowlist_popup; do
  curl -fsSL "$E/$f.txt" -o "lists/$f.txt"
done
for f in easyprivacy_general easyprivacy_trackingservers; do curl -fsSL "$P/$f.txt" -o "lists/$f.txt"; done
for f in filters filters-2025 filters-2026 badware privacy quick-fixes unbreak resource-abuse annoyances-cookies annoyances-others; do
  curl -fsSL "$U/$f.txt" -o "lists/ub_$f.txt"
done
npm run build

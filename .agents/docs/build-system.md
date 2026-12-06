# Build system and manual loading

How the webpack build produces each browser's extension and how to load a build into a browser by hand. The npm commands themselves are listed in the entry file, `AGENTS.md` → "Commands"; background-runtime constraints are not here.

## Build

`webpack.config.js` takes `--env browser=firefox|chrome` and emits to `dist/<browser>/`. It compiles three entry points (`background`, `popup`, `options`), copies the matching `manifests/<browser>.json` to `manifest.json`, and copies icons + HTML/CSS. `optimization.minimize` is **off** on purpose (store reviewers need readable source). The two manifests are the only browser-specific files: Firefox is MV2 (persistent background page, `browser_action`, `host_permissions` folded into `permissions`); Chrome is MV3 (service worker, `action`, separate `host_permissions`).

## Manual loading

To load manually: Firefox → `about:debugging` → Load Temporary Add-on → `dist/firefox/manifest.json`; Chrome → `chrome://extensions` → Load unpacked → `dist/chrome/`.

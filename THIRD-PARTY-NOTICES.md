# Third-party notices

This repository adapts design work from the projects below. Each section names
the upstream source, the license, and exactly what was taken.

## agegr/pi-web — MIT

**Source:** <https://github.com/agegr/pi-web> (`@agegr/pi-web`, MIT,
Copyright (c) 2026 agegr).

pi-web's browser frontend (`scripts/pi-web/web/`) adapts the design system of
agegr/pi-web. What was adapted:

- **Theme token tables — the 13 palettes.** The `[data-theme]` colour blocks
  (light, dark, mist, rose, pine, sand, slate, dusk, lilac, ember,
  contrast-light, contrast-dark, zenburn) plus the light/dark status-colour
  pair (`--danger`/`--warning`/`--success`) and the diff-line tints
  (`--diff-added-bg`/`--diff-removed-bg`), copied verbatim from upstream's
  `app/globals.css` into `scripts/pi-web/web/assets/themes.css`. The
  `contrast-*` and `zenburn` values are copied verbatim, not tweaked;
  `scripts/pi-web/themes-contrast.test.ts` gates them against WCAG. The
  `:root` layout/type/motion base tokens in that file are this repo's own.
- **Markdown typography.** The `.md` prose styles (headings, lists, tables,
  links, blockquotes, task checks) adapted from upstream's `globals.css` into
  `scripts/pi-web/web/assets/components.css`.
- **Code-block chrome.** The `.codeblock*` styles (language tag, always-visible
  Copy button, scrollable body) from the same upstream region.
- **Tool-card / thinking / diff styles.** The `.toolcard*`, `.thinking` and
  `.diff-line` styles (pending/done/error state tints, diff added/removed
  lines) from the same upstream region.

No React/TSX source is copied — the adapted surface is CSS tokens and styles,
plus the pre-paint theme-init idea (re-implemented for this app's `pi-web.theme`
localStorage key in `scripts/pi-web/web/index.html`). The one-line attribution
headers at the top of `themes.css` and `components.css` point here.

Upstream license text:

```
MIT License

Copyright (c) 2026 agegr

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Other third-party code

- `scripts/pi-web/vendor/qr.ts` — a from-scratch port of the algorithm in
  Project Nayuki's QR-Code-generator, used under the MIT License
  (Copyright (c) 2022 Project Nayuki). Its full license text is carried in the
  file's own "Provenance (MIT)" header, per that file's convention.
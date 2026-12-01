# Showing a screenshot to the user

An artifact, gate draft, findings or write-draft evidence can show a screenshot inline in the PWA, on desktop and on a phone. The user clicks it to see it full size.

## Capture

Run `outpost-screenshot <http://localhost…>` with **no output path**. It writes the PNG into the daemon's screenshots dir and prints the path, which ends in a name like `1795812345678-3fa9c01b.png`.

A capture written to `/tmp/<name>.png` can't be shown. Only the default location is served.

## Cite

```markdown
![Settings page, dark](/api/screenshots/1795812345678-3fa9c01b.png)
```

The text in brackets is the label shown under the image, so make it say what the screenshot is. The full path the tool printed works too. Any other image URL renders as a plain link, not an image.

## Compare

Put two or more screenshots on consecutive lines, with nothing else in that paragraph, and they render side by side, each with its label:

```markdown
![A — current](/api/screenshots/1795812345678-3fa9c01b.png)
![B — proposed](/api/screenshots/1795812399012-77d2e4aa.png)
```

Name each option in its label (`A — current`, `B — proposed`). The user picks between them by those names.

## Render a tile

When there is no running page to capture, because the thing to show is HTML you wrote yourself (a style tile, a sprite sheet, a HUD mock), hand it to the daemon instead. Load the tool, then call it with the whole document:

```
ToolSearch({ query: "select:mcp__outpost__render_tile", max_results: 1 })
mcp__outpost__render_tile({ html: "<!doctype html>…", width: 1200, height: 900 })
```

It returns `{ "light": "/api/screenshots/….png", "dark": "/api/screenshots/….png" }`, one capture with `prefers-color-scheme: light` and one with `dark`. Style both with `@media (prefers-color-scheme: dark) { … }`.

The HTML must be self-contained:

- CSS in a `<style>` block or `style=` attributes, images and fonts as `data:` URLs, or inline SVG.
- No JavaScript. It is switched off, so a `<script>` does nothing.
- Any network request fails the whole render: an external image, font or stylesheet, a CSS `url(https://…)`, an iframe. The error names the request; inline it and call again.
- At most 256 KiB. `width` (320-1920, default 1200) and `height` (200-2400, default 900) set the viewport, and the capture is exactly that viewport, so size the tile to fit.

Cite the two paths on consecutive lines so they render side by side:

```markdown
![Style tile — light](/api/screenshots/1795812345678-3fa9c01b.png)
![Style tile — dark](/api/screenshots/1795812345679-9b0e44d1.png)
```

## A repo's screenshot matrix

`code.implement-ui` and `code.review-visual` judge a screen from a matrix of captures. Any repo provides it the same way: an npm script `ui:matrix` that serves the app from the worktree, captures one screen in each of its states at 375, 768 and 1440 px in light and dark, tears the server down, and prints one JSON manifest.

```
npm run --silent ui:matrix -- --surface <key> --json
```

```jsonc
{ "surface": "<key>", "head": "<commit>", "worktree": "<abs path>",
  "cells": [ { "id": "<state>-<width>-<scheme>", "state": "empty", "width": 375, "scheme": "dark",
               "shot": "<name>.png", "error": "<only if the cell failed>" } ],
  "markdown": "<every shot cited as ![<id>](/api/screenshots/<shot>)>" }
```

- `shot` is a name `outpost-screenshot` printed, so the shot lives in the daemon's screenshots dir and can be shown.
- `<key>` is whatever the repo names its screens by. In Outpost it's a surface (`cockpit`, `tracked`, …). In a project it's the screen's `S-` id.
- The states are the ones the screen lists: for a project, the screen's `states` in the map, the same ones its mockup has a `data-state` section for. A cell that couldn't reach its state has an `error` and no `shot`.
- The app serves everything from its own origin. `outpost-screenshot` refuses a page that requests any other host, so fonts come from the repo (an `@fontsource/*` package or files it serves), never a Google Fonts `<link>` or another CDN.
- A cell may also carry `probes`: overflow, overlap and font findings. Outpost's own script adds them; a project's needn't.

Outpost's own is `tests/ui-check/matrix.ts`. A ui project builds its own in M1 (`SHARED-profile-ui.md`). It is typically a short script that:
- starts the dev server with fixture data per state, e.g. `?state=empty`;
- calls `outpost-screenshot --width <w> --color-scheme <s> <url>` per cell.

A repo with no `ui:matrix` script has no matrix, so its screens get no visual review.

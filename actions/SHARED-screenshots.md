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

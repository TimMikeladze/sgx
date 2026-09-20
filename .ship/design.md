<!-- design system v1, from T8's pick (/Users/tim/workspace/sgx/.taste/rounds/overview/20260919-080737-7aee58/candidates/c3.html) -->

# sgx Design System

Dense, quiet, developer-tool aesthetic. Hairline borders, flat surfaces (no shadows), monospace for data, one indigo accent. Light and dark are both first-class; use CSS `light-dark()` tokens and support Auto/Light/Dark.

## Palette (tokens)

| Token | Light | Dark | Use |
|---|---|---|---|
| --bg | #fbfbfa | #0c0d0f | page background; ledger strip |
| --panel | #ffffff | #111316 | cards, inputs, chips, kbd, side-panel |
| --side | #f4f4f2 | #0a0b0d | sidebar |
| --line | #e6e5e1 | #1f2226 | borders, dividers |
| --line2 | #efeeea | #171a1d | row dividers, chart gridlines, bar tracks |
| --tx | #1c1d1f | #e8e9ea | primary text |
| --mut | #6b6d72 | #8b8f96 | secondary text |
| --dim | #9a9ca1 | #5f636a | tertiary text, captions, axis, section labels |
| --acc | #4f5bd5 | #8a93f5 | accent: active icon, bars, links, handles |
| --accbg | #eceefc | #1a1d33 | accent tint: handle pills, active filter |
| --ok | #2f9e6b | #4cc38a | positive, healthy, live |
| --warn | #c98a1b | #e5b04a | caution, low confidence, anomalies |
| --bad | #d1453b | #f0706a | negative, errors, violations |
| --info | #3a86c8 | #6cb0ea | neutral info, secondary series |
| --hov | #efeeeb | #16181c | hover and selected-row background |

New/unread highlight: accent mixed 6% into transparent. Header glass: bg 92% with blur(6px).

## Type
- Sans: Inter, -apple-system, "Segoe UI", system-ui, sans-serif (400/500/600).
- Mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace (400/500). Use for all numbers, paths, handles, timestamps, epochs, kbd.
- Body 13px/1.45 Inter 400. Body-mono 12px.
- Display (stat value): mono 500 24px/1.2, letter-spacing -.03em, tabular-nums (20px on mobile). Unit suffix: 12px --dim.
- Title: page h1 13px/600; brand 14px/600 (-.01em); panel header 12px/600; feed header 12.5px/600.
- Label: 11.5px (stat labels, panel subtitles, filters, legends) --mut; table headers 11px/500 --dim; nav items 13px/500.
- Section label: 10.5px/500 uppercase, letter-spacing .06em, --dim.
- Caption: 11px (mono deltas, times), 10.5px mono (axis, epochs), 10px/500 mono (kbd).
- Numbers always tabular-nums; right-align numeric columns.

## Spacing and radii
- Scale (px): 2, 4, 6, 8, 10, 12, 14, 20, 32. Panel content padding 12; page padding 16/20; gap between panels 14; header height 44; panel header 34; table cell padding 5×12; feed row padding 7×14.
- Radii: 1–2 bars/segments; 4 kbd/handle pills; 5 nav items, chips; 6 inputs, repo box, theme switch; 8 panels; 10 filter pills; 50% dots.
- Borders always 1px --line.

## Layout
- Sidebar 216px fixed (sticky, full height) + main. Optional right rail 452px, left border. Rail collapses below the main at ≤1240px. At ≤760px the sidebar becomes a horizontal scrolling nav strip; secondary elements are hidden and grids go single column (stats 2-up).
- Sticky top bar: breadcrumb (--dim) + title + status chips + search box (300px) with a ⌘K kbd.

## Components
- **Panel/card**: --panel, 1px --line, radius 8, overflow hidden, no shadow. Header row: bold title, then 11.5px --mut subtitle, right-aligned meta (mono values in --tx).
- **Stat grid**: 4 columns divided by hairlines (no outer double borders). Each cell has label, mono display value, and a delta line (--ok up, --bad down, --warn caution, --mut neutral) with an optional 64×18 sparkline (1.3px stroke, --acc, or --warn).
- **Buttons**: the mockup shows none. Extend: primary = --acc fill with white text (dark: --bg text), radius 6, 12px/500, height 28. Secondary = --panel with 1px --line, --tx text, hover --hov. Ghost = --mut text, hover --hov.
- **Chips**: inline-flex, 1px --line, radius 5, mono 12px --mut, --panel, optional status dot.
- **Filter pills**: 11.5px, radius 10, 1px --line, --mut; active = --accbg fill, --acc text, no border.
- **Handle pill**: mono 11px/500, --acc on --accbg, radius 4, e.g. `#k3f9`.
- **kbd**: mono 10px/500 --dim, 1px --line, radius 4, --panel.
- **Nav item**: 14px 1.5px-stroke line icon, label, right kbd hint; padding 5×8, radius 5, --mut; active = --hov bg, --tx text, --acc icon. Sidebar groups use the section label.
- **Theme switch**: 3-segment control (Auto/Light/Dark), 11px, active segment --hov.
- **Tables**: full width, no outer border, header 11px --dim with bottom --line, rows divided by --line2, hover --hov, nowrap. Paths in mono: directory --mut, filename 500 --tx. Truncate with ellipsis.
- **List/feed rows**: grid of time (52px, mono --dim), dot, main mono 12px (dir --mut, file bold), right-aligned delta (+ok, ~warn, −bad). A second line at 11.5px --mut holds meta. Dividers --line2. Newest rows get the accent 6% tint.
- **Status dot**: 7px circle, colored by state. The live dot adds a 3px ring of --ok at 25% alpha.
- **Inline meter**: 6px high track (--line2) with a fill of --acc at .75 opacity, radius 1. --warn fill for low-confidence.
- **Stacked bar**: 10px high, 1px gaps, segments in --acc, --info, --ok.
- **Charts**: vertical bars, 88px high, 2px gap, --acc at .55 opacity, radius 1 1 0 0. Highlight/anomaly bars are --warn at .9. The most recent bars are full opacity. Horizontal gridlines every 22px in --line2, baseline --line. Mono 10.5px --dim axis labels below, legend of 8px rounded squares at 11.5px --mut. No axis lines otherwise, no gradients.
- **Ledger/summary strip**: --bg background, 11.5px --mut, key numbers mono 12px/500 --tx, in a 2-column grid.

## Rules
- Never use shadows or gradients (except the chart gridlines). Never use pure black or white text.
- Never introduce another accent hue. Use --ok, --warn, --bad and --info only for meaning.
- Never hard-code hex outside the tokens. Every color must have a light and a dark value.
- Never use proportional Inter for numbers, paths, handles or times.
- Never exceed 8px radius or 1px borders. Never use bold beyond 600.
- Never color text for decoration. Muted hierarchy is --tx, --mut, --dim.
- Keep density: 11–13px text, and 24px is the largest size.
- Estimated values must be labelled as estimates.
- Extend new patterns (such as a tab bar) with the same language: --side or --panel surface, 1px --line divider, 13px/500 --mut labels, --tx plus --acc icon for the active item, --hov pressed state, and one item per top-level screen.

## Completion-pass browser measurements (2026-09-19)

Direct Chrome computed-style inspection of the compiled app at `/file/src/cli.ts`
confirmed accent links and the selected ladder use `rgb(79, 91, 213)` (`#4f5bd5`),
exactly the prescribed light accent. The Lines cells use `"JetBrains Mono",
ui-monospace, "SF Mono", Menlo, monospace`. Screenshot rescaling alone is not
evidence that these verified colors or fonts differ. Continue checking alignment,
clipping, contrast, layout and readability; preserve the canonical palette above.

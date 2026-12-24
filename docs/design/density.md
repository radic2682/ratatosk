# Density pass (after comparing with GitKraken Desktop)

The owner found the main window's elements too large. GitKraken's main window is
noticeably denser: smaller rows, smaller nodes and chips, thinner lines, smaller
text, and a UI zoom control (80%–300%) in its status bar. Ratatosk keeps its own look
(B2 graph, IWAE tokens); only sizes change.

## Target sizes (at 100% zoom)

| Element | Now | Target |
|---|---|---|
| Graph row height | 40 | 30 |
| Lane spacing | 26 | 20 |
| Commit node radius | 10.5 | 9 |
| Node clip gap | +2 | +2 |
| HEAD ring radius | 15 | 12.5 (merge HEAD: 8.5) |
| Merge ring radius (hollow) | 4.5 | 4.5 |
| Line width | 3 | 2 |
| Elbow radius | 12 | 9 |
| Initials font | 8.5px bold | 8px bold (hide initials below r=7) |
| Ref chip height | 24 | 20, radius 10, font 11.5px |
| Graph text (message, author, date) | 13.5 / 12.5px | 12.5 / 12px |
| Toolbar height | 48 | 40 (buttons 28 → 26) |
| Tab bar | 36 | 32 |
| Sidebar rows | 28 | 24, font 12.5px, section headers 11.5px |
| Changes list rows | 28 | 24 |
| Diff line height | 20 | 18, font 12px |
| Status bar, docked under the graph | 36 | 24, font 11.5px |

Toolbar row (since the toolbar redesign): the toolbar and the right panel's tab row are both
40px (`--toolbar-h`), and every control in them, the tabs included, is 32px (`--tool-h`).

Everything derives from tokens in `app/src/ui/tokens.css`; the canvas reads the
graph sizes from CSS variables so a single place controls them.

## Graph zoom and themes

Graph zoom is separate from the UI zoom: 70% / 80% / 90% / 100% / 115% / 130% / 150%, from
`Ctrl` + wheel over the graph, the 그래프 header menu or the command palette; remembered per
machine (`ratatosk.graphZoom`). The `--graph-*` tokens are the 100% sizes. Row height, lane
width, padding and node radii scale in full (row 21 to 45px); line widths and text (message,
author, date, SHA, chips, row photos) change half as fast, so the smallest row text is 10.2px.
Initials never go under 7px and disks smaller than 14px (70%) draw none.

Graph themes (`ratatosk.graphTheme`) replace only the lane colours, `--lane-0` to `--lane-7`,
everywhere they appear: 기본, 선명, 파스텔, 색약 배려 (Okabe-Ito hues), Nord, Solarized,
따뜻한 색, 흑백. Each has light and dark values in `ui/tokens.css`;
`core/graphThemes.test.ts` checks 3:1 against the row backgrounds, 4.5:1 for initials (except
the default light colours, 3:1) and the distance between lanes. 파스텔 uses dark initials.

## UI zoom

- Settings menu and status bar: 화면 크기 80% / 90% / 100% / 110% / 125% / 150%.
- `Ctrl` + `=` / `-` / `0` change it; remembered per machine.
- Implement with the WebView zoom (Tauri `webview.setZoom`) so text and canvas stay
  crisp (canvas must redraw at the new devicePixelRatio).

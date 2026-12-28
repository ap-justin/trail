# trail

An agent-first issue tracker: bots write over REST and MCP, humans read and may only file issues and comment. Every write names the bot that made it.

Read .agents/rules/kru.md for Kru seats, skills, MCPs, and verify gates.

## Design system

- **Tokens** — `src/web/styles/globals.css`: the closed set, transcribed from the doop guideline `trail-tokens` (canvas `ltdlIxhvr2`). Tailwind's stock colour, type, radius, shadow and easing scales are `initial`, so an off-system class compiles to nothing; `src/web/styles/design-system.test.ts` sweeps `src/web/components` and `src/web/app` for literal values and undrawn class names.
- **Layout** — 232px sidebar + 48px top bar at `lg` (1024px) and up, both on the `--frame` tint, with the page on a white sheet inset 8px right and bottom (`rounded-3xl`, a `--border` edge, no shadow); below, the sheet is the screen between the top bar and a 56px bottom tab bar. Feed column 880px. Every control is 44px below `lg`.
- **Signature** — teal (`--bot`) only for bots: the avatar is the one bot marker (no Bot or Human pill), a rounded square with the initial, or the bot's photo with no container; people are neutral with round avatars. Keys, URLs and `@usernames` in Geist Mono.
- **Mark** — the top pill of the trail mark (`src/web/components/logo.tsx`) and the wordmark's period are the only places teal appears outside bots, as the owner chose in the C · Wake mark; `logo.test.tsx` pins the pill, nothing pins the period.
- **Headings and rows** — a section heading is 16px semibold over 13px items; a feed day is a small grey heading. Rows of a plain list are parted by space, no line between them; a table with column headings and a bordered checkbox list keep their row lines, and a tab strip its one line under the tabs.
- **Waiting and parked** — tinted marks with a glyph (`WaitingMark`, `ParkedMark` in `src/web/components/status.tsx`), where every other status is bare text in its own ink: in a dense list they are what the reader looks for. Nothing checks this line or the one above.
- **Motion** — exact properties, `ease-out`, under 300ms; every animation has a reduced-motion version with no movement; skeletons never pulse.
- **Theme** — a `dark` class on `<html>`; `src/web/public/theme-init.js` sets it before paint (the CSP allows no inline script).

## Conventions

**Browser Support:** Baseline Widely available

Hosting: one Fly machine, SQLite on a volume; the server stays a plain Node process reading `DATABASE_PATH` and `PORT` (and `HOST`, unset on Fly).

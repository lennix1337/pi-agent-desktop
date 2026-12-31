# pi-agent-desktop — computer use for Pi

[![npm](https://img.shields.io/npm/v/@lennix1337/pi-agent-desktop)](https://www.npmjs.com/package/@lennix1337/pi-agent-desktop)
[![check](https://github.com/lennix1337/pi-agent-desktop/actions/workflows/check.yml/badge.svg)](https://github.com/lennix1337/pi-agent-desktop/actions/workflows/check.yml)
[![license](https://img.shields.io/npm/l/@lennix1337/pi-agent-desktop)](LICENSE)

Give the [Pi coding agent](https://github.com/earendil-works/pi) eyes and hands on your desktop. It reads any native app on **Windows, macOS and Linux** through the operating system's accessibility tree, then clicks, types, fills fields, reads values and takes screenshots. Powered by [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop).

```sh
pi install npm:@lennix1337/pi-agent-desktop
```

No global install and no Python: the native binary for your platform ships inside the package.

## What you can ask Pi

- "Open Notepad, write the release notes and save them to my Desktop."
- "Read the error text in that installer window and tell me what it wants."
- "Fill this desktop form with the data from `customers.csv`."
- "Take a screenshot of the Settings window and check the toggle is on."

## How it works

Pi gets one **`desktop` tool** and a **`pi-agent-desktop` skill** that teaches the loop:

1. `list-apps` / `list-windows` find the target.
2. `snapshot` returns the accessibility tree as compact JSON with `@ref` ids (no pixels, cheap in tokens).
3. Act on a ref: `click`, `set-value`, `type`, `press`, `launch`, `close-app`...
4. Verify with `get` or a fresh `snapshot`; `screenshot` attaches a PNG when the tree is not enough.

With **`watch`**, a cell that only reads runs again and again in the background and wakes the agent when a window opens or closes, a text appears, or anything else it checks comes true.

With **`host`**, the same tool acts on the screen of a Windows PC reached by SSH, for a Pi that lives on a server. See [Another PC](#another-pc).

Several steps go in one call as a **cell** (`command: "exec"`, `code`): async JavaScript with `win`, `snap`, `click`, `type`, `keys`, `press`, `at`, `wheel`, `shot` and `ad` helpers, values kept between cells, the same allow-list and `headed` rule per step, a stop at the first failed step, and a screenshot of the window after any action. A long output is cut with its steps and error kept on the first page, and `offset` reads the rest of it without running the cell again. It is the desktop counterpart of browser_harness's `exec`.

Native apps snapshot in about 0.2 s. Electron/Chromium apps (Slack, VS Code) expose deep trees: snapshot them with `--max-depth 3`; the tool suggests it on timeout.

## Another PC

`host: "<SSH name>"` runs the call on a Windows PC where someone is signed in. It needs OpenSSH with a key and Node.js 22 or later there, nothing else: an SSH login on Windows sees no windows, so the first call copies this package's own agent-desktop and a small helper to `%LOCALAPPDATA%\pi-agent-desktop` and starts the helper inside the user's session. The helper answers on a local pipe, leaves after 15 idle minutes, and runs without administrator rights. A new version of this package replaces both by itself.

Measured from a server on another network: 1.2 s for the first call ever, 0.25 s for the next ones, 0.06 s per step inside a cell.

## Safety

- Semantic, headless delivery by default: no cursor movement, no focus stealing.
- Physical input (`mouse-*` on screen points, `drag`, `hover`, `double-click`) is refused unless the call sets `headed: true`; `--headed` cannot be smuggled through `args`.
- Opt-in **`nonIntrusive: true`** (default `false`): refuses `headed: true`, focus-stealing commands (`focus-window`, `focus`, `minimize`, `maximize`, `restore`, `open-system-surface`), and `launch --activate` so the user's screen is never disturbed. Occluded (unfocused/behind) windows are still captured via `--window-id`; minimized windows cannot be captured without restoring them.
- Opt-in **`screenshot` options** (default off — full window PNG unchanged): `{ ref, padding, rect: { x, y, w, h }, maxWidth, scale, format: "png" | "jpeg", quality }` on `screenshot`, `verify`, or `exec` (`shot(opts)` and post-action screenshots) to crop to an element or rect, downscale, and/or re-encode as JPEG.
- Opt-in **`noScreenshot: true`** (default `false`): in `exec` cells, skips the automatic post-action screenshot of `W`.
- Commands run without a shell; `batch`, `session`, `cursor-overlay`, `sandbox`, `mcp`, `--debug` and `--stdin` are not exposed.
- On Windows the refs are kept in `%LOCALAPPDATA%\pi-agent-desktop\state` (or `AGENT_DESKTOP_HOME`), readable only by the user: agent-desktop refuses a folder that other accounts can read, and its default one in the user profile picks up access that other programs grant.
- macOS: grant Accessibility (and Screen Recording for screenshots) to the terminal that runs Pi.

## vs. other options

| | pi-agent-desktop | Screenshot + vision models | Browser tools |
|---|---|---|---|
| Native desktop apps | yes | yes | no |
| Reads exact text/values | yes (accessibility tree) | OCR guess | web only |
| Token cost per step | small JSON | large images | small |

Not to be confused with [abcwyc/pi-agent-desktop](https://github.com/abcwyc/pi-agent-desktop), a desktop chat app for Pi. This package gives Pi a tool; it is not an app.

## Develop

```sh
npm install
npm run verify # types + all offline tests (same entry point as .pi/checks.json)
npm run check   # types
npm test        # unit + Pi loader test (runs the real binary's `version`)
npm run e2e     # real desktop: opens Notepad, writes, reads back, screenshots, closes (Windows)
```

Agents can discover `verify`, `module` (CLI tests only), and `mutations` in `.pi/checks.json`. These checks do not drive desktop apps; the real Notepad journey is separate.

Override the binary with `PI_AGENT_DESKTOP_BIN`.

## Release

`npm run release` bumps the patch version, tags it and pushes. The **Release** workflow then runs the checks and publishes to npm with provenance through npm trusted publishing (no token, no OTP), and creates the GitHub release.

MIT. agent-desktop is Apache-2.0, © Vercel.

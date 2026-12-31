---
name: pi-agent-desktop
description: Operate native desktop apps (Windows, macOS, Linux) from Pi through the `desktop` tool, backed by vercel-labs/agent-desktop and the OS accessibility tree. Use to open, read, click, type into or screenshot a desktop program (Notepad, Explorer, Slack, Office, GeneXus IDE, settings dialogs), read notifications or the clipboard, or when a task needs something no API or browser reaches; also on the screen of a Windows PC reached by SSH (`host`). Web pages go to browser_harness instead.
---

# pi-agent-desktop

The `desktop` tool takes either `command: "exec"` with `code` (a cell: several steps in one call) or one `agent-desktop` subcommand, run without a shell, returning its JSON.

## Cells (default for more than one step)

`code` is the body of an async JavaScript function. Helpers:

- `win(app, title?)` picks a visible window by app-name prefix and title substring and sets `W`; the other helpers target `W`, and `press`/`keys` refuse until it is set.
- `ad("launch", app)` returns when a window shows and waits for one up to 30 s, as long as the default cell: give that cell `timeout: 60`. On Windows `app` is a full path, a name such as `notepad` or `chrome`, or the id of a Store app from `Get-StartApps` (`Microsoft.WindowsCalculator_8wekyb3d8bbwe!App`: 1 s, against 5 s for `calc.exe`, which only hands over to it). A result without `window` is not a failure: call `win(app)`. Close it with `ad("close-app", W.app_name, "--window-id", W.id)`.
- `snap(...args)` (`snapshot -i` of `W`), `find("--name", text)` (part of the name, or all of it with `--exact`; also `--role`, `--text`; returns `matches`, or one `match` with `--first`, each with its `ref_id`), `click(ref)`, `type(ref, text)`, `press(combo)`, `keys(text)` (one press per character, for fields without a ref). For a switch or a checkbox use `ad("toggle", ref)`: `click` may do nothing there.
- `at(x, y)` presses what is at a pixel of the last screenshot of the whole `W`, reduced or not; without one, or after `W` changed size, it asks for `shot()`. It does not move the pointer or raise the window, and refuses a point another window covers: use a ref there. With `headed: true` it is a real click. `wheel(dy, x?, y?)` scrolls and needs `headed: true`.
- `press` and `keys` reach only the window in front; elsewhere they are refused, not sent. Prefer `type(ref, text)` or `ad("set-value", ref, text)`, or use `headed: true`, which brings the window forward.
- `shot(opts?)`, `sleep(ms)`, `print(...)`, `ad(command, ...args)` for any other subcommand. `shot()` accepts opt-in `{ ref, padding, rect, maxWidth, scale, format, quality }`, `rect` in pixels of the last screenshot; `noScreenshot: true` (default `false`) skips the automatic post-action screenshot of `W`.

Values assigned without `let`/`const` persist to the next cell; `return` a value to see it. The cell stops at the first refused or failed step and reports every step it ran (`steps:`); calls made after it reported are refused, and calls it forgot to await are waited for. In an error, `not_delivered` means that nothing happened, and `delivered_unverified` that it was done but not confirmed: look before repeating. A cell that times out while its code still runs loses its variables, so that code cannot act later. An acting cell returns a screenshot of `W`, so check it before the next cell. Example, with `headed: true` because of the keys: `await win("notepad"); await keys("hello"); await press("ctrl+s")`.

A long output is cut (default 12000 characters, `limit`), with `steps:` and `error:` right after the cut. An `exec` call with `offset` reads on in the stored output of the last cell and runs nothing, so nothing is clicked or typed twice; `code` may be left out. With no stored output, or with other code, it is refused, not run.

## Waiting in the background

`exec` with `watch: { every: 10, minutes: 60, label: "export" }` runs the cell now, then every 10 s without holding the turn, and wakes you with a message when it returns something truthy, when the time is up, or after 5 failed checks in a row. If it is already true, or the code fails, the first answer says so and nothing stays running.

- It only reads: actions and screenshots are refused. Its variables are its own.
- A window that opens: `return (await ad("list-windows")).some(w => w.title.includes("Export finished"))`. One that closes: the same with `!` in front. A text: `return (await find("--window-id", id, "--name", "100%")).matches?.length`; get `id` in a normal cell first and write it in the code.
- Something that comes and goes between two checks is missed: watch for the state it leaves.
- A watch ends with the session. When a log, a file or an API tells the same thing, follow that instead.

## Another PC

Pass `host: "<SSH name>"` and the same call, cell or single command, acts on the screen of that Windows PC. It needs SSH without a password, Node.js and someone signed in there; the first call takes care of the rest. Put the steps of a task in one cell: a call costs about 0.25 s and a step inside a cell 0.06 s, plus what the command itself takes.

- Variables and `W` are separate for each host. Paths are paths on that PC, except the PNG you name in `screenshot`, which is saved here.
- Windows wider than 1568 px come back reduced to that; read small text with `snap()`, `shot({ ref })` or `shot({ rect })`.
- After an error, `Nothing was done there` means it is safe to repeat once the cause is gone; `may have happened` means look first.
- A program running as administrator there can be seen but not driven (`PERM_DENIED`), and a locked or disconnected session comes back as a note: only the person at the PC can solve either.

## Loop (single commands)

1. Find the target: `list-apps`, then `list-windows` with `["--app","<name>"]`. Several windows of one app give `AMBIGUOUS_TARGET`: pass `--window-id <id>`.
2. Observe: `snapshot` with `["--app","<name>","-i"]` (interactive elements with refs such as `@s8f3k2p9:e5`; pass them whole). Large trees: add `--skeleton`, or page with `offset` (a single command runs again for each page, so page only commands that observe).
3. Act on a ref: `click [ref]`, `type [ref,"text"]`, `set-value`, `press ["ctrl+s"]`, `select`, `check`.
4. Verify: snapshot again, or `wait` with `--text`/`--element`. A successful act result is not proof the app did what you wanted.

Refs expire when the UI changes: snapshot again before reusing one.

A snapshot with `complete: false` was cut short: what it lacks may still be there. Chromium/Electron apps (Slack, VS Code, Teams) can run out of time at any `--timeout-ms`; use `snapshot -i --max-depth 3` (129 ms on Slack, where depths 4-6 timed out). If the shallow tree lacks the element, use `shot()` and `at(x, y)` in a cell, or the app's API. Native apps (Notepad, Explorer, Office dialogs) snapshot in about 0.2 s at default depth.

## Safety

- The desktop is the user's live session. Act only on the apps and windows the task names; observing commands are always fine.
- Default delivery is semantic (accessibility actions, no cursor movement). `headed: true` moves the real mouse and keyboard and steals focus; use it only when a semantic action failed or the command is physical (`mouse-*` on screen points, `drag`, `hover`, `double-click`).
- `close-app --force`, typing into password fields, notification actions and clipboard writes are effects: they need the task's authority like any other write.
- `screenshot` returns an image; prefer `snapshot` text for reading. All screenshot optimizations are opt-in (defaults off): pass `screenshot: { ref, padding, rect: { x, y, w, h }, maxWidth, scale, format: "jpeg", quality }` on `screenshot`, `verify`, or `exec` (or `shot(opts)` in a cell) to crop to an element/rect, downscale, or encode as JPEG.
- `nonIntrusive: true` (default `false`): guarantees the user's screen is not touched by refusing `headed: true`, `focus-window`, `focus`, `minimize`, `maximize`, `restore`, `open-system-surface`, and `launch --activate`. Occluded (behind) windows are captured via `--window-id`; minimized windows cannot be captured without restoring them.
- Fewer turns: pass `verify: "<window id>"` on an action to get the after-screenshot in the same result instead of a separate `screenshot` call. Batch several presses or clicks only when no step depends on what the previous one showed.
- Points of physical commands are virtual-desktop pixels: `bounds.x/y` from `list-windows` plus the point inside the window, after a headed `focus-window`. Every pointer command takes the point as `--xy X,Y` (or `--x X --y Y`). `mouse-click --window-id <id> --window-xy X,Y` counts from the window's corner and needs no `headed`.
- Web pages inside a browser window usually expose nothing to `find`; use browser_harness, or screenshot + headed input when the session lives only in that window. `type` needs a snapshot ref, so without refs use `keys(text)` in a cell.

## More

`desktop` with `command: "skills"` and `args: ["get","desktop"]` (or `"platform"`) returns the upstream guide that matches the bundled binary version. `status` and `permissions` diagnose accessibility permissions (macOS needs Accessibility and Screen Recording for the host terminal).

Binary override: `PI_AGENT_DESKTOP_BIN`.

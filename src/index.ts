import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { platform } from 'node:os';
import { Type } from 'typebox';
import { COMMANDS, execute, type Result } from './cli.ts';
import { runCell } from './exec.ts';
import { remote } from './remote.ts';
import { stopWatches, watchCell } from './watch.ts';

/** Models reduce wider images anyway. at() maps the point back. */
const REMOTE_SHOT = { maxWidth: 1568 };

export default function extension(pi: ExtensionAPI) {
  pi.on('session_shutdown', stopWatches);
  pi.registerTool({
    name: 'desktop', label: 'Desktop',
    description: 'Native desktop apps (Windows/macOS/Linux) through vercel-labs/agent-desktop and the OS accessibility tree. Multi-step work: command "exec" with code, an async JS cell whose helpers are win(app, title?) (sets W), snap(), find(), click(ref), type(ref, text), keys(text), press(combo), at(x, y) (pixels of the last window screenshot), wheel(dy) (needs headed), shot(), sleep(ms), ad(command, ...args); values assigned without let/const persist between cells, and an acting cell returns a screenshot of W. One command: snapshot (--app X, -i for refs), click/type/press on an @ref, list-windows, screenshot... Observing commands change nothing; acting ones drive real apps the user may be using, so act only on what the task names. Default delivery is semantic and headless; headed: true moves the real cursor/keyboard and is required by physical input (mouse-*, drag, hover, double-click, wheel) and by keys to a window that is not in front. host runs all of it on another PC. exec with watch repeats a reading cell in the background and wakes you when it returns something truthy (a window opened or closed, a text appeared). Read the pi-agent-desktop skill first.',
    parameters: Type.Object({
      command: Type.Optional(Type.Unsafe<string>({ type: 'string', enum: ['exec', ...COMMANDS], description: 'exec (run code) or one agent-desktop subcommand; default status.' })),
      code: Type.Optional(Type.String({ maxLength: 65536, description: 'exec: body of an async JavaScript function using the helpers; return a value to see it.' })),
      host: Type.Optional(Type.String({ minLength: 1, maxLength: 255, description: 'SSH name of a Windows PC with someone signed in: act on its screen instead of this machine\'s.' })),
      args: Type.Optional(Type.Array(Type.String({ maxLength: 32768 }), { maxItems: 64, description: 'Arguments after the subcommand, e.g. ["--app","notepad.exe","-i"] or ["@s8f3k2p9:e3"]. Run without a shell. Never include credentials without task authority.' })),
      headed: Type.Optional(Type.Boolean({ description: 'Physical input: real cursor/keyboard and focus changes.' })),
      nonIntrusive: Type.Optional(Type.Boolean({ description: 'Opt-in: refuse headed input, focus-stealing commands (focus-window, focus, launch --activate, minimize/maximize/restore) so the user screen is not disturbed.' })),
      noScreenshot: Type.Optional(Type.Boolean({ description: 'exec: skip the automatic post-action screenshot of W.' })),
      verify: Type.Optional(Type.String({ maxLength: 64, description: 'Window id (from list-windows) to screenshot right after a successful action; the image comes back in the same result, saving a separate screenshot call.' })),
      screenshot: Type.Optional(Type.Object({
        ref: Type.Optional(Type.String({ maxLength: 64, description: 'Crop screenshot to this element @ref bounds.' })),
        padding: Type.Optional(Type.Number({ minimum: 0, description: 'Extra pixels around cropped ref/rect (default 0).' })),
        rect: Type.Optional(Type.Object({
          x: Type.Number({ minimum: 0 }),
          y: Type.Number({ minimum: 0 }),
          w: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
          h: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
          width: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
          height: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
        }, { additionalProperties: false, description: 'Crop to {x,y,w,h} (or width/height), in pixels of the last screenshot of that window.' })),
        maxWidth: Type.Optional(Type.Integer({ minimum: 1, description: 'Downscale proportionally if width exceeds maxWidth.' })),
        scale: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1, description: 'Downscale factor in (0, 1].' })),
        format: Type.Optional(Type.Unsafe<'png' | 'jpeg'>({ type: 'string', enum: ['png', 'jpeg'], description: 'Output image format (default png).' })),
        quality: Type.Optional(Type.Number({ minimum: 1, maximum: 100, description: 'JPEG quality 1-100 (default 80).' })),
      }, { additionalProperties: false, description: 'Opt-in screenshot crop/resize/format options (for screenshot, verify, or exec).' })),
      timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 300, description: 'exec: seconds, default 30.' })),
      watch: Type.Optional(Type.Object({
        every: Type.Optional(Type.Number({ minimum: 2, maximum: 3600, description: 'Seconds between checks, default 10.' })),
        minutes: Type.Optional(Type.Number({ minimum: 1, maximum: 1440, description: 'Give up after this long, default 60.' })),
        label: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: 'What it waits for; the same label replaces a watch.' })),
      }, { additionalProperties: false, description: 'exec: run code, which may only read, again and again in the background until it returns something truthy, then wake the agent.' })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Character offset into a long result.' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50000, description: 'Characters returned; default 12000.' })),
    }, { additionalProperties: false }),
    async execute(_id, params, signal) {
      if (params.watch) {
        if (params.command !== 'exec' || params.offset !== undefined) throw new Error('watch goes with command "exec" and code, without offset.');
        const wake = (content: string) => { void pi.sendMessage({ customType: 'desktop-watch', content, display: true }, { triggerTurn: true, deliverAs: 'steer' }); };
        const r = await watchCell(params, wake, () => params.host ? remote(params.host) : {});
        return { content: [{ type: 'text', text: r.text }], details: r.value, isError: r.isError };
      }
      const cell = params.command === 'exec', there = params.host ? remote(params.host) : undefined;
      if (there && (cell || params.verify || params.command === 'screenshot')) params = { ...params, screenshot: { ...REMOTE_SHOT, ...params.screenshot } };
      let result: Result, note: string | undefined;
      try { result = await (cell ? runCell : execute)(params, signal, there?.run, there && ''); } finally { note = await there?.close(); }
      if (result.isError && !there && platform() === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) note = 'this machine has no screen; to use the one of a Windows PC reached by SSH, pass host';
      if (note) result.text += `\nnote: ${note}`;
      const content: ({ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string })[] = [{ type: 'text', text: result.text }];
      if (result.image) content.push({ type: 'image', mimeType: result.imageMimeType ?? 'image/png', data: result.image });
      return { content, details: result.value, isError: result.isError };
    },
  });
}

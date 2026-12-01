#!/usr/bin/env node
// Screenshots the UI through the Chrome DevTools protocol.
// Usage: node scripts/screenshot.mjs <url> <out.png> [waitMs=4000] [js]
// `js` runs in the page after the wait (e.g. to select something), then it waits again.
//
// Chrome's `--headless --screenshot` flag is not reliable here: the UI polls forever
// (so --virtual-time-budget never finishes), and it can capture the preview iframe before
// remote images such as the hotlinked signature logo are painted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const [url = 'http://localhost:4580/', out = 'screenshot.png', waitMs = '4000', js] = process.argv.slice(2);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mailordomo-shot-'));

const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], {
  stdio: 'ignore',
});
const exited = new Promise((r) => chrome.once('exit', r));
const cleanup = async () => {
  chrome.kill();
  await exited;
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
};

try {
  let targets;
  for (let i = 0; i < 50 && !targets; i++) {
    await new Promise((r) => setTimeout(r, 200));
    targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => undefined);
  }
  const page = targets?.find((t) => t.type === 'page');
  if (!page) throw new Error('Chrome did not start');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    pending.get(m.id)?.(m.result);
  };
  const send = (method, params = {}) => new Promise((r) => (pending.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));

  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 850, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await new Promise((r) => setTimeout(r, Number(waitMs)));
  if (js) {
    await send('Runtime.evaluate', { expression: js, awaitPromise: true });
    await new Promise((r) => setTimeout(r, Number(waitMs)));
  }
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(data, 'base64'));
  console.log(`Saved ${out}`);
} finally {
  await cleanup();
  process.exit(0);
}

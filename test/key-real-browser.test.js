import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

const chromePath = process.env.CHROME_PATH
  || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');

async function devToolsAddress(profile, browser) {
  for (let i = 0; i < 100; i++) {
    if (browser.exitCode !== null || browser.signalCode !== null) throw new Error('Chrome exited before DevTools started');
    try {
      const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      if (port && path) return `ws://127.0.0.1:${port}${path}`;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(100);
  }
  throw new Error('Chrome DevTools did not start within 10 seconds');
}

function client(socket) {
  let id = 0;
  const pending = new Map();
  socket.on('message', data => {
    const response = JSON.parse(data);
    const finish = pending.get(response.id);
    if (!finish) return;
    pending.delete(response.id);
    finish(response.error && new Error(response.error.message), response.result);
  });
  socket.on('error', error => {
    for (const finish of pending.values()) finish(error);
    pending.clear();
  });
  socket.on('close', () => {
    for (const finish of pending.values()) finish(new Error('Chrome DevTools connection closed'));
    pending.clear();
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`Chrome DevTools timed out: ${method}`));
    }, 3000);
    const finish = (error, result) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    pending.set(requestId, finish);
    socket.send(JSON.stringify({ id: requestId, method, params, sessionId }), error => {
      if (error && pending.delete(requestId)) finish(error);
    });
  });
}

test('real Enter submits a focused form input and inserts a newline in a textarea', { timeout: 30000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'huashu-enter-test-'));
  let browser, closed, socket, cdp, send;
  t.after(async () => {
    if (cdp) await cdp.detach(1);
    if (send) await send('Browser.close').catch(() => {});
    socket?.terminate();
    delete globalThis.chrome;
    if (closed) {
      const exited = await Promise.race([closed.then(() => true), delay(1000, false, { ref: false })]);
      if (!exited) browser.kill('SIGKILL');
      await closed;
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  });
  browser = spawn(chromePath, [
    '--headless', '--disable-background-networking', '--no-first-run',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank',
  ], { stdio: 'ignore' });
  closed = new Promise(resolve => browser.once('close', resolve));
  const address = await Promise.race([
    devToolsAddress(profile, browser),
    once(browser, 'error').then(([error]) => { throw error; }),
  ]);
  socket = new WebSocket(address, { handshakeTimeout: 3000 });
  await once(socket, 'open');
  send = client(socket);
  t.diagnostic((await send('Browser.getVersion')).product);

  const html = `<!doctype html><form id="form"><input id="field"><button type="submit">Send</button></form>
    <textarea id="area">start</textarea><script>
    window.submissions = 0;
    document.querySelector('#form').addEventListener('submit', event => {
      event.preventDefault();
      window.submissions += 1;
    });
    </script>`;
  const { targetId } = await send('Target.createTarget', { url: 'data:text/html,' + encodeURIComponent(html) });
  let sessionId;
  // Bridge the extension debugger API to a real Chromium tab. Key dispatch
  // and its default actions are not mocked.
  globalThis.chrome = {
    storage: { local: { get: async () => ({}) } },
    debugger: {
      attach: async () => {
        ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
      },
      detach: async () => {
        if (sessionId) await send('Target.detachFromTarget', { sessionId });
      },
      sendCommand: (_target, method, params) => send(method, params, sessionId),
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
  };
  cdp = await import('../extension/cdp.js');
  const evaluate = expression => cdp.withL2(1, async cmd => {
    const { result, exceptionDetails } = await cmd('Runtime.evaluate', { expression, returnByValue: true });
    assert.equal(exceptionDetails, undefined);
    return result.value;
  });

  for (let i = 0; i < 30 && await evaluate('typeof window.submissions !== "number"'); i++) await delay(100);
  assert.equal(await evaluate('window.submissions'), 0, 'browser fixture loaded');

  await t.test('form: exactly one native submission', async () => {
    await evaluate("document.querySelector('#field').focus()");
    await cdp.key(1, 'Enter');
    assert.equal(await evaluate('window.submissions'), 1);
  });

  await t.test('textarea: newline at caret without submitting', async () => {
    const before = await evaluate('window.submissions');
    await evaluate(`const area = document.querySelector('#area');
      area.focus();
      area.setSelectionRange(2, 2);`);
    await cdp.key(1, 'Enter');
    assert.equal(await evaluate("document.querySelector('#area').value"), 'st\nart');
    assert.equal(await evaluate('window.submissions'), before);
  });
});

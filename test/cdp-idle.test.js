import { test } from 'node:test';
import assert from 'node:assert/strict';

test('CDP 操作开始时取消空闲计时，所有并行操作结束后才断开', async (t) => {
  const timers = new Map();
  let nextTimer = 0;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    assert.equal(delay, 5000);
    const id = ++nextTimer;
    timers.set(id, callback);
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));

  let attached = false;
  globalThis.chrome = {
    storage: { local: { get: async () => ({}) } },
    debugger: {
      attach: async () => { attached = true; },
      detach: async () => { attached = false; },
      sendCommand: async () => {},
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
  };
  t.after(() => { delete globalThis.chrome; });
  const { withL2 } = await import('../extension/cdp.js');

  async function startOperation() {
    let onStart;
    let finish;
    const started = new Promise(resolve => { onStart = resolve; });
    const operation = withL2(1, () => new Promise(resolve => {
      finish = resolve;
      onStart();
    }));
    await started;
    return { finish, operation };
  }

  // 先跑一个短操作，确保下一次操作须取消已有的空闲计时。
  await withL2(1, async () => {});
  assert.equal(timers.size, 1);

  const first = await startOperation();
  assert.equal(timers.size, 0);
  const second = await startOperation();
  first.finish();
  await first.operation;
  assert.equal(timers.size, 0);
  assert.equal(attached, true);

  second.finish();
  await second.operation;
  assert.equal(timers.size, 1);
  await [...timers.values()][0]();
  assert.equal(attached, false);
});

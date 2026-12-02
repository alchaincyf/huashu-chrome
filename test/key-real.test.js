import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const code = section('async function execL2(', '// 轮询等页面反应。')
  + section('async function performCore(', '// 每一步的人话描述。');

function browser({ frameId = 0, location = { baseline: {} } } = {}) {
  const events = [];
  const ctx = vm.createContext({
    L2_CMDS: new Set(['click', 'type', 'key']), IS_MAC: false,
    prepare: async (_id, params) => ({ frameId, params }),
    chrome: { tabs: { get: async () => ({ url: 'https://example.org/editor' }) } },
    toContent: async (_id, payload) => {
      if (payload.__hc === 'locate') return location;
      events.push({ type: 'synthetic', command: payload.__hc });
      return { note: 'synthetic' };
    },
    cdp: {
      click: async (_id, x, y) => events.push({ type: 'click', x, y }),
      key: async (_id, key) => events.push({ type: 'key', key }),
    },
    prefersL2: async () => false,
    armWrites: async () => null, readWrites: async () => [],
    settle: async () => ({ changed: true, parts: [] }),
    matchChallenge: () => null, childOpenedSince: async () => null,
    sleep: async () => {},
  });
  vm.runInContext(code, ctx);
  return { events, run: params => ctx.performCore(1, 'key', params) };
}

test('real无目标按键走CDP，不将baseline当作点击坐标', async () => {
  const b = browser();
  const r = await b.run({ real: true, key: ['ctrl+End', 'Backspace', 's'] });
  assert.deepEqual(b.events, [
    { type: 'key', key: 'ctrl+End' }, { type: 'key', key: 'Backspace' }, { type: 'key', key: 's' },
  ]);
  assert.match(r.note, /真实事件/);
});

test('默认无目标按键继续使用原有合成路径', async () => {
  const b = browser();
  await b.run({ key: 'Escape' });
  assert.deepEqual(b.events, [{ type: 'synthetic', command: 'key' }]);
});

test('指定元素的real按键仍先真实点击有效坐标', async () => {
  const b = browser({ location: { x: 12, y: 34, baseline: {} } });
  await b.run({ real: true, selector: '#editor', key: 'End' });
  assert.deepEqual(b.events, [{ type: 'click', x: 12, y: 34 }, { type: 'key', key: 'End' }]);
});

test('iframe按键不误发给顶层焦点', async () => {
  const b = browser({ frameId: 2 });
  await b.run({ real: true, key: 'End' });
  assert.deepEqual(b.events, [{ type: 'synthetic', command: 'key' }]);
});

test('目标在视口外时不点击无效坐标', async () => {
  const b = browser({ location: { outside: true, x: 12, y: 34, baseline: {} } });
  await b.run({ real: true, selector: '#editor', key: 'End' });
  assert.deepEqual(b.events, [{ type: 'synthetic', command: 'key' }]);
});

const cdp = fs.readFileSync(new URL('../extension/cdp.js', import.meta.url), 'utf8');
const keyCode = cdp.slice(cdp.indexOf('const VK ='), cdp.indexOf('// 整段文字一次插入。')).replace('export async function key(', 'async function key(');
async function dispatched(spec) {
  const messages = [];
  const ctx = vm.createContext({
    maskOf: mods => mods.reduce((mask, m) => mask | ({ ctrl: 2, shift: 8 }[m] || 0), 0),
    withL2: async (_id, action) => action(async (method, params) => messages.push({ method, params })),
  });
  vm.runInContext(keyCode, ctx);
  await ctx.key(1, spec);
  return messages;
}

test('井号发成Shift+Digit3，不再误发End', async () => {
  const [down] = await dispatched('#');
  assert.equal(down.params.code, 'Digit3');
  assert.equal(down.params.windowsVirtualKeyCode, 51);
  assert.equal(down.params.modifiers, 8);
  assert.equal(down.params.text, '#');
  assert.equal(down.params.type, 'keyDown');
});

test('感叹号与加号保持文本并映射真实物理键', async () => {
  for (const [char, code, vk] of [['!', 'Digit1', 49], ['+', 'Equal', 187]]) {
    const [down] = await dispatched(char);
    assert.equal(down.params.code, code);
    assert.equal(down.params.windowsVirtualKeyCode, vk);
    assert.equal(down.params.text, char);
  }
});

test('Ctrl+End与普通字母的既有语义保留', async () => {
  const [end] = await dispatched('ctrl+End');
  assert.equal(end.params.type, 'rawKeyDown');
  assert.equal(end.params.windowsVirtualKeyCode, 35);
  assert.equal(end.params.modifiers, 2);
  assert.equal(end.params.text, undefined);
  const [letter] = await dispatched('z');
  assert.equal(letter.params.code, 'KeyZ');
  assert.equal(letter.params.text, 'z');
});

test('普通 Enter 带回车文本，Ctrl+Enter 保持组合键语义', async () => {
  const [down, up] = await dispatched('Enter');
  assert.equal(down.params.type, 'keyDown');
  assert.equal(down.params.key, 'Enter');
  assert.equal(down.params.code, 'Enter');
  assert.equal(down.params.text, '\r');
  assert.equal(down.params.unmodifiedText, '\r');
  assert.equal(up.params.type, 'keyUp');
  assert.equal(up.params.text, undefined);
  const [shortcut] = await dispatched('ctrl+Enter');
  assert.equal(shortcut.params.type, 'rawKeyDown');
  assert.equal(shortcut.params.modifiers, 2);
  assert.equal(shortcut.params.text, undefined);
});

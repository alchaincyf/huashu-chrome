import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const content = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const uploadCode = content.slice(content.indexOf('  function findFileInput('), content.indexOf('  // 拖放上传。'));
const biliSelector = '.video-entrance .bcc-upload-wrapper > input[type=file]';

function page(inputs, { host = 'member.bilibili.com' } = {}) {
  for (const input of inputs) {
    input.tagName = 'INPUT';
    input.type = 'file';
    input.events = [];
    input.attrs = { accept: '.mp4', ...input.attrs };
    input.parentElement = { visible: true, ...input.parentElement };
    input.getAttribute = key => input.attrs[key] ?? null;
    input.setAttribute = (key, value) => { input.attrs[key] = value; };
    input.matches = () => !!input.disabled;
    input.closest = selector => selector === '[inert]' ? (input.inert ? {} : null)
      : input.primary ? input.parentElement : null;
    input.dispatchEvent = event => input.events.push(event.type);
  }
  const context = vm.createContext({
    location: { hostname: host },
    document: {
      querySelector: selector => inputs.find(input => selector === '#' + input.id) || null,
      querySelectorAll: selector => selector === biliSelector ? inputs.filter(input => input.primary) : inputs,
    },
    isVisible: el => el.visible,
    getComputedStyle: () => ({}),
    fail: (code, message) => Object.assign(new Error(message), { code }),
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    File, Event,
    DataTransfer: class {
      constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; }
    },
  });
  vm.runInContext(uploadCode, context);
  return context;
}

const file = { name: 'CLIP.MP4', type: 'video/mp4', base64: Buffer.from('fixture').toString('base64') };

test('B站旧BUploader排在前面时，CDP和字节路径均命中实际入口', () => {
  const legacy = { id: 'legacy', name: 'buploader' };
  const actual = { id: 'actual', primary: true };
  const ctx = page([legacy, actual]);
  const target = ctx.doUploadTarget(file).data;
  assert.match(target.target, /BccUpload/);
  assert.ok(actual.attrs['data-hc-fi']);
  assert.equal(legacy.attrs['data-hc-fi'], undefined);
  const result = ctx.doUpload(file).data;
  assert.match(result.text, /仅确认选文件/);
  assert.deepEqual(actual.events, ['input', 'change']);
  assert.deepEqual(legacy.events, []);
  assert.equal(actual.files[0].name, file.name);
  assert.equal(actual.files[0].size, 7);
  assert.equal(actual.files[0].type, file.type);
});

test('显式误选旧入口时两路径都拒绝，且不会投给其他框', () => {
  const inputs = [{ id: 'legacy', name: 'buploader' }, { id: 'actual', primary: true }];
  const ctx = page(inputs);
  for (const command of ['doUploadTarget', 'doUpload']) {
    assert.throws(() => ctx[command]({ ...file, selector: '#legacy' }),
      error => error.code === 'NOT_INTERACTABLE' && error.message.includes(biliSelector));
  }
  assert.ok(inputs.every(input => input.events.length === 0));
});

test('正常隐藏原生框、其他网站同名框以及旧版B站均保持可用', () => {
  for (const host of ['www.tiktok.com', 'member.bilibili.com']) {
    const input = { id: 'hidden', name: 'buploader', parentElement: { visible: false } };
    const ctx = page([input], { host });
    ctx.doUpload({ ...file, selector: '#hidden' });
    assert.deepEqual(input.events, ['input', 'change']);
  }
});

test('匹配扩展名忽略大小写，跳过禁用或inert输入框', () => {
  const inputs = [{ disabled: true }, { inert: true }, { attrs: { accept: 'image/*' } }, { id: 'video', attrs: { accept: '.MP4' } }];
  const ctx = page(inputs, { host: 'example.org' });
  ctx.doUpload(file);
  assert.deepEqual(inputs[3].events, ['input', 'change']);
  assert.ok(inputs.slice(0, 3).every(input => input.events.length === 0));
});

test('显式失效或禁用目标不退回到任意拖放区域', () => {
  const ctx = page([{ id: 'disabled', disabled: true }]);
  assert.throws(() => ctx.doUploadTarget({ ...file, selector: '#missing' }), { code: 'REF_NOT_FOUND' });
  assert.throws(() => ctx.doUploadTarget({ ...file, selector: '#disabled' }), { code: 'NOT_INTERACTABLE' });
});

test('B站不使用不活动的新入口，也不在两个活动入口间猜测', () => {
  const legacy = { name: 'buploader' };
  const ctx = page([legacy, { primary: true, parentElement: { visible: false } }]);
  assert.equal(ctx.findFileInput(file), legacy);
  const ambiguous = page([{ primary: true }, { primary: true }]);
  assert.throws(() => ambiguous.doUploadTarget(file), { code: 'NOT_INTERACTABLE' });
});

const background = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const start = background.indexOf('  async upload(p, tabId) {');
const handler = background.slice(start, background.indexOf('  // 滚完顺手拍一份', start));

test('后台目标错误直接返回，不以CDP失败为由再读字节重试', async () => {
  let injections = 0;
  const ctx = vm.createContext({
    resolveTab: async id => id,
    toFrame: async () => { throw Object.assign(new Error('错误的BUploader'), { code: 'NOT_INTERACTABLE' }); },
    cdp: { setFileInput: async () => { injections++; } },
  });
  const handlers = vm.runInContext('({' + handler + '})', ctx);
  await assert.rejects(handlers.upload({ path: 'fixture.mp4', ...file, base64: undefined }, 1), { code: 'NOT_INTERACTABLE' });
  assert.equal(injections, 0);
});

test('CDP 查询时目标已消失，不回落到另一个上传入口', async () => {
  const ctx = vm.createContext({
    resolveTab: async id => id,
    toFrame: async () => ({ data: { selector: '#active' } }),
    cdp: { setFileInput: async () => { throw Object.assign(new Error('目标已消失'), { code: 'REF_NOT_FOUND' }); } },
  });
  const handlers = vm.runInContext('({' + handler + '})', ctx);
  await assert.rejects(handlers.upload({ path: 'fixture.mp4', ...file, base64: undefined }, 1), { code: 'REF_NOT_FOUND' });
});

test('真正的CDP传输失败仍保留字节回落', async () => {
  const ctx = vm.createContext({
    resolveTab: async id => id,
    toFrame: async () => ({ data: { selector: '#active', target: 'BccUpload' } }),
    cdp: { setFileInput: async () => { throw new Error('debugger unavailable'); } },
  });
  const handlers = vm.runInContext('({' + handler + '})', ctx);
  const result = await handlers.upload({ path: 'fixture.mp4', ...file, base64: undefined }, 1);
  assert.equal(result.needBytes, true);
  assert.match(result.reason, /debugger unavailable/);
});

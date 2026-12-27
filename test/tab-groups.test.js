import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const background = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const groupCode = background.slice(background.indexOf('const groupKey ='), background.indexOf('// 会话名单变了（有人下线）'));

// 每个 chrome 调用都让出一次事件循环，并发的两次同步才会真的交错
function browser(pages, { currentWindow = 1, local = {}, groups = [] } = {}) {
  const tabs = new Map(Object.entries(pages).map(([id, t]) => [Number(id), { id: Number(id), groupId: -1, windowId: 1, ...t }]));
  const all = new Map(groups.map((g) => [g.id, g]));
  const state = { live: new Set(['a']), marks: true, local: { ...local } };
  let next = 100;
  const turn = () => new Promise((r) => setImmediate(r));
  const chrome = {
    storage: { local: {
      get: async () => { await turn(); return structuredClone(state.local); },
      set: async (patch) => { await turn(); Object.assign(state.local, structuredClone(patch)); },
    } },
    tabs: {
      get: async (id) => { await turn(); return { ...tabs.get(id) }; },
      group: async ({ tabIds, groupId, createProperties }) => {
        await turn();
        const tab = tabs.get(tabIds);
        if (groupId === undefined) {
          groupId = next++;
          all.set(groupId, { id: groupId, title: '', windowId: createProperties?.windowId ?? currentWindow });
        }
        // 和真 Chrome 一样：标签页跟着组走，组在哪个窗口它就被搬到哪个窗口
        tab.groupId = groupId;
        tab.windowId = all.get(groupId).windowId;
        return groupId;
      },
      ungroup: async (id) => {
        await turn();
        const gid = tabs.get(id).groupId;
        tabs.get(id).groupId = -1;
        if (![...tabs.values()].some((t) => t.groupId === gid)) all.delete(gid);
      },
    },
    tabGroups: {
      get: async (id) => { await turn(); if (!all.has(id)) throw new Error('no group'); return { ...all.get(id) }; },
      update: async (id, patch) => { await turn(); Object.assign(all.get(id), patch); },
    },
  };
  const context = vm.createContext({
    chrome,
    identityOf: () => ({ emoji: '🟣' }),
    markEnabled: async () => state.marks,
    ownersOfTab: async (id) => (tabs.get(id).sid && state.live.has(tabs.get(id).sid) ? [{ sid: tabs.get(id).sid, group: 'purple' }] : []),
  });
  vm.runInContext(groupCode + '\nglobalThis.syncGroup = syncGroup;', context);
  return { tabs, groups: all, state, sync: (...ids) => Promise.all(ids.map((id) => context.syncGroup(id))) };
}

test('同一会话并发操作几页，只建一个组；会话退出后组全部撤走，网页留着', async () => {
  const b = browser({ 1: { sid: 'a' }, 2: { sid: 'a' }, 3: { sid: 'a' } });
  await b.sync(1, 2, 3);
  assert.equal(b.groups.size, 1);
  b.state.live.clear();
  await b.sync(1, 2, 3);
  assert.equal(b.groups.size, 0);
  assert.equal(b.tabs.size, 3);
});

test('组建在标签页自己的窗口里，两个窗口的组会话退出后都能撤走', async () => {
  const b = browser({ 1: { sid: 'a', windowId: 1 }, 2: { sid: 'a', windowId: 2 } });
  await b.sync(1); await b.sync(2);
  assert.equal(b.tabs.get(2).windowId, 2, '不能把标签页搬到当前窗口');
  assert.equal(b.groups.size, 2);
  await b.sync(1, 2);
  assert.equal(b.groups.size, 2, '两个窗口的组都还认得，不重复建');
  b.state.live.clear();
  await b.sync(1, 2);
  assert.equal(b.groups.size, 0);
});

test('排队期间会话退出或开关关掉，不会把组再建回来', async () => {
  const b = browser({ 1: { sid: 'a' } });
  const pending = b.sync(1);
  b.state.live.clear();
  await pending;
  assert.equal(b.groups.size, 0);
  b.state.live.add('a'); await b.sync(1);
  assert.equal(b.groups.size, 1);
  b.state.marks = false; await b.sync(1);
  assert.equal(b.groups.size, 0);
});

test('旧版记的单个组 id 照样认；用户自己的组和改过名的组不碰', async () => {
  const b = browser(
    { 1: { sid: 'a', groupId: 7 }, 2: { sid: 'a' }, 3: { sid: 'a', groupId: 8 } },
    { local: { 'agentGroup:a': 7 }, groups: [{ id: 7, title: '花叔', windowId: 1 }, { id: 8, title: '我的项目', windowId: 1 }] },
  );
  await b.sync(1, 2, 3);
  assert.equal(b.tabs.get(2).groupId, 7);
  assert.equal(b.tabs.get(3).groupId, 8);
  b.groups.get(7).title = '留着';
  b.state.live.clear();
  await b.sync(1, 2, 3);
  assert.equal(b.tabs.get(1).groupId, 7);
  assert.equal(b.tabs.get(3).groupId, 8);
});

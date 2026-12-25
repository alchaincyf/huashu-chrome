import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createAgentGroups, agentGroupTitle } from '../extension/agent-groups.js';
import { identityOf } from '../extension/identity.js';

const owner = (sid) => identityOf(sid);

function fixture() {
  const tabs = new Map();
  const groups = new Map();
  const stored = {};
  const state = { live: new Set(), owners: new Map() };
  let nextId = 100;
  let created = 0;
  const hooks = {};
  const chrome = {
    storage: { local: {
      get: async () => structuredClone(stored),
      set: async (patch) => { if (hooks.set) await hooks.set(); Object.assign(stored, structuredClone(patch)); },
      remove: async (key) => { delete stored[key]; },
    } },
    tabs: {
      query: async (query) => [...tabs.values()].filter((t) => query.groupId == null || t.groupId === query.groupId).map((t) => ({ ...t })),
      get: async (id) => { assert.ok(tabs.has(id), 'tab must remain open'); return { ...tabs.get(id) }; },
      group: async ({ groupId, tabIds }) => {
        await Promise.resolve();
        const tab = tabs.get(tabIds);
        if (groupId == null) {
          groupId = nextId++;
          groups.set(groupId, { id: groupId, title: '', windowId: tab.windowId });
          created++;
        }
        assert.equal(groups.get(groupId).windowId, tab.windowId, 'must not move tabs between windows');
        tab.groupId = groupId;
        return groupId;
      },
      ungroup: async (id) => {
        const tab = tabs.get(id), gid = tab.groupId;
        tab.groupId = -1;
        if (![...tabs.values()].some((t) => t.groupId === gid)) groups.delete(gid);
      },
      remove: async () => assert.fail('group cleanup must never close a page'),
    },
    tabGroups: {
      get: async (id) => { if (hooks.get) await hooks.get(id); if (!groups.has(id)) throw new Error('group gone'); return { ...groups.get(id) }; },
      update: async (id, patch) => { if (hooks.update) await hooks.update(); Object.assign(groups.get(id), patch); },
    },
  };
  function add(id, sid, windowId = 1) {
    tabs.set(id, { id, groupId: -1, windowId });
    state.live.add(sid);
    state.owners.set(id, [owner(sid)]);
  }
  const controller = () => createAgentGroups(chrome, async () => ({ live: new Set(state.live), owners: new Map(state.owners) }));
  return { tabs, groups, stored, state, hooks, chrome, add, controller, get created() { return created; }, sync: controller() };
}

test('同一智能体并发操作多个页面只创建一个组，后续页面复用它', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); f.add(2, 'codex:p1');
  await Promise.all(Array.from({ length: 12 }, () => f.sync()));
  assert.equal(f.created, 1);
  const gid = f.tabs.get(1).groupId;
  assert.equal(f.tabs.get(2).groupId, gid);
  f.add(3, 'codex:p1'); await f.sync();
  assert.equal(f.tabs.get(3).groupId, gid);
  assert.equal(f.created, 1);
  assert.equal(f.groups.get(gid).title, 'Codex');
});

test('不同智能体及同软件的不同实例分组互相独立', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); f.add(2, 'opencode:p2'); f.add(3, 'codex:p3');
  await f.sync();
  assert.equal(new Set([...f.tabs.values()].map((t) => t.groupId)).size, 3);
  assert.equal(f.groups.size, 3, 'even identical display names must not merge agent instances');
});

test('退出的智能体空组消失，所有网页保留，其他在线组不动', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); f.add(2, 'codex:p1'); f.add(3, 'opencode:p2');
  await f.sync();
  const other = f.tabs.get(3).groupId;
  f.state.live.delete('codex:p1'); await f.sync();
  assert.equal(f.tabs.size, 3);
  assert.equal(f.tabs.get(1).groupId, -1); assert.equal(f.tabs.get(2).groupId, -1);
  assert.equal(f.tabs.get(3).groupId, other); assert.equal(f.groups.size, 1);
  assert.equal(f.stored['managedAgentGroup:codex:p1'], undefined);
  f.state.live.clear(); await f.sync();
  assert.equal(f.groups.size, 0); assert.equal(f.tabs.size, 3);
  assert.deepEqual(f.stored, {});
});

test('扩展管理器重建后复用已记账的组；队列读取最新名单而非过期快照', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
  const again = f.controller(); await again(); assert.equal(f.created, 1);
  const pending = again(); f.state.live.clear(); await pending;
  assert.equal(f.groups.size, 0);
});

test('用户原有组即使也叫花叔也不接管；用户重命名后不再拆除', async () => {
  const f = fixture(); f.add(1, 'codex:p1');
  f.groups.set(8, { id: 8, windowId: 1, title: '花叔' }); f.tabs.get(1).groupId = 8;
  await f.sync(); assert.equal(f.created, 0); assert.equal(f.tabs.get(1).groupId, 8);
  f.add(2, 'opencode:p2'); await f.sync();
  const gid = f.tabs.get(2).groupId; f.groups.get(gid).title = '我的项目';
  f.state.live.clear(); await f.sync();
  assert.equal(f.tabs.get(2).groupId, gid); assert.equal(f.groups.get(gid).title, '我的项目');
  assert.deepEqual(f.stored, {});
});

test('退出清理查询组时，用户拖入个人组的页面不会被误拆', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
  const gid = f.tabs.get(1).groupId;
  f.groups.set(9, { id: 9, windowId: 1, title: '私人工作' });
  f.state.live.clear(); let reads = 0;
  f.hooks.get = async (id) => { if (id === gid && ++reads === 2) f.tabs.get(1).groupId = 9; };
  await f.sync();
  assert.equal(f.tabs.get(1).groupId, 9); assert.ok(f.groups.has(9));
});

test('清理完成后忘记旧记录，不会反复迁移，旧 ID 被用户组复用也不误拆', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync(); const gid = f.tabs.get(1).groupId;
  f.state.live.clear(); await f.sync();
  f.groups.set(gid, { id: gid, windowId: 1, title: '花叔' }); f.tabs.get(1).groupId = gid;
  await f.sync(); assert.equal(f.tabs.get(1).groupId, gid);
});

test('共享页面保留在线原主人的组，原主人退出后交给另一在线实例', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync(); const old = f.tabs.get(1).groupId;
  f.add(2, 'opencode:p2'); f.state.owners.set(1, [owner('opencode:p2'), owner('codex:p1')]);
  await f.sync(); assert.equal(f.tabs.get(1).groupId, old);
  f.state.live.delete('codex:p1'); await f.sync();
  assert.equal(f.tabs.get(1).groupId, f.tabs.get(2).groupId); assert.equal(f.groups.size, 1);
});

test('一个实例只保留一个组，不把其他窗口页面强行搬来', async () => {
  const f = fixture(); f.add(1, 'codex:p1', 1); f.add(2, 'codex:p1', 2); await f.sync();
  assert.equal(f.groups.size, 1); assert.equal(f.tabs.get(2).groupId, -1);
  assert.equal(f.tabs.get(2).windowId, 2);
});

test('建组的记账或设名失败后撤回新组，下次同步可重试且不留重复组', async () => {
  for (const step of ['set', 'update']) {
    const f = fixture(); f.add(1, 'codex:p1');
    f.hooks[step] = async () => { throw new Error('injected failure'); };
    await f.sync(); assert.equal(f.groups.size, 0); assert.equal(f.tabs.get(1).groupId, -1);
    delete f.hooks[step]; await f.sync(); assert.equal(f.groups.size, 1);
  }
});

test('所有页面关闭后清掉失效组记录，没有 tabGroups API 时不影响业务', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
  f.tabs.clear(); f.groups.clear(); await f.sync(); assert.deepEqual(f.stored, {});
  delete f.chrome.tabGroups; await f.sync();
});

test('组同步挂在业务完成、会话退出和扩展唤醒上，且不随页内标记开关删除', () => {
  const background = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  assert.match(background, /createAgentGroups\(chrome/);
  assert.match(background, /resyncMarks\(\), syncAgentGroups\(\)/);
  assert.ok(background.match(/void syncAgentGroups\(\)/g).length >= 3);
  assert.doesNotMatch(background, /clearLegacyGroup\(/);
});


test('短名称包含工作区而不带花叔或进程号，Unicode 不截半个字符', () => {
  assert.equal(agentGroupTitle({ label: 'Codex CLI', code: 'p11725', workspace: '分组优化' }), 'Codex·分组优化');
  assert.equal(agentGroupTitle({ label: 'Opencode', workspace: '趣谈' }), 'OpenCode·趣谈');
  assert.equal(agentGroupTitle({ label: 'Codex CLI', code: 'p11725' }), 'Codex');
  const title = agentGroupTitle({ label: 'Codex CLI', workspace: '😀'.repeat(30) });
  assert.equal(Array.from(title).length, 18);
  assert.ok(title.endsWith('…'));
  assert.doesNotMatch(title, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
});

test('/rename 后更新同一组的名称而非重新建组；用户手动改名仍受保护', async () => {
  const f = fixture(); f.add(1, 'codex:p1');
  f.state.owners.set(1, [{ ...owner('codex:p1'), workspace: '原名称' }]);
  await f.sync(); const gid = f.tabs.get(1).groupId;
  f.state.owners.set(1, [{ ...owner('codex:p1'), workspace: '新名称' }]);
  await f.sync();
  assert.equal(f.created, 1); assert.equal(f.tabs.get(1).groupId, gid);
  assert.equal(f.groups.get(gid).title, 'Codex·新名称');
  assert.equal(f.stored['managedAgentGroup:codex:p1'].title, 'Codex·新名称');
  f.groups.get(gid).title = '用户自定义';
  f.state.owners.set(1, [{ ...owner('codex:p1'), workspace: '再次更名' }]);
  await f.sync(); assert.equal(f.groups.get(gid).title, '用户自定义');
});

test('更新组名失败保留可恢复日志，下次重试仍管理同一组', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
  const gid = f.tabs.get(1).groupId;
  f.state.owners.set(1, [{ ...owner('codex:p1'), workspace: '重试' }]);
  f.hooks.update = async () => { throw new Error('rename unavailable'); };
  await f.sync(); assert.equal(f.stored['managedAgentGroup:codex:p1'].title, 'Codex');
  assert.equal(f.stored['managedAgentGroup:codex:p1'].pendingTitle, 'Codex·重试');
  delete f.hooks.update; await f.sync();
  assert.equal(f.groups.get(gid).title, 'Codex·重试'); assert.equal(f.created, 1);
});

test('写入改名日志期间用户手动改名，不覆盖、不重建、不再自动清理该组', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
  const gid = f.tabs.get(1).groupId;
  f.state.owners.set(1, [{ ...owner('codex:p1'), workspace: '新工作区' }]);
  f.hooks.set = async () => { f.groups.get(gid).title = '用户手动整理'; delete f.hooks.set; };
  await f.sync();
  assert.equal(f.groups.get(gid).title, '用户手动整理');
  assert.equal(f.created, 1); assert.deepEqual(f.stored, {});
  f.state.live.clear(); await f.sync();
  assert.equal(f.tabs.get(1).groupId, gid);
});

test('改名日志写入后重载，旧名和已应用的新名都能恢复并继续管理原组', async () => {
  for (const applied of [false, true]) {
    const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
    const gid = f.tabs.get(1).groupId, key = 'managedAgentGroup:codex:p1';
    f.state.owners.set(1, [{ ...owner('codex:p1'), workspace: '恢复' }]);
    f.stored[key].pendingTitle = 'Codex·恢复';
    if (applied) f.groups.get(gid).title = 'Codex·恢复';
    await f.controller()();
    assert.equal(f.groups.get(gid).title, 'Codex·恢复'); assert.equal(f.created, 1);
    assert.equal(f.stored[key].pendingTitle, undefined);
    f.state.live.clear(); await f.controller()();
    assert.equal(f.groups.size, 0); assert.equal(f.tabs.size, 1); assert.deepEqual(f.stored, {});
  }
});

test('改名中途重载且实例已退出，两个中间状态都能回收空组并保留网页', async () => {
  for (const applied of [false, true]) {
    const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
    const gid = f.tabs.get(1).groupId;
    f.stored['managedAgentGroup:codex:p1'].pendingTitle = 'Codex·恢复';
    if (applied) f.groups.get(gid).title = 'Codex·恢复';
    f.state.live.clear(); await f.controller()();
    assert.equal(f.groups.size, 0); assert.equal(f.tabs.get(1).groupId, -1); assert.deepEqual(f.stored, {});
  }
});

test('Chrome 改名成功但提交日志失败，重载仍能恢复新名并回收', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
  const gid = f.tabs.get(1).groupId, key = 'managedAgentGroup:codex:p1';
  f.state.owners.set(1, [{ ...owner('codex:p1'), workspace: '完成' }]);
  f.hooks.set = async () => { if (f.groups.get(gid).title === 'Codex·完成') throw new Error('commit interrupted'); };
  await f.sync();
  assert.equal(f.groups.get(gid).title, 'Codex·完成');
  assert.equal(f.stored[key].title, 'Codex'); assert.equal(f.stored[key].pendingTitle, 'Codex·完成');
  delete f.hooks.set; await f.controller()();
  assert.equal(f.stored[key].title, 'Codex·完成'); assert.equal(f.stored[key].pendingTitle, undefined);
  f.state.live.clear(); await f.sync(); assert.equal(f.groups.size, 0);
});

test('未完成改名期间用户自定义第三种名称，恢复时交还用户而非覆盖', async () => {
  const f = fixture(); f.add(1, 'codex:p1'); await f.sync();
  const gid = f.tabs.get(1).groupId;
  f.stored['managedAgentGroup:codex:p1'].pendingTitle = 'Codex·新名';
  f.groups.get(gid).title = '自己的名字';
  await f.controller()();
  assert.equal(f.groups.get(gid).title, '自己的名字'); assert.deepEqual(f.stored, {});
});

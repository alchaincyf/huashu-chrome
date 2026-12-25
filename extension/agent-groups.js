// 按稳定会话身份串行归组；只回收本模块记录且未被用户改名的组。
const PREFIX = 'managedAgentGroup:';

export function agentGroupTitle(owner) {
  const agent = String(owner.label || 'AI').replace(/\s+(CLI|Desktop)$/i, '').replace(/^Opencode$/i, 'OpenCode');
  const text = owner.workspace ? `${agent}·${owner.workspace}` : agent;
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > 18 ? chars.slice(0, 17).join('') + '…' : chars.join('');
}


export function createAgentGroups(chrome, readState) {
  let queue = Promise.resolve();
  return function syncAgentGroups() {
    queue = queue.then(reconcile).catch((e) => console.warn('标签组同步稍后重试：', e.message));
    return queue;
  };

  async function matchingGroup(record) {
    const group = await chrome.tabGroups.get(record.id).catch(() => null);
    return group && (group.title === record.title || group.title === record.pendingTitle) && group.windowId === record.windowId ? group : null;
  }

  async function reconcile() {
    if (!chrome.tabGroups) return;
    const { live, owners } = await readState();
    const stored = await chrome.storage.local.get(null);
    const managed = new Map();
    for (const [key, saved] of Object.entries(stored)) {
      if (!key.startsWith(PREFIX)) continue;
      const sid = key.slice(PREFIX.length);
      let record = saved;
      const group = await matchingGroup(record);
      if (!group) {
        await chrome.storage.local.remove(key);
        continue;
      }
      // 改名可能在任意一次 await 间被重载中断，旧名/新名都能凭日志恢复归属。
      if (record.pendingTitle !== undefined) {
        record = { ...record, title: group.title };
        delete record.pendingTitle;
        await chrome.storage.local.set({ [key]: record });
      }
      if (live.has(sid)) {
        managed.set(sid, record);
        continue;
      }
      const members = await chrome.tabs.query({ groupId: record.id });
      for (const member of members) {
        if (!(await matchingGroup(record))) break;
        // 最后重读归属，避免查询组期间用户把页面拖到自己的另一组。
        const tab = await chrome.tabs.get(member.id).catch(() => null);
        if (tab?.groupId === record.id) await chrome.tabs.ungroup(tab.id);
      }
      const remaining = await chrome.tabs.query({ groupId: record.id });
      if (!remaining.length || !(await matchingGroup(record))) await chrome.storage.local.remove(key);
    }

    const tabs = await chrome.tabs.query({});
    const wanted = new Map();
    for (const tab of tabs) {
      const candidates = (owners.get(tab.id) || []).filter((o) => live.has(o.sid));
      const current = [...managed.entries()].find(([, r]) => r.id === tab.groupId);
      // 用户的组不接管；共享页面优先保留其现有在线主人的组。
      if (tab.groupId !== -1 && !current) continue;
      const owner = candidates.find((o) => o.sid === current?.[0]) || candidates[0];
      if (!owner) continue;
      if (!wanted.has(owner.sid)) wanted.set(owner.sid, { owner, tabs: [] });
      wanted.get(owner.sid).tabs.push(tab);
    }
    for (const [sid, { owner, tabs: candidates }] of wanted) {
      let record = managed.get(sid);
      const title = agentGroupTitle(owner);
      if (record && title !== record.title && await matchingGroup(record)) {
        const key = PREFIX + sid;
        await chrome.storage.local.set({ [key]: { ...record, pendingTitle: title } });
        // 写日志期间用户可能手动改名；实际改名前必须重新验证原名。
        if (!(await matchingGroup(record))) {
          await chrome.storage.local.remove(key);
          continue;
        }
        await chrome.tabGroups.update(record.id, { title });
        record = { ...record, title };
        await chrome.storage.local.set({ [key]: record });
        managed.set(sid, record);
      }
      const windowId = record?.windowId ?? candidates[0].windowId;
      for (const candidate of candidates) {
        if (candidate.windowId !== windowId) continue; // 不为合组搬动其他窗口的页面。
        if (record && !(await matchingGroup(record))) break;
        const tab = await chrome.tabs.get(candidate.id).catch(() => null);
        if (!tab || tab.windowId !== windowId || (tab.groupId !== -1 && tab.groupId !== record?.id)) continue;
        if (tab.groupId === record?.id) continue;
        if (record) {
          await chrome.tabs.group({ groupId: record.id, tabIds: tab.id });
        } else {
          const id = await chrome.tabs.group({ tabIds: tab.id });
          record = { id, windowId, title };
          try {
            await chrome.tabGroups.update(id, { title: record.title, color: owner.group });
            await chrome.storage.local.set({ [PREFIX + sid]: record });
          } catch (e) {
            // 建组后记账失败则撤回，不能留下下次同步认不出的孤儿组。
            const group = await chrome.tabGroups.get(id).catch(() => null);
            if (group?.windowId === windowId && (!group.title || group.title === record.title)) {
              const current = await chrome.tabs.get(tab.id).catch(() => null);
              if (current?.groupId === id) await chrome.tabs.ungroup(tab.id);
            }
            throw e;
          }
          managed.set(sid, record);
        }
      }
    }
  }
}

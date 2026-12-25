// 协议与安全边界测试 —— 不需要真 Chrome，用 ws 客户端伪装成扩展/网页/agent。
// 重点测的是 verifyClient：网页能不能连上桥，是这个产品最要命的一条边界。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startBridge } from '../src/bridge.js';
import { VERSION, EXT_VERSION } from '../src/lib/version.js';

const PORT = 8987;
const TOKEN = 'a'.repeat(64);
const URL = `ws://127.0.0.1:${PORT}`;
let bridge;

before(async () => {
  bridge = startBridge({ port: PORT, token: TOKEN, writeInfo: false, extensionIds: '*' });
  await bridge.ready;
});
after(() => bridge.close());

function open(opts = {}) {
  return new WebSocket(URL, opts);
}

// 只等 res，跳过穿插进来的 event 广播 —— 真实客户端（rpc.js）也是按 type 分发的
function nextRes(ws) {
  return new Promise((resolve) => {
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'res') resolve(m);
    });
  });
}

// 收到第一条消息就 resolve；连接被拒/关闭则 reject
function firstMessage(ws) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 3000);
    ws.on('message', (d) => { clearTimeout(t); resolve(JSON.parse(d.toString())); });
    ws.on('unexpected-response', (_r, res) => { clearTimeout(t); reject(new Error('HTTP ' + res.statusCode)); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
    ws.on('close', (code) => { clearTimeout(t); reject(new Error('closed ' + code)); });
  });
}

test('网页 Origin 被桥拒绝 —— 这是最要紧的一条边界', async () => {
  const ws = open({ origin: 'https://evil.example.com' });
  await assert.rejects(firstMessage(ws), (e) => /403/.test(e.message));
});

test('伪造成 chrome-extension 的网页 Origin：浏览器不可能发出，但仍要能进握手', async () => {
  const ws = open({ origin: 'chrome-extension://fakeid' });
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'fakeid', v: 1 })));
  const m = await firstMessage(ws);
  assert.equal(m.type, 'welcome');
  ws.close();
});

// #14：默认配置的桥只认商店版和 manifest key 推出的扩展 id，别的扩展冒充不进来
test('默认配置只放行自己的扩展 id', async () => {
  const { STORE_EXTENSION_ID, manifestExtensionId } = await import('../src/lib/paths.js');
  const port = 8996;
  const strict = startBridge({ port, token: TOKEN, writeInfo: false });
  await strict.ready;
  const hello = (origin) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', role: 'extension', extId: origin, v: 1 })));
    return firstMessage(ws).finally(() => ws.close());
  };
  try {
    assert.equal((await hello(`chrome-extension://${STORE_EXTENSION_ID}`)).type, 'welcome');
    assert.equal((await hello(`chrome-extension://${manifestExtensionId()}`)).type, 'welcome');
    await assert.rejects(hello('chrome-extension://abcdefghijklmnopabcdefghijklmnop'), (e) => /403/.test(e.message));
    await assert.rejects(hello('https://evil.example.com'), (e) => /403/.test(e.message));
    // 显式放行：环境变量现读，不用重启桥
    process.env.HUASHU_CHROME_TRUSTED_EXTENSION_IDS = 'abcdefghijklmnopabcdefghijklmnop';
    assert.equal((await hello('chrome-extension://abcdefghijklmnopabcdefghijklmnop')).type, 'welcome');
  } finally {
    delete process.env.HUASHU_CHROME_TRUSTED_EXTENSION_IDS;
    strict.close();
  }
});

test('agent 用错 token 连不上', async () => {
  const ws = open();
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', role: 'agent', token: 'wrong', v: 1 })));
  await assert.rejects(firstMessage(ws), (e) => /closed 4001/.test(e.message));
});

test('扩展冒充 agent（有 Origin 却报 role:agent）被拒', async () => {
  const ws = open({ origin: 'chrome-extension://x' });
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, v: 1 })));
  await assert.rejects(firstMessage(ws), (e) => /closed 4003/.test(e.message));
});

// 这条原先断言的是「立刻收到 NO_EXTENSION 而不是干等」。2026-08-26 推翻：
// 「立刻失败」当初防的是 agent 干等 30 秒，但它把两种情况当成了一种——
//
//   a) 扩展被浏览器回收了，一会儿就回来   ← 常态，实测 111 次断开里 103 次 ≤1s 恢复
//   b) 扩展真的没装 / 没启用             ← 例外
//
// MV3 的 SW 本来就随时会被回收（实测连接存活中位数 106s），而桥是本地进程，
// **唤不醒**一个被回收的 SW——能唤醒它的只有 chrome.alarms（30s 一次）、
// tabs.onRemoved、content script 消息，全是「用户在浏览网页」才发生的事。
// 所以用户活跃时秒回、静止时最长等一个 alarm 周期。
//
// 对 a) 判死是错的：agent 拿到的是一个假故障，而正确动作只是等一下。
// 现在改成排队，超过窗口才判死——b) 仍然会失败，只是慢 40 秒，
// 而它本来就需要人去处理，快 40 秒没有任何价值。
test('扩展离线时命令先排队，扩展一连上就送达（不再假判死）', async () => {
  const agent = open();
  agent.on('open', () => agent.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: 'test', v: 1 })));
  await firstMessage(agent);

  const res = nextRes(agent);
  agent.send(JSON.stringify({ type: 'cmd', id: 'q1', cmd: 'snapshot', params: {} }));

  // 命令发出去时扩展还不在。200ms 后它才连上——够久，足以证明桥真的等了
  await new Promise((r) => setTimeout(r, 200));
  const ext = open({ origin: 'chrome-extension://late' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'late', v: 1 })));
  ext.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'cmd') ext.send(JSON.stringify({ type: 'res', id: m.id, __k: m.__k, ok: true, data: { queued: true } }));
  });

  const r = await res;
  assert.equal(r.ok, true, '排队的命令没有在扩展连上后送达');
  assert.equal(r.data.queued, true);
  ext.close();
  agent.close();
});

test('扩展一直不来，排队的命令最终仍要失败——且话要说对', async () => {
  const agent = open();
  agent.on('open', () => agent.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: 'test', v: 1 })));
  await firstMessage(agent);

  const res = nextRes(agent);
  // 调用方自己声明只等 300ms —— 排队窗口不能超过它，否则就成了另一种「干等」
  agent.send(JSON.stringify({ type: 'cmd', id: 'q2', cmd: 'snapshot', params: {}, timeout: 300 }));
  const r = await res;
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'NO_EXTENSION');
  // 老话术「确认 Chrome 开着、扩展已启用」会把人骗去点重载，而真实情况多半是
  // 「再等一下它自己就回来了」。新话术必须说出「被浏览器回收」这件事。
  assert.match(r.error.message, /回收|等/, '错误信息没说清扩展是被浏览器回收了');
  agent.close();
});

test('排队期间 agent 自己走了，不能在它关闭的连接上回包', async () => {
  const agent = open();
  agent.on('open', () => agent.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: 'test', v: 1 })));
  await firstMessage(agent);
  agent.send(JSON.stringify({ type: 'cmd', id: 'q3', cmd: 'snapshot', params: {}, timeout: 5000 }));
  await new Promise((r) => setTimeout(r, 50));
  agent.close();

  // 扩展随后连上：队列里那条属于已关闭 agent 的命令必须被丢掉，不能派给扩展
  const ext = open({ origin: 'chrome-extension://after' });
  let got = 0;
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'after', v: 1 })));
  ext.on('message', (d) => { if (JSON.parse(d.toString()).type === 'cmd') got++; });
  await firstMessage(ext);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(got, 0, '把命令派给了一个已经走掉的 agent');
  ext.close();
});

test('端到端：agent 的 cmd 走到扩展，扩展的 res 走回 agent', async () => {
  const ext = open({ origin: 'chrome-extension://real' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'real', v: 1 })));
  await firstMessage(ext);

  const agent = open();
  agent.on('open', () => agent.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: 'test', v: 1 })));
  const welcome = await firstMessage(agent);
  assert.equal(welcome.extensionOnline, true);

  // 扩展侧：收到 cmd 就回一个假快照
  ext.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'cmd') {
      ext.send(JSON.stringify({ type: 'res', id: m.id, __k: m.__k, ok: true, data: { text: '[e1] button "确定"' } }));
    }
  });

  const res = await new Promise((resolve) => {
    agent.on('message', (d) => resolve(JSON.parse(d.toString())));
    agent.send(JSON.stringify({ type: 'cmd', id: 'c9', cmd: 'snapshot', params: {} }));
  });
  assert.equal(res.ok, true);
  assert.match(res.data.text, /确定/);

  ext.close();
  agent.close();
});

test('扩展在命令执行途中掉线，在途命令立刻失败', async () => {
  const ext = open({ origin: 'chrome-extension://drop' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'drop', v: 1 })));
  await firstMessage(ext);

  const agent = open();
  agent.on('open', () => agent.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: 'test', v: 1 })));
  await firstMessage(agent);

  const res = nextRes(agent);
  agent.send(JSON.stringify({ type: 'cmd', id: 'c42', cmd: 'snapshot', params: {} }));
  setTimeout(() => ext.terminate(), 100);   // 扩展突然死掉
  assert.equal((await res).error.code, 'NO_EXTENSION');
  agent.close();
});

test('两个 agent 同时发同一个 id，响应不会串到对方', async () => {
  // 每个 agent 进程的消息 id 都从 c1 开始数，这是必然会撞的
  const ext = open({ origin: 'chrome-extension://dual' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'dual', v: 1 })));
  await firstMessage(ext);

  const mk = async (name) => {
    const a = open();
    a.on('open', () => a.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: name, v: 1 })));
    await firstMessage(a);
    return a;
  };
  const [a1, a2] = [await mk('agent-one'), await mk('agent-two')];

  // 扩展按路由键原样回，内容里带上它是谁发的
  ext.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type !== 'cmd') return;
    setTimeout(() => ext.send(JSON.stringify({
      type: 'res', id: m.id, __k: m.__k, ok: true, data: { text: m.params.who },
    })), m.params.who === 'one' ? 200 : 20);   // 故意让先发的后回
  });

  const r1 = nextRes(a1), r2 = nextRes(a2);
  a1.send(JSON.stringify({ type: 'cmd', id: 'c1', cmd: 'snapshot', params: { who: 'one' } }));
  a2.send(JSON.stringify({ type: 'cmd', id: 'c1', cmd: 'snapshot', params: { who: 'two' } }));

  assert.equal((await r1).data.text, 'one', 'agent-one 收到了别人的响应');
  assert.equal((await r2).data.text, 'two', 'agent-two 收到了别人的响应');

  ext.close(); a1.close(); a2.close();
});

const helloAgent = async (name, sessionId) => {
  const a = open();
  a.on('open', () => a.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: name, sessionId, v: 1 })));
  await firstMessage(a);
  return a;
};

test('hello 里的 label 随每条命令盖给扩展；不带就不盖', async () => {
  const ext = open({ origin: 'chrome-extension://label' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'label', v: 1 })));
  await firstMessage(ext);

  const a1 = open();
  a1.on('open', () => a1.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: 'codex', label: 'Codex CLI', v: 1 })));
  await firstMessage(a1);
  const a2 = await helloAgent('old-client');

  const seen = [];
  ext.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type !== 'cmd') return;
    seen.push(m);
    ext.send(JSON.stringify({ type: 'res', id: m.id, __k: m.__k, ok: true, data: {} }));
  });
  const r1 = nextRes(a1);
  a1.send(JSON.stringify({ type: 'cmd', id: 'c1', cmd: 'snapshot', params: {} }));
  await r1;
  const r2 = nextRes(a2);
  a2.send(JSON.stringify({ type: 'cmd', id: 'c1', cmd: 'snapshot', params: {} }));
  await r2;

  assert.equal(seen[0].client, 'codex');
  assert.equal(seen[0].label, 'Codex CLI');
  assert.equal(seen[1].client, 'old-client');
  assert.equal(seen[1].label, undefined, '老客户端不带 label，桥不该替它编一个');
  ext.close(); a1.close(); a2.close();
});

test('桥给每条命令盖章 sid：每会话稳定、会话间互异，且不回泄给 agent', async () => {
  const ext = open({ origin: 'chrome-extension://stamp' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'stamp', v: 1 })));
  await firstMessage(ext);

  const [a1, a2] = [await helloAgent('stamp-one', 'sess-one'), await helloAgent('stamp-two', 'sess-two')];

  const seen = [];
  ext.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type !== 'cmd') return;
    seen.push(m);
    ext.send(JSON.stringify({ type: 'res', id: m.id, __k: m.__k, ok: true, data: { text: 'ok' } }));
  });

  const r1 = nextRes(a1), r2 = nextRes(a2);
  a1.send(JSON.stringify({ type: 'cmd', id: 's1', cmd: 'snapshot', params: {} }));
  a2.send(JSON.stringify({ type: 'cmd', id: 's2', cmd: 'snapshot', params: {} }));
  const [res1, res2] = await Promise.all([r1, r2]);
  assert.equal('sid' in res1, false, 'agent 的 res 里不该有 sid');
  assert.equal('__k' in res2, false, 'agent 的 res 里不该有路由键');

  const r3 = nextRes(a1);
  a1.send(JSON.stringify({ type: 'cmd', id: 's3', cmd: 'snapshot', params: {} }));
  await r3;

  assert.equal(seen.length, 3);
  assert.equal(seen.find((m) => m.id === 's1').sid, 'sess-one', 'sid 必须原样用 agent 自报的那个');
  assert.equal(seen.find((m) => m.id === 's3').sid, 'sess-one', '同一会话 sid 必须稳定');
  assert.equal(seen.find((m) => m.id === 's2').sid, 'sess-two', '两个会话的 sid 必须互异');

  ext.close(); a1.close(); a2.close();
});

// 这一条守的是整晚故障的根因。以前身份是桥进程内的连接序号，桥一重启就从 1
// 重新数，于是「换了个桥」和「换了个会话」在扩展眼里长得一模一样——所有会话
// 的受控标签页同时失效，然后各自去继承同一个全局 tab。实测一晚桥重启 38 次。
test('桥换了一个进程，同一个 sessionId 盖出来的章不变', async () => {
  const other = startBridge({ port: PORT + 2, token: TOKEN, writeInfo: false, extensionIds: '*' });
  await other.ready;
  try {
    const stamp = async (url, origin) => {
      const ext = new WebSocket(url, { origin });
      ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: origin, v: 1 })));
      await firstMessage(ext);
      const got = new Promise((resolve) => ext.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'cmd') resolve(m.sid);
      }));
      const a = new WebSocket(url);
      a.on('open', () => a.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: 'c', sessionId: 'stable-1', v: 1 })));
      await firstMessage(a);
      a.send(JSON.stringify({ type: 'cmd', id: 'x1', cmd: 'snapshot', params: {} }));
      const sid = await got;
      ext.close(); a.close();
      return sid;
    };
    assert.equal(await stamp(URL, 'chrome-extension://s1'), await stamp(`ws://127.0.0.1:${PORT + 2}`, 'chrome-extension://s2'));
  } finally {
    other.close();
  }
});

// 在线会话名单跟着每条命令走，不靠事件让扩展存着。
//
// 事件那版有个真实的竞态：新会话连上后立刻发第一条命令，而名单还在
// 桥→offscreen→SW→storage 这一路上，第一条命令读到旧名单就判定
//「这个标签页没人占」——恰恰漏掉最该拦住的那一条。实景测试里真撞到了。
//
// 而断开只把会话从名单里摘掉，**不发删槽指令**：断开有两种可能，会话真的
// 结束了，或者只是桥换代而 agent 马上会带着同一个 sessionId 回来。
// 删槽会把后者一起毁掉，那正是「桥一重启就跟丢标签页」的老毛病。
test('每条命令都带着当前的在线会话名单', async () => {
  const ext = open({ origin: 'chrome-extension://roster' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'roster', v: 1 })));
  await firstMessage(ext);

  const seen = [];
  ext.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type !== 'cmd') return;
    seen.push(m);
    ext.send(JSON.stringify({ type: 'res', id: m.id, __k: m.__k, ok: true, data: {} }));
  });

  const [leaver, stayer] = [await helloAgent('leaver', 'sess-leaver'), await helloAgent('stayer', 'sess-stayer')];

  // 会话刚连上就发第一条命令 —— 竞态最严的那一刻
  const r1 = nextRes(stayer);
  stayer.send(JSON.stringify({ type: 'cmd', id: 'q1', cmd: 'snapshot', params: {} }));
  await r1;
  const first = seen.find((m) => m.id === 'q1');
  assert.ok(Array.isArray(first.live), '每条命令都要带 live 名单');
  assert.ok(first.live.includes('sess-leaver'), '别的在线会话必须在名单里，否则拦不住抢标签页');
  assert.ok(first.live.includes('sess-stayer'), '自己也在名单里');

  leaver.close();
  await new Promise((r) => setTimeout(r, 200));

  const r2 = nextRes(stayer);
  stayer.send(JSON.stringify({ type: 'cmd', id: 'q2', cmd: 'snapshot', params: {} }));
  await r2;
  const second = seen.find((m) => m.id === 'q2');
  assert.equal(second.live.includes('sess-leaver'), false, '走了的会话要从名单里摘掉');
  assert.equal(second.live.includes('sess-stayer'), true, '还连着的必须留着');

  ext.close(); stayer.close();
});

test('agent 断开时不发删槽指令 —— 它可能只是要重连', async () => {
  const ext = open({ origin: 'chrome-extension://gone' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'gone', v: 1 })));
  await firstMessage(ext);

  const leaver = await helloAgent('leaver2', 'sess-leaver2');
  let sawPurge = false;
  ext.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'event' && m.event === 'agent_closed') sawPurge = true;
  });

  leaver.close();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(sawPurge, false, '断开不等于会话结束，绝不能让扩展把槽删掉');

  ext.close();
});

test('扩展的 ping 有 pong 回执', async () => {
  // 单向发不算数：Chrome 是靠 WebSocket 的收发活动去续 service worker 的
  // 空闲计时的。以前这条 ping 掉进路由的缝里被默默丢掉，桥从不回应。
  const ext = open({ origin: 'chrome-extension://ping' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'ping', v: 1 })));
  await firstMessage(ext);

  const pong = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 3000);
    ext.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'pong') { clearTimeout(t); resolve(m); }
    });
  });
  ext.send(JSON.stringify({ type: 'ping' }));
  await pong;
  ext.close();
});

test('扩展发的事件广播给所有 agent（tab_closed 回归）', async () => {
  const ext = open({ origin: 'chrome-extension://bc' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'bc', v: 1 })));
  await firstMessage(ext);

  const mk = async (name) => {
    const a = open();
    a.on('open', () => a.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: name, v: 1 })));
    await firstMessage(a);
    return a;
  };
  const [a1, a2] = [await mk('bc-one'), await mk('bc-two')];

  const got = (a) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 3000);
    a.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'event' && m.event === 'tab_closed') { clearTimeout(t); resolve(m); }
    });
  });
  const g1 = got(a1), g2 = got(a2);
  ext.send(JSON.stringify({ type: 'event', event: 'tab_closed', tabId: 9 }));
  await Promise.all([g1, g2]);

  ext.close(); a1.close(); a2.close();
});

// 老客户端不带 sessionId。它拿不到「跨桥重启稳定」这个好处（行为和以前一样），
// 但绝不能因此串到别人的槽上——退回来的身份必须仍然是每连接互异的。
test('不带 sessionId 的老客户端仍然拿到互异的身份', async () => {
  const ext = open({ origin: 'chrome-extension://legacy' });
  ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'legacy', v: 1 })));
  await firstMessage(ext);

  const seen = [];
  ext.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type !== 'cmd') return;
    seen.push(m.sid);
    ext.send(JSON.stringify({ type: 'res', id: m.id, __k: m.__k, ok: true, data: {} }));
  });

  const mk = async (name) => {
    const a = open();
    a.on('open', () => a.send(JSON.stringify({ type: 'hello', role: 'agent', token: TOKEN, client: name, v: 1 })));
    await firstMessage(a);
    return a;
  };
  const [a1, a2] = [await mk('old-one'), await mk('old-two')];
  const r1 = nextRes(a1), r2 = nextRes(a2);
  a1.send(JSON.stringify({ type: 'cmd', id: 'l1', cmd: 'snapshot', params: {} }));
  a2.send(JSON.stringify({ type: 'cmd', id: 'l2', cmd: 'snapshot', params: {} }));
  await Promise.all([r1, r2]);

  assert.equal(seen.length, 2);
  assert.ok(seen.every(Boolean), '没有 sessionId 也必须盖出一个身份来');
  assert.notEqual(seen[0], seen[1], '两个老客户端不能共用同一个身份');

  ext.close(); a1.close(); a2.close();
});

test('扩展和桥的版本号必须同步', () => {
  // 桥每次握手都拿这两个数比对，对不上就警告「去重载扩展」。
  // 一旦它们因为发版时漏改一处而长期不一致，这条警告就变成了狼来了——
  // 用户学会无视它，而它恰恰是「改了代码没重载」这个高频故障的唯一提示。
  assert.equal(EXT_VERSION, VERSION,
    `extension/manifest.json 是 ${EXT_VERSION}，package.json 是 ${VERSION}，发版时两处要一起改`);
});

test('分组名单在连接和最后一条连接退出时推送；扩展重连立即收到当前名单', async () => {
  const sid = 'group-roster-shared';
  let ext, a1, a2;
  const roster = (predicate) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ext.off('message', on); reject(new Error('session roster timeout')); }, 3000);
    function on(raw) {
      const msg = JSON.parse(raw.toString());
      if (msg.event !== 'sessions' || !predicate(msg.live)) return;
      clearTimeout(timer); ext.off('message', on); resolve(msg.live);
    }
    ext.on('message', on);
  });
  const connectExtension = async () => {
    ext = open({ origin: 'chrome-extension://group-roster' });
    const snapshot = roster(() => true);
    ext.on('open', () => ext.send(JSON.stringify({ type: 'hello', role: 'extension', extId: 'group-roster', instanceId: 'group-roster', v: 1 })));
    return snapshot;
  };
  try {
    await connectExtension();
    let next = roster((live) => live.includes(sid));
    a1 = await helloAgent('codex', sid); await next;
    next = roster((live) => live.includes(sid));
    a2 = await helloAgent('codex', sid);
    assert.equal((await next).filter((s) => s === sid).length, 1);
    next = roster((live) => live.includes(sid));
    a1.close(); await next;
    const closed = new Promise((resolve) => ext.once('close', resolve)); ext.close(); await closed;
    assert.ok((await connectExtension()).includes(sid));
    next = roster((live) => !live.includes(sid));
    a2.close(); await next;
  } finally {
    ext?.close(); a1?.close(); a2?.close();
  }
});

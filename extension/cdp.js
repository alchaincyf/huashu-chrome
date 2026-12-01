// L2 —— 按需 attach 的真实事件层
//
// 存在理由：content script 派发的事件 isTrusted 永远是 false，而这挡住了四类场景：
// 风控站点的关键动作、自管输入的编辑器（Monaco/CodeMirror/富文本）、原生控件
// （<select> 下拉、日期选择器、文件对话框）、需要用户手势才解锁的 API。
// 这四类不是「再写点代码就能绕过」，是浏览器的设计边界。
//
// 但 attach 会在标签页顶上挂一条「已开始调试此浏览器」的黄带子，所以这一层
// **按需上、用完自动下**：首次 L2 操作 attach，之后粘住，L2_IDLE_MS 内没有
// 新的 L2 操作就自己 detach。一串连续操作 = 一次黄条，几秒后消失。
//
// 全程 attach 是另一条路（BrowserSkill 走的就是这条），代价是黄条常驻。
// 我们的差异点就在这里：同样的可靠性，只在必要的那几秒有黄条。
//
// ⚠️ 但黄条的根治手段不在扩展里，在浏览器启动参数：
//
//     chrome --silent-debugger-extension-api
//
// 这是 Chromium 的正式开关（chrome/common/chrome_switches.h 的
// kSilentDebuggerExtensionApi），带上它 attach 就不再弹黄条。扩展自己关不掉
// 这条原生 UI——它由浏览器画在页面之上，不在 DOM 里，content script 碰不到。
//
// 除了吵，黄条还有个隐性代价：**它会挤压页面视口高度**（约 55px），attach 时
// 出现、detach 时消失，于是同一批截图的前后帧尺寸会对不上。2026-09-26 在
// ip33 魔方页实测：连续截图的高度在 1610 / 1722 之间来回跳，根因就是它跟着
// L2 的通断反复出现。screenshot() 里为此钉了一层视口覆盖（见该函数注释）。

const L2_IDLE_MS = 5000;
const PROTOCOL = '1.3';

// tabId -> { timer, ready }
const sessions = new Map();
// In-flight work is not idle, including overlapping operations on the same tab.
const activeOperations = new Map();

// 弹窗是 L1 完全够不着的东西：alert 一弹，页面 JS 停摆，content script 的
// sendMessage 永远不返回，整条链路卡死到超时。attach 状态下 CDP 仍然活着，
// 所以顺手把它接住——这是 L2 的附带收益里最实用的一条。
const dialogs = new Map();   // tabId -> { type, message, at }

export class L2Unavailable extends Error {
  constructor(reason, code = 'NEEDS_L2') {
    super(reason);
    this.code = code;
  }
}

// ---------- 开关 ----------
//
// 原本想让 debugger 走 optional_permissions，做成「默认安装轻量、用时再授权」。
// **这条路被 Chrome 堵死了**：`debugger` 在不可选权限的清单里
// （同类的还有 geolocation、proxy、declarativeNetRequest 等），
// 放进 optional_permissions 会被静默忽略，chrome.permissions.request() 直接回
// 「Only permissions specified in the manifest may be requested.」
//
// 所以权限只能进 manifest，安装时一次性授予。popup 上那个开关退化成**软开关**：
// 管的是「用不用」，不是「有没有」。默认开——权限既然装的时候就给了，
// 再让用户多点一次没有任何安全收益，只是多一道摩擦。想关的人随时能关。
export async function isEnabled() {
  if (!chrome.debugger) return false;
  try {
    const { l2Disabled } = await chrome.storage.local.get('l2Disabled');
    return !l2Disabled;
  } catch {
    return true;
  }
}

// ---------- attach / detach ----------

async function ensureAttached(tabId) {
  const s = sessions.get(tabId);
  if (s?.ready) return touch(tabId);

  if (!(await isEnabled())) {
    throw new L2Unavailable(
      '这一步需要「高保真模式」（浏览器级的真实输入事件），但它被关掉了。'
      + '让用户点开 huashu-chrome 扩展图标，把「高保真模式」打开，然后重试。');
  }

  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL);
  } catch (e) {
    const m = String(e?.message || e);
    // 用户自己开着 DevTools 是最常见的一种：Chrome 一个标签页只允许一个调试器。
    // 这不该让整条链路失败——降级回 L1，把原因说清楚就行。
    if (/Another debugger is already attached/i.test(m)) {
      throw new L2Unavailable(
        '这个标签页已经被另一个调试器占用（多半是你自己开着 DevTools）。'
        + '关掉 DevTools 后重试，或者继续用普通模式。', 'L2_BUSY');
    }
    if (/Cannot access|chrome:\/\//i.test(m)) {
      throw new L2Unavailable(`浏览器保护页面不允许调试（${m}）`, 'L2_BUSY');
    }
    throw new L2Unavailable(`attach 失败：${m}`, 'L2_BUSY');
  }

  sessions.set(tabId, { ready: true, timer: null, metrics: null });

  // 这一行是整个 L2 能不能在后台标签页工作的开关，2026-08-26 实测确认：
  //
  //   后台标签页 + 不开焦点模拟 → mouseMoved 送达（isTrusted 已经是 true），
  //   但下一发 mousePressed 直接把调试会话打断，报 "Detached while handling command"。
  //   只有 pointerover/mouseover/mousemove 三个事件落地，点击等于没发生。
  //
  //   后台标签页 + 开焦点模拟 → 九个事件完整送达，全部 isTrusted:true，
  //   focus 和 click 都在。
  //
  // 没有它，L2 就只能在前台工作，而「后台干活不打扰用户」是这个产品的硬规则——
  // 那样等于要在「点得动」和「不打扰」之间二选一。有了它，两个都要。
  // detach 时浏览器自动恢复真实焦点状态，不用手工关。
  await send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});

  // Page.enable 只为拿 javascriptDialogOpening 事件。DOM/Runtime 不 enable——
  // 它们的命令都是一次性调用，enable 只会白白往 SW 里灌事件。
  await send(tabId, 'Page.enable').catch(() => {});
  touch(tabId);
}

function touch(tabId) {
  const s = sessions.get(tabId);
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  if ((activeOperations.get(tabId) || 0) > 0) return;
  s.timer = setTimeout(() => detach(tabId), L2_IDLE_MS);
}

export async function detach(tabId) {
  const s = sessions.get(tabId);
  if (s?.timer) clearTimeout(s.timer);
  sessions.delete(tabId);
  dialogs.delete(tabId);
  // 截图时钉的视口要还原，否则用户那一页会一直停在被钉住的尺寸上
  if (s?.metrics) {
    await chrome.debugger
      .sendCommand({ tabId }, 'Emulation.clearDeviceMetricsOverride')
      .catch(() => { /* 已经断了，浏览器会自己收 */ });
  }
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    /* 已经断了 */
  }
}

// SW 被回收时内存里的 sessions 全丢，但 attach 状态由浏览器持有——
// 于是黄条会一直挂着，没有任何东西再去 detach 它。SW 每次启动扫一遍，
// 把上一条命的残留清掉。
export async function reapOrphans() {
  return reap((tabId) => !sessions.has(tabId));
}

// 用户在 popup 里关闭高保真模式时用：不管是不是自己的，全断。
// 撤销权限之后就再也调不动 chrome.debugger 了，这是最后的机会。
export async function reapAll() {
  for (const [tabId] of sessions) {
    const s = sessions.get(tabId);
    if (s?.timer) clearTimeout(s.timer);
  }
  sessions.clear();
  dialogs.clear();
  return reap(() => true);
}

async function reap(pick) {
  try {
    const targets = await chrome.debugger.getTargets();
    for (const t of targets) {
      if (t.attached && t.tabId != null && pick(t.tabId)) {
        await chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
      }
    }
  } catch {
    /* 没权限时 getTargets 直接抛，忽略 */
  }
}

function send(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

// 对外的统一入口：确保 attach 后执行 fn，并重置空闲计时
export async function withL2(tabId, fn) {
  activeOperations.set(tabId, (activeOperations.get(tabId) || 0) + 1);
  // Cancel an existing idle countdown before awaiting attachment or browser work.
  touch(tabId);
  try {
    await ensureAttached(tabId);
    return await fn((method, params) => send(tabId, method, params));
  } finally {
    const remaining = (activeOperations.get(tabId) || 1) - 1;
    if (remaining) activeOperations.set(tabId, remaining);
    else activeOperations.delete(tabId);
    touch(tabId);
  }
}

// ---------- 输入 ----------

const MOD = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const maskOf = (mods = []) => mods.reduce((n, m) => n | (MOD[String(m).toLowerCase()] || 0), 0);

// 真实点击。坐标是 CSS px、相对视口左上角——正是 getBoundingClientRect 的口径，
// 不需要乘 DPR。
//
// mouseMoved 那一发不能省：hover 才出现的菜单、以及靠 mouseover 预加载的组件，
// 少了它就和 L1 一样打不开。真实鼠标本来也是先移过去再按下的。
export async function click(tabId, x, y, { button = 'left', clickCount = 1, mods = [] } = {}) {
  const modifiers = maskOf(mods);
  return withL2(tabId, async (cmd) => {
    const base = { x, y, button, modifiers };
    await cmd('Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', button: 'none', buttons: 0 });
    await cmd('Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1, clickCount });
    await cmd('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0, clickCount });
    return true;
  });
}

export async function hover(tabId, x, y) {
  return withL2(tabId, (cmd) =>
    cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }));
}

// 真实拖拽：按下 → 分几步移过去 → 松开。画布类应用（react-flow、地图、游戏）
// 靠 mousemove 的中间点判断拖拽意图，一步跳到终点很多库不认。
export async function drag(tabId, x1, y1, x2, y2, { steps = 8 } = {}) {
  return withL2(tabId, async (cmd) => {
    await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, button: 'none', buttons: 0 });
    await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const x = x1 + (x2 - x1) * i / steps, y = y1 + (y2 - y1) * i / steps;
      await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
    }
    await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 });
    return true;
  });
}

const VK = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ' ': 32,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

// ASCII 标点码不是 Windows 虚拟键码：'#' 的 35 是 End，'!' 的 33 是 PageUp。
// 给出真实物理键，text 仍保留调用方要输入的字符。
const PRINT_KEYS = [
  ['Digit1', 49, '1!'], ['Digit2', 50, '2@'], ['Digit3', 51, '3#'],
  ['Digit4', 52, '4$'], ['Digit5', 53, '5%'], ['Digit6', 54, '6^'],
  ['Digit7', 55, '7&'], ['Digit8', 56, '8*'], ['Digit9', 57, '9('], ['Digit0', 48, '0)'],
  ['Semicolon', 186, ';:'], ['Equal', 187, '=+'], ['Comma', 188, ',<'],
  ['Minus', 189, '-_'], ['Period', 190, '.>'], ['Slash', 191, '/?'],
  ['Backquote', 192, '`~'], ['BracketLeft', 219, '[{'], ['Backslash', 220, '\\|'],
  ['BracketRight', 221, ']}'], ['Quote', 222, "'\""],
];

function physicalKey(k) {
  if (VK[k] !== undefined) return { vk: VK[k], code: k === ' ' ? 'Space' : k, shift: false };
  if (/^[a-z]$/i.test(k)) return { vk: k.toUpperCase().charCodeAt(0), code: `Key${k.toUpperCase()}`, shift: false };
  const item = PRINT_KEYS.find(([, , chars]) => chars.includes(k) && k.length === 1);
  if (item) return { code: item[0], vk: item[1], shift: item[2].indexOf(k) === 1 };
  return { vk: 0, code: k.length === 1 ? '' : k, shift: false };
}

// 真实按键。和 L1 的根本区别：这里**不需要 emulateDefault**——
// 浏览器会自己移动焦点、提交表单、插入字符、关闭 <dialog>。
// content.js 里那一整套「把浏览器该做的事手工补上」的代码，在这条路上是多余的。
export async function key(tabId, spec, { mods = [], repeat = 1 } = {}) {
  const parts = String(spec).split('+');
  const k = parts.pop() || '+';
  const allMods = [...parts, ...mods];
  const physical = physicalKey(k);
  const modifiers = maskOf([...allMods, ...(physical.shift ? ['shift'] : [])]);
  const hasUserModifiers = maskOf(allMods) !== 0;
  // Chromium needs the Return character on keyDown for plain Enter to run
  // native defaults (implicit form submission or a textarea line break).
  const text = hasUserModifiers ? '' : k === 'Enter' ? '\r' : k.length === 1 ? k : '';

  return withL2(tabId, async (cmd) => {
    for (let i = 0; i < Math.min(Math.max(repeat, 1), 50); i++) {
      const base = {
        modifiers,
        key: k,
        code: physical.code,
        windowsVirtualKeyCode: physical.vk,
        nativeVirtualKeyCode: physical.vk,
      };
      // 带文本的按键走 keyDown；其余键（含组合键）保持 rawKeyDown。
      await cmd('Input.dispatchKeyEvent', {
        ...base,
        type: text ? 'keyDown' : 'rawKeyDown',
        ...(text ? { text, unmodifiedText: text } : {}),
      });
      await cmd('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    }
    return true;
  });
}

// 整段文字一次插入。走的是浏览器的文本输入管线，所以 Monaco / CodeMirror /
// 富文本编辑器这类「状态在 JS 里不在 DOM 上」的控件也认——
// 而 L1 的 applyText 改完 DOM，编辑器内部状态没变，一失焦就回滚。
export async function insertText(tabId, text) {
  return withL2(tabId, (cmd) => cmd('Input.insertText', { text }));
}

// ---------- DOM ----------

// 原生文件选择。DataTransfer 那条路是伪造 FileList，站点一查 isTrusted 就废；
// 这条是浏览器自己的路径，和用户手点文件对话框走的是同一条。
// 传的是本机绝对路径——桥和浏览器在同一台机器上，不必再把文件 base64 搬一遍。
export async function setFileInput(tabId, selector, files) {
  return withL2(tabId, async (cmd) => {
    const { root } = await cmd('DOM.getDocument', { depth: 1 });
    const { nodeId } = await cmd('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new L2Unavailable(`页面上没有匹配 ${selector} 的元素`, 'REF_NOT_FOUND');
    await cmd('DOM.setFileInputFiles', { nodeId, files });
    return true;
  });
}

// ---------- 页面 ----------

// 截后台标签页。captureVisibleTab 截的是「那个窗口当前可见的那一页」，
// 所以现在的 screenshot 必须先把标签页切到前台——而那会打断用户，
// 与本产品「后台干活」的硬规则直接冲突。CDP 这条不需要前台。
//
// 默认 60% 缩放的 JPEG：视觉 token 按像素数算，缩到 0.6 就是省掉 64%，而
// 「这一页大概长什么样、按钮在哪」这类问题 60% 足够看清。要读小字、量像素
// 传 full:true 拿 1:1 PNG。缩放走 clip.scale——Chrome 在合成时缩，不是拍完再缩。
// 采集期间钉住视口尺寸。
//
// 黄条跟着 L2 的通断出现/消失，页面跟着重排，同一批截图的前后帧就不是一个
// 几何（实测 1610 / 1722 两种高度来回跳）。这里在本会话第一次截图时量一次，
// 之后整段会话都用它：setDeviceMetricsOverride 不改页面此刻的样子，只是让它
// 在快门落下前后不能再变，拍出来每一帧因此尺寸一致。会话结束（detach）时 clear。
//
// 钉不上就静静退回原行为，绝不因为一个取景细节让截图整个失败。
async function pinViewport(cmd) {
  const m = await cmd('Page.getLayoutMetrics');
  const v = m.cssVisualViewport || m.visualViewport || {};
  return {
    width: Math.max(1, Math.round(v.clientWidth || 1280)),
    height: Math.max(1, Math.round(v.clientHeight || 800)),
  };
}

// 后台标签页不出帧：rAF 不跑、IntersectionObserver 不回调，靠它们水合的页面停在骨架屏
// （经验库约 18 个站记过「骨架，不是未登录」）。截一帧会推一次渲染管线——agent 的绕法
// 就是「先截个图」，这里做成内建的，结果丢掉不用。
export async function forceFrame(tabId) {
  await screenshot(tabId);
}

export async function screenshot(tabId, { full = false } = {}) {
  return withL2(tabId, async (cmd) => {
    const s = sessions.get(tabId);
    let size = s?.metrics;
    if (!size) {
      size = await pinViewport(cmd);
      try {
        await cmd('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 0, mobile: false });
        if (s) s.metrics = size;
      } catch { /* 受限页面钉不上：按当前尺寸截，几何可能跳，但不影响内容 */ }
    }
    if (full) {
      const r = await cmd('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      return { dataUrl: `data:image/png;base64,${r.data}`, scale: 1 };
    }
    const scale = 0.6;
    const r = await cmd('Page.captureScreenshot', {
      format: 'jpeg', quality: 80, captureBeyondViewport: false,
      clip: { x: 0, y: 0, width: size.width, height: size.height, scale },
    });
    return { dataUrl: `data:image/jpeg;base64,${r.data}`, scale };
  });
}

// 不受页面 CSP 管的求值。现在的 eval 走 MAIN world，大站的 CSP 一律拦下——
// 这条路是调试器的求值通道，CSP 管不着。
export async function evaluate(tabId, src, { maxLength = 20000 } = {}) {
  return withL2(tabId, async (cmd) => {
    const run = (expression, extra = {}) => cmd('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,   // 剪贴板、全屏这类要用户手势的 API 靠这个解锁
      ...extra,
    });
    // 和页面世界那条路同样的两档：先当表达式（对象字面量要括号），
    // 语法不对再按语句跑——replMode 顺带允许顶层 await，和 DevTools 控制台一样
    let r = await run(`(${src})`);
    if (r.exceptionDetails && /SyntaxError/.test(r.exceptionDetails.exception?.description || r.exceptionDetails.text || '')) {
      r = await run(src, { replMode: true });
    }
    if (r.exceptionDetails) {
      const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
      throw new L2Unavailable(`表达式执行失败：${msg}`, 'INTERNAL');
    }
    let s;
    try { s = JSON.stringify(r.result?.value, null, 2); } catch { s = String(r.result?.value); }
    if (s === undefined) s = 'undefined';
    return s.length > maxLength ? s.slice(0, maxLength) + '\n…（已截断）' : s;
  });
}

// ---------- 原生弹窗 ----------

// ⚠️ 这两个监听器必须用可选链挂。
//
// debugger 走的是 optional_permissions，**未授权时整个 chrome.debugger 命名空间
// 就是 undefined**。直接 chrome.debugger.onEvent.addListener 会在模块顶层抛
// TypeError，而这个模块被 background.js import —— 于是 service worker 根本起不来，
// 扩展彻底不工作，连桥都连不上。
//
// 症状极具迷惑性：doctor 显示「扩展没连上桥」，看着像是没重载扩展，
// 实际是代码在加载阶段就崩了。用户授权之后命名空间才会出现，所以还要在
// onPermissionAdded 里补挂一次。
function wireDebuggerEvents() {
  if (!chrome.debugger?.onEvent || wireDebuggerEvents.done) return;
  wireDebuggerEvents.done = true;

  chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source.tabId;
    if (tabId == null) return;
    if (method === 'Page.javascriptDialogOpening') {
      dialogs.set(tabId, { type: params.type, message: params.message, at: Date.now() });
    } else if (method === 'Page.javascriptDialogClosed') {
      dialogs.delete(tabId);
    }
  });

  // 用户手动点了黄条上的「取消」，或标签页关了
  chrome.debugger.onDetach.addListener((source) => {
    const tabId = source.tabId;
    if (tabId == null) return;
    const s = sessions.get(tabId);
    if (s?.timer) clearTimeout(s.timer);
    sessions.delete(tabId);
    dialogs.delete(tabId);
  });
}

wireDebuggerEvents();
chrome.permissions?.onAdded?.addListener(wireDebuggerEvents);

export const pendingDialog = (tabId) => dialogs.get(tabId) || null;

// 超时诊断用：页面脚本不应答时，确认到底有没有对话框。没 attach 时弹出来的框
// 我们收不到事件——attach 时的 Page.enable 会让 Chrome 把已经开着的框补发一次
// javascriptDialogOpening，所以挂上后稍等片刻就知道答案。
export async function probeDialog(tabId, ms = 400) {
  if (dialogs.has(tabId)) return dialogs.get(tabId);
  await withL2(tabId, async () => {});
  await new Promise((r) => setTimeout(r, ms));
  return dialogs.get(tabId) || null;
}

// 后台标签页被 Chrome 冻结（Tab.frozen）时，内容脚本收不到任何消息，
// 表现和弹窗一模一样。CDP 能把它拉回 active。
export async function unfreeze(tabId) {
  await withL2(tabId, (cmd) => cmd('Page.setWebLifecycleState', { state: 'active' }));
}

// 弹窗只能由人决定接不接受——扩展替用户点「确定」，等于替他做了那个决定。
// 所以这里只提供把它关掉的能力，默认走 dismiss（相当于点「取消」），
// 由调用方在明确知道该怎么办时传 accept:true。
export async function handleDialog(tabId, { accept = false, promptText } = {}) {
  const d = dialogs.get(tabId);
  if (!d) return null;
  await withL2(tabId, (cmd) =>
    cmd('Page.handleJavaScriptDialog', { accept, ...(promptText ? { promptText } : {}) }));
  dialogs.delete(tabId);
  return d;
}

export const isAttached = (tabId) => !!sessions.get(tabId)?.ready;

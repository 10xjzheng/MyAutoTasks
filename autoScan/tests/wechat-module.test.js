const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Hamibot 使用 XML 布局语法；Node 测试只替换布局字面量，不改变模块逻辑。
const source = fs.readFileSync(path.join(__dirname, '..', 'wechat.js'), 'utf8');
const layoutStart = source.indexOf('<horizontal gravity="top">');
const layoutEnd = source.indexOf('</horizontal>', layoutStart) + '</horizontal>'.length;
assert(layoutStart >= 0 && layoutEnd > layoutStart, '悬浮窗布局不存在');
const code = source.slice(0, layoutStart) + '"<layout>"' + source.slice(layoutEnd);
const script = new vm.Script(code, {filename: 'wechat.js'});
const wx = 'com.tencent.mm';

function createHarness(options = {}) {
  let now = 1700000000000, screen = options.startScreen || 'home', qrAt = 0;
  let switchAt = 0, swipes = 0, backs = 0, launches = 0, creates = 0, waitForCalls = 0;
  let panel = null, hidden = false, touchable = true, status = '', resumeAt = null;
  let panelPosition = null;
  let qrIndex = 0, simulatedQr = null;
  const statuses = [], actions = [], qrTypes = options.qrTypes || ['service'], pressPoints = [];
  // 可按压的控件登记表：press 按坐标反查目标控件（后登记的优先）。
  const registry = [];

  function bounds(left, top, right, bottom) {
    return {left, top, right, bottom, centerX: () => Math.floor((left + right) / 2),
      centerY: () => Math.floor((top + bottom) / 2)};
  }
  function collection(items) {
    return {size: () => items.length, get: i => items[i], empty: () => items.length === 0};
  }
  function button() { return {handler: null, click(fn) {this.handler = fn;}}; }
  function dragView() { return {touchHandler: null, setOnTouchListener(fn) {this.touchHandler = fn;}}; }
  function view(name) {
    return {setText(value) {if (name === 'status') {status = String(value); statuses.push(status);}}};
  }
  function verifyAction(name) {
    assert(hidden && !touchable, name + '前应收起悬浮窗');
    if (resumeAt !== null) assert(now >= resumeAt, '暂停期间不能执行操作');
    actions.push(name);
  }
  function actionNode(name, action, rect) {
    const node = {text: () => name, desc: () => '', bounds: () => rect || bounds(100, 1900, 900, 2000),
      clickable: () => true, parent: () => null,
      click() {verifyAction(name); if (action) action(); return true;}};
    registry.push(node);
    return node;
  }

  const avatarAction = () => {screen = 'mcnPending'; qrAt = now;};
  const avatar = actionNode('MCN头像', avatarAction, bounds(100, 700, 220, 800));
  const mcnRow = {
    text: () => '', desc: () => '', parent: () => null,
    bounds: () => bounds(40, 650, 1040, 850),
    find(selector) {return collection(selector.kind === 'className' && selector.value === 'android.widget.ImageView' ? [avatar] : []);}
  };
  const mcnMarker = {
    text: () => 'MCN账号', desc: () => '', bounds: () => bounds(780, 700, 1000, 800),
    parent: () => mcnRow, clickable: () => false
  };

  function treeNode(name, className, rect, children = [], action) {
    const item = {name, children, parentNode: null, text: () => name || '', desc: () => '',
      className: () => className, bounds: () => rect, parent() {return this.parentNode;},
      childCount() {return this.children.length;}, child(i) {return this.children[i] || null;},
      clickable: () => !!action,
      click() {verifyAction(name || '账号'); if (action) action(); return true;},
      findByText(value) {
        const matches = [];
        function visit(n) {for (const c of n.children) {if ((c.name || '').includes(value)) matches.push(c); visit(c);}}
        visit(this); return collection(matches);
      },
      find(selector) {
        const matches = [];
        function visit(n) {for (const c of n.children) {if (c.className() === selector.value) matches.push(c); visit(c);}}
        visit(this); return collection(matches);
      }};
    for (const child of children) child.parentNode = item;
    if (action) registry.push(item);
    return item;
  }
  // 切换账号页：昵称节点 id("dn")，卡片容器 = 昵称.parent().parent()，头像为行内最左侧 ImageView。
  // 点击头像即触发切号（与真机验证结果一致）。
  const titleNode = actionNode('切换账号标题');
  const currentMarker = treeNode('当前使用', 'android.widget.TextView', bounds(700, 430, 900, 470));
  const accountNameNodes = [];
  const rowSwitch = () => {if (!options.clickNoop) {screen = 'switching'; switchAt = now;}};
  function accountRow(nameText, top, rowOptions = {}) {
    const children = [];
    if (!rowOptions.noAvatar) {
      children.push(treeNode('', 'android.widget.ImageView', bounds(80, top + 20, 180, top + 120), [],
        rowOptions.avatarAction));
    }
    const name = treeNode(nameText, 'android.widget.TextView', bounds(220, top + 40, 700, top + 100));
    children.push(name);
    if (rowOptions.current) {
      children.push(treeNode('当前使用', 'android.widget.TextView', bounds(700, top + 40, 900, top + 80)));
    }
    accountNameNodes.push(name);
    const inner = treeNode('', 'android.widget.LinearLayout', bounds(40, top, 1040, top + 100), children);
    return treeNode('', 'android.widget.LinearLayout', bounds(40, top, 1040, top + 100), [inner]);
  }
  const accountRows = [];
  if (options.noAvatarRow) accountRows.push(accountRow('无头像账号', 100, {noAvatar: true}));
  if (!options.onlyCurrentAccount) accountRows.push(accountRow('上方账号', 260, {avatarAction: rowSwitch}));
  accountRows.push(accountRow('当前账号', 360, {current: true}));
  if (!options.onlyCurrentAccount) accountRows.push(accountRow('下方账号', 560, {avatarAction: rowSwitch}));
  treeNode('', 'android.widget.LinearLayout', bounds(0, 80, 1080, 1600), accountRows);

  function homeTab(value, constrained) {
    if (screen !== 'home' || !['微信', '通讯录', '发现', '我'].includes(value)) return null;
    if (options.partialHome && value !== '微信') return null;
    if (options.crossBoundary && constrained) return null;
    const rect = options.crossBoundary ? bounds(100, 1600, 900, 1800) : bounds(100, 1900, 900, 2000);
    return actionNode(value, () => {
      if (value === '发现') screen = 'discover';
      if (value === '我') screen = 'me';
    }, rect);
  }
  function selector(kind, value) {
    let requiredText = null, constrained = false, scoped = false;
    const query = {kind, value,
      packageName(pkg) {assert.strictEqual(pkg, wx); scoped = true; return this;},
      boundsInside() {constrained = true; return this;},
      text(value) {requiredText = value; return this;},
      className(cls) {this.filterClass = cls; return this;},
      findOnce() {
        if (kind === 'id' && value === 'pil') assert.strictEqual(scoped, false);
        if (kind === 'textContains' && options.riskScreen && screen === options.riskScreen &&
            value === (options.riskText || '环境异常')) return actionNode(value);
        if (kind === 'textContains' && value === '二维码已失效' && screen === 'expired') return actionNode('失效');
        if (kind === 'textContains' && value === '轻触头像登录机构管理平台' && screen === 'mcnList') return actionNode('机构标题');
        if (kind === 'textContains' && value === '当前使用' && screen === 'accounts') return currentMarker;
        if (kind === 'className' && value === 'android.widget.TextView' && requiredText === 'MCN账号' && screen === 'mcnList') return mcnMarker;
        if (kind === 'className' && value === 'android.widget.TextView' && requiredText === '轻触头像以切换账号' && screen === 'accounts') return titleNode;
        if (kind === 'id' && (value === 'ioo' || value === wx + ':id/ioo') && screen === 'service') {
          return actionNode('允许', () => {screen = 'inner';});
        }
        if (kind === 'id' && value === 'pil' && screen === 'mcnDonePage') {
          return {parent: () => actionNode('完成', () => {screen = 'inner';})};
        }
        if (kind !== 'text') return null;
        const tab = homeTab(value, constrained);
        if (tab) return tab;
        if (screen === 'discover' && value === '扫一扫') return actionNode(value, () => {
          screen = 'scanner'; qrAt = now; simulatedQr = qrTypes[qrIndex++ % qrTypes.length];
        });
        if (screen === 'me' && value === '设置') return actionNode(value, () => {screen = 'settings';});
        if (screen === 'settings' && (value === '设置' || value === '账号与安全')) return actionNode(value);
        if (screen === 'settings' && value === '切换账号' && swipes >= 1) return actionNode(value, () => {screen = 'accounts';});
        return null;
      },
      find() {
        if (kind === 'id' && value === 'dn' && this.filterClass === 'android.widget.TextView' && screen === 'accounts') {
          return collection(accountNameNodes);
        }
        return collection([]);
      }
    };
    return query;
  }
  function nativeRoot(pkg) {
    return {getPackageName: () => pkg, getChildCount: () => 1,
      findAccessibilityNodeInfosByText(value) {
        const tab = homeTab(value, false);
        if (!tab) return collection([]);
        return collection([{getText: () => value, getContentDescription: () => '',
          getBoundsInScreen(out) {
            const rect = options.crossBoundary ? bounds(100, 1600, 900, 1800) : bounds(100, 1900, 900, 2000);
            out.left = rect.left; out.top = rect.top; out.right = rect.right; out.bottom = rect.bottom;
          }}]);
      }};
  }
  function activeRoot() {
    if (options.unknownForeground || (options.unknownDuringExpired && screen === 'expired')) return null;
    return {packageName: () => options.rootOverlay ? 'com.hamibot' : screen === 'outside' ? 'com.android.launcher' : wx,
      findOne(query) {return query.kind === 'text' ? homeTab(query.value, !!query.constrained) : null;}};
  }
  function sleep(ms) {
    now += ms;
    if (screen === 'scanner' && now - qrAt >= 1000) {
      screen = simulatedQr === 'mcn' ? 'mcnList' : simulatedQr === 'expired' ? 'expired' :
        simulatedQr === 'risk' ? 'risk' : 'service';
    }
    if (screen === 'mcnPending' && now - qrAt >= 1000) screen = 'mcnDonePage';
    if (screen === 'switching' && !options.switchNeverHome && now - switchAt >= 1200) screen = 'home';
    if (resumeAt !== null && now >= resumeAt && panel && status === '已暂停') panel.pauseButton.handler();
    if (now > 1700000500000) throw Error('模拟运行超时');
  }
  const context = {
    module: {exports: {}},
    Date: class extends Date {constructor(...args) {super(...(args.length ? args : [now]));} static now() {return now;}},
    Math, device: {width: 1080, height: 2400}, android: {graphics: {Rect: function () {}}},
    threads: {
      atomic(initial) {let value = initial; return {get: () => value, set: next => {value = next;}};},
      lock() {return {lock() {}, unlock() {}};}
    },
    auto: {
      waitFor() {waitForCalls++; if (options.accessibilityFails) throw Error('无障碍不可用');},
      setWindowFilter(filter) {assert.strictEqual(filter({}), true);},
      get rootInActiveWindow() {return activeRoot();},
      get windows() {
        if (options.unknownForeground || (options.unknownDuringExpired && screen === 'expired')) return [];
        const pkg = screen === 'outside' ? 'com.android.launcher' : wx;
        return [{getType: () => 4, isActive: () => true, isFocused: () => false, getRoot: () => nativeRoot('com.hamibot')},
          {getType: () => 1, isActive: () => true, isFocused: () => true, getRoot: () => nativeRoot(pkg)}];
      }
    },
    floaty: {rawWindow() {
      creates++;
      if (options.panelFails) throw Error('悬浮窗不可用');
      panel = {pauseButton: button(), exitButton: button(), dragIcon: dragView(), statusBar: dragView(),
        pauseIcon: view('icon'), pauseText: view('pause'),
        statusText: view('status'), setPosition(x, y) {panelPosition = [x, y];}, setTouchable(value) {touchable = value;},
        setSize(width) {hidden = width === 0;}, close() {}};
      return panel;
    }},
    ui: {run(fn) {return fn();}},
    hamibot: {exit() {throw Error('用户退出');}},
    console: {show() {}, error() {}}, toast() {}, sleep,
    launchApp() {launches++; if (screen === 'outside' && !options.unknownForeground) screen = 'home'; return true;},
    text: value => selector('text', value), desc: value => selector('desc', value),
    textContains: value => selector('textContains', value), descContains: value => selector('descContains', value),
    id: value => selector('id', value), className: value => selector('className', value),
    back() {
      verifyAction('返回');
      assert.notStrictEqual(screen, 'outside', '不能在其他应用按返回');
      backs++;
      if (options.backFails) return false;
      if (!options.neverReturnHome) {
        if (screen === 'expired') screen = 'expiredInner';
        else if (screen === 'expiredInner') screen = 'home';
        else if (screen === 'home') screen = 'outside';
        else screen = 'home';
      }
      return true;
    },
    gesture(duration, ...points) {
      assert(points.length >= 3, '滑动应沿曲线路径');
      for (const [x, y] of points) assert(x >= 0 && x <= 1080 && y >= 0 && y <= 2400, '滑动点应在屏幕内');
      const start = points[0], end = points[points.length - 1];
      if (start[0] <= 30) {
        // 左边缘向右滑动：系统返回手势（左滑返回），用于 MCN 完成页与回首页。
        verifyAction('左滑返回');
        assert(duration >= 200 && duration <= 450, '返回手势时长应带随机抖动');
        assert(end[0] - start[0] >= 200 && Math.abs(end[1] - start[1]) <= 80, '应从左边缘向右滑动');
        assert.notStrictEqual(screen, 'outside', '不能在其他应用左滑返回');
        backs++;
        if (options.backFails) return false;
        if (!options.neverReturnHome) {
          if (screen === 'expired') screen = 'expiredInner';
          else if (screen === 'expiredInner') screen = 'home';
          else if (screen === 'home') screen = 'outside';
          else screen = 'home';
        }
        return true;
      }
      verifyAction('滑动');
      assert(duration >= 470 && duration <= 915, '滑动时长应带随机抖动');
      assert(start[1] > end[1] && start[0] > 500 && end[0] > 500, '应在右侧自下向上滑动');
      swipes++; return true;
    },
    press(x, y, duration) {
      assert(x >= 0 && x <= 1080 && y >= 0 && y <= 2400, '按压点应在屏幕内');
      assert(duration >= 60 && duration <= 180, '按压时长应带随机抖动');
      let hit = null;
      for (let i = registry.length - 1; i >= 0; i--) {
        const rect = registry[i].bounds();
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {hit = registry[i]; break;}
      }
      assert(hit, '按压点应落在已登记控件内');
      pressPoints.push([x, y, duration, hit.text() || hit.desc() || '账号']);
      // click() 内部校验悬浮窗已收起，并记录动作名。
      return hit.click();
    },
    click() {throw Error('本测试不应使用无障碍点击兜底');}
  };
  // 活跃根查询需要知道当前选择器是否设置了 boundsInside。
  for (const method of ['text', 'desc']) {
    const original = context[method];
    context[method] = value => {
      const query = original(value), bounded = query.boundsInside;
      query.boundsInside = function (...args) {this.constrained = true; return bounded.apply(this, args);};
      return query;
    };
  }
  script.runInNewContext(context, {timeout: 3000});
  return {api: context.module.exports, context, statuses, actions, pressPoints,
    pauseUntil(delay) {resumeAt = now + delay; panel.pauseButton.handler();},
    dragBy(fromY, toY, viewName) {
      const view = panel[viewName || 'dragIcon'];
      assert(view && typeof view.touchHandler === 'function', '浮窗应支持触摸拖动');
      const make = (action, y) => ({getAction: () => action, getRawY: () => y});
      view.touchHandler(null, make(0, fromY));
      view.touchHandler(null, make(2, toY));
      view.touchHandler(null, make(1, toY));
    },
    position() {return panelPosition ? panelPosition.slice() : null;},
    snapshot() {return {screen, backs, launches, creates, waitForCalls, hidden, touchable, status, now};}};
}

// 加载模块没有执行副作用；初始化仅创建一次浮窗。
const lifecycle = createHarness();
assert.strictEqual(lifecycle.snapshot().creates, 0);
assert.strictEqual(lifecycle.snapshot().waitForCalls, 0);
assert.strictEqual(lifecycle.api.init().ok, true);
assert.strictEqual(lifecycle.api.init().ok, true);
assert.strictEqual(lifecycle.snapshot().creates, 1);
assert.strictEqual(lifecycle.snapshot().waitForCalls, 1);
assert.throws(() => createHarness({panelFails: true}).api.init(), e => e.code === 'PANEL_ERROR');
assert.throws(() => createHarness({accessibilityFails: true}).api.init(), e => e.code === 'ACCESSIBILITY_ERROR');

// 悬浮窗可按住图标或状态文字区域上下拖动，x 固定贴左，y 限制在屏幕内。
const draggable = createHarness();
draggable.api.init();
assert.deepStrictEqual(draggable.position(), [0, 432], '浮窗初始位置应在左侧 18% 高度');
draggable.dragBy(1000, 1300);                 // 向下拖 300px
assert.deepStrictEqual(draggable.position(), [0, 732], '拖动后浮窗应随手指下移');
draggable.dragBy(1000, 100, 'statusBar');     // 向上拖出屏幕
assert.deepStrictEqual(draggable.position(), [0, 0], '向上拖动不能越过屏幕顶部');
draggable.dragBy(100, 5100);                  // 向下拖出屏幕
assert.deepStrictEqual(draggable.position(), [0, 2399], '向下拖动不能越过屏幕底部');

// 连续调用共享同一个悬浮窗，第二轮先从上次内页返回首页。
const scans = createHarness({qrTypes: ['service', 'mcn']});
scans.api.init();
assert.strictEqual(scans.api.scanAuthorization().ok, true);
assert.strictEqual(scans.api.scanAuthorization().ok, true);
assert.deepStrictEqual(scans.actions, ['发现', '扫一扫', '允许', '左滑返回', '发现', '扫一扫', 'MCN头像', '左滑返回']);
assert.strictEqual(scans.snapshot().creates, 1);
assert(!scans.snapshot().hidden && scans.snapshot().touchable);

// 所有点击都走带抖动的物理触摸：头像落点在控件内，且不是每次都命中正中心。
const tapPoints = [];
for (let i = 0; i < 8; i++) {
  const coordinate = createHarness({qrTypes: ['mcn']});
  coordinate.api.init();
  assert.strictEqual(coordinate.api.scanAuthorization().ok, true);
  const avatarTap = coordinate.pressPoints.find(p => p[3] === 'MCN头像');
  assert(avatarTap, '应通过物理触摸点击 MCN 头像');
  assert(avatarTap[0] >= 100 && avatarTap[0] < 220 && avatarTap[1] >= 700 && avatarTap[1] < 800, '落点应在头像控件内');
  tapPoints.push(avatarTap);
}
assert(tapPoints.some(p => p[0] !== 160 || p[1] !== 750), '落点不应总是控件正中心');

// 三轮扫描后切号，再使用同一模块执行第四轮扫描。
const four = createHarness({qrTypes: ['mcn', 'service', 'service', 'mcn']}); four.api.init();
for (let i = 0; i < 3; i++) assert.strictEqual(four.api.scanAuthorization().ok, true);
assert.strictEqual(four.api.switchWeChatAccount().ok, true);
assert.strictEqual(four.api.scanAuthorization().ok, true);
assert.deepStrictEqual(four.actions, [
  '发现', '扫一扫', 'MCN头像', '左滑返回',
  '发现', '扫一扫', '允许', '左滑返回', '发现', '扫一扫', '允许', '左滑返回',
  '我', '设置', '滑动', '切换账号', '账号', '发现', '扫一扫', 'MCN头像', '左滑返回'
]);
assert.strictEqual(four.snapshot().creates, 1);

// 底部导航跨 0.7h 边界时仍可根据中心位置识别首页。
for (const options of [{crossBoundary: true}, {crossBoundary: true, rootOverlay: true}]) {
  const boundary = createHarness(options); boundary.api.init();
  assert.strictEqual(boundary.api.scanAuthorization().ok, true);
  assert.strictEqual(boundary.snapshot().backs, 0);
}

// 外部应用会启动微信；前台未知或首页尚未完整加载时不能盲目返回。
const foreign = createHarness({startScreen: 'outside'}); foreign.api.init();
assert.strictEqual(foreign.api.scanAuthorization().ok, true);
assert.strictEqual(foreign.snapshot().launches, 1);
assert.strictEqual(foreign.snapshot().backs, 0);
for (const options of [{unknownForeground: true}, {partialHome: true}]) {
  const unknown = createHarness(options); unknown.api.init();
  assert.strictEqual(unknown.api.scanAuthorization().code, 'WECHAT_HOME_ERROR');
  assert.strictEqual(unknown.snapshot().backs, 0);
}
const stuckHome = createHarness({startScreen: 'inner', neverReturnHome: true}); stuckHome.api.init();
assert.strictEqual(stuckHome.api.scanAuthorization().code, 'WECHAT_HOME_ERROR');
assert.strictEqual(stuckHome.snapshot().backs, 12);
const unableToGoHome = createHarness({startScreen: 'inner', backFails: true}); unableToGoHome.api.init();
assert.strictEqual(unableToGoHome.api.scanAuthorization().code, 'WECHAT_HOME_ERROR');
assert.strictEqual(unableToGoHome.snapshot().backs, 1);

// 二维码失效后，无论成功退出还是无法返回，均暴露统一结果码。
for (const options of [{}, {backFails: true}, {neverReturnHome: true}]) {
  const expired = createHarness({...options, qrTypes: ['expired']}); expired.api.init();
  assert.strictEqual(expired.api.scanAuthorization().code, 'QR_EXPIRED');
  if (!options.backFails && !options.neverReturnHome) {
    assert.strictEqual(expired.snapshot().screen, 'outside');
    assert.strictEqual(expired.snapshot().backs, 3);
  }
}
const expiredUnknown = createHarness({qrTypes: ['expired'], unknownDuringExpired: true}); expiredUnknown.api.init();
// 模拟同时拿不到活跃窗口与微信应用窗口，不能继续按返回。
assert.strictEqual(expiredUnknown.api.scanAuthorization().code, 'QR_EXPIRED');
assert.strictEqual(expiredUnknown.snapshot().backs, 0);

// 等待授权期间出现风控提示时立即返回 RISK_PAGE，不再继续点击或重试。
const risky = createHarness({qrTypes: ['risk'], riskScreen: 'risk', riskText: '环境异常'});
risky.api.init();
const riskResult = risky.api.scanAuthorization();
assert.strictEqual(riskResult.ok, false);
assert.strictEqual(riskResult.code, 'RISK_PAGE');
assert(!risky.actions.includes('允许'), '出现风险提示后不应继续点击允许');

// 切号只说明返回了微信首页，不虚报身份已经验证。
const switched = createHarness(); switched.api.init();
const switchResult = switched.api.switchWeChatAccount();
assert.strictEqual(switchResult.ok, true);
assert.strictEqual(switchResult.identityVerified, false);
assert.deepStrictEqual(switched.actions, ['我', '设置', '滑动', '切换账号', '账号']);
const failedSwitch = createHarness({switchNeverHome: true}); failedSwitch.api.init();
assert.strictEqual(failedSwitch.api.switchWeChatAccount().ok, false);

// 新方案：从上到下选第一个非当前账号（无头像行与当前账号行被排除），点击其头像一次即可切号。
const topmost = createHarness({noAvatarRow: true});
topmost.api.init();
const topmostResult = topmost.api.switchWeChatAccount();
assert.strictEqual(topmostResult.ok, true);
assert.strictEqual(topmost.snapshot().screen, 'home');
const topTaps = topmost.pressPoints.filter(p => p[3] === '账号');
assert.strictEqual(topTaps.length, 1, '只点击一次可切换账号头像');
assert(topTaps[0][1] >= 280 && topTaps[0][1] < 380, '应点击最上方可切换账号的头像');

// 只有当前账号时明确报错，不乱点其他控件。
const onlyCurrent = createHarness({onlyCurrentAccount: true});
onlyCurrent.api.init();
const onlyCurrentResult = onlyCurrent.api.switchWeChatAccount();
assert.strictEqual(onlyCurrentResult.ok, false);
assert.match(onlyCurrentResult.message, /可切换的账号/);
assert.strictEqual(onlyCurrent.pressPoints.filter(p => p[3] === '账号').length, 0, '没有可切换账号时不能点击');

// 点击头像后未切成功时，不再改点其他账号，直接等待超时后报错。
const noop = createHarness({clickNoop: true});
noop.api.init();
const noopResult = noop.api.switchWeChatAccount();
assert.strictEqual(noopResult.ok, false);
assert.match(noopResult.message, /未返回首页/);
assert.strictEqual(noop.pressPoints.filter(p => p[3] === '账号').length, 1, '不应再改点其他账号');

const paused = createHarness(); paused.api.init(); paused.pauseUntil(900);
assert.strictEqual(paused.api.scanAuthorization().ok, true);
assert(paused.statuses.includes('已暂停'));
console.log('通过：微信模块初始化、连续扫码、首页恢复、过期处理、切号和暂停。');

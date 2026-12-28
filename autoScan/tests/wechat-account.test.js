const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'open-wechat-scan.js'), 'utf8');
const start = source.indexOf('<horizontal gravity="top">');
const end = source.indexOf('</horizontal>', start) + '</horizontal>'.length;
assert(start >= 0 && end > start, '缺少悬浮窗布局');
const base = source.slice(0, start) + '"<layout>"' + source.slice(end);
const wx = 'com.tencent.mm';

function simulate(options) {
  const code = base.replace("action: 'scan'", "action: '" + (options.action || 'switch') + "'");
  assert.notStrictEqual(code, base);
  const script = new vm.Script(code, {filename: 'open-wechat-scan.js'});
  let now = 1700000000000, screen = 'home', activeWindow = null, swipes = 0;
  let switchAt = 0, scanAt = 0, status = '', pausedAt = null, resumedAt = null;
  let selected = 0, blockedPause = false, panelCreates = 0, swipesAtPause = 0;
  let hidden = false, touchable = true, hideCount = 0, restoreCount = 0;
  const clicks = [], statuses = [], toasts = [], lock = {held: false};

  function bounds(l, t, r, b) {
    return {left: l, top: t, right: r, bottom: b,
      centerX: () => Math.floor((l + r) / 2), centerY: () => Math.floor((t + b) / 2)};
  }
  function collection(values) { return {empty: () => values.length === 0, size: () => values.length, get: i => values[i]}; }
  function treeNode(name, className, rect, children, clickFn, clickable) {
    const node = {
      name, parentNode: null, children: children || [],
      text: () => name || '', desc: () => '', className: () => className, bounds: () => rect,
      clickable: () => clickable !== false, click() {
        assert(hidden && !touchable, '点击前悬浮窗未收起');
        if (clickFn) clickFn(); return true;
      },
      parent() { return this.parentNode; }, childCount() { return this.children.length; },
      child(i) { return this.children[i] || null; },
      findByText(value) {
        const matches = [];
        function visit(n) { for (const c of n.children) { if ((c.name || '').includes(value)) matches.push(c); visit(c); } }
        visit(this);
        return collection(matches);
      },
      find(selector) {
        const matches = [];
        function visit(n) { for (const c of n.children) { if (c.className() === selector.kind) matches.push(c); visit(c); } }
        visit(this);
        return collection(matches);
      }
    };
    for (const child of node.children) child.parentNode = node;
    return node;
  }

  function simple(name, onClick) {
    return treeNode(name, 'android.widget.TextView', bounds(100, 1900, 900, 2200), [], onClick);
  }

  const marker = treeNode('当前使用', 'android.widget.TextView', bounds(700, 430, 900, 470), []);
  const avatar = () => treeNode('', 'android.widget.ImageView', bounds(80, 380, 180, 480), []);
  const textNode = name => treeNode(name, 'android.widget.TextView', bounds(220, 400, 700, 460), []);
  const first = treeNode('', 'android.widget.LinearLayout', bounds(40, 360, 1040, 560), [avatar(), textNode('当前账号'), marker]);
  const targetName = options.addOnly ? '添加账号' :
    (options.loginOnly ? '登录新账号' : (options.blankName ? '' : '下方账号'));
  function targetRow(name) {
    return treeNode('', 'android.widget.LinearLayout', bounds(40, 560, 1040, 760), [avatar(), textNode(name)], () => {
      clicks.push('下方账号');
      selected++;
      screen = 'switching';
      switchAt = now;
    }, !options.coordinateFallback);
  }
  const target = targetRow(targetName);
  const children = [first, target];
  if (options.ambiguous) children.push(targetRow('另一个账号'));
  treeNode('', 'android.widget.LinearLayout', bounds(0, 300, 1080, 1600), children);

  function choose(type, value) {
    if (options.homeQueryError && (screen === 'switching' || screen === 'home-new')) throw Error('读取窗口失败');
    if (type === 'desc' || type === 'descContains') return null;
    if (type === 'textContains' && value === '当前使用' && screen === 'accounts') return marker;
    if (type === 'id') {
      if (screen === 'authorization' && (value === 'ioo' || value === wx + ':id/ioo')) {
        return simple('允许', () => { clicks.push('允许'); screen = 'done'; });
      }
      return null;
    }
    if (type !== 'text') return null;
    if ((screen === 'home' || screen === 'home-new') && ['微信','通讯录','发现','我'].includes(value)) {
      return simple(value, () => {
        clicks.push(value);
        if (value === '我') screen = 'me';
        else if (value === '发现') screen = 'discover';
      });
    }
    if (screen === 'me' && value === '设置') return simple(value, () => {clicks.push(value); screen = 'settings';});
    if (screen === 'settings' && (value === '设置' || value === '账号与安全')) return simple(value);
    if (screen === 'settings' && value === '切换账号' && swipes >= 2) {
      return simple(value, () => {clicks.push(value); screen = 'accounts';});
    }
    if (screen === 'discover' && value === '扫一扫') return simple(value, () => {clicks.push(value);screen = 'scanning';scanAt = now;});
    return null;
  }

  function selector(type, value) {
    return {
      packageName(pkg) { assert.strictEqual(pkg, wx); return this; },
      boundsInside() { return this; },
      findOnce() { return choose(type, value); }
    };
  }

  function button() { return {handler: null, click(fn) {this.handler = fn;}}; }
  function viewText(name) {
    return {setText(value) {if (name === 'status') {status = String(value); statuses.push(status);}}};
  }
  function makeWindow() {
    panelCreates++;
    const w = {
      pauseButton: button(), exitButton: button(),
      pauseIcon: viewText('icon'), pauseText: viewText('pause'), statusText: viewText('status'),
      setPosition(){}, setTouchable(value) {touchable = value;},
      setSize(width, height) {
        if (width === 0 && height === 0) {hidden = true; hideCount++;}
        else {assert.strictEqual(width, -2); assert.strictEqual(height, -2); hidden = false; restoreCount++;}
      },
      close() {if (activeWindow === w) activeWindow = null;}
    };
    activeWindow = w;
    return w;
  }
  function sleep(ms) {
    now += ms;
    assert(activeWindow, '流程运行中悬浮窗应存在');
    if (screen === 'switching' && !options.neverHome && now - switchAt >= 1200) screen = 'home-new';
    if (screen === 'scanning' && now - scanAt >= 4000) screen = 'authorization';
    if (options.pauseBeforeSwipe && !blockedPause && !hidden && screen === 'settings' && status === '正在查找切换账号…') {
      blockedPause = true;
      pausedAt = now;
      swipesAtPause = swipes;
      activeWindow.pauseButton.handler();
    }
    if (pausedAt !== null && resumedAt === null) {
      assert.strictEqual(swipes, swipesAtPause, '暂停期间发生滑动');
      if (now - pausedAt >= 1500) {activeWindow.pauseButton.handler();resumedAt = now;}
    }
    if (now > 1700000300000) throw Error('测试超时');
  }

  const context = {
    Date: class extends Date { constructor(...args) {super(...(args.length ? args : [now]));} static now() {return now;} },
    Math, device: {width: 1080, height: 2400},
    auto: {waitFor(){}, setWindowFilter(fn) {assert.strictEqual(fn({}), true);}},
    threads: {
      atomic(initial) {let n = initial;return {get: () => n, set: value => {n = value;}};},
      lock() {return {lock() {assert(!lock.held);lock.held = true;},unlock() {assert(lock.held);lock.held = false;}};}
    },
    floaty: {rawWindow: makeWindow}, ui: {run(fn) {assert(!lock.held);return fn();}},
    hamibot: {exit() {throw Error('用户退出');}},
    console: {show(){}, error: s => toasts.push(s)}, toast: s => toasts.push(s),
    sleep, launchApp() {return true;}, packageName() {return {findOnce: () => ({})};},
    text: s => selector('text', s), desc: s => selector('desc', s),
    textContains: s => selector('textContains', s), descContains: s => selector('descContains', s),
    id: s => selector('id', s),
    className: s => ({kind: s, packageName(pkg) {assert.strictEqual(pkg, wx);return this;}}),
    swipe(x1,y1,x2,y2,duration) {
      assert(hidden && !touchable, '滑动前悬浮窗未收起');
      assert.strictEqual(x1, x2); assert(y1 > y2); assert.strictEqual(duration, 600);
      if (options.swipeFails) throw Error('滑动失败');
      swipes++; return true;
    },
    click(x,y) {
      assert(options.coordinateFallback && screen === 'accounts');
      assert(hidden && !touchable, '坐标点击前悬浮窗未收起');
      assert(x >= 40 && x <= 1040 && y >= 560 && y <= 760);
      clicks.push('下方账号');selected++;screen = 'switching';switchAt = now;return true;
    }
  };
  script.runInNewContext(vm.createContext(context), {timeout: 6000});
  return {screen, clicks, statuses, swipes, selected, panelCreates, pausedAt, resumedAt, hidden, touchable, hideCount, restoreCount};
}

const switched = simulate({});
assert.strictEqual(switched.screen, 'home-new');
assert.deepStrictEqual(switched.clicks, ['我','设置','切换账号','下方账号']);
assert.strictEqual(switched.swipes, 2);
assert(switched.statuses.includes('已返回微信首页，请确认账号'));
assert.strictEqual(switched.panelCreates, 1);
assert.strictEqual(switched.hideCount, 6);
assert.strictEqual(switched.restoreCount, 6);
assert(!switched.hidden && switched.touchable);

const coordinate = simulate({coordinateFallback: true});
assert.strictEqual(coordinate.selected, 1);
assert.strictEqual(coordinate.screen, 'home-new');

const swipeError = simulate({swipeFails: true});
assert(swipeError.statuses.includes('未能打开切换账号'));
assert(!swipeError.hidden && swipeError.touchable);

for (const options of [{addOnly: true}, {loginOnly: true}, {blankName: true}, {ambiguous: true}]) {
  const result = simulate(options);
  assert.strictEqual(result.selected, 0);
  assert(result.statuses.includes('未找到明确的下方账号'));
}

const paused = simulate({pauseBeforeSwipe: true});
assert(paused.pausedAt !== null && paused.resumedAt >= paused.pausedAt + 1500);
assert.strictEqual(paused.screen, 'home-new');

const waiting = simulate({neverHome: true});
assert(waiting.statuses.includes('未返回首页，请检查微信验证'));
assert.strictEqual(waiting.selected, 1);

const readError = simulate({homeQueryError: true});
assert(readError.statuses.includes('读取微信首页失败'));

console.log('通过：切换步骤、滑动、目标账号校验、暂停和异常处理。');


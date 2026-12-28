const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'open-wechat-scan.js'), 'utf8');
const layoutStart = source.indexOf('<horizontal gravity="top">');
const layoutEnd = source.indexOf('</horizontal>', layoutStart) + '</horizontal>'.length;
assert(layoutStart >= 0 && layoutEnd > layoutStart, '缺少悬浮窗布局');
const layout = source.slice(layoutStart, layoutEnd);
for (const required of ['🤖', 'pauseButton', 'exitButton', 'statusText']) {
  assert(layout.includes(required), '悬浮窗缺少 ' + required);
}
const code = source.slice(0, layoutStart) + '"<layout>"' + source.slice(layoutEnd);
const script = new vm.Script(code, {filename: 'open-wechat-scan.js'});

function simulate(options) {
  let now = 1700000000000;
  let screen = 'home';
  let activeWindow = null;
  let status = '';
  let scanAt = 0;
  let pauseAt = null;
  let resumed = false;
  let triggered = false;
  let pauseClicks = 0;
  let afterResumeAt = null;
  let launchAt = null;
  let closeCount = 0;
  let scanErrorThrown = false;
  const clicks = [];
  const statuses = [];
  const toasts = [];
  const uiEvents = [];
  const lock = {held: false};
  const wx = 'com.tencent.mm';

  function available() {
    return !options.overlayBlocks || !activeWindow;
  }

  function node(name) {
    return {
      clickable: () => true,
      bounds: () => ({centerX: () => 540, centerY: () => 2200}),
      click() {
        assert(activeWindow, '点击微信控件时悬浮窗未显示');
        clicks.push([screen, name, now]);
        if (name === '发现') screen = 'discover';
        if (name === '扫一扫') { screen = 'scanning'; scanAt = now; }
        if (name === '允许' && !options.clickStays) screen = 'done';
        return true;
      },
      parent: () => null
    };
  }

  function lookup(type, value) {
    if (!available()) return null;
    if (options.failVerification && screen === 'auth' && clicks.some(x => x[1] === '允许')) throw Error('授权节点读取失败');
    if (options.errorOnVisibleScan && !scanErrorThrown && screen === 'discover' && value === '扫一扫' && activeWindow) {
      scanErrorThrown = true;
      throw Error('控件暂时失效');
    }
    if (options.pauseDuringQuery && !triggered && value === '发现' && activeWindow) {
      triggered = true;
      pauseAt = now;
      pauseClicks = clicks.length;
      activeWindow.pauseButton.handler();
    }
    if (options.failQuery && value === '发现') throw Error('无障碍控件失效');
    if (options.slowMissingQuery && value === '发现') { now += 2000; return null; }
    if (options.pauseBeforeDiscovery && !resumed && value === '发现') return null;
    if (type === 'desc' || type === 'descContains') return null;
    if (type === 'id') {
      return screen === 'auth' && (value === 'ioo' || value === wx + ':id/ioo') ? node('允许') : null;
    }
    if (type === 'text') {
      if (screen === 'home' && value === '发现') return node('发现');
      if (screen === 'discover' && value === '扫一扫') return node('扫一扫');
    }
    return null;
  }

  function selector(type, value) {
    return {
      packageName(pkg) { assert.strictEqual(pkg, wx); return this; },
      boundsInside() { return this; },
      findOnce() { return lookup(type, value); }
    };
  }

  function textElement(name) {
    return {setText(value) {
      uiEvents.push([name, value, now]);
      if (name === 'status') { status = String(value); statuses.push(status); }
    }};
  }

  function button() {
    return {handler: null, click(fn) { this.handler = fn; }};
  }

  function makeWindow() {
    if (options.failWindow) throw Error('浮窗创建异常');
    const w = {
      pauseButton: button(),
      exitButton: button(),
      pauseIcon: textElement('pauseIcon'),
      pauseText: textElement('pauseText'),
      statusText: textElement('status'),
      setAdjustEnabled(enabled) { assert.strictEqual(enabled, false); },
      setPosition(){},
      close() { closeCount++; if (activeWindow === w) activeWindow = null; }
    };
    activeWindow = w;
    return w;
  }

  function sleep(ms) {
    if (!options.failWindow) assert(activeWindow, '运行时悬浮窗未保持显示');
    now += ms;
    if (screen === 'scanning' && now - scanAt >= 4000) screen = 'auth';
    if (options.pauseBeforeDiscovery && !triggered && status === '正在进入发现…' && activeWindow) {
      triggered = true;
      pauseAt = now;
      pauseClicks = clicks.length;
      activeWindow.pauseButton.handler();
    } else if (options.pauseAtAuthorization && !triggered && status === '正在点击允许…' && activeWindow) {
      triggered = true;
      pauseAt = now;
      pauseClicks = clicks.length;
      activeWindow.pauseButton.handler();
      if (options.changePageWhilePaused) screen = 'changed';
    }
    if (pauseAt !== null && !resumed) {
      assert(activeWindow, '暂停期间控制按钮不可见');
      assert.strictEqual(clicks.length, pauseClicks, '暂停期间触发了点击');
      if (options.exitWhilePaused && now - pauseAt >= 600) {
        activeWindow.exitButton.handler();
      }
      if (!options.exitWhilePaused && now - pauseAt >= (options.pauseDuration || 1800)) {
        resumed = true;
        activeWindow.pauseButton.handler();
        afterResumeAt = now;
      }
    }
    if (options.changePageWhilePaused && resumed && screen === 'changed' && now - afterResumeAt >= 1200) {
      screen = 'auth';
    }
    if (now > 1700000200000) throw Error('测试超时：' + JSON.stringify({screen, status, clicks}));
  }

  const context = {
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } },
    Math,
    device: {width: 1080, height: 2400},
    auto: {waitFor(){}, setWindowFilter(fn) { assert.strictEqual(fn({}), true); }},
    threads: {
      atomic(initial) {
        let value = initial;
        return {get: () => value, set: n => {value = n;}, compareAndSet(old, next) {if (value !== old) return false; value = next; return true;}};
      },
      lock() {
        return {
          lock() {assert(!lock.held, '重复持锁'); lock.held = true;},
          unlock() {assert(lock.held, '未持锁'); lock.held = false;}
        };
      },
      start(fn) { fn(); }
    },
    floaty: {window: makeWindow},
    ui: {run(fn) { assert(!lock.held, '持锁时更新界面'); return fn(); }},
    hamibot: {exit() {throw Error('用户退出');}},
    console: {show(){}, error: s => toasts.push(s)},
    toast: s => toasts.push(s),
    sleep,
    launchApp() { launchAt = now; return true; },
    packageName(pkg) {
      assert.strictEqual(pkg, wx);
      return {findOnce: () => {
        if (options.pauseDuringLaunchCheck && !triggered && activeWindow) {
          triggered = true;
          pauseAt = now;
          pauseClicks = clicks.length;
          activeWindow.pauseButton.handler();
          return null;
        }
        return options.pauseDuringLaunchCheck && launchAt === null ? null : (available() ? {} : null);
      }};
    },
    text: s => selector('text', s),
    desc: s => selector('desc', s),
    textContains: s => selector('textContains', s),
    descContains: s => selector('descContains', s),
    id: s => selector('id', s),
    click() { throw Error('不应使用坐标后备'); }
  };
  const vmContext = vm.createContext(context);
  try {
    script.runInContext(vmContext, {timeout: 5000});
  } catch (error) {
    if (!(options.exitWhilePaused && error.message === '用户退出')) throw error;
  }
  return {screen, clicks, statuses, toasts, uiEvents, triggered, resumed, now, afterResumeAt, launchAt, closeCount};
}

const normal = simulate({overlayBlocks: false});
assert.strictEqual(normal.screen, 'done');
assert.deepStrictEqual(normal.clicks.map(x => x[1]), ['发现', '扫一扫', '允许']);
assert(normal.statuses.includes('等待扫码授权…'));
assert(normal.statuses.includes('已点击允许，请确认结果'));
assert.strictEqual(normal.closeCount, 0);

const blocked = simulate({overlayBlocks: true});
assert.strictEqual(blocked.screen, 'home');
assert(blocked.statuses.includes('未找到微信“发现”'));
assert.deepStrictEqual(blocked.clicks, []);
assert.strictEqual(blocked.closeCount, 0);

const paused = simulate({pauseAtAuthorization: true, changePageWhilePaused: true});
assert(paused.triggered && paused.resumed);
assert(paused.statuses.includes('已暂停'));
assert.deepStrictEqual(paused.clicks.map(x => x[1]), ['发现', '扫一扫', '允许']);
assert.strictEqual(paused.screen, 'done');

const unchanged = simulate({clickStays: true});
assert.strictEqual(unchanged.screen, 'auth');
assert(unchanged.statuses.includes('允许按钮仍在，请检查'));

const unreadableAfterClick = simulate({clickStays: true, failVerification: true});
assert(unreadableAfterClick.statuses.includes('无法确认授权，请检查'));

const longPause = simulate({pauseBeforeDiscovery: true, pauseDuration: 20000});
assert(longPause.triggered && longPause.resumed && longPause.screen === 'done');

const pauseDuringQuery = simulate({pauseDuringQuery: true});
assert(pauseDuringQuery.triggered && pauseDuringQuery.resumed);
assert(pauseDuringQuery.clicks[0][2] >= pauseDuringQuery.afterResumeAt);

const pauseDuringLaunch = simulate({pauseDuringLaunchCheck: true});
assert(pauseDuringLaunch.triggered && pauseDuringLaunch.resumed);
assert(pauseDuringLaunch.launchAt >= pauseDuringLaunch.afterResumeAt);

const exited = simulate({pauseAtAuthorization: true, exitWhilePaused: true});
assert(exited.triggered && !exited.resumed);
assert.deepStrictEqual(exited.clicks.map(x => x[1]), ['发现', '扫一扫']);

const failedWindow = simulate({failWindow: true});
assert.strictEqual(failedWindow.screen, 'home');
assert.deepStrictEqual(failedWindow.clicks, []);
assert(failedWindow.toasts.some(s => s.includes('悬浮窗创建失败')));

const failedQuery = simulate({failQuery: true});
assert(failedQuery.statuses.includes('读取微信界面失败'));
assert.deepStrictEqual(failedQuery.clicks, []);

const transientError = simulate({errorOnVisibleScan: true});
assert.strictEqual(transientError.screen, 'done');
assert.deepStrictEqual(transientError.clicks.map(x => x[1]), ['发现', '扫一扫', '允许']);

const slowQuery = simulate({slowMissingQuery: true});
assert(slowQuery.statuses.includes('未找到微信“发现”'));
assert(slowQuery.now - 1700000000000 < 30000, '查找超时未计入查询耗时');
console.log('通过：悬浮窗保持显示、扫码流程、暂停竞态、退出、异常及超时。');

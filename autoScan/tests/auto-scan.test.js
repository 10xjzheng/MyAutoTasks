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
  let mcnLoginAt = 0;
  let doneParentReads = 0;
  let pauseAt = null;
  let resumed = false;
  let triggered = false;
  let pauseClicks = 0;
  let afterResumeAt = null;
  let launchAt = null;
  let closeCount = 0;
  let hidden = false, touchable = true, hideCount = 0, restoreCount = 0;
  let scanErrorThrown = false;
  let backs = 0, pauseBacks = null;
  const clicks = [];
  const statuses = [];
  const toasts = [];
  const uiEvents = [];
  const lock = {held: false};
  const wx = 'com.tencent.mm';

  function available() {
    return !options.overlayBlocks || !activeWindow;
  }

  function node(name, index) {
    const accountNode = name === 'MCN账号' || name === '头像';
    const top = accountNode ? (index === -1 ? -500 : index === 2 ? 2500 : index === 0 ? 700 : 1100) :
      name === '创建新MCN账号' ? 1400 : 1900;
    const left = name === '头像' ? 120 : name === 'MCN账号' ? 780 : 100;
    const right = name === '头像' ? 220 : name === 'MCN账号' ? 1000 : 900;
    const row = {
      text: () => '', desc: () => '', parent: () => null,
      bounds: () => ({left: 40, right: 1040, top: top - 50, bottom: top + 150}),
      findByText: () => ({empty: () => true}),
      find(query) {
        const images = !options.noAvatar && query.kind === 'className' && query.value === 'android.widget.ImageView' ?
          [node('头像', index)] : [];
        return {size: () => images.length, get: i => images[i]};
      }
    };
    return {
      text: () => name,
      desc: () => '',
      findByText: value => {
        if (name === 'MCN账号' && options.markerFindByTextFails) throw Error('无法读取子控件');
        return {empty: () => name.indexOf(value) < 0};
      },
      clickable: () => {
        if (name === '头像' && options.avatarMetaFails) throw Error('头像控件失效');
        return name === 'MCN账号' ? false : name === '头像' ? !options.avatarNotClickable : true;
      },
      bounds: () => ({top, bottom: top + 100, left, right,
        centerX: () => Math.floor((left + right) / 2), centerY: () => top + 50}),
      click() {
        assert(hidden && !touchable, '点击前悬浮窗未收起');
        if (options.failClick && name === '发现') throw Error('点击失败');
        clicks.push([screen, name, now]);
        if (name === '发现') screen = 'discover';
        if (name === '扫一扫') { screen = 'scanning'; scanAt = now; }
        if (name === '允许' && options.expireAfterAllow) screen = 'expired';
        else if (name === '允许' && !options.clickStays) screen = 'done';
        if (name === '头像') {clicks[clicks.length - 1].push(index); screen = 'mcnPending'; mcnLoginAt = now;}
        if (name === '完成') screen = 'mcnDone';
        return true;
      },
      parent: () => {
        if (name === 'MCN账号' && options.markerParentFails) throw Error('无法读取父控件');
        return name === 'MCN账号' ? row : null;
      }
    };
  }

  function lookup(type, value) {
    if (!available()) return null;
    if (options.mcnQueryError && screen === 'auth' && value === '轻触头像登录机构管理平台') throw Error('机构页面读取失败');
    if (screen === 'expired' && value === '二维码已失效' &&
        (options.expiredDesc ? type === 'descContains' : type === 'textContains')) return node('二维码已失效');
    if (!options.noHeader && screen === 'mcnList' && value === '轻触头像登录机构管理平台' &&
        (options.headerDesc ? type === 'descContains' : type === 'textContains')) return node('机构标题');
    if (screen === 'mcnList' && type === 'textContains' &&
        (value === '创建新MCN账号' || value === '取消登录')) return node(value);
    if (screen === 'mcnComplete' && options.doneTextFallback && type === 'textContains' && value === '已登录') return node('已登录');
    if (options.missingWhenHidden && hidden && value === '发现') return null;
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
      if (screen === 'mcnComplete' && value === 'pil') {
        if (options.doneIdMissing) return null;
        return {
          parent() {
            doneParentReads++;
            if (options.doneParentThrows) throw Error('完成控件读取失败');
            if (options.doneParentMissing || (options.doneParentTransient && doneParentReads <= 3)) return null;
            return node('完成');
          },
          click() { throw Error('应点击 pil 的父控件'); }
        };
      }
      const hasId = screen === 'auth' || (screen === 'mcnList' && options.mcnHasReusedId) ||
        (screen === 'expired' && options.expiredHasReusedId);
      return hasId && (value === 'ioo' || value === wx + ':id/ioo') ? node('允许') : null;
    }
    if (type === 'text') {
      if (screen === 'home' && value === '发现') return node('发现');
      if (screen === 'discover' && value === '扫一扫') return node('扫一扫');
      if (screen === 'mcnComplete' && (options.doneTextFallback || options.unrelatedDoneText) && value === '完成') return node('完成');
    }
    return null;
  }

  function selector(type, value) {
    let requiredText = null;
    let scoped = false;
    return {
      kind: type, value,
      packageName(pkg) { assert.strictEqual(pkg, wx); scoped = true; return this; },
      boundsInside() { return this; },
      text(value) { requiredText = value; return this; },
      findOnce() {
        if (type === 'id' && value === 'pil') assert.strictEqual(scoped, false, '应使用布局分析的原始 ID 查询');
        if (screen === 'mcnList' && type === 'className' && value === 'android.widget.TextView' && requiredText === 'MCN账号') {
          if (options.markerQueryFails) throw Error('MCN节点不可用');
          return options.noAccount ? null : node('MCN账号', 0);
        }
        return lookup(type, value);
      },
      find() {
        let nodes = [];
        if (screen === 'mcnList' && type === 'className' && value === 'android.widget.TextView' && requiredText === 'MCN账号') {
          if (options.textCollectionFails) throw Error('集合不可用');
          if (!options.noAccount) {
            nodes = [node('MCN账号', 1), node('MCN账号', -1), node('MCN账号', 2), node('MCN账号', 0)];
          }
          const createParent = node('创建新MCN账号');
          const createChild = node('MCN账号', 3);
          createChild.parent = () => createParent;
          nodes.push(createChild);
        }
        if (screen === 'mcnList' && options.superAdminPresent && type === 'className' &&
            value === 'android.widget.TextView' && requiredText === '超级管理员') nodes.push(node('超级管理员'));
        if (screen === 'mcnList' && type === 'className' && value === 'android.widget.ImageView' && !options.noAvatar) {
          nodes = [node('头像', 1), node('头像', 0)];
        }
        return {size: () => nodes.length, get: i => nodes[i]};
      }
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
      setPosition(){},
      setTouchable(value) {touchable = value;},
      setSize(width, height) {
        if (width === 0 && height === 0) {
          if (options.failHide) throw Error('收起失败');
          hidden = true; hideCount++;
        } else {
          assert.strictEqual(width, -2); assert.strictEqual(height, -2);
          if (options.failRestore) throw Error('恢复失败');
          hidden = false; restoreCount++;
        }
      },
      close() { closeCount++; if (activeWindow === w) activeWindow = null; }
    };
    activeWindow = w;
    return w;
  }

  function sleep(ms) {
    if (!options.failWindow) assert(activeWindow, '运行时悬浮窗不存在');
    now += ms;
    if (hidden && options.pauseDuringHidden && !triggered) {
      triggered = true; pauseAt = now; pauseClicks = clicks.length;
      activeWindow.pauseButton.handler();
    }
    if (hidden && options.exitDuringHidden && !triggered) {
      triggered = true; activeWindow.exitButton.handler();
    }
    if (screen === 'scanning' && now - scanAt >= 4000) {
      screen = options.qrType === 'mcn' ? 'mcnList' : options.qrType === 'expired' ? 'expired' :
        options.qrType === 'unknown' ? 'unknown' : 'auth';
    }
    if (options.exitOnUnknown && screen === 'unknown' && now - scanAt >= 10000) activeWindow.exitButton.handler();
    if (screen === 'mcnPending' && options.expireMcnWait && now - mcnLoginAt >= 1000) screen = 'expired';
    if (screen === 'mcnPending' && !options.noMcnDone && now - mcnLoginAt >= 4000) screen = 'mcnComplete';
    if (options.toMcnBeforeClick && screen === 'auth' && status === '正在点击允许…') screen = 'mcnList';
    if (options.toProviderBeforeClick && screen === 'mcnList' && status === '正在点击第一个 MCN 账号…') screen = 'auth';
    if (options.expireBeforeAllowClick && screen === 'auth' && status === '正在点击允许…') screen = 'expired';
    if (options.expireBeforeMcnClick && screen === 'mcnList' && status === '正在点击第一个 MCN 账号…') screen = 'expired';
    if (options.expireBeforeDoneClick && screen === 'mcnComplete' && status === '正在点击“完成”…') screen = 'expired';
    if (options.pauseBeforeDiscovery && !triggered && status === '正在进入发现…' && activeWindow && !hidden) {
      triggered = true;
      pauseAt = now;
      pauseClicks = clicks.length;
      activeWindow.pauseButton.handler();
    } else if (options.pauseAtAuthorization && !triggered && status === '正在点击允许…' && activeWindow && !hidden) {
      triggered = true;
      pauseAt = now;
      pauseClicks = clicks.length;
      activeWindow.pauseButton.handler();
      if (options.changePageWhilePaused) screen = 'changed';
    } else if (options.pauseAtMcn && !triggered && status === '正在点击第一个 MCN 账号…' && activeWindow && !hidden) {
      triggered = true; pauseAt = now; pauseClicks = clicks.length;
      activeWindow.pauseButton.handler();
    } else if (options.pauseOnExit && !triggered && status === '二维码已失效，正在退出微信…' && activeWindow && !hidden) {
      triggered = true; pauseAt = now; pauseClicks = clicks.length; pauseBacks = backs;
      activeWindow.pauseButton.handler();
    }
    if (pauseAt !== null && !resumed && !hidden) {
      assert(activeWindow, '暂停期间控制按钮不可见');
      assert.strictEqual(clicks.length, pauseClicks, '暂停期间触发了点击');
      if (pauseBacks !== null) assert.strictEqual(backs, pauseBacks, '暂停期间触发返回');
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
    if (options.exitOnNoAccount && screen === 'mcnList' && status === '等待 MCN 账号…' && now - scanAt >= 10000) {
      activeWindow.exitButton.handler();
    }
    if (now > 1700000200000) throw Error('测试超时：' + JSON.stringify({screen, status, clicks}));
  }

  const context = {
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } },
    Math,
    device: {width: 1080, height: 2400},
    auto: {
      waitFor(){}, setWindowFilter(fn) { assert.strictEqual(fn({}), true); },
      get windows() {
        if (options.foregroundUnknown || (options.foregroundUnknownAfter && backs >= options.foregroundUnknownAfter)) return [];
        function window(type, pkg, active, focused) {
          return {getType: () => type, isActive: () => active, isFocused: () => focused,
            getRoot: () => ({getPackageName: () => pkg})};
        }
        const foreground = screen === 'outside' ? 'com.android.launcher' : wx;
        const result = [window(4, 'com.hamibot', true, false), window(1, foreground, true, true)];
        if (screen === 'outside') result.push(window(1, wx, false, false));
        return result;
      },
      get rootInActiveWindow() {
        return options.foregroundUnknown || (options.foregroundUnknownAfter && backs >= options.foregroundUnknownAfter) ? null :
          {packageName: () => screen === 'outside' ? 'com.android.launcher' : wx};
      }
    },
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
    floaty: {rawWindow: makeWindow},
    ui: {run(fn) { assert(!lock.held, '持锁时更新界面'); return fn(); }},
    hamibot: {env: options.action ? {action: options.action} : {}, exit() {throw Error('用户退出');}},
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
    className: s => selector('className', s),
    back() {
      assert(hidden && !touchable, '返回前悬浮窗未收起');
      assert.notStrictEqual(screen, 'outside', '离开微信后不应继续返回');
      backs++;
      if (options.backFails) return false;
      if (!options.neverLeave) screen = ['scan-return', 'discover-return', 'home', 'outside'][Math.min(backs - 1, 3)];
      return true;
    },
    click(x, y) {
      assert(hidden && !touchable, '点击前悬浮窗未收起');
      assert(screen === 'mcnList' && (options.noAvatar || options.avatarNotClickable || options.avatarMetaFails || options.markerParentFails), '不应使用坐标后备');
      assert(y === 750 && (x === 162 || x === 170), '应点击第一条 MCN 账号头像的位置');
      clicks.push([screen, '头像', now, 0]); screen = 'mcnPending'; mcnLoginAt = now; return true;
    }
  };
  const vmContext = vm.createContext(context);
  try {
    script.runInContext(vmContext, {timeout: 5000});
  } catch (error) {
    if (!((options.exitWhilePaused || options.exitDuringHidden || options.exitOnUnknown || options.exitOnNoAccount || options.failRestore) && error.message === '用户退出')) throw error;
  }
  return {screen, clicks, statuses, toasts, uiEvents, triggered, resumed, now, afterResumeAt, launchAt, closeCount, hidden, touchable, hideCount, restoreCount, backs};
}

const normal = simulate({overlayBlocks: false});
assert.strictEqual(normal.screen, 'done');
assert.deepStrictEqual(normal.clicks.map(x => x[1]), ['发现', '扫一扫', '允许']);
assert(normal.statuses.includes('等待扫码授权…'));
assert(normal.statuses.includes('已点击允许，请确认结果'));
assert.strictEqual(normal.closeCount, 0);
assert.strictEqual(normal.hideCount, 3);
assert.strictEqual(normal.restoreCount, 3);
assert(!normal.hidden && normal.touchable);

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

const pauseDuringHidden = simulate({pauseDuringHidden: true});
assert(pauseDuringHidden.triggered && pauseDuringHidden.resumed);
assert(pauseDuringHidden.clicks[0][2] >= pauseDuringHidden.afterResumeAt);
assert(!pauseDuringHidden.hidden && pauseDuringHidden.touchable);

const exitDuringHidden = simulate({exitDuringHidden: true});
assert(exitDuringHidden.triggered && !exitDuringHidden.hidden && exitDuringHidden.touchable);
assert.deepStrictEqual(exitDuringHidden.clicks, []);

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

for (const options of [{failClick: true}, {failHide: true}]) {
  const failed = simulate(options);
  assert(failed.statuses.includes('点击“发现”失败'));
  assert(!failed.hidden && failed.touchable);
  assert.deepStrictEqual(failed.clicks, []);
}

const missingWhenHidden = simulate({missingWhenHidden: true});
assert(missingWhenHidden.statuses.includes('未找到微信“发现”'));
assert.deepStrictEqual(missingWhenHidden.clicks, []);
assert(!missingWhenHidden.hidden && missingWhenHidden.touchable);

const failedRestore = simulate({failRestore: true});
assert(failedRestore.toasts.includes('悬浮窗恢复失败，脚本已停止'));
assert.deepStrictEqual(failedRestore.clicks.map(x => x[1]), ['发现']);

const transientError = simulate({errorOnVisibleScan: true});
assert.strictEqual(transientError.screen, 'done');
assert.deepStrictEqual(transientError.clicks.map(x => x[1]), ['发现', '扫一扫', '允许']);

const slowQuery = simulate({slowMissingQuery: true});
assert(slowQuery.statuses.includes('未找到微信“发现”'));
assert(slowQuery.now - 1700000000000 < 30000, '查找超时未计入查询耗时');

for (const options of [
  {qrType: 'mcn'}, {qrType: 'mcn', action: 'scan'}, {qrType: 'mcn', action: 'mcn'},
  {qrType: 'mcn', headerDesc: true}, {qrType: 'mcn', noHeader: true},
  {qrType: 'mcn', noAvatar: true}, {qrType: 'mcn', avatarNotClickable: true},
  {qrType: 'mcn', avatarMetaFails: true}, {qrType: 'mcn', pauseAtMcn: true}, {qrType: 'mcn', doneParentTransient: true},
  {qrType: 'mcn', markerFindByTextFails: true, markerParentFails: true, textCollectionFails: true},
  {qrType: 'mcn', mcnHasReusedId: true}, {toMcnBeforeClick: true},
  {toMcnBeforeClick: true, mcnHasReusedId: true}
]) {
  const mcn = simulate(options);
  assert.strictEqual(mcn.screen, 'mcnDone');
  assert.deepStrictEqual(mcn.clicks.map(x => x[1]), ['发现', '扫一扫', '头像', '完成']);
  assert.strictEqual(mcn.clicks[2][3], 0, '应选择屏幕上第一个机构');
  assert(mcn.clicks[3][2] - mcn.clicks[2][2] >= 4000, '应等待完成页面出现');
  assert(mcn.statuses.includes('已点击“完成”，请确认结果'));
  assert(!mcn.hidden && mcn.touchable);
}

for (const options of [{action: 'mcn'}, {qrType: 'mcn', toProviderBeforeClick: true}]) {
  const provider = simulate(options);
  assert.strictEqual(provider.screen, 'done');
  assert.deepStrictEqual(provider.clicks.map(x => x[1]), ['发现', '扫一扫', '允许']);
}

const mcnTimeout = simulate({qrType: 'mcn', noMcnDone: true});
assert(mcnTimeout.statuses.includes('未找到“完成”，请检查'));
assert.deepStrictEqual(mcnTimeout.clicks.map(x => x[1]), ['发现', '扫一扫', '头像']);

const noDoneParent = simulate({qrType: 'mcn', doneParentMissing: true});
assert(noDoneParent.statuses.includes('未找到“完成”，请检查'));
assert.deepStrictEqual(noDoneParent.clicks.map(x => x[1]), ['发现', '扫一扫', '头像']);

for (const options of [
  {doneIdMissing: true, doneTextFallback: true},
  {doneParentMissing: true, doneTextFallback: true},
  {doneParentThrows: true, doneTextFallback: true}
]) {
  const fallback = simulate({...options, qrType: 'mcn'});
  assert.strictEqual(fallback.screen, 'mcnDone');
  assert.deepStrictEqual(fallback.clicks.map(x => x[1]), ['发现', '扫一扫', '头像', '完成']);
}

const unrelatedDone = simulate({qrType: 'mcn', doneIdMissing: true, unrelatedDoneText: true});
assert(unrelatedDone.statuses.includes('未找到“完成”，请检查'));
assert.deepStrictEqual(unrelatedDone.clicks.map(x => x[1]), ['发现', '扫一扫', '头像']);

const doneParentError = simulate({qrType: 'mcn', doneParentThrows: true});
assert(doneParentError.statuses.some(s => s.includes('读取“完成”失败') && s.includes('完成控件读取失败')));

for (const options of [{}, {noHeader: true}]) {
  const createOnly = simulate({...options, qrType: 'mcn', noAccount: true, exitOnNoAccount: true,
    mcnHasReusedId: true, superAdminPresent: true});
  assert(createOnly.statuses.includes('等待 MCN 账号…'));
  assert.deepStrictEqual(createOnly.clicks.map(x => x[1]), ['发现', '扫一扫']);
}

const unknown = simulate({qrType: 'unknown', exitOnUnknown: true});
assert.deepStrictEqual(unknown.clicks.map(x => x[1]), ['发现', '扫一扫']);

const mcnQueryError = simulate({mcnQueryError: true});
assert(mcnQueryError.statuses.some(s => s.includes('读取 MCN 账号失败') && s.includes('机构页面读取失败')));
assert.deepStrictEqual(mcnQueryError.clicks.map(x => x[1]), ['发现', '扫一扫']);

const markerError = simulate({qrType: 'mcn', markerQueryFails: true});
assert(markerError.statuses.some(s => s.includes('读取 MCN 账号失败') && s.includes('MCN节点不可用')));
assert.deepStrictEqual(markerError.clicks.map(x => x[1]), ['发现', '扫一扫']);

for (const options of [
  {qrType: 'expired'}, {qrType: 'expired', expiredDesc: true},
  {qrType: 'expired', expiredHasMcn: true, expiredHasReusedId: true},
  {expireBeforeAllowClick: true}, {qrType: 'mcn', expireBeforeMcnClick: true},
  {qrType: 'mcn', expireMcnWait: true}, {qrType: 'mcn', expireBeforeDoneClick: true},
  {qrType: 'expired', pauseOnExit: true}
]) {
  const expired = simulate(options);
  assert.strictEqual(expired.screen, 'outside');
  assert.strictEqual(expired.backs, 4);
  assert(expired.statuses.includes('二维码已失效，已退出微信'));
  assert(!expired.hidden && expired.touchable);
  assert(!expired.clicks.some(x => x[1] === '允许' || x[1] === '完成'));
}

const expiredAfterAllow = simulate({expireAfterAllow: true});
assert.strictEqual(expiredAfterAllow.backs, 4);
assert(expiredAfterAllow.statuses.includes('二维码已失效，已退出微信'));

const unknownForeground = simulate({qrType: 'expired', foregroundUnknown: true});
assert.strictEqual(unknownForeground.backs, 0);
assert(unknownForeground.statuses.includes('二维码已失效，无法确认当前应用'));

const unknownAfterBack = simulate({qrType: 'expired', foregroundUnknownAfter: 2});
assert.strictEqual(unknownAfterBack.backs, 2);
assert(unknownAfterBack.statuses.includes('二维码已失效，无法确认当前应用'));

const blockedBack = simulate({qrType: 'expired', backFails: true});
assert.strictEqual(blockedBack.backs, 1);
assert(blockedBack.statuses.includes('二维码已失效，返回操作失败'));

const noExit = simulate({qrType: 'expired', neverLeave: true});
assert.strictEqual(noExit.backs, 12);
assert(noExit.statuses.includes('二维码已失效，未能退出微信'));
console.log('通过：服务商及 MCN 扫码流程、暂停、退出、异常恢复及超时。');

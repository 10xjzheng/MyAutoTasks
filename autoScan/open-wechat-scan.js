// 微信扫码授权：手机解锁并登录微信后运行，扫码由用户完成。
var Config = {
  wechatPackage: 'com.tencent.mm',
  allowButtonId: 'ioo',
  pageTimeout: 10000,
  pollInterval: 300
};

// 控制执行状态；暂停立即生效，超时只计算未暂停的时间。
var Control = (function () {
  var paused = threads.atomic(0);
  var stopped = threads.atomic(0);
  var lock = threads.lock();
  var pausedSince = 0;
  var pausedTotal = 0;

  function isPaused() {
    return Number(paused.get()) === 1;
  }

  function isStopped() {
    return Number(stopped.get()) === 1;
  }

  function toggle() {
    lock.lock();
    try {
      var next = isPaused() ? 0 : 1;
      if (next === 1) pausedSince = Date.now();
      else pausedTotal += Date.now() - pausedSince;
      paused.set(next);
      return next === 1;
    } finally {
      lock.unlock();
    }
  }

  function activeNow() {
    lock.lock();
    try {
      var now = Date.now();
      return now - pausedTotal - (isPaused() ? now - pausedSince : 0);
    } finally {
      lock.unlock();
    }
  }

  function checkpoint() {
    while (isPaused() && !isStopped()) sleep(150);
    if (isStopped()) hamibot.exit();
  }

  function wait(ms) {
    var end = activeNow() + ms;
    while (activeNow() < end) {
      checkpoint();
      var part = Math.min(150, end - activeNow());
      if (part > 0) sleep(part);
    }
    checkpoint();
  }

  function runIfActive(action) {
    return isPaused() || isStopped() ? 'paused' : action();
  }

  function stop() { stopped.set(1); }

  return { isPaused: isPaused, isStopped: isStopped, toggle: toggle, activeNow: activeNow,
    checkpoint: checkpoint, wait: wait, runIfActive: runIfActive, stop: stop };
})();

// 只显示当前步骤；控制按钮始终由界面线程响应。
var Panel = (function () {
  var window = null;
  var status = '正在准备…';

  function render() {
    if (!window) return;
    var target = window;
    var paused = Control.isPaused();
    try {
      ui.run(function () {
        if (target !== window) return;
        target.pauseIcon.setText(paused ? '▶' : 'Ⅱ');
        target.pauseText.setText(paused ? '继续' : '暂停');
        target.statusText.setText(paused ? '已暂停' : status);
      });
    } catch (error) {
      // 悬浮窗关闭时可能仍有一次排队中的界面更新。
      if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    }
  }

  function show() {
    if (window) return;
    var created = null;
    try {
      created = floaty.window(
      <horizontal gravity="top">
        <vertical w="48dp">
          <frame w="48dp" h="46dp" bg="#e52c3d50" gravity="center">
            <text text="🤖" textSize="25sp" gravity="center" />
          </frame>
          <vertical id="pauseButton" w="48dp" h="48dp" bg="#e58c58d3" gravity="center" clickable="true">
            <text id="pauseIcon" text="Ⅱ" textSize="20sp" textColor="#ffffff" gravity="center" />
            <text id="pauseText" text="暂停" textSize="10sp" textColor="#ffffff" gravity="center" />
          </vertical>
          <vertical id="exitButton" w="48dp" h="48dp" bg="#e58b6545" gravity="center" clickable="true">
            <text text="×" textSize="23sp" textColor="#ffffff" gravity="center" />
            <text text="退出" textSize="10sp" textColor="#ffffff" gravity="center" />
          </vertical>
        </vertical>
        <frame w="160dp" h="46dp" padding="8" bg="#c9222a36" gravity="center_vertical">
          <text id="statusText" text="正在准备…" textSize="13sp" textColor="#ffe494" />
        </frame>
      </horizontal>
      );
      created.setAdjustEnabled(false);
      created.setPosition(0, Math.floor(device.height * 0.18));
      window = created;
      window.pauseButton.click(function () {
        Control.toggle();
        render();
      });
      window.exitButton.click(function () {
        Control.stop();
        hamibot.exit();
      });
      render();
    } catch (error) {
      window = null;
      if (created) {
        try { created.close(); } catch (closeError) {}
      }
      throw error;
    }
  }

  function setStatus(message) {
    status = message;
    render();
  }

  return { show: show, setStatus: setStatus };
})();

// 微信控件定位：只查询微信包，沿用已验证的按钮及授权条件。
var WeChat = (function () {
  var app = Config.wechatPackage;

  function label(value) {
    return text(value).packageName(app).findOnce() ||
      desc(value).packageName(app).findOnce();
  }

  function discover() {
    var top = Math.floor(device.height * 0.7);
    var node = text('发现').packageName(app)
      .boundsInside(0, top, device.width, device.height).findOnce() ||
      desc('发现').packageName(app)
        .boundsInside(0, top, device.width, device.height).findOnce();
    if (node) return node;
    node = label('发现');
    if (!node) return null;
    var y = node.bounds().centerY();
    return y >= device.height * 0.65 && y < device.height ? node : null;
  }

  function scan() {
    return label('扫一扫');
  }

  function hasText(value) {
    return !!(textContains(value).packageName(app).findOnce() ||
      descContains(value).packageName(app).findOnce());
  }

  function allow() {
    var node = id(app + ':id/' + Config.allowButtonId).packageName(app).findOnce() ||
      id(Config.allowButtonId).packageName(app).findOnce();
    if (node) return node;
    if (!hasText('微信服务商平台') || !hasText('昵称') ||
        !hasText('头像') || !label('拒绝')) return null;
    return label('允许');
  }

  function accessible() {
    try {
      return !!packageName(app).findOnce();
    } catch (error) {
      if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
      return false;
    }
  }

  function clickNode(node) {
    var current = node;
    for (var i = 0; current && i < 5; i++) {
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      var clickable = current.clickable();
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      if (clickable && current.click()) return 'clicked';
      current = current.parent();
    }
    var bounds = node.bounds();
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    return click(bounds.centerX(), bounds.centerY()) ? 'clicked' : 'failed';
  }

  return { discover: discover, scan: scan, allow: allow, accessible: accessible, clickNode: clickNode };
})();

// 查找与点击期间保持悬浮窗显示；读取控件临时失败时重试一次。
var Search = (function () {
  function run(query, click) {
    return Control.runIfActive(function () {
      var node;
      try {
        node = query();
      } catch (error) {
        if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
        return 'query-error';
      }
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      if (!node) return 'missing';
      if (!click) return 'found';
      try {
        return WeChat.clickNode(node);
      } catch (error) {
        if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
        return 'failed';
      }
    });
  }

  function probe(query, click) {
    Control.checkpoint();
    var result = run(query, click);
    if (result === 'query-error') {
      Control.wait(100);
      result = run(query, click);
    }
    return result === 'query-error' ? 'error' : result;
  }

  function waitFor(query, timeout, click) {
    var start = Control.activeNow();
    while (timeout === null || Control.activeNow() - start < timeout) {
      Control.checkpoint();
      var result = probe(query, click);
      if (result === 'found' || result === 'clicked' || result === 'failed' || result === 'error') return result;
      var part = timeout === null ? Config.pollInterval :
        Math.min(Config.pollInterval, timeout - (Control.activeNow() - start));
      if (part <= 0) break;
      Control.wait(part);
    }
    return 'timeout';
  }

  return { probe: probe, waitFor: waitFor };
})();

function waitBetweenSteps() {
  Control.wait(2000 + Math.floor(Math.random() * 1001));
}

function finish(message) {
  Panel.setStatus(message);
  toast(message);
  Control.wait(5000);
}

function run() {
  try {
    Panel.show();
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    // 未能提供暂停/退出控件时，不继续执行自动操作。
    try { console.show(); } catch (consoleError) {}
    console.error('悬浮窗创建失败：' + error);
    toast('悬浮窗创建失败：' + String(error).slice(0, 80));
    sleep(10000);
    return;
  }
  Panel.setStatus('正在启动微信…');
  auto.waitFor();
  Control.checkpoint();
  try {
    // 只查询微信包中的控件，避免进度窗影响当前窗口判断。
    auto.setWindowFilter(function () { return true; });
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
  }
  while (true) {
    Control.checkpoint();
    var needsLaunch = !WeChat.accessible();
    if (Control.isPaused()) continue;
    var started = Control.runIfActive(function () {
      if (Control.isPaused()) return 'paused';
      if (needsLaunch) launchApp('微信');
      return 'ready';
    });
    if (started !== 'paused') break;
  }
  waitBetweenSteps();

  Panel.setStatus('正在进入发现…');
  var discoverResult = Search.waitFor(WeChat.discover, Config.pageTimeout, true);
  if (discoverResult !== 'clicked') {
    finish(discoverResult === 'error' ? '读取微信界面失败' :
      (discoverResult === 'failed' ? '点击“发现”失败' : '未找到微信“发现”'));
    return;
  }
  waitBetweenSteps();

  Panel.setStatus('正在打开扫一扫…');
  var scanResult = Search.waitFor(WeChat.scan, Config.pageTimeout, true);
  if (scanResult !== 'clicked') {
    finish(scanResult === 'error' ? '读取微信界面失败' :
      (scanResult === 'failed' ? '点击“扫一扫”失败' : '未找到微信“扫一扫”'));
    return;
  }
  waitBetweenSteps();

  while (true) {
    Panel.setStatus('等待扫码授权…');
    if (Search.waitFor(WeChat.allow, null, false) !== 'found') {
      finish('读取授权页面失败');
      return;
    }
    Panel.setStatus('正在点击允许…');
    waitBetweenSteps();
    var result = Search.probe(WeChat.allow, true);
    if (result === 'paused' || result === 'missing') continue;
    if (result !== 'clicked') {
      finish('点击“允许”失败');
      return;
    }
    break;
  }

  Panel.setStatus('正在检查授权结果…');
  waitBetweenSteps();
  var remains;
  do {
    Control.checkpoint();
    remains = Search.probe(WeChat.allow, false);
  } while (remains === 'paused');
  if (remains === 'error' || remains === 'failed') finish('无法确认授权，请检查');
  else finish(remains === 'found' ? '允许按钮仍在，请检查' : '已点击允许，请确认结果');
}

run();

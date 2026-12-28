// 微信扫码授权：手机解锁并登录微信后运行，扫码由用户完成。
var Config = {
  wechatPackage: 'com.tencent.mm',
  allowButtonId: 'ioo',
  // scan：自动识别扫码授权类型；switch：切换账号。
  action: 'scan',
  pageTimeout: 10000,
  mcnPageTimeout: 60000,
  pollInterval: 300,
  switchTimeout: 120000,
  maxSettingsSwipes: 6,
  maxBackSteps: 12,
  maxForegroundRetries: 5
};
// 在 Hamibot 脚本配置中可用 action 覆盖默认流程。
if (hamibot.env && hamibot.env.action) Config.action = String(hamibot.env.action);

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
      created = floaty.rawWindow(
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

  // 短暂收起窗口，并在操作结束、暂停或异常时恢复。
  function withHidden(action) {
    var target = window;
    if (!target) throw new Error('悬浮窗不存在');
    try {
      ui.run(function () {
        target.setTouchable(false);
        target.setSize(0, 0);
      });
      // 给窗口布局变更留出生效时间；暂停时不在隐藏状态中等待。
      sleep(150);
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      var result = action();
      sleep(100);
      return result;
    } finally {
      try {
        ui.run(function () {
          target.setSize(-2, -2);
          target.setTouchable(true);
        });
      } catch (error) {
        Control.stop();
        toast('悬浮窗恢复失败，脚本已停止');
        hamibot.exit();
        throw error;
      }
    }
  }

  return { show: show, setStatus: setStatus, withHidden: withHidden };
})();

// 微信控件定位：只查询微信包，沿用已验证的按钮及授权条件。
var WeChat = (function () {
  var app = Config.wechatPackage;

  function label(value) {
    return text(value).packageName(app).findOnce() ||
      desc(value).packageName(app).findOnce();
  }

  function bottomTab(value) {
    var top = Math.floor(device.height * 0.7);
    var node = text(value).packageName(app)
      .boundsInside(0, top, device.width, device.height).findOnce() ||
      desc(value).packageName(app)
        .boundsInside(0, top, device.width, device.height).findOnce();
    if (node) return node;
    node = label(value);
    if (!node) return null;
    var y = node.bounds().centerY();
    return y >= device.height * 0.65 && y < device.height ? node : null;
  }

  function discover() { return bottomTab('发现'); }
  function me() { return bottomTab('我'); }
  function settings() { return label('设置'); }
  function settingsReady() { return label('账号与安全') || label('通用') || label('切换账号'); }
  function switchAccountEntry() { return label('切换账号'); }

  function scan() {
    return label('扫一扫');
  }

  // 使用布局分析生成的选择器；右侧的账号类型文字对应已有账号。
  function firstMcnAccount() {
    var node = className('android.widget.TextView').text('MCN账号').packageName(app).findOnce();
    if (!node) return null;
    var rect = node.bounds();
    return rect.bottom > rect.top && rect.right > rect.left &&
      rect.centerY() > 0 && rect.centerY() < device.height &&
      rect.centerX() >= device.width * 0.55 && rect.centerX() < device.width ? node : null;
  }

  function expired() { return hasText('二维码已失效'); }
  function mcnPage() {
    return !expired() && (hasText('轻触头像登录机构管理平台') ||
      (hasText('轻触头像') && hasText('登录机构管理平台')) ||
      (hasText('创建新MCN账号') && hasText('取消登录')) || !!firstMcnAccount());
  }
  function mcnLogin() { return mcnPage() ? firstMcnAccount() : null; }
  function mcnDone() {
    if (expired()) return null;
    // 与布局分析生成的选择器保持一致，不额外限制控件包名。
    var node = id('pil').findOnce(), parentError = null;
    if (node) {
      try {
        var parent = node.parent();
        if (parent) return parent;
      } catch (error) {
        if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
        parentError = error;
      }
    }
    // 仅在“已登录”页面用文字兜底，避免误点其他页面的“完成”。
    if (hasText('已登录')) {
      var done = label('完成');
      if (done) return done;
    }
    if (parentError) throw parentError;
    return null;
  }
  function mcnDoneOrExpired() { return expired() || mcnDone(); }

  function hasText(value) {
    return !!(textContains(value).packageName(app).findOnce() ||
      descContains(value).packageName(app).findOnce());
  }

  function currentAccountMarker() {
    return textContains('当前使用').packageName(app).findOnce() ||
      descContains('当前使用').packageName(app).findOnce();
  }

  function containsLabel(node, value) {
    var own = String(node.text() || '') + ' ' + String(node.desc() || '');
    return own.indexOf(value) >= 0 || !node.findByText(value).empty();
  }

  // 优先点击同一行可访问的头像；头像不可访问时按截图中账号类型的位置计算。
  function clickMcnAccount(node) {
    var marker = node.bounds(), markerY = marker.centerY();
    var types = ['android.widget.ImageView', 'android.widget.Image'];
    var avatar = null, bestDistance = device.height;
    try {
      var row = node.parent();
      for (var depth = 0; row && depth < 5; depth++, row = row.parent()) {
        var rowBounds = row.bounds();
        if (rowBounds.bottom - rowBounds.top > device.height * 0.18) break;
        if (rowBounds.right - rowBounds.left < device.width * 0.4) continue;
        for (var i = 0; i < types.length; i++) {
          var images = row.find(className(types[i]).packageName(app));
          for (var j = 0; j < images.size(); j++) {
            var image = images.get(j), rect = image.bounds();
            var width = rect.right - rect.left, height = rect.bottom - rect.top;
            var distance = Math.abs(rect.centerY() - markerY);
            if (width <= 0 || height <= 0 || rect.centerX() <= 0 ||
                rect.centerY() <= 0 || rect.centerY() >= device.height || width > device.width * 0.35 ||
                height > device.height * 0.15 || rect.centerX() >= device.width * 0.45 ||
                rect.centerX() >= marker.centerX() || distance > device.height * 0.06) continue;
            if (distance < bestDistance) { avatar = image; bestDistance = distance; }
          }
        }
        if (avatar) break;
      }
    } catch (error) {
      if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
      // 某些微信页面的父控件或子控件无法读取时，使用账号标记位置点击头像。
      avatar = null;
    }
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    if (avatar) {
      var clickable, avatarBounds;
      try {
        clickable = avatar.clickable();
        avatarBounds = avatar.bounds();
      } catch (error) {
        if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
        avatar = null;
      }
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      if (avatar) {
        if (clickable && avatar.click()) return 'clicked';
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        return click(avatarBounds.centerX(), avatarBounds.centerY()) ? 'clicked' : 'failed';
      }
    }
    var markerWidth = marker.right - marker.left, markerHeight = marker.bottom - marker.top;
    if (markerY < device.height * 0.15 || markerY > device.height * 0.65 ||
        (marker.centerX() < device.width * 0.55 &&
          !(markerWidth >= device.width * 0.45 && markerHeight <= device.height * 0.22))) return 'failed';
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    return click(Math.floor(device.width * 0.15), markerY) ? 'clicked' : 'failed';
  }

  function isAccountRow(node) {
    var forbidden = ['当前使用', '添加账号', '添加帐号', '其他账号', '其他帐号', '登录', '退出'];
    for (var i = 0; i < forbidden.length; i++) {
      if (containsLabel(node, forbidden[i])) return false;
    }
    var images = node.find(className('android.widget.ImageView').packageName(app));
    var texts = node.find(className('android.widget.TextView').packageName(app));
    if (images.empty()) return false;
    for (var j = 0; j < texts.size(); j++) {
      var textNode = texts.get(j);
      if (String(textNode.text() || textNode.desc() || '').trim()) return true;
    }
    return false;
  }

  // 只接受“当前使用”账号行下方、同级且形状相近的账号行。
  function accountBelowCurrent() {
    var marker = currentAccountMarker();
    if (!marker) return null;
    var current = marker;
    for (var depth = 0; current && depth < 8; depth++) {
      var parent = current.parent();
      if (!parent) break;
      var bounds = current.bounds();
      var width = bounds.right - bounds.left;
      var height = bounds.bottom - bounds.top;
      if (width >= device.width * 0.45 && height >= device.height * 0.025 && height <= device.height * 0.35) {
        var nearest = null, nearestTop = device.height + 1, ambiguous = false;
        for (var i = 0; i < parent.childCount(); i++) {
          var candidate = parent.child(i);
          if (!candidate) continue;
          var rect = candidate.bounds();
          var candidateHeight = rect.bottom - rect.top;
          if (rect.top < bounds.bottom || rect.bottom > device.height || rect.top < 0 ||
              rect.right - rect.left < device.width * 0.45 ||
              Math.abs(rect.left - bounds.left) > device.width * 0.12 ||
              candidateHeight < height * 0.5 || candidateHeight > height * 2 ||
              String(candidate.className()) !== String(current.className())) continue;
          if (rect.top < nearestTop) {
            nearest = candidate;
            nearestTop = rect.top;
            ambiguous = false;
          } else if (rect.top === nearestTop) {
            ambiguous = true;
          }
        }
        if (nearest) return !ambiguous && isAccountRow(nearest) ? nearest : null;
      }
      current = parent;
    }
    return null;
  }

  function clickAccountRow(node) {
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    var clickable = node.clickable();
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    if (clickable && node.click()) return 'clicked';
    var bounds = node.bounds();
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    return click(bounds.centerX(), bounds.centerY()) ? 'clicked' : 'failed';
  }

  function homeReady() {
    if (currentAccountMarker()) return false;
    return !!(bottomTab('微信') && bottomTab('通讯录') && bottomTab('发现') && bottomTab('我'));
  }

  function allow() {
    var node = id(app + ':id/' + Config.allowButtonId).packageName(app).findOnce() ||
      id(Config.allowButtonId).packageName(app).findOnce();
    if (node) return node;
    if (!hasText('微信服务商平台') || !hasText('昵称') ||
        !hasText('头像') || !label('拒绝')) return null;
    return label('允许');
  }

  // 微信内部 ID 可能复用；机构登录页不能按“允许”的 ID 误点。
  function providerAllow() {
    return expired() || mcnPage() ? null : allow();
  }

  // 只使用处于活跃或焦点状态的应用窗口，避免悬浮窗或后台微信干扰。
  function foregroundPackage() {
    var active = null, focused = null, activeConflict = false, focusedConflict = false;
    var activeUnknown = false, focusedUnknown = false;
    var windows = auto.windows || [];
    for (var i = 0; i < windows.length; i++) {
      var window = windows[i];
      if (!window || window.getType() !== 1) continue; // TYPE_APPLICATION
      var isActive = window.isActive(), isFocused = window.isFocused();
      if (!isActive && !isFocused) continue;
      var root = window.getRoot();
      var name = root && root.getPackageName();
      if (!name) {
        if (isActive) activeUnknown = true;
        if (isFocused) focusedUnknown = true;
        continue;
      }
      name = String(name);
      if (isActive) {
        if (active && active !== name) activeConflict = true;
        active = name;
      }
      if (isFocused) {
        if (focused && focused !== name) focusedConflict = true;
        focused = name;
      }
    }
    if (activeConflict || activeUnknown) return null;
    if (active) return active;
    if (focusedConflict || focusedUnknown) return null;
    if (focused) return focused;

    // 活跃根节点只能用于确认仍在微信；其他包可能来自悬浮窗。
    var activeRoot = auto.rootInActiveWindow;
    var rootName = activeRoot && activeRoot.packageName();
    return rootName && String(rootName) === app ? app : null;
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

  return { discover: discover, me: me, settings: settings, settingsReady: settingsReady,
    switchAccountEntry: switchAccountEntry, currentAccountMarker: currentAccountMarker,
    accountBelowCurrent: accountBelowCurrent, clickAccountRow: clickAccountRow,
    homeReady: homeReady, scan: scan, allow: allow, providerAllow: providerAllow,
    expired: expired, foregroundPackage: foregroundPackage,
    mcnPage: mcnPage, mcnLogin: mcnLogin, clickMcnAccount: clickMcnAccount,
    mcnDone: mcnDone, mcnDoneOrExpired: mcnDoneOrExpired,
    accessible: accessible, clickNode: clickNode };
})();

// 点击前收起悬浮窗并重新定位控件；读取控件临时失败时重试一次。
var Search = (function () {
  var lastError = '';

  function noteError(error) { lastError = String(error); }
  function errorMessage(prefix) {
    return lastError ? prefix + '：' + lastError.replace(/\s+/g, ' ').slice(0, 80) : prefix;
  }

  function run(query, click, clicker) {
    return Control.runIfActive(function () {
      var node;
      try {
        node = query();
      } catch (error) {
        if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
        noteError(error);
        return 'query-error';
      }
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      if (!node) return 'missing';
      if (!click) return 'found';
      try {
        return Panel.withHidden(function () {
          try {
            node = query();
          } catch (error) {
            if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
            noteError(error);
            return 'query-error';
          }
          if (Control.isPaused() || Control.isStopped()) return 'paused';
          if (!node) return 'missing';
          return (clicker || WeChat.clickNode)(node);
        });
      } catch (error) {
        if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
        noteError(error);
        return 'failed';
      }
    });
  }

  function probe(query, click, clicker) {
    Control.checkpoint();
    lastError = '';
    var result = run(query, click, clicker);
    if (result === 'query-error') {
      Control.wait(100);
      result = run(query, click, clicker);
    }
    if ((result === 'query-error' || result === 'failed') && lastError) {
      console.error('控件操作失败：' + lastError);
    }
    return result === 'query-error' ? 'error' : result;
  }

  function waitFor(query, timeout, click, clicker) {
    var start = Control.activeNow();
    while (timeout === null || Control.activeNow() - start < timeout) {
      Control.checkpoint();
      var result = probe(query, click, clicker);
      if (result === 'found' || result === 'clicked' || result === 'failed' || result === 'error') return result;
      var part = timeout === null ? Config.pollInterval :
        Math.min(Config.pollInterval, timeout - (Control.activeNow() - start));
      if (part <= 0) break;
      Control.wait(part);
    }
    return 'timeout';
  }

  return { probe: probe, waitFor: waitFor, errorMessage: errorMessage };
})();

function waitBetweenSteps() {
  Control.wait(2000 + Math.floor(Math.random() * 1001));
}

function finish(message) {
  Panel.setStatus(message);
  toast(message);
  Control.wait(5000);
}

function openWeChat() {
  Panel.setStatus('正在启动微信…');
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
}

// 两种授权流程共用打开微信扫一扫的步骤。
function openWeChatScanner() {
  openWeChat();
  Panel.setStatus('正在进入发现…');
  var discoverResult = Search.waitFor(WeChat.discover, Config.pageTimeout, true);
  if (discoverResult !== 'clicked') {
    return { ok: false, message: discoverResult === 'error' ? '读取微信界面失败' :
      (discoverResult === 'failed' ? '点击“发现”失败' : '未找到微信“发现”') };
  }
  waitBetweenSteps();

  Panel.setStatus('正在打开扫一扫…');
  var scanResult = Search.waitFor(WeChat.scan, Config.pageTimeout, true);
  if (scanResult !== 'clicked') {
    return { ok: false, message: scanResult === 'error' ? '读取微信界面失败' :
      (scanResult === 'failed' ? '点击“扫一扫”失败' : '未找到微信“扫一扫”') };
  }
  waitBetweenSteps();
  return { ok: true };
}

// 每次返回前都确认微信是前台应用，避免继续操作其他应用。
function exitWeChatAfterExpired() {
  Panel.setStatus('二维码已失效，正在退出微信…');
  var steps = 0, unknown = 0;
  while (true) {
    Control.checkpoint();
    var result;
    try {
      result = Panel.withHidden(function () {
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        var foreground;
        try {
          foreground = WeChat.foregroundPackage();
        } catch (error) {
          if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
          return 'unknown';
        }
        if (!foreground) return 'unknown';
        if (foreground !== Config.wechatPackage) return 'exited';
        if (steps >= Config.maxBackSteps) return 'limit';
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        return back() ? 'back' : 'failed';
      });
    } catch (error) {
      if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
      return { ok: false, message: '二维码已失效，无法判断微信状态' };
    }
    if (result === 'paused') continue;
    if (result === 'exited') return { ok: false, message: '二维码已失效，已退出微信' };
    if (result === 'limit') return { ok: false, message: '二维码已失效，未能退出微信' };
    if (result === 'failed') return { ok: false, message: '二维码已失效，返回操作失败' };
    if (result === 'unknown') {
      if (++unknown >= Config.maxForegroundRetries) {
        return { ok: false, message: '二维码已失效，无法确认当前应用' };
      }
      Control.wait(Config.pollInterval);
      continue;
    }
    unknown = 0;
    steps++;
    waitBetweenSteps();
  }
}

// 根据扫码后出现的控件自动选择授权流程。
function scanAuthorization() {
  var scanner = openWeChatScanner();
  if (!scanner.ok) return scanner;
  Panel.setStatus('等待扫码授权…');
  while (true) {
    var expired = Search.probe(WeChat.expired, false);
    if (expired === 'found') return exitWeChatAfterExpired();
    if (expired === 'error' || expired === 'failed') return { ok: false, message: Search.errorMessage('读取失效提示失败') };
    if (expired === 'paused') continue;

    var mcnReady = Search.probe(WeChat.mcnLogin, false);
    if (mcnReady === 'error' || mcnReady === 'failed') {
      return { ok: false, message: Search.errorMessage('读取 MCN 账号失败') };
    }
    if (mcnReady === 'paused') continue;
    if (mcnReady === 'found') {
      Panel.setStatus('正在点击第一个 MCN 账号…');
      waitBetweenSteps();
      var login = Search.probe(WeChat.mcnLogin, true, WeChat.clickMcnAccount);
      if (login === 'paused' || login === 'missing') {
        Panel.setStatus('等待扫码授权…');
        continue;
      }
      if (login !== 'clicked') return { ok: false, message: Search.errorMessage('点击 MCN 账号失败') };
      return finishMcnAuthorization();
    }

    var mcnPage = Search.probe(WeChat.mcnPage, false);
    if (mcnPage === 'error' || mcnPage === 'failed') return { ok: false, message: Search.errorMessage('识别机构页面失败') };
    if (mcnPage === 'paused') continue;
    if (mcnPage === 'found') {
      Panel.setStatus('等待 MCN 账号…');
      Control.wait(Config.pollInterval);
      continue;
    }

    var allowReady = Search.probe(WeChat.providerAllow, false);
    if (allowReady === 'error' || allowReady === 'failed') {
      return { ok: false, message: '读取授权页面失败' };
    }
    if (allowReady === 'paused') continue;
    if (allowReady !== 'found') {
      Control.wait(Config.pollInterval);
      continue;
    }

    Panel.setStatus('正在点击允许…');
    waitBetweenSteps();
    var result = Search.probe(WeChat.providerAllow, true);
    if (result === 'paused' || result === 'missing') {
      Panel.setStatus('等待扫码授权…');
      continue;
    }
    if (result !== 'clicked') {
      return { ok: false, message: '点击“允许”失败' };
    }
    break;
  }

  Panel.setStatus('正在检查授权结果…');
  waitBetweenSteps();
  var expired;
  do {
    expired = Search.probe(WeChat.expired, false);
  } while (expired === 'paused');
  if (expired === 'found') return exitWeChatAfterExpired();
  if (expired === 'error' || expired === 'failed') return { ok: false, message: '无法确认授权，请检查' };
  var remains;
  do {
    Control.checkpoint();
    remains = Search.probe(WeChat.allow, false);
  } while (remains === 'paused');
  if (remains === 'error' || remains === 'failed') return { ok: false, message: '无法确认授权，请检查' };
  return remains === 'found' ? { ok: false, message: '允许按钮仍在，请检查' } :
    { ok: true, message: '已点击允许，请确认结果' };
}

// MCN 机构登录后等待并点击“完成”控件的父节点。
function finishMcnAuthorization() {
  Panel.setStatus('等待“完成”…');
  var start = Control.activeNow();
  while (Control.activeNow() - start < Config.mcnPageTimeout) {
    var remaining = Config.mcnPageTimeout - (Control.activeNow() - start);
    var ready = Search.waitFor(WeChat.mcnDoneOrExpired, remaining, false);
    if (ready !== 'found') return { ok: false, message: ready === 'error' ?
      Search.errorMessage('读取“完成”失败') : '未找到“完成”，请检查' };
    var expired = Search.probe(WeChat.expired, false);
    if (expired === 'found') return exitWeChatAfterExpired();
    if (expired === 'error' || expired === 'failed') return { ok: false, message: '读取扫码页面失败' };
    if (expired === 'paused') continue;
    waitBetweenSteps();
    Panel.setStatus('正在点击“完成”…');
    var done = Search.probe(WeChat.mcnDone, true);
    if (done === 'paused' || done === 'missing') {
      Panel.setStatus('等待“完成”…');
      continue;
    }
    if (done !== 'clicked') return { ok: false, message: Search.errorMessage('点击“完成”失败') };
    return { ok: true, message: '已点击“完成”，请确认结果' };
  }
  return { ok: false, message: '未找到“完成”，请检查' };
}

function switchEntryInSettings() {
  var swipes = 0;
  while (swipes <= Config.maxSettingsSwipes) {
    var found = Search.probe(WeChat.switchAccountEntry, false);
    if (found === 'found') return 'found';
    if (found === 'error' || found === 'failed') return 'error';
    if (found === 'paused') continue;
    if (swipes === Config.maxSettingsSwipes) break;

    var moved;
    try {
      moved = Control.runIfActive(function () {
        if (!WeChat.settings()) return 'missing-page';
        return Panel.withHidden(function () {
          if (Control.isPaused() || Control.isStopped()) return 'paused';
          if (!WeChat.settings()) return 'missing-page';
          var x = Math.floor(device.width * 0.8);
          return swipe(x, Math.floor(device.height * 0.78), x,
            Math.floor(device.height * 0.32), 600) ? 'swiped' : 'failed';
        });
      });
    } catch (error) {
      if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
      return 'error';
    }
    if (moved === 'paused') continue;
    if (moved !== 'swiped') return 'error';
    swipes++;
    waitBetweenSteps();
  }
  return 'timeout';
}

function waitForWeChatHome() {
  var start = Control.activeNow();
  var consecutive = 0;
  while (Control.activeNow() - start < Config.switchTimeout) {
    Control.checkpoint();
    var result = Search.probe(WeChat.homeReady, false);
    if (result === 'error' || result === 'failed') return 'error';
    if (result === 'found') {
      consecutive++;
      if (consecutive >= 2) return 'found';
    } else {
      consecutive = 0;
    }
    Control.wait(500);
  }
  return 'timeout';
}

// 选择“当前使用”账号下方的账号，并等待微信首页稳定出现。
function switchWeChatAccount() {
  openWeChat();
  Panel.setStatus('正在打开“我”…');
  if (Search.waitFor(WeChat.me, Config.pageTimeout, true) !== 'clicked') {
    return { ok: false, message: '未能打开微信“我”' };
  }
  waitBetweenSteps();

  Panel.setStatus('正在打开设置…');
  if (Search.waitFor(WeChat.settings, Config.pageTimeout, true) !== 'clicked') {
    return { ok: false, message: '未能打开微信设置' };
  }
  waitBetweenSteps();
  if (Search.waitFor(WeChat.settingsReady, Config.pageTimeout, false) !== 'found') {
    return { ok: false, message: '未识别到微信设置页' };
  }

  Panel.setStatus('正在查找切换账号…');
  if (switchEntryInSettings() !== 'found' ||
      Search.waitFor(WeChat.switchAccountEntry, Config.pageTimeout, true) !== 'clicked') {
    return { ok: false, message: '未能打开切换账号' };
  }
  waitBetweenSteps();
  if (Search.waitFor(WeChat.currentAccountMarker, Config.pageTimeout, false) !== 'found') {
    return { ok: false, message: '未找到当前使用账号' };
  }

  Panel.setStatus('正在选择下方账号…');
  var accountResult = Search.waitFor(WeChat.accountBelowCurrent, Config.pageTimeout, true, WeChat.clickAccountRow);
  if (accountResult !== 'clicked') {
    return { ok: false, message: accountResult === 'failed' ? '点击账号失败，请检查悬浮窗' :
      (accountResult === 'error' ? '读取账号列表失败' : '未找到明确的下方账号') };
  }
  waitBetweenSteps();
  Panel.setStatus('等待切换到微信首页…');
  var homeResult = waitForWeChatHome();
  if (homeResult !== 'found') {
    return { ok: false, message: homeResult === 'error' ? '读取微信首页失败' : '未返回首页，请检查微信验证' };
  }
  return { ok: true, message: '已返回微信首页，请确认账号' };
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
  var result;
  if (Config.action === 'switch') {
    result = switchWeChatAccount();
  } else if (Config.action === 'scan' || Config.action === 'mcn') {
    result = scanAuthorization();
  } else {
    result = { ok: false, message: '不支持的执行模式' };
  }
  finish(result.message);
}

run();

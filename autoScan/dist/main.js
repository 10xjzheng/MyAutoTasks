// 由 build.js 生成，请修改源文件后重新构建。
(function () {
  var modules = {};
  var cache = {};
  // 来源：wechat.js
  modules["wechat"] = function (module, exports, require) {
// 微信扫码授权：手机解锁并登录微信后运行，扫码由用户完成。
function randInt(min, max) {
  var low = Math.floor(min), high = Math.floor(max);
  if (high <= low) return low;
  return low + Math.floor(Math.random() * (high - low + 1));
}

// 标准正态随机数（Box-Muller 变换），供对数正态等待与落点偏移使用。
function gaussRandom() {
  var u = Math.max(Math.random(), 1e-6), v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// 对数正态采样并按 [min, max] 钳制：多数落在中位数附近，偶尔拉出长尾，更接近人工节奏。
function logNormal(median, sigma, min, max) {
  var value = median * Math.exp(sigma * gaussRandom());
  return Math.max(min, Math.min(max, Math.round(value)));
}

var Config = {
  wechatPackage: 'com.tencent.mm',
  allowButtonId: 'ioo',
  pageTimeout: 10000,
  mcnPageTimeout: 60000,
  enterprisePageTimeout: 15000, // 等待“请选择本次授权的企业”页出现的最长时间
  homePollInterval: 1000, // 切号后等待首页的轮询间隔
  homePollJitter: 800,
  switchTimeout: 120000,
  maxSettingsSwipes: 6,
  maxBackSteps: 12,
  maxForegroundRetries: 5
};

// 轮询间隔：对数正态（中位数约 0.95s，钳制 0.6–1.8s）；ticks 越大退避越久（上限约 3.4s），避免高频固定轮询。
function pollDelay(ticks) {
  var delay = logNormal(950, 0.28, 600, 1800);
  if (ticks > 0) delay += Math.min(ticks * 200, 1800) + randInt(0, 200);
  return delay;
}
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

// 触摸事件人类化：随机落点、随机按压时长、随机停顿，滑动走贝塞尔弧线。
var Touch = (function () {
  var TAP_JITTER = 6;      // 落点偏移最大半径 6px
  var EDGE_INSET = 10;     // 距控件边缘的最小内缩
  var SWIPE_JITTER = 6;    // 滑动起止点最大偏移 ±6px
  var anchors = {};        // 控件锚点缓存：同一控件多次点击都围绕固定锚点微调

  function randInt(min, max) {
    var low = Math.floor(min), high = Math.floor(max);
    if (high <= low) return low;
    return low + Math.floor(Math.random() * (high - low + 1));
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function screenX(x) { return clamp(Math.round(x), 1, device.width - 2); }
  function screenY(y) { return clamp(Math.round(y), 1, device.height - 2); }

  // 锚点：控件中心附近的小随机偏移（±15% 尺寸，最多 ±20px），按控件矩形缓存。
  function anchorFor(bounds) {
    var width = bounds.right - bounds.left;
    var height = bounds.bottom - bounds.top;
    var key = [bounds.left, bounds.top, bounds.right, bounds.bottom].join(',');
    var anchor = anchors[key];
    if (!anchor) {
      if (Object.keys(anchors).length > 64) anchors = {};
      var insetX = Math.min(EDGE_INSET, Math.floor(width * 0.25));
      var insetY = Math.min(EDGE_INSET, Math.floor(height * 0.25));
      var spanX = Math.min(20, Math.floor(width * 0.15));
      var spanY = Math.min(20, Math.floor(height * 0.15));
      anchor = {
        x: clamp(bounds.centerX() + randInt(-spanX, spanX), bounds.left + insetX, bounds.right - insetX),
        y: clamp(bounds.centerY() + randInt(-spanY, spanY), bounds.top + insetY, bounds.bottom - insetY)
      };
      anchors[key] = anchor;
    }
    return anchor;
  }

  // 落点集中在锚点附近（二维高斯，半径钳制 ≤6px），并保持在控件矩形内，不再均匀撒满整个控件。
  function pointIn(bounds) {
    var width = bounds.right - bounds.left;
    var height = bounds.bottom - bounds.top;
    if (!(width > 0) || !(height > 0)) return null;
    var anchor = anchorFor(bounds);
    var dx = gaussRandom() * 2.5, dy = gaussRandom() * 2.5;
    var radius = Math.sqrt(dx * dx + dy * dy);
    if (radius > TAP_JITTER) { dx = dx * TAP_JITTER / radius; dy = dy * TAP_JITTER / radius; }
    return {
      x: clamp(Math.round(anchor.x + dx), bounds.left, bounds.right - 1),
      y: clamp(Math.round(anchor.y + dy), bounds.top, bounds.bottom - 1)
    };
  }

  // 停顿片刻后以随机按压时长轻触，避免每次都瞬间精准命中控件中心。
  function tapAt(x, y) {
    Control.wait(randInt(150, 450));
    if (Control.isPaused() || Control.isStopped()) return false;
    return press(screenX(x), screenY(y), randInt(60, 180));
  }

  function tap(x, y) {
    return tapAt(x + randInt(-TAP_JITTER, TAP_JITTER), y + randInt(-TAP_JITTER, TAP_JITTER));
  }

  function tapBounds(bounds) {
    var point = pointIn(bounds);
    if (!point) return tapAt(bounds.centerX(), bounds.centerY());
    return tapAt(point.x, point.y);
  }

  // 起止点、时长和弧线随机抖动；沿二次贝塞尔曲线滑动，速度先加速后减速（钟形速度曲线），
  // 比匀速或纯减速更接近真实手指滑动。
  function swipe(x1, y1, x2, y2, duration) {
    var sx = screenX(x1 + randInt(-SWIPE_JITTER, SWIPE_JITTER));
    var sy = screenY(y1 + randInt(-SWIPE_JITTER, SWIPE_JITTER));
    var ex = screenX(x2 + randInt(-SWIPE_JITTER, SWIPE_JITTER));
    var ey = screenY(y2 + randInt(-SWIPE_JITTER, SWIPE_JITTER));
    var dx = ex - sx, dy = ey - sy;
    var length = Math.sqrt(dx * dx + dy * dy) || 1;
    var bend = (Math.random() < 0.5 ? -1 : 1) * length * (0.02 + Math.random() * 0.04);
    var cx = (sx + ex) / 2 - dy / length * bend;
    var cy = (sy + ey) / 2 + dx / length * bend;
    var total = Math.round(duration * (0.85 + Math.random() * 0.35));
    var points = [];
    for (var i = 0; i <= 8; i++) {
      var u = i / 8;
      var t = u * u * (3 - 2 * u);   // smoothstep 缓入缓出
      var x = (1 - t) * (1 - t) * sx + 2 * (1 - t) * t * cx + t * t * ex;
      var y = (1 - t) * (1 - t) * sy + 2 * (1 - t) * t * cy + t * t * ey;
      points.push([screenX(x), screenY(y)]);
    }
    Control.wait(randInt(200, 500));
    if (Control.isPaused() || Control.isStopped()) return false;
    var args = [total];
    for (var j = 0; j < points.length; j++) args.push(points[j]);
    return gesture.apply(null, args);
  }

  // 左滑返回：从屏幕左边缘向右滑一小段，模拟系统返回手势（替代点击“完成”）。
  function edgeBack() {
    var startX = randInt(1, 5);
    var startY = randInt(Math.floor(device.height * 0.45), Math.floor(device.height * 0.65));
    var endX = Math.floor(device.width * (0.35 + Math.random() * 0.15));
    var endY = startY + randInt(-40, 40);
    var bias = randInt(-12, 12);
    var duration = randInt(220, 420);
    var points = [];
    for (var i = 0; i <= 6; i++) {
      var u = i / 6;
      var x = startX + (endX - startX) * u;
      var y = startY + (endY - startY) * u + Math.sin(u * Math.PI) * bias;
      points.push([screenX(x), screenY(y)]);
    }
    Control.wait(randInt(150, 450));
    if (Control.isPaused() || Control.isStopped()) return false;
    var args = [duration];
    for (var j = 0; j < points.length; j++) args.push(points[j]);
    return gesture.apply(null, args);
  }

  return { tap: tap, tapBounds: tapBounds, swipe: swipe, edgeBack: edgeBack };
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
          <frame id="dragIcon" w="48dp" h="46dp" bg="#e52c3d50" gravity="center">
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
        <frame id="statusBar" w="160dp" h="46dp" padding="8" bg="#c9222a36" gravity="center_vertical">
          <text id="statusText" text="正在准备…" textSize="13sp" textColor="#ffe494" />
        </frame>
      </horizontal>
      );
      var currentY = Math.floor(device.height * 0.18);
      created.setPosition(0, currentY);
      window = created;
      window.pauseButton.click(function () {
        Control.toggle();
        render();
      });
      window.exitButton.click(function () {
        Control.stop();
        hamibot.exit();
      });
      // 按住机器人图标或状态文字区域可上下拖动浮窗，位置限制在屏幕内（x 固定贴左边）。
      var dragStartY = 0, dragWindowY = 0;
      function bindVerticalDrag(view) {
        if (!view || typeof view.setOnTouchListener !== 'function') return;
        view.setOnTouchListener(function (ignored, event) {
          try {
            var action = event.getAction();
            if (action === 0) {          // ACTION_DOWN：记录起点
              dragStartY = event.getRawY();
              dragWindowY = currentY;
            } else if (action === 2) {   // ACTION_MOVE：仅上下移动并钳制在屏幕内
              var height = typeof created.getHeight === 'function' ? created.getHeight() : 0;
              var maxY = height > 0 ? Math.max(0, device.height - height) : Math.max(0, device.height - 1);
              currentY = Math.max(0, Math.min(maxY, Math.round(dragWindowY + event.getRawY() - dragStartY)));
              created.setPosition(0, currentY);
            }
          } catch (error) {}
          return true;
        });
      }
      bindVerticalDrag(window.dragIcon);
      bindVerticalDrag(window.statusBar);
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
      // 给窗口布局变更留出生效时间（随机化）；暂停时不在隐藏状态中等待。
      sleep(randInt(150, 320));
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      var result = action();
      sleep(randInt(100, 240));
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

  // 风控/拦截提示关键词：命中即应停止流程，不重试。
  var RISK_KEYWORDS = ['环境异常', '操作过于频繁', '操作频繁', '账号异常', '存在安全风险', '已被限制'];
  function riskText() {
    for (var i = 0; i < RISK_KEYWORDS.length; i++) {
      var keyword = RISK_KEYWORDS[i];
      if (textContains(keyword).packageName(app).findOnce() ||
          descContains(keyword).packageName(app).findOnce()) return keyword;
    }
    return '';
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
      var clickable = false, avatarBounds;
      try {
        avatarBounds = avatar.bounds();
        clickable = avatar.clickable();
      } catch (error) {
        if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
        avatar = null;
      }
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      if (avatar) {
        // 优先物理触摸（带落点/时长抖动），失败再退回无障碍注入点击。
        if (Touch.tapBounds(avatarBounds)) return 'clicked';
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        if (clickable && avatar.click()) return 'clicked';
        return 'failed';
      }
    }
    var markerWidth = marker.right - marker.left, markerHeight = marker.bottom - marker.top;
    if (markerY < device.height * 0.15 || markerY > device.height * 0.65 ||
        (marker.centerX() < device.width * 0.55 &&
          !(markerWidth >= device.width * 0.45 && markerHeight <= device.height * 0.22))) return 'failed';
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    return Touch.tap(Math.floor(device.width * 0.15), markerY) ? 'clicked' : 'failed';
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
    var bounds = node.bounds();
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    // 优先物理触摸，失败再退回控件点击。
    if (Touch.tapBounds(bounds)) return 'clicked';
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    var clickable = node.clickable();
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    return clickable && node.click() ? 'clicked' : 'failed';
  }

  function homeReady() {
    if (currentAccountMarker()) return false;
    return !!(bottomTab('微信') && bottomTab('通讯录') && bottomTab('发现') && bottomTab('我'));
  }

  // 只判断活跃窗口的底部导航，避免后台微信首页被误认为当前页面。
  function activeHomeReady() {
    var root = auto.rootInActiveWindow;
    var top = Math.floor(device.height * 0.7);
    var tabs = ['微信', '通讯录', '发现', '我'];
    var found = 0;
    if (root && String(root.packageName() || '') === app) {
      if (typeof root.childCount === 'function' && root.childCount() === 0) return null;
      for (var i = 0; i < tabs.length; i++) {
        var tab = root.findOne(text(tabs[i]).packageName(app).boundsInside(0, top, device.width, device.height)) ||
          root.findOne(desc(tabs[i]).packageName(app).boundsInside(0, top, device.width, device.height));
        if (!tab) {
          tab = root.findOne(text(tabs[i]).packageName(app)) || root.findOne(desc(tabs[i]).packageName(app));
          if (tab) {
            var centerY = tab.bounds().centerY();
            if (centerY < device.height * 0.65 || centerY >= device.height) tab = null;
          }
        }
        if (tab) found++;
      }
      return found === tabs.length ? true : found > 0 ? null : false;
    }

    // 悬浮窗可能暂时成为活跃根节点；改查处于焦点的微信应用窗口。
    var windows = auto.windows || [], active = null, focused = null;
    for (var j = 0; j < windows.length; j++) {
      var window = windows[j];
      if (!window || window.getType() !== 1 || (!window.isActive() && !window.isFocused())) continue;
      var nativeRoot = window.getRoot(), name = nativeRoot && nativeRoot.getPackageName();
      if (!name || String(name) !== app) continue;
      if (window.isActive()) {
        if (active) return null;
        active = nativeRoot;
      }
      if (window.isFocused()) {
        if (focused) return null;
        focused = nativeRoot;
      }
    }
    var appRoot = active || focused;
    if (!appRoot || typeof appRoot.findAccessibilityNodeInfosByText !== 'function') return null;
    if (typeof appRoot.getChildCount === 'function' && appRoot.getChildCount() === 0) return null;
    for (var k = 0; k < tabs.length; k++) {
      var nodes = appRoot.findAccessibilityNodeInfosByText(tabs[k]);
      for (var n = 0; nodes && n < nodes.size(); n++) {
        var node = nodes.get(n);
        if (String(node.getText() || '') !== tabs[k] && String(node.getContentDescription() || '') !== tabs[k]) continue;
        var bounds = new android.graphics.Rect();
        node.getBoundsInScreen(bounds);
        var centerY = Math.floor((bounds.top + bounds.bottom) / 2);
        if ((bounds.left >= 0 && bounds.top >= top && bounds.right <= device.width && bounds.bottom <= device.height) ||
            (centerY >= device.height * 0.65 && centerY < device.height)) {
          found++;
          break;
        }
      }
    }
    return found === tabs.length ? true : found > 0 ? null : false;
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

  // 企业选择页：出现在点击“允许”之后，标题为“请选择本次授权的企业”。
  function enterprisePage() {
    return hasText('请选择本次授权的企业');
  }

  // 企业选择页中按关键字查找选项（企业简称或全称包含关键字），只接受屏幕内的控件。
  function enterpriseOption(keyword) {
    if (!keyword || !enterprisePage()) return null;
    var queries = [textContains(keyword), descContains(keyword)];
    for (var q = 0; q < queries.length; q++) {
      var nodes = queries[q].packageName(app).find();
      for (var i = 0; i < nodes.size(); i++) {
        var node = nodes.get(i);
        if (!node) continue;
        var rect = node.bounds();
        if (rect.right <= rect.left || rect.bottom <= rect.top || rect.centerX() <= 0 ||
            rect.centerX() >= device.width || rect.centerY() <= 0 || rect.centerY() >= device.height) continue;
        return node;
      }
    }
    return null;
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
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    var bounds = node.bounds();
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    // 统一走带抖动的物理触摸；失败时再沿父节点找可点击控件兜底。
    if (Touch.tapBounds(bounds)) return 'clicked';
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    var current = node;
    for (var i = 0; current && i < 5; i++) {
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      var clickable = current.clickable();
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      if (clickable && current.click()) return 'clicked';
      current = current.parent();
    }
    return 'failed';
  }

  return { discover: discover, me: me, settings: settings, settingsReady: settingsReady,
    switchAccountEntry: switchAccountEntry, currentAccountMarker: currentAccountMarker,
    accountBelowCurrent: accountBelowCurrent, clickAccountRow: clickAccountRow,
    homeReady: homeReady, activeHomeReady: activeHomeReady, scan: scan, allow: allow, providerAllow: providerAllow,
    enterprisePage: enterprisePage, enterpriseOption: enterpriseOption,
    expired: expired, foregroundPackage: foregroundPackage,
    mcnPage: mcnPage, mcnLogin: mcnLogin, clickMcnAccount: clickMcnAccount,
    mcnDone: mcnDone, mcnDoneOrExpired: mcnDoneOrExpired,
    riskText: riskText,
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
      // 读取失败后的重试也带随机间隔，避免固定间隔的规律。
      Control.wait(randInt(200, 500));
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
      var part = timeout === null ? pollDelay() :
        Math.min(pollDelay(), timeout - (Control.activeNow() - start));
      if (part <= 0) break;
      Control.wait(part);
    }
    return 'timeout';
  }

  return { probe: probe, waitFor: waitFor, errorMessage: errorMessage };
})();

// 步骤间停顿：对数正态分布（中位数 3.5s，钳制 2.2–15s），大多数在 2–5s，偶发“走神”长尾。
function waitBetweenSteps() {
  Control.wait(logNormal(3500, 0.4, 2200, 15000));
}

function finish(message) {
  Panel.setStatus(message);
  toast(message);
  Control.wait(4500 + randInt(0, 2500));
}

// 每轮开始前恢复到微信首页；只在确认微信位于前台时执行返回。
function openWeChat() {
  Panel.setStatus('正在准备微信首页…');
  var backSteps = 0, launched = false, waitStart = null;
  while (true) {
    Control.checkpoint();
    var state;
    try {
      state = Panel.withHidden(function () {
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        var foreground, atHome;
        try {
          foreground = WeChat.foregroundPackage();
          if (!foreground) return 'unknown';
          if (foreground !== Config.wechatPackage) return 'other';
          atHome = WeChat.activeHomeReady();
        } catch (error) {
          if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
          return 'unknown';
        }
        if (atHome === null) return 'unknown';
        if (atHome) return 'home';
        if (backSteps >= Config.maxBackSteps) return 'limit';
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        return back() ? 'back' : 'failed';
      });
    } catch (error) {
      if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
      return { ok: false, code: 'WECHAT_HOME_ERROR', message: '无法读取微信首页状态' };
    }
    if (state === 'paused') continue;
    if (state === 'home') {
      if (!launched && backSteps === 0) waitBetweenSteps();
      return { ok: true };
    }
    if (state === 'limit') return { ok: false, code: 'WECHAT_HOME_ERROR', message: '未能返回微信首页' };
    if (state === 'failed') return { ok: false, code: 'WECHAT_HOME_ERROR', message: '返回微信首页失败' };
    if (state === 'back') {
      backSteps++;
      waitStart = null;
      waitBetweenSteps();
      continue;
    }
    if (!launched) {
      var started = Control.runIfActive(function () {
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        launchApp('微信');
        return 'started';
      });
      if (started === 'paused') continue;
      launched = true;
      waitBetweenSteps();
      waitStart = Control.activeNow();
      continue;
    }
    if (waitStart === null) waitStart = Control.activeNow();
    if (Control.activeNow() - waitStart >= Config.pageTimeout) {
      return { ok: false, code: 'WECHAT_HOME_ERROR', message: state === 'other' ?
        '微信未进入前台' : '无法确认微信首页，请检查无障碍服务' };
    }
    Control.wait(pollDelay());
  }
}

// 两种授权流程共用打开微信扫一扫的步骤。
function openWeChatScanner() {
  var home = openWeChat();
  if (!home.ok) return home;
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
      return { ok: false, code: 'QR_EXPIRED', message: '二维码已失效，无法判断微信状态' };
    }
    if (result === 'paused') continue;
    if (result === 'exited') return { ok: false, code: 'QR_EXPIRED', message: '二维码已失效，已退出微信' };
    if (result === 'limit') return { ok: false, code: 'QR_EXPIRED', message: '二维码已失效，未能退出微信' };
    if (result === 'failed') return { ok: false, code: 'QR_EXPIRED', message: '二维码已失效，返回操作失败' };
    if (result === 'unknown') {
      if (++unknown >= Config.maxForegroundRetries) {
        return { ok: false, code: 'QR_EXPIRED', message: '二维码已失效，无法确认当前应用' };
      }
      Control.wait(pollDelay());
      continue;
    }
    unknown = 0;
    steps++;
    waitBetweenSteps();
  }
}

// 等待期间的风控提示探测：命中返回关键词，否则返回空串。
function detectRiskForWait() {
  try {
    return WeChat.riskText();
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    return '';
  }
}

// 根据扫码后出现的控件自动选择授权流程。
function scanAuthorization() {
  var scanner = openWeChatScanner();
  if (!scanner.ok) return scanner;
  Panel.setStatus('等待扫码授权…');
  var idleTicks = 0; // 等待页空转计数：用于退避与周期性风控探测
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
      // 页面出现后先停顿一下再操作，避免“秒点”。
      Control.wait(randInt(2000, 5000));
      waitBetweenSteps();
      var login = Search.probe(WeChat.mcnLogin, true, WeChat.clickMcnAccount);
      if (login === 'paused' || login === 'missing') {
        Panel.setStatus('等待扫码授权…');
        continue;
      }
      if (login !== 'clicked') return { ok: false, message: Search.errorMessage('点击 MCN 账号失败') };
      return finishMcnAuthorization();
    }

    // 去掉了单独的 mcnPage 探测：providerAllow 内部已有同样的页面守卫，减少一次整树查询。
    var allowReady = Search.probe(WeChat.providerAllow, false);
    if (allowReady === 'error' || allowReady === 'failed') {
      return { ok: false, message: '读取授权页面失败' };
    }
    if (allowReady === 'paused') continue;
    if (allowReady !== 'found') {
      idleTicks++;
      // 每 3 轮空闲探测一次风控提示，命中立即停止（不重试）。
      if (idleTicks % 3 === 0) {
        var risk = detectRiskForWait();
        if (risk) return { ok: false, code: 'RISK_PAGE', message: '微信出现风险提示（' + risk + '），已停止' };
      }
      Control.wait(pollDelay(idleTicks));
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
    // 分段等待（最长 5s 一片），每片结束后做一次风控提示探测。
    var ready = Search.waitFor(WeChat.mcnDoneOrExpired, Math.min(remaining, 5000), false);
    if (ready === 'timeout') {
      var risk = detectRiskForWait();
      if (risk) return { ok: false, code: 'RISK_PAGE', message: '微信出现风险提示（' + risk + '），已停止' };
      continue;
    }
    if (ready !== 'found') return { ok: false, message: ready === 'error' ?
      Search.errorMessage('读取“完成”失败') : '未找到“完成”，请检查' };
    var expired = Search.probe(WeChat.expired, false);
    if (expired === 'found') return exitWeChatAfterExpired();
    if (expired === 'error' || expired === 'failed') return { ok: false, message: '读取扫码页面失败' };
    if (expired === 'paused') continue;
    waitBetweenSteps();
    Panel.setStatus('正在左滑返回…');
    var backed;
    try {
      backed = Control.runIfActive(function () {
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        return Panel.withHidden(function () {
          if (Control.isPaused() || Control.isStopped()) return 'paused';
          // 不再点击“完成”，改为左滑返回手势，更接近人工操作。
          return Touch.edgeBack() ? 'swiped' : 'failed';
        });
      });
    } catch (error) {
      if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
      return { ok: false, message: '左滑返回失败：' + String(error).replace(/\s+/g, ' ').slice(0, 80) };
    }
    if (backed === 'paused') {
      Panel.setStatus('等待“完成”…');
      continue;
    }
    if (backed !== 'swiped') return { ok: false, message: '左滑返回失败' };
    return { ok: true, message: '已左滑返回，请确认结果' };
  }
  return { ok: false, message: '未找到“完成”，请检查' };
}

// “允许”后若后端返回需要选择企业：按当前任务对应的关键字，在“请选择本次授权的企业”页点选。
function selectEnterprise(keyword) {
  if (!keyword) return { ok: false, message: '当前任务未配置对应企业' };
  Panel.setStatus('等待选择企业…');
  var query = function () { return WeChat.enterpriseOption(keyword); };
  var start = Control.activeNow(), ticks = 0;
  while (true) {
    var ready = Search.probe(query, false);
    if (ready === 'error') return { ok: false, message: Search.errorMessage('读取企业列表失败') };
    if (ready === 'paused') continue;
    if (ready === 'found') break;
    if (Control.activeNow() - start >= Config.enterprisePageTimeout) {
      var riskAtEnd = detectRiskForWait();
      return riskAtEnd ?
        { ok: false, code: 'RISK_PAGE', message: '微信出现风险提示（' + riskAtEnd + '），已停止' } :
        { ok: false, message: '未找到企业选项“' + keyword + '”' };
    }
    ticks++;
    // 等待页面出现期间同样周期性探测风控提示，命中立即停止。
    if (ticks % 3 === 0) {
      var risk = detectRiskForWait();
      if (risk) return { ok: false, code: 'RISK_PAGE', message: '微信出现风险提示（' + risk + '），已停止' };
    }
    Control.wait(pollDelay(ticks));
  }
  Panel.setStatus('正在选择企业…');
  waitBetweenSteps();
  var picked = Search.probe(query, true);
  if (picked === 'paused' || picked === 'missing') return { ok: false, message: '企业选项已消失' };
  if (picked !== 'clicked') {
    return { ok: false, message: picked === 'error' ? Search.errorMessage('读取企业选项失败') : '点击企业选项失败' };
  }
  waitBetweenSteps();
  return { ok: true, message: '已选择企业“' + keyword + '”' };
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
          // 起点、终点与时长随机化：右侧栏中下部向上滑到中上部。
          var x = Math.floor(device.width * (0.6 + Math.random() * 0.25));
          var y1 = Math.floor(device.height * (0.72 + Math.random() * 0.12));
          var y2 = Math.floor(device.height * (0.28 + Math.random() * 0.1));
          return Touch.swipe(x + randInt(-30, 30), y1, x, y2, randInt(560, 760)) ? 'swiped' : 'failed';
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
    Control.wait(Config.homePollInterval + randInt(0, Config.homePollJitter));
  }
  return 'timeout';
}

// 选择“当前使用”账号下方的账号，并等待微信首页稳定出现。
function switchWeChatAccount() {
  var home = openWeChat();
  if (!home.ok) return home;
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
  return { ok: true, identityVerified: false, message: '已返回微信首页，请确认账号' };
}

var initialized = false;

// 入口只调用一次；引入模块时不会启动微信或创建悬浮窗。
function init() {
  if (initialized) return { ok: true };
  try {
    Panel.show();
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    try { console.show(); } catch (consoleError) {}
    console.error('悬浮窗创建失败：' + error);
    toast('悬浮窗创建失败：' + String(error).slice(0, 80));
    var panelError = new Error('悬浮窗创建失败：' + String(error).slice(0, 80));
    panelError.code = 'PANEL_ERROR';
    throw panelError;
  }
  Panel.setStatus('等待无障碍服务…');
  try {
    auto.waitFor();
    Control.checkpoint();
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    var accessibilityError = new Error('无障碍服务不可用：' + String(error).slice(0, 80));
    accessibilityError.code = 'ACCESSIBILITY_ERROR';
    throw accessibilityError;
  }
  try {
    // 搜索所有窗口，再通过控件包名与页面条件定位微信。
    auto.setWindowFilter(function () { return true; });
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
  }
  initialized = true;
  return { ok: true };
}

module.exports = {
  init: init,
  scanAuthorization: scanAuthorization,
  selectEnterprise: selectEnterprise,
  switchWeChatAccount: switchWeChatAccount,
  setStatus: Panel.setStatus,
  checkpoint: Control.checkpoint,
  wait: Control.wait,
  activeNow: Control.activeNow,
  isPaused: Control.isPaused,
  isStopped: Control.isStopped,
  finish: finish
};

  };
  // 来源：scan-api.js
  modules["scan-api"] = function (module, exports, require) {
// wxScan 接口适配：只负责一次请求与响应校验，不编排流程，也不自动重试。
var DEFAULT_BASE_URL = 'http://10.11.29.19:3100/wxScan';
var DEFAULT_TIMEOUT_MS = 45000;
var TYPES = {
  MCN_MINGYUAN_DATA_COLLECT: true,
  PARTNER_MINGYUAN_DATA_COLLECT: true,
  PARTNER_CHENGGUO_DATA_COLLECT: true,
  MCN_MINGYUAN_PUBLISH_VIDEO: true
};
var STATUSES = {
  WAITING_SCAN: false,
  SCANNED: false,
  NEED_SELECT_ENTERPRISE: false,
  EXPIRED: true,
  CONFIRMED: true,
  ACCOUNT_MISMATCH: true,
  FAILED: true,
  SUPERSEDED: true
};

function failure(code, message, retryable, outcomeUnknown, extras) {
  var result = { ok: false, code: code, message: message,
    retryable: !!retryable, outcomeUnknown: !!outcomeUnknown };
  if (extras) {
    for (var key in extras) {
      if (Object.prototype.hasOwnProperty.call(extras, key)) result[key] = extras[key];
    }
  }
  return result;
}

function validBaseUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  var match = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?(\/[^?#\s\\]*)?$/i.exec(value);
  if (!match || (match[3] && (Number(match[3]) < 1 || Number(match[3]) > 65535))) return null;
  var path = match[4] || '';
  if (/(^|\/)\.{1,2}(\/|$)/.test(path)) return null;
  return value.replace(/\/+$/, '');
}

function normalizeTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS;
  if (typeof value !== 'number' || !isFinite(value)) return null;
  value = Math.floor(value);
  return value >= 1 && value <= 2147483647 ? value : null;
}

// Hamibot 文档未定义单次请求的 timeout 选项。在线程中使用 Android 原生
// HttpURLConnection，并以 join 限制整个调用时间；超时后中断并异步断开连接。
function defaultTransport() {
  return {
    request: function (method, url, body, timeoutMs) {
      var state = { connection: null, response: null, error: null, finishedAt: null };
      var done = threads.atomic(0), cancelled = threads.atomic(0);
      var deadline = Date.now() + timeoutMs;
      var worker = threads.start(function () {
        var connection = null, writer = null, reader = null;
        try {
          if (Number(cancelled.get()) === 1) return;
          connection = new java.net.URL(url).openConnection();
          state.connection = connection;
          connection.setRequestMethod(method);
          connection.setConnectTimeout(timeoutMs);
          connection.setReadTimeout(timeoutMs);
          connection.setUseCaches(false);
          connection.setInstanceFollowRedirects(false);
          connection.setRequestProperty('Accept', 'application/json');
          if (method === 'POST') {
            if (Number(cancelled.get()) === 1) return;
            connection.setDoOutput(true);
            connection.setRequestProperty('Content-Type', 'application/json; charset=utf-8');
            writer = new java.io.OutputStreamWriter(connection.getOutputStream(), 'UTF-8');
            if (Number(cancelled.get()) === 1) return;
            writer.write(JSON.stringify(body));
            writer.flush();
            writer.close();
            writer = null;
          }
          var status = Number(connection.getResponseCode());
          var input = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
          var buffer = new java.lang.StringBuilder();
          if (input) {
            reader = new java.io.BufferedReader(new java.io.InputStreamReader(input, 'UTF-8'));
            var line;
            while ((line = reader.readLine()) !== null) buffer.append(line);
          }
          state.response = { statusCode: status, body: String(buffer.toString()) };
        } catch (error) {
          state.error = String(error);
        } finally {
          try { if (writer) writer.close(); } catch (ignoreWriter) {}
          try { if (reader) reader.close(); } catch (ignoreReader) {}
          try { if (connection) connection.disconnect(); } catch (ignoreConnection) {}
          state.finishedAt = Date.now();
          done.set(1);
        }
      });

      try {
        var remaining = deadline - Date.now();
        // join(0) 表示无限等待，期限已到时不能调用。
        if (remaining > 0) worker.join(remaining);
      } catch (error) {
        cancelled.set(1);
        try { worker.interrupt(); } catch (ignoreInterrupt) {}
        throw error;
      }
      if (Number(done.get()) !== 1 || state.finishedAt > deadline) {
        cancelled.set(1);
        try { worker.interrupt(); } catch (ignoreInterrupt) {}
        // disconnect 可能等待底层网络，不在编排线程中阻塞。
        var connection = state.connection;
        if (connection) {
          try { threads.start(function () { try { connection.disconnect(); } catch (ignoreDisconnect) {} }); }
          catch (ignoreStart) {}
        }
        var timeout = new Error('HTTP request timed out');
        timeout.code = 'HTTP_TIMEOUT';
        throw timeout;
      }
      if (state.error) throw new Error(state.error);
      if (!state.response) throw new Error('HTTP response unavailable');
      return state.response;
    }
  };
}

function parseBody(body) {
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (error) { return null; }
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

function requestError(error, isStart) {
  var detail = String(error || '');
  var timedOut = (error && error.code === 'HTTP_TIMEOUT') || /timed?\s*out|timeout/i.test(detail);
  return failure(timedOut ? 'HTTP_TIMEOUT' : 'NETWORK_ERROR',
    timedOut ? '接口请求超时' : '接口连接失败', !isStart, isStart);
}

function validType(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TYPES, value);
}

function validStatus(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(STATUSES, value);
}

function create(options) {
  options = options || {};
  var baseUrl = validBaseUrl(options.baseUrl === undefined ? DEFAULT_BASE_URL : options.baseUrl);
  var transport = options.transport === undefined ? defaultTransport() : options.transport;
  var expectedTypes = Object.create(null);

  function request(method, path, body, timeoutMs) {
    if (!baseUrl) return failure('INVALID_BASE_URL', '接口地址无效', false, false);
    if (!transport || typeof transport.request !== 'function') {
      return failure('INVALID_TRANSPORT', '接口传输配置无效', false, false);
    }
    var timeout = normalizeTimeout(timeoutMs);
    if (timeout === null) return failure('INVALID_TIMEOUT', '接口请求超时时间无效', false, false);
    var isStart = method === 'POST';
    var response;
    try {
      response = transport.request(method, baseUrl + path, body, timeout);
    } catch (error) {
      if (/Interrupted/.test(String(error))) throw error;
      return requestError(error, isStart);
    }
    var httpStatus = response && Number(response.statusCode);
    if (!response || !isFinite(httpStatus) || httpStatus < 100 || httpStatus > 599 || Math.floor(httpStatus) !== httpStatus) {
      return failure('INVALID_RESPONSE', '接口响应无效', !isStart, isStart);
    }
    var data = parseBody(response.body);
    if (httpStatus !== 200) {
      var code = data && typeof data.code === 'string' && /^[A-Z0-9_]+$/.test(data.code) ?
        data.code : 'HTTP_' + httpStatus;
      var message = data && typeof data.message === 'string' ? data.message.slice(0, 160) : '接口请求失败';
      return failure(code, message, !isStart && (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500),
        isStart && (httpStatus < 400 || httpStatus === 408 || httpStatus >= 500), { httpStatus: httpStatus });
    }
    if (!data) return failure('INVALID_RESPONSE', '接口响应不是有效 JSON 对象', !isStart, isStart);
    return { ok: true, data: data };
  }

  function start(type, timeoutMs) {
    if (!validType(type)) return failure('INVALID_TYPE', '不支持的扫码类型', false, false);
    var result = request('POST', '/api/agent/scan/start', { type: type, notify: true }, timeoutMs);
    if (!result.ok) return result;
    var data = result.data;
    if (typeof data.sessionId !== 'string' || !data.sessionId.trim() || data.type !== type ||
        data.status !== 'WAITING_SCAN' || (data.terminal !== undefined && data.terminal !== false)) {
      return failure('INVALID_RESPONSE', '发起扫码响应不完整或不匹配', false, true);
    }
    if (!data.notify || typeof data.notify.sent !== 'boolean') {
      return failure('NOTIFY_UNKNOWN', '无法确认二维码是否已发送', false, true, { sessionId: data.sessionId });
    }
    if (!data.notify.sent) {
      return failure('NOTIFY_FAILED', '二维码发送失败', false, false, { sessionId: data.sessionId });
    }
    expectedTypes[data.sessionId] = type;
    return result;
  }

  function getStatus(sessionId, timeoutMs) {
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 2048 || /[\x00-\x1f\x7f]/.test(sessionId)) {
      return failure('INVALID_SESSION_ID', '扫码会话 ID 无效', false, false);
    }
    var encoded;
    try {
      encoded = encodeURIComponent(sessionId);
      // 防止特殊 ID 被 URL 路径规范化为上级目录。
      if (sessionId === '.' || sessionId === '..') encoded = encoded.replace(/\./g, '%2E');
    } catch (error) {
      return failure('INVALID_SESSION_ID', '扫码会话 ID 无效', false, false);
    }
    var result = request('GET', '/api/agent/scan/' + encoded, null, timeoutMs);
    if (!result.ok) return result;
    var data = result.data;
    var knownType = expectedTypes[sessionId];
    if (data.sessionId !== sessionId || !validType(data.type) ||
        (knownType && knownType !== data.type) || !validStatus(data.status) ||
        (data.terminal !== undefined && data.terminal !== STATUSES[data.status])) {
      return failure('INVALID_RESPONSE', '扫码状态响应不完整或不匹配', false, false);
    }
    return result;
  }

  return { start: start, getStatus: getStatus };
}

exports.create = create;

  };
  // 来源：entry.js
  modules["entry"] = function (module, exports, require) {
// 按账号顺序编排四次扫码；只有接口 CONFIRMED 才视为授权成功。
// enterprise：后端返回 NEED_SELECT_ENTERPRISE 时，在微信“请选择本次授权的企业”页按该关键字点选。
var PLAN = [
  { type: 'MCN_MINGYUAN_DATA_COLLECT', label: 'MCN机构采集', enterprise: '明源' },
  { type: 'PARTNER_MINGYUAN_DATA_COLLECT', label: '服务商采集一', enterprise: '明源' },
  { type: 'PARTNER_CHENGGUO_DATA_COLLECT', label: '服务商采集二', enterprise: '橙果' },
  { type: 'MCN_MINGYUAN_PUBLISH_VIDEO', label: 'MCN机构发布', enterprise: '明源' }
];

function positive(value, fallback) {
  return typeof value === 'number' && isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function runPlan(deps, options) {
  options = options || {};
  var api = deps.api, wechat = deps.wechat;
  var now = deps.now || function () { return Date.now(); };
  var pollTimeout = positive(options.pollTimeoutMs, 60000);
  var pollInterval = positive(options.pollIntervalMs, 2000);
  var requestTimeout = positive(options.requestTimeoutMs, 45000);
  var startTimeout = positive(options.startTimeoutMs, 45000);
  var retryLimit = options.expiredRetries === 0 ? 0 : positive(options.expiredRetries, 1);
  var cooldownMin = options.cooldownMinMs === undefined ? 30000 : Math.max(0, Math.floor(Number(options.cooldownMinMs) || 0));
  var cooldownMax = options.cooldownMaxMs === undefined ? 90000 : Math.max(cooldownMin, Math.floor(Number(options.cooldownMaxMs) || 0));
  // 第 1 项后的首次冷却稍短（默认 20–60s），其余冷却仍 30–90s；显式传入冷却区间时统一按传入值。
  var firstCooldownMin = options.cooldownMinMs === undefined ? 20000 : cooldownMin;
  var firstCooldownMax = options.cooldownMaxMs === undefined ? 60000 : cooldownMax;
  var results = [], halted = false, haltMessage = '';

  // 两项扫码之间的随机冷却：拉长连续登录写操作的间隔，避免背靠背高频操作。
  function cooldownWait(min, max) {
    if (max <= 0) return;
    var ms = min + Math.floor(Math.random() * (max - min + 1));
    if (ms > 0) wechat.wait(ms);
  }

  // 二维码失效后重新发码前先停顿，避免立即重试的机械节奏。
  function retryDelay() {
    wechat.wait(8000 + Math.floor(Math.random() * 12000));
  }

  function progress(index, message) {
    wechat.setStatus((index + 1) + '/4 ' + PLAN[index].label + '：' + message);
  }

  function result(task, status, sessionId, attempts, message) {
    return { type: task.type, status: status, sessionId: sessionId || null,
      attempts: attempts, message: message || '' };
  }

  function poll(task, index, sessionId) {
    // 服务端长轮询可能耗时 25–35 秒；暂停期间也计入真实的一分钟。
    var deadline = now() + pollTimeout, lastStatus = '';
    var enterpriseChosen = false;
    while (true) {
      wechat.checkpoint();
      var remaining = deadline - now();
      if (remaining <= 0) return { status: 'TIMEOUT', message: '查询超时' };
      var response = api.getStatus(sessionId, Math.min(requestTimeout, remaining));
      wechat.checkpoint();
      remaining = deadline - now();
      if (remaining <= 0) return { status: 'TIMEOUT', message: '查询超时' };

      if (!response || !response.ok) {
        if (!response || !response.retryable) {
          return { status: 'STATUS_FAILED', message: response && response.message || '查询失败' };
        }
        progress(index, '查询暂不可用，继续等待');
      } else {
        var data = response.data || {};
        if (data.sessionId !== sessionId || data.type !== task.type) {
          return { status: 'STATUS_FAILED', message: '会话响应不匹配' };
        }
        var status = data.status;
        if (status !== lastStatus) {
          var labels = { WAITING_SCAN: '等待扫码', SCANNED: '等待确认',
            CONFIRMED: '授权已确认', EXPIRED: '二维码已失效',
            ACCOUNT_MISMATCH: '微信账号不匹配', FAILED: '授权失败',
            SUPERSEDED: '会话已失效', NEED_SELECT_ENTERPRISE: '需要选择企业' };
          progress(index, labels[status] || '未知状态');
          lastStatus = status;
        }
        if (status === 'CONFIRMED') return { status: 'CONFIRMED', message: '授权已确认' };
        if (status === 'EXPIRED') return { status: 'EXPIRED', message: '二维码已失效' };
        if (status === 'ACCOUNT_MISMATCH') return { status: status, message: '微信账号与目标不匹配' };
        if (status === 'FAILED' || status === 'SUPERSEDED') {
          return { status: status, message: '本次授权未完成' };
        }
        if (status === 'NEED_SELECT_ENTERPRISE') {
          // 后端要求选择企业：按当前任务对应的企业点选一次，选完刷新查询计时再等确认。
          if (!enterpriseChosen) {
            progress(index, '需要选择企业，正在选择' + (task.enterprise || '') + '…');
            var picked = wechat.selectEnterprise(task.enterprise);
            wechat.checkpoint();
            if (picked && picked.code === 'RISK_PAGE') {
              return { status: 'RISK_PAGE', message: picked.message || '微信出现风险提示' };
            }
            if (!picked || !picked.ok) {
              return { status: 'NEED_SELECT_ENTERPRISE', message: picked && picked.message || '需要选择企业' };
            }
            enterpriseChosen = true;
            // 人工点选耗时不计入查询预算：选完后重新给一轮完整的查询时间。
            deadline = now() + pollTimeout;
            progress(index, '已选择企业，等待授权确认');
          }
        } else if (status !== 'WAITING_SCAN' && status !== 'SCANNED') {
          return { status: 'STATUS_FAILED', message: '接口返回未知状态' };
        }
      }
      remaining = deadline - now();
      if (remaining <= 0) return { status: 'TIMEOUT', message: '查询超时' };
      wechat.wait(Math.min(pollInterval, remaining));
    }
  }

  function scanOne(task, index) {
    var attempts = 0, sessionId = null;
    while (attempts <= retryLimit) {
      wechat.checkpoint();
      attempts++;
      progress(index, attempts > 1 ? '失效后重新发码' : '请求发送二维码');
      var started = api.start(task.type, startTimeout);
      wechat.checkpoint();
      if (!started || !started.ok) {
        return result(task, 'START_FAILED', started && started.sessionId, attempts,
          started && started.outcomeUnknown ? '发码结果未知，请检查群消息' :
            (started && started.message || '请求二维码失败'));
      }
      var data = started.data || {};
      if (typeof data.sessionId !== 'string' || !data.sessionId.trim() || data.type !== task.type ||
          data.status !== 'WAITING_SCAN' || !data.notify || data.notify.sent !== true) {
        return result(task, 'START_FAILED', data.sessionId, attempts, '二维码发送未确认');
      }
      sessionId = data.sessionId;
      progress(index, '二维码已发群，准备扫码');
      var scanned = wechat.scanAuthorization();
      wechat.checkpoint();
      if (!scanned || !scanned.ok) {
        if (scanned && scanned.code === 'QR_EXPIRED') {
          if (attempts <= retryLimit) {
            retryDelay();
            continue;
          }
          return result(task, 'EXPIRED', sessionId, attempts, '二维码重试后仍失效');
        }
        // 微信出现风控提示时整条流程停止，不再继续发码或尝试。
        if (scanned && scanned.code === 'RISK_PAGE') {
          return result(task, 'RISK_PAGE', sessionId, attempts, scanned.message || '微信出现风险提示');
        }
        return result(task, 'SCAN_FAILED', sessionId, attempts,
          scanned && scanned.message || '微信扫码未完成');
      }
      progress(index, '扫码完成，查询授权状态');
      var state = poll(task, index, sessionId);
      if (state.status === 'EXPIRED' && attempts <= retryLimit) {
        retryDelay();
        continue;
      }
      return result(task, state.status, sessionId, attempts, state.message);
    }
    return result(task, 'EXPIRED', sessionId, attempts, '二维码重试后仍失效');
  }

  for (var i = 0; i < PLAN.length; i++) {
    wechat.checkpoint();
    if (i === 3) {
      wechat.setStatus('前三项结束，正在切换微信账号…');
      var switched = wechat.switchWeChatAccount();
      wechat.checkpoint();
      if (!switched || !switched.ok) {
        halted = true;
        haltMessage = switched && switched.message || '切换微信账号失败';
        wechat.setStatus('切换失败，结束流程');
        break;
      }
      // 切换函数只确认回到首页；账号身份以后端状态为准。
      wechat.setStatus('已返回首页，继续验证账号…');
    }
    var current = scanOne(PLAN[i], i);
    results.push(current);
    if (current.status === 'ACCOUNT_MISMATCH' || current.status === 'RISK_PAGE') {
      halted = true;
      haltMessage = current.message;
      wechat.setStatus(current.status === 'RISK_PAGE' ? '微信出现风险提示，结束流程' : '微信账号不匹配，结束流程');
      break;
    }
    if (current.status !== 'CONFIRMED') progress(i, current.message || '本项未完成');
    if (i < PLAN.length - 1) cooldownWait(i === 0 ? firstCooldownMin : cooldownMin,
      i === 0 ? firstCooldownMax : cooldownMax);
  }
  return { results: results, halted: halted, message: haltMessage };
}

function main() {
  var wechat = require('./wechat');
  var apiModule = require('./scan-api');
  var initialized = false;
  try {
    wechat.init();
    initialized = true;
    var env = typeof hamibot !== 'undefined' && hamibot.env ? hamibot.env : {};
    var options = env.apiBaseUrl ? { baseUrl: String(env.apiBaseUrl) } : {};
    var outcome = runPlan({ wechat: wechat, api: apiModule.create(options) });
    var confirmed = 0;
    for (var i = 0; i < outcome.results.length; i++) {
      if (outcome.results[i].status === 'CONFIRMED') confirmed++;
    }
    wechat.finish(outcome.halted ? '流程已停止：' + outcome.message : '流程结束，已确认 ' + confirmed + '/4');
  } catch (error) {
    if (wechat.isStopped() || /Interrupted/.test(String(error))) throw error;
    console.error('编排流程失败：' + error);
    if (initialized) wechat.finish('流程失败：' + String(error).slice(0, 60));
    else toast('流程初始化失败');
  }
}

module.exports = { main: main, runPlan: runPlan };

  };
  function load(id) {
    if (Object.prototype.hasOwnProperty.call(cache, id)) return cache[id].exports;
    if (!Object.prototype.hasOwnProperty.call(modules, id)) throw new Error("未知模块：" + id);
    var module = { exports: {} };
    cache[id] = module;
    try {
      modules[id](module, module.exports, localRequire);
    } catch (error) {
      delete cache[id];
      throw error;
    }
    return module.exports;
  }
  function localRequire(name) {
    if (name === "./wechat" || name === "./wechat.js") return load("wechat");
    if (name === "./scan-api" || name === "./scan-api.js") return load("scan-api");
    throw new Error("不支持的模块：" + name);
  }
  load("entry").main();
}());

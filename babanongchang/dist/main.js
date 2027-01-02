// 由 build.js 生成，请修改源文件后重新构建。
(function () {
  var modules = {};
  var cache = {};
  // 来源：ui.js
  modules["ui"] = function (module, exports, require) {
// 芭芭农场自动化基础模块：控制状态、悬浮窗、拟人化触摸、日志与通用查询。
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

// 步骤间停顿：随机 0.5–1.2s（对数正态，中位数约 0.8s，钳制在区间内）。
function waitBetweenSteps() {
  Control.wait(logNormal(800, 0.25, 500, 1200));
}

// 任务列表内的操作间隔：随机 0.5–1s（对数正态，中位数约 0.75s，钳制在区间内）。
function waitListStep() {
  Control.wait(logNormal(750, 0.2, 500, 1000));
}

// 触摸事件人类化：随机落点、随机按压时长、随机停顿，滑动走贝塞尔弧线。
var Touch = (function () {
  var TAP_JITTER = 6;      // 落点偏移最大半径 6px
  var EDGE_INSET = 10;     // 距控件边缘的最小内缩
  var SWIPE_JITTER = 6;    // 滑动起止点最大偏移 ±6px
  var anchors = {};        // 控件锚点缓存：同一控件多次点击都围绕固定锚点微调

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

  // 小控件：落点集中在锚点附近（二维高斯，半径钳制 ≤6px），并保持在控件矩形内。
  // 大块可点击区域（如商品卡片）：在卡片中部区域随机落点，避免每次点进详情都落在卡片正中附近。
  function pointIn(bounds) {
    var width = bounds.right - bounds.left;
    var height = bounds.bottom - bounds.top;
    if (!(width > 0) || !(height > 0)) return null;
    if (width >= device.width * 0.25 && height >= device.height * 0.1) {
      return {
        x: clamp(bounds.left + Math.round(width * (0.25 + Math.random() * 0.5)), bounds.left, bounds.right - 1),
        y: clamp(bounds.top + Math.round(height * (0.3 + Math.random() * 0.4)), bounds.top, bounds.bottom - 1)
      };
    }
    var anchor = anchorFor(bounds);
    var dx = gaussRandom() * 2.5, dy = gaussRandom() * 2.5;
    var radius = Math.sqrt(dx * dx + dy * dy);
    if (radius > TAP_JITTER) { dx = dx * TAP_JITTER / radius; dy = dy * TAP_JITTER / radius; }
    return {
      x: clamp(Math.round(anchor.x + dx), bounds.left, bounds.right - 1),
      y: clamp(Math.round(anchor.y + dy), bounds.top, bounds.bottom - 1)
    };
  }

  // 停顿片刻后以随机按压时长轻触，避免每次都瞬间精准命中控件中心；抬手后再短暂停顿。
  function tapAt(x, y) {
    Control.wait(randInt(150, 450));
    if (Control.isPaused() || Control.isStopped()) return false;
    var result = press(screenX(x), screenY(y), randInt(60, 180));
    if (result) Control.wait(randInt(120, 320));
    return result;
  }

  function tap(x, y) {
    return tapAt(x + randInt(-TAP_JITTER, TAP_JITTER), y + randInt(-TAP_JITTER, TAP_JITTER));
  }

  function tapBounds(bounds) {
    var point = pointIn(bounds);
    if (!point) return tapAt(bounds.centerX(), bounds.centerY());
    return tapAt(point.x, point.y);
  }

  // 起止点、时长和弧线随机抖动；沿二次贝塞尔曲线滑动，速度映射用 smoothstep（先加速后减速）。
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
    // 触点按下后随机原地停留 1–2 个步长（约占滑动时长 11%–20%，约 45–210ms），
    // 模拟手指先压住屏幕再滑动，而不是一触即走。
    var holdSteps = randInt(1, 2);
    for (var h = 0; h < holdSteps; h++) points.push([sx, sy]);
    for (var i = 0; i <= 8; i++) {
      var u = i / 8;
      var t = u * u * (3 - 2 * u);
      var x = (1 - t) * (1 - t) * sx + 2 * (1 - t) * t * cx + t * t * ex;
      var y = (1 - t) * (1 - t) * sy + 2 * (1 - t) * t * cy + t * t * ey;
      points.push([screenX(x), screenY(y)]);
    }
    Control.wait(randInt(200, 500));
    if (Control.isPaused() || Control.isStopped()) return false;
    var args = [total];
    for (var j = 0; j < points.length; j++) args.push(points[j]);
    var result = gesture.apply(null, args);
    // 滑动结束后短暂停顿，模拟手指抬起后页面惯性滚动/观察内容。
    if (result) Control.wait(randInt(160, 420));
    return result;
  }

  // 左滑返回：从屏幕左边缘向右滑一小段，模拟系统返回手势（替代裸 back()）。
  // 起止点/弧度/时长随机，速度用 smoothstep，滑动前后均有停顿，与上滑手势保持一致的拟人节奏。
  function edgeBack() {
    var startX = randInt(1, 5);
    var startY = randInt(Math.floor(device.height * 0.45), Math.floor(device.height * 0.65));
    var endX = Math.floor(device.width * (0.35 + Math.random() * 0.15));
    var endY = startY + randInt(-40, 40);
    var bias = randInt(-12, 12);
    var duration = clamp(Math.round(randInt(220, 400) * (0.9 + Math.random() * 0.2)), 200, 450);
    var points = [];
    // 按下后同样先原地停留 1–2 个步长（约 25–100ms），模拟手指压住屏幕再滑动。
    var holdSteps = randInt(1, 2);
    for (var h = 0; h < holdSteps; h++) points.push([screenX(startX), screenY(startY)]);
    for (var i = 0; i <= 6; i++) {
      var u = i / 6;
      var t = u * u * (3 - 2 * u);
      var x = startX + (endX - startX) * t;
      var y = startY + (endY - startY) * t + Math.sin(t * Math.PI) * bias;
      points.push([screenX(x), screenY(y)]);
    }
    Control.wait(randInt(150, 450));
    if (Control.isPaused() || Control.isStopped()) return false;
    var args = [duration];
    for (var j = 0; j < points.length; j++) args.push(points[j]);
    var result = gesture.apply(null, args);
    // 返回手势结束后短暂停顿，模拟页面返回动画/等待页面切换。
    if (result) Control.wait(randInt(160, 420));
    return result;
  }

  // 统一走带抖动的物理触摸；失败时再沿父节点找可点击控件兜底。
  function clickNode(node) {
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    var bounds = node.bounds();
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    if (tapBounds(bounds)) return 'clicked';
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    var current = node;
    for (var i = 0; current && i < 5; i++) {
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      var clickable = current.clickable();
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      if (clickable) {
        Control.wait(randInt(120, 300));
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        if (current.click()) return 'clicked';
      }
      current = current.parent();
    }
    return 'failed';
  }

  return { tap: tap, tapAt: tapAt, tapBounds: tapBounds, swipe: swipe, edgeBack: edgeBack, clickNode: clickNode };
})();

// 悬浮窗：只显示当前步骤；控制按钮始终由界面线程响应；操作控件时临时收起。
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
            if (action === 0) {
              dragStartY = event.getRawY();
              dragWindowY = currentY;
            } else if (action === 2) {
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

// 日志：控制台按时间戳输出，便于排查；step 同时更新悬浮窗状态。
var Log = (function () {
  function pad(value, width) {
    var text = String(value);
    while (text.length < width) text = '0' + text;
    return text;
  }

  function stamp() {
    var d = new Date();
    return pad(d.getHours(), 2) + ':' + pad(d.getMinutes(), 2) + ':' + pad(d.getSeconds(), 2) +
      '.' + pad(d.getMilliseconds(), 3);
  }

  function line(level, message) {
    try {
      console.log('[' + stamp() + '][' + level + '] ' + message);
    } catch (error) {}
  }

  return {
    info: function (message) { line('信息', message); },
    warn: function (message) { line('警告', message); },
    error: function (message) { line('错误', message); },
    step: function (title, detail) {
      setStatusQuietly(title);
      line('步骤', title + (detail ? ' | ' + detail : ''));
    }
  };
})();

// Panel 已声明，Log.step 通过此函数安全更新状态（窗口创建失败时忽略）。
function setStatusQuietly(message) {
  try { Panel.setStatus(message); } catch (error) {}
}

// 点击节点：先收起悬浮窗再物理触摸，失败沿父节点点击兜底。
function tapNode(node) {
  if (!node) return 'failed';
  if (Control.isPaused() || Control.isStopped()) return 'paused';
  try {
    return Panel.withHidden(function () {
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      return Touch.clickNode(node);
    });
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    Log.warn('点击控件失败：' + error);
    return 'failed';
  }
}

// 点击坐标：同样先收起悬浮窗。
function tapPoint(x, y) {
  if (Control.isPaused() || Control.isStopped()) return false;
  try {
    return Panel.withHidden(function () {
      if (Control.isPaused() || Control.isStopped()) return false;
      return Touch.tap(x, y);
    });
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    Log.warn('点击坐标失败：' + error);
    return false;
  }
}

// 通用查询封装：点击前收起悬浮窗并重新定位控件；读取控件临时失败时重试一次。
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
          return (clicker || Touch.clickNode)(node);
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

var initialized = false;

// 入口只调用一次；引入模块时不会创建悬浮窗。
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
    auto.setWindowFilter(function () { return true; });
  } catch (error) {
    if (Control.isStopped() || /Interrupted/.test(String(error))) throw error;
  }
  initialized = true;
  return { ok: true };
}

function finish(message) {
  Panel.setStatus(message);
  toast(message);
  Control.wait(4500 + randInt(0, 2500));
}

module.exports = {
  randInt: randInt,
  gaussRandom: gaussRandom,
  logNormal: logNormal,
  pollDelay: pollDelay,
  waitBetweenSteps: waitBetweenSteps,
  waitListStep: waitListStep,
  Control: Control,
  Touch: Touch,
  Panel: Panel,
  Log: Log,
  tapNode: tapNode,
  tapPoint: tapPoint,
  Search: Search,
  init: init,
  finish: finish
};

  };
  // 来源：farm.js
  modules["farm"] = function (module, exports, require) {
// 淘宝芭芭农场页面对象：页面识别、任务行读取、页面跳转与风控检测。
var ui = require('./ui');
var Control = ui.Control, Panel = ui.Panel, Touch = ui.Touch, Log = ui.Log, Search = ui.Search;
var randInt = ui.randInt, logNormal = ui.logNormal, pollDelay = ui.pollDelay, waitBetweenSteps = ui.waitBetweenSteps;

var Config = {
  appName: '淘宝',
  packageName: 'com.taobao.taobao',
  pageTimeout: 10000,     // 等待预期页面的超时：超过则退出淘宝重新进入
  maxBackSteps: 12,       // 最多返回步数
  maxEntryTaps: 3         // 最多点击入口次数
};
var PKG = Config.packageName;

// ---------- 基础查询 ----------

function count(nodes) {
  if (!nodes) return 0;
  if (typeof nodes.size === 'function') return nodes.size();
  return nodes.length || 0;
}

function at(nodes, index) {
  return typeof nodes.get === 'function' ? nodes.get(index) : nodes[index];
}

function list(nodes) {
  var out = [];
  for (var i = 0; i < count(nodes); i++) out.push(at(nodes, i));
  return out;
}

function fatal(error) {
  return Control.isStopped() || /Interrupted/.test(String(error)) ||
    (error && (error.code === 'RISK' || error.code === 'RATE_LIMIT'));
}

function visible(node) {
  if (!node) return false;
  var rect = node.bounds();
  return rect.right > rect.left && rect.bottom > rect.top;
}

// 多个候选文案合并为单个正则一次查询（text 优先，未命中再查 desc），避免逐词全树扫描。
function findTextOrDesc(pattern) {
  return textMatches(pattern).packageName(PKG).findOnce() ||
    descMatches(pattern).packageName(PKG).findOnce();
}

// ---------- 整屏文本快照 ----------
// 真机上每次全树控件查询都较慢；同一屏要判断多项时先取一次文案快照，
// 后续风控与页面识别都在内存中匹配，避免同一屏反复做全树扫描。
// 注意：全树扫描不能用 textMatches(/[\s\S]*/) 这类正则选择器——大信息流页节点极多时，
// 每次查询都会对每个节点走一次 Rhino 正则求值并新建 Java Matcher（注册 native allocation），
// 反复快照会把 Java 堆耗尽（OutOfMemoryError）。改用字面量包含选择器 textContains('')/
// descContains('')（Java String.contains，不走正则）取全部带文案节点。
var ALL_TEXT = '';

function collectTexts() {
  var out = [];
  function pull(query) {
    try {
      var nodes = list(query.packageName(PKG).find());
      for (var i = 0; i < nodes.length; i++) {
        var value = '';
        try { value = String(nodes[i].text() || ''); } catch (error) { value = ''; }
        if (value) out.push(value);
        var mark = '';
        try { mark = String(nodes[i].desc() || ''); } catch (error2) { mark = ''; }
        if (mark && mark !== value) out.push(mark);
      }
    } catch (error3) {
      if (fatal(error3)) throw error3;
    }
  }
  pull(textContains(ALL_TEXT));
  pull(descContains(ALL_TEXT));
  return out;
}

// 快照中任意文案包含任一关键字即返回该关键字（等效 textContains/descContains）。
function anyInclude(texts, needles) {
  for (var i = 0; i < texts.length; i++) {
    var value = texts[i];
    for (var j = 0; j < needles.length; j++) {
      if (value.indexOf(needles[j]) >= 0) return needles[j];
    }
  }
  return '';
}

// 快照中任意文案满足 predicate 即返回 true；predicate 用字符判断实现，不跑正则。
function anyTextMatches(texts, predicate) {
  for (var i = 0; i < texts.length; i++) {
    if (predicate(texts[i])) return true;
  }
  return false;
}

// ---------- 纯字符匹配（替代整屏快照上的正则） ----------
// 整屏快照包含成百上千条文案，在 Rhino 里对每条文案跑正则 .test() 都会新建 Java Matcher
// 并注册 native allocation；大信息流页反复快照同样会耗尽 Java 堆，这里统一用 charCode 判断。
function isDigitCode(code) { return code >= 48 && code <= 57; }
function isBlankCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13 ||
    code === 160 || code === 0x3000 || code === 0x2009 || code === 0x200B;
}

function failure(code, message) {
  var error = new Error(message);
  error.code = code;
  return error;
}

// ---------- 风控检测 ----------

// 命中后由编排层冷却 30 秒再继续，连续 3 次风控才终止。
var RISK_KEYWORDS = ['环境异常', '操作过于频繁', '操作频繁', '账号异常', '存在安全风险', '已被限制',
  '安全验证', '请完成验证', '拖动下方滑块', '滑动验证', '验证码'];
// 任务暂时不可用：冷却一段时间后再看，不硬闯。
var LIMIT_KEYWORDS = ['开小差了', '做任务的人数较多', '人数较多', '系统繁忙', '晚点再来', '稍后再试'];

function keywordIn(value, keywords) {
  var text = String(value || '');
  for (var i = 0; i < keywords.length; i++) {
    if (text.indexOf(keywords[i]) >= 0) return keywords[i];
  }
  return '';
}

function keywordInTexts(texts, keywords) {
  for (var i = 0; i < texts.length; i++) {
    var hit = keywordIn(texts[i], keywords);
    if (hit) return hit;
  }
  return '';
}

function riskText() { return keywordInTexts(collectTexts(), RISK_KEYWORDS); }
function limitText() { return keywordInTexts(collectTexts(), LIMIT_KEYWORDS); }

function guardTexts(texts) {
  var risk = keywordInTexts(texts, RISK_KEYWORDS);
  if (risk) throw failure('RISK', '出现风控提示（' + risk + '）');
  var limit = keywordInTexts(texts, LIMIT_KEYWORDS);
  if (limit) throw failure('RATE_LIMIT', '任务暂不可用（' + limit + '）');
}

// 取整屏快照并顺带执行风控检查：一次扫描同时完成风控与页面判断。
function snapshotTexts() {
  var texts = collectTexts();
  guardTexts(texts);
  return texts;
}

// 每次页面操作前调用：出现风控/限流文案立即抛出，由编排层统一处理。
function guard() {
  Control.checkpoint();
  guardTexts(collectTexts());
}

// ---------- 前台与入口 ----------

// 只使用处于活跃或焦点状态的应用窗口，避免悬浮窗或后台窗口干扰。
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
  var activeRoot = auto.rootInActiveWindow;
  var rootName = activeRoot && activeRoot.packageName();
  return rootName && String(rootName) === PKG ? PKG : null;
}

function farmEntry() {
  return desc('芭芭农场').packageName(PKG).findOnce() || text('芭芭农场').packageName(PKG).findOnce() ||
    descContains('芭芭农场').packageName(PKG).findOnce();
}

// ---------- 页面识别 ----------

// 农场首页：上方有“集肥料”，底部有“施肥/超惠买/合种”任一入口。
var HOME_ENTRY_MARKS = ['集肥料'];
var HOME_SIDE_MARKS = ['施肥', '超惠买', '合种'];
function homeInTexts(texts) {
  return !!anyInclude(texts, HOME_ENTRY_MARKS) && !!anyInclude(texts, HOME_SIDE_MARKS);
}
function isFarmHome() {
  return homeInTexts(collectTexts());
}

// 进度文案容错：兼容全角括号/斜杠、换行以及不换行空格等不可见空白。
var SPACE = '[\\s\\u00A0\\u3000\\u2009\\u200B]*';
var PROGRESS_RE = new RegExp('^([\\s\\S]*?)' + SPACE + '[\\(（]' + SPACE +
  '(\\d+)' + SPACE + '[\\/／]' + SPACE + '(\\d+)' + SPACE + '[\\)）]' + SPACE + '$');
var INNER_PROGRESS = new RegExp('[\\(（]' + SPACE + '(\\d+)' + SPACE +
  '[\\/／]' + SPACE + '(\\d+)' + SPACE + '[\\)）]');
var BARE_PROGRESS = new RegExp('^' + SPACE + '(\\d+)' + SPACE + '[\\/／]' + SPACE +
  '(\\d+)' + SPACE + '$');

// 只认面板固定标题，避免在农场首页反复做全树扫描拖慢进入流程。
var PANEL_MARKS = ['做任务赚肥料', '肥料明细'];
function panelInTexts(texts) {
  return !!anyInclude(texts, PANEL_MARKS);
}
function isTaskPanel() {
  return panelInTexts(collectTexts());
}

// 选项字母兼容大小写与全角：A / a / Ａ。
function letterClass(letter) {
  var upper = String(letter).toUpperCase();
  var full = String.fromCharCode(upper.charCodeAt(0) + 0xFEE0);
  return '[' + upper + upper.toLowerCase() + full + ']';
}

// 查找选项节点：兼容 “A.湿度控制”/“A、湿度控制”/“A:湿度控制”/“A 湿度控制”/单独字母标签。
// 三种格式合并为单个正则，最多一次 text 查询 + 一次 desc 查询。
function answerOption(letter) {
  var cls = letterClass(letter);
  var strict = '\\s*' + cls + '\\s*[\\.．、:：)）]\\s*[\\s\\S]+';
  var spaced = '\\s*' + cls + '\\s+[\\s\\S]+';
  var alone = '\\s*' + cls + '\\s*';
  return findTextOrDesc(new RegExp('^(?:' + strict + '|' + spaced + '|' + alone + ')$'));
}

// 带字母前缀的选项（A-D）判定，等价原正则 ^\s*[A-DＡ-Ｄ](?:\s*[\.．、:：)）]\s*[\s\S]*|\s+[\s\S]+|\s*$)，
// 改用字符判断避免在整屏快照上逐条跑正则。返回归一化后的字母（A-D），非选项返回空串。
function optionLetterOf(value) {
  var text = String(value || '').trim();
  if (!text) return '';
  var code = text.charCodeAt(0);
  var ascii = (code >= 65 && code <= 68);
  var full = (code >= 0xFF21 && code <= 0xFF24);
  if (!ascii && !full) return '';
  var ch = full ? String.fromCharCode(code - 0xFEE0) : text.charAt(0);
  if (text.length === 1) return ch;
  var i = 1;
  while (i < text.length && isBlankCode(text.charCodeAt(i))) i++;
  if (i >= text.length) return ch; // 字母后只有空白
  if (i > 1) return ch;            // 字母后有空白且有内容
  var next = text.charAt(i);
  if (next === '.' || next === '．' || next === '、' || next === ':' || next === '：' ||
    next === ')' || next === '）') return ch; // 字母后紧跟标点分隔符
  return '';
}

// 统计页面上带字母前缀的选项（A-D），出现 ≥2 个不同字母即可判定为答题页。
function countOptionLettersIn(texts) {
  var seen = {}, distinct = 0;
  for (var i = 0; i < texts.length; i++) {
    var ch = optionLetterOf(texts[i]);
    if (!ch || seen[ch]) continue;
    seen[ch] = true;
    distinct++;
  }
  return distinct;
}

// 答题页标记：标题/结果文案，或出现 ≥2 个带字母的选项。
// 任务面板里也有“每天答题领肥料”副标题，必须先排除任务面板，避免把面板误判成答题页。
var ANSWER_MARKS = ['答题赚肥料', '今日答题', '每天答题领肥料', '提交答案', '回答正确', '答错啦', '领取鼓励奖'];
function answerInTexts(texts) {
  if (panelInTexts(texts)) return false;
  if (anyInclude(texts, ANSWER_MARKS)) return true;
  return countOptionLettersIn(texts) >= 2;
}
function isAnswerPage() {
  return answerInTexts(snapshotTexts());
}

var SEARCH_MARKS = ['搜索发现', '历史搜索', '搜索后浏览立得奖励'];
function searchInTexts(texts) {
  return !!anyInclude(texts, SEARCH_MARKS);
}
function isSearchLandingPage() {
  return searchInTexts(collectTexts());
}

var PILL_WORDS = ['滑动浏览得肥料', '浏览得肥料', '浏览得奖励', '浏览立得'];
function pillInTexts(texts) {
  return !!anyInclude(texts, PILL_WORDS);
}
function hasBrowsePill() {
  return pillInTexts(collectTexts());
}

var PRODUCT_DETAIL_WORDS = ['加入购物车', '立即购买', '领券购买'];
function productDetailInTexts(texts) {
  return !!anyInclude(texts, PRODUCT_DETAIL_WORDS);
}
function isProductDetail() {
  return productDetailInTexts(collectTexts());
}

// 视频详情页：有“说点什么…”评论输入提示，或同时有点赞+评论入口且不是商品详情页。
function videoDetailInTexts(texts) {
  if (anyInclude(texts, ['说点什么'])) return true;
  return !productDetailInTexts(texts) && !!anyInclude(texts, ['点赞']) && !!anyInclude(texts, ['评论']);
}

// 情况3 落地页顶部“详情 >”入口；只认带箭头的文案，避免误点“宝贝详情”等页签。
// 等价原正则 ^\s*(查看)?详情\s*[>›]\s*$，改用字符判断。
function isDetailEntryText(value) {
  var text = String(value || '').trim();
  if (!text) return false;
  var last = text.charAt(text.length - 1);
  if (last !== '>' && last !== '›') return false;
  var head = text.slice(0, text.length - 1).trim();
  return head === '详情' || head === '查看详情';
}
function detailEntryInTexts(texts) {
  return anyTextMatches(texts, isDetailEntryText);
}

// 商品列表/瀑布流页面的辅助标记：即使页面上没有“滑动浏览得肥料”胶囊文案，
// 也能识别出是商品列表页（留在本页原地滑动浏览，不进入详情）。
var LIST_SORT_MARKS = ['综合'];
var LIST_SORT_SIDE = ['销量', '价格', '筛选'];
var LIST_HINT_WORDS = ['猜你喜欢', '为你推荐', '已售', '人付款', '人收货'];
function productListInTexts(texts) {
  if (anyInclude(texts, LIST_SORT_MARKS) && anyInclude(texts, LIST_SORT_SIDE)) return true;
  return !!anyInclude(texts, LIST_HINT_WORDS);
}

// 浏览任务的落地页分类：搜索结果页 → 落地卡片页 → 可浏览页（详情/视频详情）→
// 已出现完成标志 → 自带倒计时/浮窗的页面（inline，情况3样式）→ 普通商品列表/瀑布流（feed）。
// 同一屏只取一次文本快照（顺带风控检查），避免逐项全树查询。
// 所有落地页（inline/feed/detail）都留在当前页原地滑动浏览，不再点击商品卡片或“详情 >”入口进入详情页；
// 带浮窗/倒计时的页面停留在本页原地等待，浮窗计时只在当前页前进，离开后会被误判“浏览倒计时仍存在”。
function landingKind() {
  var texts = snapshotTexts();
  // 点击任务按钮后仍停留在任务列表（点击被弹窗等吞掉/页面未跳转）：单独识别为 panel，
  // 避免面板副标题（如“浏览15秒得”）被误判为自带倒计时的浏览页。
  if (panelInTexts(texts)) return 'panel';
  // 搜索落地页只认“搜索发现/历史搜索/搜索后浏览立得奖励”标记；
  // 不能用“有搜索框+搜索按钮”兜底判断，否则搜索结果页（顶部同样有搜索框+搜索按钮）会被当成搜索落地页重复搜索。
  if (searchInTexts(texts)) return 'search';
  if (detailEntryInTexts(texts)) return 'detail';
  // 商品详情页、视频详情页本身即浏览目标：直接停留浏览后返回上一页判断完成。
  if (productDetailInTexts(texts) || videoDetailInTexts(texts)) return 'browse';
  // 页面已出现浏览完成标志（如情况3 商品列表小浮窗“滑动浏览得肥料”计时结束后变为“任务完成”、
  // 搜索结果页倒计时结束/加载期间任务已完成）：直接按完成处理，不能再被当成商品列表页去滑动点击。
  if (anyInclude(texts, DONE_SIGNAL_WORDS)) return 'done';
  // 自带数字倒计时胶囊（“13 滑动浏览得肥料 +400”“浏览 Ns”）或静态胶囊/浮窗（“滑动浏览得肥料”）。
  if (pillInTexts(texts) || inlineCountdownInTexts(texts)) return 'inline';
  if (productListInTexts(texts)) return 'feed';
  return 'unknown';
}

// ---------- 任务行读取 ----------

// 按钮文案关键字：任务行以按钮为锚点定位，兼容 Button / TextView / View 等不同控件类型。
var BUTTON_KEYWORDS = ['去完成', '去领取', '去签到', '去答题', '去逛逛', '去浏览', '去搜索', '去查看', '去下单',
  '继续逛', '明日再来', '待领取', '已完成', '已领取', '已做完', '已结束'];
var BUTTON_RE = /^\s*(去完成|去领取|去签到|去答题|去逛逛|去浏览|去搜索|去查看|去下单|继续逛|明日再来|待领取|已完成|已领取|已做完|已结束)\s*[>›]?\s*$/;

function buttonKeyword(value) {
  var text = String(value || '').trim();
  for (var i = 0; i < BUTTON_KEYWORDS.length; i++) {
    if (text === BUTTON_KEYWORDS[i] || text.indexOf(BUTTON_KEYWORDS[i]) === 0) return BUTTON_KEYWORDS[i];
  }
  return '';
}

function onScreen(node) {
  var rect = node.bounds();
  if (!(rect.right > rect.left && rect.bottom > rect.top)) return null;
  if (rect.bottom <= 0 || rect.top >= device.height) return null;
  if (rect.right <= 0 || rect.left >= device.width) return null;
  return rect;
}

function sameRect(a, b) {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

function overlaps(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function rectKey(rect) {
  return rect.left + ',' + rect.top + ',' + rect.right + ',' + rect.bottom;
}

// 屏幕内两个按钮是否处于同一行（如“待领取”徽标与“去签到”并排）。
function sameBand(a, b) {
  var tol = Math.max(a.bottom - a.top, b.bottom - b.top, 20);
  var ay = (a.top + a.bottom) / 2, by = (b.top + b.bottom) / 2;
  return Math.abs(ay - by) <= tol;
}

// 按钮优先级：动作按钮 > 已完成状态 > “待领取”徽标，避免徽标抢走任务行。
function buttonRank(keyword) {
  var value = String(keyword || '');
  if (!value) return 0;
  if (value.charAt(0) === '去' || value === '继续逛') return 3;
  if (value === '已完成' || value === '已领取' || value === '已做完' || value === '已结束' ||
    value === '明日再来') return 2;
  if (value === '待领取') return 1;
  return 0;
}

// 同一行出现多个按钮时只保留动作按钮（同优先级取最靠右），避免徽标按钮抢走任务行。
function dedupeBand(items) {
  var out = [];
  for (var i = 0; i < items.length; i++) {
    var item = items[i], merged = false;
    for (var j = 0; j < out.length; j++) {
      if (!sameBand(item.rect, out[j].rect)) continue;
      var rankA = buttonRank(item.keyword), rankB = buttonRank(out[j].keyword);
      if (rankA > rankB || (rankA === rankB && item.rect.right > out[j].rect.right)) out[j] = item;
      merged = true;
      break;
    }
    if (!merged) out.push(item);
  }
  return out;
}

// 当前屏幕可见的按钮节点：Button 控件扫描 + 文案正则查询取并集，过滤异常巨大 bounds。
function candidateButtons() {
  var out = [], seen = {};
  function push(node, keyword) {
    if (!node || !node.bounds) return;
    var rect = onScreen(node);
    if (!rect) return;
    var width = rect.right - rect.left, height = rect.bottom - rect.top;
    if (width > device.width * 0.55 || height > device.height * 0.12) return;
    var key = rectKey(rect);
    if (seen[key]) return;
    seen[key] = true;
    var text = String(node.text() || node.desc() || '').trim();
    out.push({node: node, rect: rect, text: text, keyword: keyword || buttonKeyword(text)});
  }
  var buttons = [];
  try {
    buttons = list(className('android.widget.Button').packageName(PKG).find());
  } catch (error) {
    if (fatal(error)) throw error;
  }
  if (!buttons.length) buttons = list(className('android.widget.Button').find());
  for (var j = 0; j < buttons.length; j++) {
    var raw = String(buttons[j].text() || buttons[j].desc() || '').trim();
    var keyword = buttonKeyword(raw) || containsButtonKeyword(raw);
    if (keyword) push(buttons[j], keyword);
  }
  var matched = list(textMatches(BUTTON_RE).packageName(PKG).find());
  for (var k = 0; k < matched.length; k++) push(matched[k], '');
  if (!out.length) {
    var loose = list(textMatches(BUTTON_RE).find());
    for (var m = 0; m < loose.length; m++) push(loose[m], '');
  }
  return dedupeBand(out);
}

// Button 控件上的宽松匹配：兼容“立即签到”“去签到领肥料”这类带修饰文案。
function containsButtonKeyword(value) {
  var text = String(value || '').trim();
  if (!text || text.length > 12) return '';
  for (var i = 0; i < BUTTON_KEYWORDS.length; i++) {
    if (text.indexOf(BUTTON_KEYWORDS[i]) >= 0) return BUTTON_KEYWORDS[i];
  }
  if (/签到/.test(text)) return '去签到';
  if (/答题/.test(text)) return '去答题';
  return '';
}

// 从按钮向上扩展行容器：高度不超过小半个屏幕，且不能再包住其它按钮（避免跨行）。
function rowContainer(buttonNode, buttons) {
  var container = buttonNode;
  var self = buttonNode.bounds();
  var current = buttonNode.parent();
  for (var depth = 0; current && depth < 12; depth++, current = current.parent()) {
    var rect = current.bounds();
    var width = rect.right - rect.left, height = rect.bottom - rect.top;
    if (!(width > 0 && height > 0)) break;
    if (height > device.height * 0.35) break;
    if (width >= device.width * 0.98 && height >= device.height * 0.2) break; // 已扩到整屏容器
    if (holdsOtherButton(rect, self, buttons)) break;
    container = current;
  }
  return container;
}

// 顶部签到卡片等独立区域可能嵌套很深或容器更高：逐层向上尝试，返回第一个能解析出标题的容器。
function relaxedContainer(item, buttons) {
  var current = item.node.parent();
  for (var depth = 0; current && depth < 16; depth++, current = current.parent()) {
    var rect = current.bounds();
    var width = rect.right - rect.left, height = rect.bottom - rect.top;
    if (!(width > 0 && height > 0)) break;
    if (height > device.height * 0.45) break;
    if (holdsOtherButton(rect, item.rect, buttons)) break;
    if (parseRow(current, item.node, item.rect)) return current;
  }
  return null;
}

function holdsOtherButton(rect, self, buttons) {
  for (var i = 0; i < buttons.length; i++) {
    var other = buttons[i].rect;
    if (overlaps(other, self)) continue;
    if (sameBand(other, self)) continue; // 同排按钮属于同一行，不阻止容器扩展
    var cx = (other.left + other.right) / 2, cy = (other.top + other.bottom) / 2;
    if (cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom) return true;
  }
  return false;
}

// 递归收集容器内所有非空文本（不依赖 className，兼容 TextView / Button / View）。
function textNodes(root) {
  var out = [];
  function walk(node, depth) {
    if (!node || depth > 24) return;
    var text = '';
    try { text = String(node.text() || '').trim(); } catch (error) { text = ''; }
    if (text) out.push({node: node, text: text});
    var count = 0;
    try { count = typeof node.childCount === 'function' ? node.childCount() : 0; } catch (error2) { count = 0; }
    for (var i = 0; i < count; i++) {
      var child = null;
      try { child = node.child(i); } catch (error3) { child = null; }
      if (child) walk(child, depth + 1);
    }
  }
  walk(root, 0);
  return out;
}

// 解析一段文本里的进度信息：
//   “标题(0/4)” → 标题与进度在同一节点；纯 “(0/4)” 或 “0/4” → 独立进度节点。
function parseProgress(text) {
  var match = PROGRESS_RE.exec(text);
  if (match) {
    return {title: String(match[1] || '').trim(), rawTitle: text,
      current: Number(match[2]), total: Number(match[3])};
  }
  var inner = INNER_PROGRESS.exec(text);
  if (inner) {
    return {title: text.replace(INNER_PROGRESS, '').trim(), rawTitle: text,
      current: Number(inner[1]), total: Number(inner[2])};
  }
  var bare = BARE_PROGRESS.exec(text);
  if (bare) return {title: '', rawTitle: '', current: Number(bare[1]), total: Number(bare[2])};
  return null;
}

function parseRow(container, buttonNode, rect, fallbackTitle) {
  var rawButton = String(buttonNode.text() || buttonNode.desc() || '').trim();
  var buttonText = buttonKeyword(rawButton) || containsButtonKeyword(rawButton) || rawButton;
  var parts = textNodes(container);
  var rest = [];
  for (var i = 0; i < parts.length; i++) {
    if (rawButton && parts[i].text === rawButton) continue; // 按钮文案（含其子节点）
    if (!rawButton && parts[i].node.bounds && sameRect(parts[i].node.bounds(), rect)) continue;
    if (BUTTON_RE.test(parts[i].text)) continue; // “待领取”等徽标/其它按钮文案不计入标题
    rest.push(parts[i].text);
  }
  var title = '', rawTitle = '', current = 0, total = 0, progressFound = false, used = {};
  for (var a = 0; a < rest.length; a++) {
    var parsed = parseProgress(rest[a]);
    if (!parsed) continue;
    used[a] = true;
    if (!progressFound) { current = parsed.current; total = parsed.total; progressFound = true; }
    if (parsed.title) { title = parsed.title; rawTitle = parsed.rawTitle; break; }
  }
  if (!title) {
    for (var b = 0; b < rest.length; b++) {
      if (used[b]) continue;
      title = rest[b];
      used[b] = true;
      rawTitle = total ? title + '(' + current + '/' + total + ')' : title;
      break;
    }
  }
  if (!title && fallbackTitle) {
    title = fallbackTitle;
    rawTitle = fallbackTitle;
  }
  if (!title) return null;
  var subs = [];
  for (var c = 0; c < rest.length; c++) {
    if (used[c]) continue;
    if (subs.indexOf(rest[c]) < 0) subs.push(rest[c]);
  }
  return {
    title: title,
    rawTitle: rawTitle || title,
    current: current,
    total: total,
    subtitle: subs.join(' '),
    buttonText: buttonText,
    buttonNode: buttonNode,
    top: rect.top
  };
}

// 读取当前屏幕可见的任务行：标题(进度)、副标题、按钮。
var warnedButtons = {};

function readRows() {
  var buttons = candidateButtons();
  var rows = [], seen = {};
  for (var i = 0; i < buttons.length; i++) {
    var item = buttons[i];
    var container = rowContainer(item.node, buttons);
    var row = parseRow(container, item.node, item.rect);
    if (!row) {
      var wider = relaxedContainer(item, buttons);
      if (wider) row = parseRow(wider, item.node, item.rect);
    }
    if (!row && item.keyword) {
      // 独立卡片（如顶部签到区）可能没有任何标题文本：直接用按钮文案兜底，保证任务仍可执行。
      row = parseRow(item.node, item.node, item.rect, item.keyword);
    }
    if (!row) {
      var warnKey = item.text + '@' + rectKey(item.rect);
      if (!warnedButtons[warnKey]) {
        warnedButtons[warnKey] = true;
        Log.warn('任务按钮未能解析出标题：' + item.text + ' @' + rectKey(item.rect));
      }
      continue;
    }
    var key = row.title + '|' + row.current + '|' + row.total + '|' + row.buttonText + '|' +
      Math.round(item.rect.top / 30);
    if (seen[key]) continue;
    seen[key] = true;
    rows.push(row);
  }
  rows.sort(function (a, b) { return a.top - b.top; });
  if (!rows.length) dumpPanel();
  return rows;
}

// 未识别到任务行时输出一次当前页面文本快照，便于定位真机布局差异；3 秒内不重复全树扫描。
var lastDump = '';
var lastDumpAt = 0;

function dumpPage(reason, allPackages) {
  var now = Control.activeNow();
  if (now - lastDumpAt < 3000) return;
  lastDumpAt = now;
  try {
    var query = textContains(ALL_TEXT);
    if (!allPackages) query = query.packageName(PKG);
    var nodes = list(query.find());
    var parts = [];
    for (var i = 0; i < nodes.length && parts.length < 40; i++) {
      var text = '';
      try { text = String(nodes[i].text() || '').trim(); } catch (error) { text = ''; }
      if (!text) continue;
      var rect = nodes[i].bounds();
      if (!(rect.right > rect.left && rect.bottom > rect.top)) continue;
      var cls = '';
      try { cls = String(nodes[i].className() || '').replace('android.widget.', ''); } catch (error2) { cls = ''; }
      var pkg = '';
      if (allPackages) {
        try { pkg = String(nodes[i].packageName() || ''); } catch (error3) { pkg = ''; }
      }
      parts.push(text + '[' + cls + ',' + rect.left + ',' + rect.top +
        (pkg && pkg !== PKG ? ',' + pkg : '') + ']');
    }
    var dump = parts.join(' ; ');
    if (!dump || dump === lastDump) return;
    lastDump = dump;
    Log.info((reason || '未识别到任务行，当前页面文本') + '：' + dump.slice(0, 1500));
  } catch (error4) {}
}

function dumpPanel() {
  dumpPage();
}

// ---------- 页面动作 ----------

function backGesture() {
  return Control.runIfActive(function () {
    return Panel.withHidden(function () {
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      return Touch.edgeBack() ? 'swiped' : 'failed';
    });
  });
}

// 在任务面板或浏览页内向上滑动一屏：起点/距离/横向偏移/时长均大幅随机，带弧线与滑后停顿，
// 避免固定居中直线滑动被风控识别为机器手势。
function swipeUp() {
  return Control.runIfActive(function () {
    return Panel.withHidden(function () {
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      var x = Math.floor(device.width * (0.35 + Math.random() * 0.3));
      var y1 = Math.floor(device.height * (0.64 + Math.random() * 0.18));
      var y2 = Math.floor(device.height * (0.22 + Math.random() * 0.2));
      var skew = randInt(-90, 90);
      return Touch.swipe(x, y1, x + skew, y2, randInt(480, 880)) ?
        'swiped' : 'failed';
    });
  });
}

// 在任务面板内向下滑动（把列表滚回上方/顶部，带随机起点/距离/横向偏移/时长和弧线）。
function swipeDown() {
  return Control.runIfActive(function () {
    return Panel.withHidden(function () {
      if (Control.isPaused() || Control.isStopped()) return 'paused';
      var x = Math.floor(device.width * (0.35 + Math.random() * 0.3));
      var y1 = Math.floor(device.height * (0.22 + Math.random() * 0.2));
      var y2 = Math.floor(device.height * (0.64 + Math.random() * 0.18));
      var skew = randInt(-90, 90);
      return Touch.swipe(x, y1, x + skew, y2, randInt(480, 880)) ?
        'swiped' : 'failed';
    });
  });
}

function collectButton() {
  return text('集肥料').packageName(PKG).findOnce() || desc('集肥料').packageName(PKG).findOnce();
}

// 多个候选文案合并为一个精确正则查询，可见节点里按优先级取第一个，避免逐词全树扫描。
function firstVisibleByPriority(nodes, priorities) {
  var best = null, bestRank = priorities.length;
  for (var i = 0; i < nodes.length; i++) {
    if (!visible(nodes[i])) continue;
    var value = '';
    try { value = String(nodes[i].text() || nodes[i].desc() || '').trim(); } catch (error) { value = ''; }
    var rank = priorities.indexOf(value);
    if (rank < 0) rank = priorities.length - 1;
    if (rank < bestRank) { bestRank = rank; best = nodes[i]; }
  }
  return best;
}

var CLOSE_TEXTS = ['关闭', '×', '✕', 'X'];

// 按精确文案（trim 后完全相等）筛选文本/描述节点：用非正则选择器全量取候选后内存过滤，
// 避免在浏览结束所在的大页面上跑 textMatches/descMatches 正则选择器。
function exactTextNodes(labels) {
  var out = [];
  var nodes = list(textContains(ALL_TEXT).packageName(PKG).find());
  for (var i = 0; i < nodes.length; i++) {
    var value = '';
    try { value = String(nodes[i].text() || '').trim(); } catch (error) { value = ''; }
    if (value && labels.indexOf(value) >= 0) out.push(nodes[i]);
  }
  return out;
}
function exactDescNodes(labels) {
  var out = [];
  var nodes = list(descContains(ALL_TEXT).packageName(PKG).find());
  for (var i = 0; i < nodes.length; i++) {
    var value = '';
    try { value = String(nodes[i].desc() || '').trim(); } catch (error) { value = ''; }
    if (value && labels.indexOf(value) >= 0) out.push(nodes[i]);
  }
  return out;
}

function popupCloseNode() {
  var node = firstVisibleByPriority(exactTextNodes(CLOSE_TEXTS), CLOSE_TEXTS);
  if (node) return node;
  node = firstVisibleByPriority(exactDescNodes(CLOSE_TEXTS), CLOSE_TEXTS);
  if (node) return node;
  // 宽松兜底：描述包含“关闭”（如“关闭弹窗/关闭结果弹层”），避免真机关闭按钮文案不完全一致时找不到。
  var loose = list(descContains('关闭').packageName(PKG).find());
  for (var i = 0; i < loose.length; i++) if (visible(loose[i])) return loose[i];
  return null;
}

// 答题结果里的提示按钮（如“500肥料已发放”），关闭按钮点不动时的兜底候选。
function issuedNode() {
  var nodes = list(textContains('已发放').packageName(PKG).find());
  for (var i = 0; i < nodes.length; i++) if (visible(nodes[i])) return nodes[i];
  nodes = list(descContains('已发放').packageName(PKG).find());
  for (var j = 0; j < nodes.length; j++) if (visible(nodes[j])) return nodes[j];
  return null;
}

// 答题弹层/答题结果弹层关闭：按阶段轮换尝试，避免某个候选点了没反应时原地死循环——
// 0 关闭按钮（精确/宽松“关闭/×”）；1 返回手势；2 结果确认按钮（开心收下/我知道了等）；
// 3 “已发放”提示按钮。每次只做一个动作，由调用方下一轮快照确认弹层是否消失。
// 返回 'clicked' / 'backed' / 'missed' / 'paused'。
function dismissAnswerStep(stage) {
  var step = stage % 4;
  if (step === 1) {
    var escaped = backGesture();
    if (escaped === 'paused') return 'paused';
    return escaped === 'swiped' ? 'backed' : 'missed';
  }
  var query = step === 0 ? popupCloseNode : (step === 2 ? rewardNode : issuedNode);
  var result = Search.probe(query, true);
  if (result === 'paused') return 'paused';
  return result === 'clicked' ? 'clicked' : 'missed';
}

// ---------- 农场营销弹窗（施肥升级提示等） ----------
// 弹窗（如“再施肥18次 / 你的果树可升级至11级 / 立即施肥” + 底部关闭按钮）覆盖在农场首页/任务面板上：
// 底层任务行仍能被无障碍读取，但触摸会被弹窗吞掉，点击任务按钮看似成功却毫无反应，导致同一任务反复重试。
function farmPopupInTexts(texts) {
  var replant = false, upgrade = false;
  for (var i = 0; i < texts.length; i++) {
    var value = String(texts[i] || '');
    if (value.indexOf('立即施肥') >= 0) return true;
    if (value.indexOf('可升级至') >= 0) return true;
    if (value.indexOf('再施肥') >= 0) replant = true;
    if (value.indexOf('可升级') >= 0 || value.indexOf('升级至') >= 0) upgrade = true;
  }
  return replant && upgrade;
}

function nodeCenter(node) {
  try {
    var rect = node.bounds();
    if (!rect || !(rect.right > rect.left) || !(rect.bottom > rect.top)) return null;
    return { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
  } catch (error) {
    return null;
  }
}

// 弹窗主体锚点：优先“立即施肥”按钮，其次“可升级/再施肥”提示文案，用于按距离挑出弹窗自己的关闭按钮。
function farmPopupAnchorNodes() {
  var nodes = list(textContains('立即施肥').packageName(PKG).find());
  if (nodes.length) return nodes;
  nodes = list(textContains('可升级').packageName(PKG).find());
  if (nodes.length) return nodes;
  return list(textContains('再施肥').packageName(PKG).find());
}

// 只点弹窗自己的关闭按钮：在所有可见关闭候选（文本/描述为“关闭/×/✕/X”或描述含“关闭”）中，
// 取离弹窗主体最近的那个，避免误点背后任务面板自带的右上角 ×；绝不点“立即施肥”。
function farmPopupCloseNode() {
  var candidates = [];
  var textNodes = exactTextNodes(CLOSE_TEXTS);
  for (var i = 0; i < textNodes.length; i++) if (visible(textNodes[i])) candidates.push(textNodes[i]);
  var descNodes = exactDescNodes(CLOSE_TEXTS);
  for (var j = 0; j < descNodes.length; j++) if (visible(descNodes[j])) candidates.push(descNodes[j]);
  if (!candidates.length) {
    var loose = list(descContains('关闭').packageName(PKG).find());
    for (var k = 0; k < loose.length; k++) if (visible(loose[k])) candidates.push(loose[k]);
  }
  if (!candidates.length) return null;
  var anchors = farmPopupAnchorNodes();
  var ax = 0, ay = 0, count = 0;
  for (var m = 0; m < anchors.length; m++) {
    var ac = nodeCenter(anchors[m]);
    if (ac) { ax += ac.x; ay += ac.y; count++; }
  }
  if (!count) return firstVisibleByPriority(candidates, CLOSE_TEXTS);
  ax /= count;
  ay /= count;
  var best = null, bestDist = Infinity;
  for (var n = 0; n < candidates.length; n++) {
    var cc = nodeCenter(candidates[n]);
    if (!cc) continue;
    var dx = cc.x - ax, dy = cc.y - ay;
    var dist = dx * dx + dy * dy;
    if (dist < bestDist) { bestDist = dist; best = candidates[n]; }
  }
  return best || firstVisibleByPriority(candidates, CLOSE_TEXTS);
}

// 关闭农场营销弹窗：优先点弹窗自己的关闭按钮；找不到关闭按钮时用返回手势退出
// （弹窗在最上层时返回手势先关闭弹窗），避免原地死循环。
function closeFarmPopup() {
  var closed = Search.probe(farmPopupCloseNode, true);
  if (closed === 'paused') return 'paused';
  if (closed === 'clicked') return 'closed';
  var escaped = backGesture();
  if (escaped === 'paused') return 'paused';
  return escaped === 'swiped' ? 'closed' : 'failed';
}

// 检查并关闭当前页面上的农场营销弹窗；无弹窗时不点任何东西，返回 { ok: true, closed: false }。
function clearFarmPopup() {
  for (var i = 0; i < 3; i++) {
    Control.checkpoint();
    var texts = snapshotTexts();
    if (!farmPopupInTexts(texts)) return { ok: true, closed: i > 0 };
    Log.info(i === 0 ? '检测到农场弹窗（施肥升级等提示），开始关闭弹窗' : '农场弹窗仍存在，继续关闭');
    Panel.setStatus('正在关闭农场弹窗…');
    var result = closeFarmPopup();
    if (result === 'paused') continue;
    if (result === 'closed') waitBetweenSteps();
    else Control.wait(pollDelay());
  }
  var left = snapshotTexts();
  if (!farmPopupInTexts(left)) return { ok: true, closed: true };
  return { ok: false, code: 'POPUP_ERROR', message: '未能关闭农场弹窗' };
}

var REWARD_TEXTS = ['领取奖励', '开心收下', '收下', '我知道了', '知道了'];
function rewardNode() {
  var node = firstVisibleByPriority(exactTextNodes(REWARD_TEXTS), REWARD_TEXTS);
  if (node) return node;
  return firstVisibleByPriority(exactDescNodes(REWARD_TEXTS), REWARD_TEXTS);
}

// 依次点击奖励弹层上的领取/收下按钮，最多 3 轮。
function collectRewards() {
  for (var i = 0; i < 3; i++) {
    Control.checkpoint();
    var result = Search.probe(rewardNode, true);
    if (result === 'paused') continue;
    if (result === 'missing') return 'missing';
    if (result !== 'clicked') return 'failed';
    Control.wait(ui.logNormal(1500, 0.3, 800, 2600));
  }
  return 'clicked';
}

// 任务完成标志：综合常见芭芭农场脚本的完成文案（完成弹窗、完成气泡、到账提示）。
// 详情页不会出现这些标志，返回上一页后才可能出现。
var DONE_SIGNAL_WORDS = ['任务完成', '任务已完成', '浏览完成', '浏览任务完成', '浏览结束',
  '已完成浏览', '恭喜', '获得肥料', '奖励已发放', '已到账', '领取成功', '领取奖励', '开心收下', '太棒了'];

function hasDoneSignal() {
  return !!anyInclude(collectTexts(), DONE_SIGNAL_WORDS);
}

// 页面上仍存在浏览任务倒计时：浏览胶囊文案、“浏览中/倒计时”提示，或“浏览 Ns 得…”倒计时文案。
var COUNTDOWN_WORDS = PILL_WORDS.concat(['浏览中', '倒计时']);

// 等价原正则 /(?:浏览[\s\S]{0,8}\d+\s*[sS秒]|\d+\s*[sS秒]\s*(?:得|领))/，改用字符扫描。
function countdownTextLike(value) {
  var text = String(value || '');
  if (!text) return false;
  // 1) “浏览”后 8 个字符内出现数字，数字后可跟空白与 s/S/秒
  var from = 0;
  while (true) {
    var idx = text.indexOf('浏览', from);
    if (idx < 0) break;
    var limit = idx + 2 + 8; // 数字起始位置距“浏览”至多 8 个字符（含两端）
    for (var i = idx + 2; i < text.length && i <= limit; i++) {
      if (!isDigitCode(text.charCodeAt(i))) continue;
      var j = i;
      while (j < text.length && isDigitCode(text.charCodeAt(j))) j++;
      var k = j;
      while (k < text.length && isBlankCode(text.charCodeAt(k))) k++;
      if (k < text.length) {
        var unit = text.charAt(k);
        if (unit === 's' || unit === 'S' || unit === '秒') return true;
      }
      i = j - 1;
    }
    from = idx + 2;
  }
  // 2) 数字 + s/S/秒 + 得/领
  for (var p = 0; p < text.length; p++) {
    if (!isDigitCode(text.charCodeAt(p))) continue;
    var q = p;
    while (q < text.length && isDigitCode(text.charCodeAt(q))) q++;
    var r = q;
    while (r < text.length && isBlankCode(text.charCodeAt(r))) r++;
    if (r < text.length) {
      var mark = text.charAt(r);
      if (mark === 's' || mark === 'S' || mark === '秒') {
        var t = r + 1;
        while (t < text.length && isBlankCode(text.charCodeAt(t))) t++;
        if (t < text.length) {
          var next = text.charAt(t);
          if (next === '得' || next === '领') return true;
        }
      }
    }
    p = q - 1;
  }
  return false;
}

// 页面自带数字倒计时胶囊（情况3 搜索结果页样式，如“13 滑动浏览得肥料 +400”）：
// 上滑一次后可直接在该页原地倒计时，不点商品进详情。
// 等价原正则 /\d{1,3}\s*(?:滑动)?(?:浏览得肥料|浏览得奖励|浏览立得)/。
var PILL_COUNTDOWN_PHRASES = ['浏览得肥料', '浏览得奖励', '浏览立得'];
function pillCountdownLike(value) {
  var text = String(value || '');
  if (!text) return false;
  for (var n = 0; n < PILL_COUNTDOWN_PHRASES.length; n++) {
    var phrase = PILL_COUNTDOWN_PHRASES[n];
    var from = 0;
    while (true) {
      var idx = text.indexOf(phrase, from);
      if (idx < 0) break;
      var pos = idx;
      if (pos >= 2 && text.slice(pos - 2, pos) === '滑动') pos -= 2;
      var end = pos;
      while (end > 0 && isBlankCode(text.charCodeAt(end - 1))) end--;
      var start = end;
      while (start > 0 && isDigitCode(text.charCodeAt(start - 1))) start--;
      var digits = end - start;
      // 原正则 \d{1,3} 未锚定，任意 ≥1 位数字串都能取到 1–3 位后缀匹配
      if (digits >= 1) return true;
      from = idx + phrase.length;
    }
  }
  return false;
}

function inlineCountdownInTexts(texts) {
  if (anyTextMatches(texts, pillCountdownLike)) return true;
  return anyTextMatches(texts, countdownTextLike);
}

function countdownInTexts(texts) {
  if (anyInclude(texts, COUNTDOWN_WORDS)) return true;
  return anyTextMatches(texts, countdownTextLike);
}

function hasBrowseCountdown() {
  return countdownInTexts(collectTexts());
}

// 一次快照同时判断完成标志与倒计时（顺带风控检查），供落地页结束时轮询复用。
function browseEndInfo() {
  var texts = snapshotTexts();
  return {
    done: !!anyInclude(texts, DONE_SIGNAL_WORDS),
    counting: countdownInTexts(texts)
  };
}

// ---------- 搜索流程（情况1 → 情况2） ----------

function searchInput() {
  return className('android.widget.EditText').packageName(PKG).findOnce() ||
    descContains('搜索宝贝').packageName(PKG).findOnce();
}

function searchButton() {
  return text('搜索').packageName(PKG).findOnce() || text('搜索一下').packageName(PKG).findOnce();
}

var SUGGESTION_SKIP = /搜索|发现|历史|下单|购买|支付|红包|领取|赚钱|任务|首页|购物车|消息|登录|打开|切换|天猫|淘宝|福利|立得|领取/;

// 搜索发现推荐词判定：2–12 个中英文数字/空格（等价原正则 ^[\u4e00-\u9fa5A-Za-z0-9 ]{2,12}$），改用字符判断。
function isSuggestionText(value) {
  var text = String(value || '');
  var length = text.length;
  if (length < 2 || length > 12) return false;
  for (var i = 0; i < length; i++) {
    var code = text.charCodeAt(i);
    var han = code >= 0x4e00 && code <= 0x9fa5;
    var letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    var digit = isDigitCode(code);
    if (!han && !letter && !digit && code !== 32) return false;
  }
  return true;
}

// 搜索发现区的推荐词：位于“搜索发现”标题下方、2–12 个中英文数字的文本。
function suggestionWords() {
  var header = text('搜索发现').packageName(PKG).findOnce() || desc('搜索发现').packageName(PKG).findOnce();
  if (!header) return [];
  var headerBottom = header.bounds().bottom;
  var nodes = list(textContains(ALL_TEXT).packageName(PKG).find());
  var words = [], seen = {};
  for (var i = 0; i < nodes.length; i++) {
    var raw = '';
    try { raw = String(nodes[i].text() || ''); } catch (error) { raw = ''; }
    if (!isSuggestionText(raw)) continue;
    var rect = nodes[i].bounds();
    var value = raw.trim();
    if (!value || rect.bottom <= rect.top || rect.top < headerBottom) continue;
    if (SUGGESTION_SKIP.test(value) || seen[value]) continue;
    seen[value] = true;
    words.push(value);
  }
  return words;
}

function pickSuggestionWord() {
  var words = [];
  try {
    words = suggestionWords();
  } catch (error) {
    if (fatal(error)) throw error;
  }
  if (!words.length) return '';
  return words[randInt(0, words.length - 1)];
}

function setSearchText(word) {
  var edit = searchInput();
  if (edit) {
    try {
      if (edit.setText(word)) return true;
    } catch (error) {
      if (fatal(error)) throw error;
    }
  }
  try {
    setText(word);
    return true;
  } catch (error) {
    if (fatal(error)) throw error;
    return false;
  }
}

// 分段输入搜索词：先输入前半段，短暂停顿后再补全，避免瞬间整词写入。
function typeSearchText(word) {
  var chars = String(word || '').split('');
  if (chars.length >= 2) {
    var head = chars.slice(0, Math.max(1, Math.floor(chars.length / 2))).join('');
    if (!setSearchText(head)) return false;
    Control.wait(logNormal(380, 0.25, 200, 700));
  }
  return setSearchText(word);
}

// 在搜索落地页输入关键词并提交：随机选一个“搜索发现”推荐词（默认搜索策略），没有推荐词则不搜索。
// 全程模拟真人节奏：先停留看页面 → 点搜索框 → 分段输入 → 停顿 → 点搜索按钮 → 等待结果加载。
function performSearch() {
  var word = pickSuggestionWord();
  if (!word) return { ok: false, code: 'NO_SUGGESTION', message: '未找到搜索发现推荐词' };
  Log.step('搜索商品', word);
  Control.wait(logNormal(1500, 0.35, 800, 3000));
  if (Search.waitFor(searchInput, Config.pageTimeout, true) !== 'clicked') {
    return { ok: false, code: 'SEARCH_ERROR', message: '未找到搜索输入框' };
  }
  Control.wait(logNormal(900, 0.3, 500, 1600));
  if (!typeSearchText(word)) return { ok: false, code: 'SEARCH_ERROR', message: '输入搜索词失败' };
  Control.wait(logNormal(850, 0.3, 450, 1600));
  if (Search.waitFor(searchButton, Config.pageTimeout, true) !== 'clicked') {
    return { ok: false, code: 'SEARCH_ERROR', message: '未找到搜索按钮' };
  }
  Control.wait(logNormal(1800, 0.35, 1100, 3200));
  return { ok: true, message: '已搜索：' + word };
}

// ---------- 切换淘宝状态时的通用恢复能力 ----------

// 退出淘宝回到桌面。
function exitTaobao() {
  Panel.setStatus('正在退出淘宝…');
  var result = Control.runIfActive(function () {
    if (Control.isPaused() || Control.isStopped()) return 'paused';
    try {
      home();
      return 'exited';
    } catch (error) {
      Log.warn('返回桌面失败：' + error);
      return 'failed';
    }
  });
  return result === 'exited';
}

// 退出淘宝并重新进入芭芭农场（各恢复流程共用的重启步骤）。
function restartTaobao() {
  if (!exitTaobao()) return { ok: false, code: 'ENTRY_ERROR', message: '退出淘宝失败' };
  waitBetweenSteps();
  return ensureFarmHome();
}

// 通用恢复：退出淘宝后重新进入芭芭农场，供各流程在预期页面超时后调用。
function recoverTaobao() {
  Log.warn(Config.pageTimeout / 1000 + ' 秒内未出现预期页面，退出淘宝重新进入芭芭农场');
  return restartTaobao();
}

// 页面兜底恢复：预期结果没有出现（弹窗遮挡、点击无反应、页面未跳转/离开淘宝等）时，
// 先左滑返回（前台是淘宝时），再退出淘宝重新进入芭芭农场；调用方负责回到任务列表并重试。
function recoverPage(reason) {
  Log.warn((reason ? reason + '，' : '') + '未出现预期结果，先返回并退出淘宝重新进入芭芭农场重试');
  Panel.setStatus('页面异常，正在返回并重启淘宝…');
  Control.checkpoint();
  var foreground = '';
  try {
    foreground = foregroundPackage() || '';
  } catch (error) {
    if (fatal(error)) throw error;
  }
  // 只在前台仍是淘宝时执行返回手势（在其他应用/桌面执行返回会误操作其它 App）。
  if (foreground === PKG) {
    var backed = backGesture();
    while (backed === 'paused') {
      Control.checkpoint();
      backed = backGesture();
    }
    if (backed === 'swiped') waitBetweenSteps();
  }
  var exited = false;
  for (var tries = 0; tries < 3 && !exited; tries++) {
    Control.checkpoint();
    exited = exitTaobao();
    if (!exited && !Control.isPaused()) break; // 暂停不是失败：pause 后再重试
  }
  if (!exited) return { ok: false, code: 'ENTRY_ERROR', message: '退出淘宝失败' };
  waitBetweenSteps();
  return ensureFarmHome();
}

// 通用 10 秒看门狗：超过时限自动触发一次恢复（默认 recoverTaobao），恢复成功则重新计时。
function PageWatchdog(timeout, recoverFn) {
  var start = Control.activeNow(), recovered = false;
  function reset() { start = Control.activeNow(); }
  return {
    reset: reset,
    due: function () { return Control.activeNow() - start >= timeout; },
    remaining: function () { return Math.max(0, timeout - (Control.activeNow() - start)); },
    recover: function () {
      if (recovered) return { ok: false, code: 'TIMEOUT', message: '多次超时仍未出现预期页面' };
      recovered = true;
      var outcome = recoverFn ? recoverFn() : recoverTaobao();
      if (outcome && outcome.ok) reset();
      return outcome;
    }
  };
}

// ---------- 农场首页与任务面板 ----------

// 确保淘宝在前台并进入芭芭农场（任务面板已打开也视为已进入）。
function ensureFarmHome() {
  Panel.setStatus('正在进入芭芭农场…');
  Log.step('前往芭芭农场');
  var launched = false, entryTaps = 0, backSteps = 0;
  var watchdog = PageWatchdog(Config.pageTimeout, function () {
    if (!exitTaobao()) return { ok: false, code: 'ENTRY_ERROR', message: '退出淘宝失败' };
    launched = false;
    entryTaps = 0;
    backSteps = 0;
    return { ok: true };
  });
  while (true) {
    Control.checkpoint();
    var state;
    try {
      state = Panel.withHidden(function () {
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        var foreground;
        try {
          foreground = foregroundPackage();
        } catch (error) {
          if (fatal(error)) throw error;
          return 'unknown';
        }
        if (!foreground) return 'unknown';
        if (foreground !== PKG) return 'other';
        try {
          var texts = snapshotTexts();
          if (homeInTexts(texts) || panelInTexts(texts)) return 'farm';
        } catch (error) {
          if (fatal(error)) throw error;
          return 'unknown';
        }
        return 'inside';
      });
    } catch (error) {
      if (fatal(error)) throw error;
      return { ok: false, code: 'ENTRY_ERROR', message: '读取淘宝界面失败' };
    }
    if (state === 'paused') continue;
    if (state === 'farm') {
      if (entryTaps === 0 && backSteps === 0 && !launched) waitBetweenSteps();
      return { ok: true };
    }
    if (state === 'inside' && entryTaps < Config.maxEntryTaps) {
      Panel.setStatus('正在点击芭芭农场入口…');
      var clicked = Search.probe(farmEntry, true);
      if (clicked === 'paused') continue;
      if (clicked === 'clicked') {
        entryTaps++;
        watchdog.reset();
        waitBetweenSteps();
        continue;
      }
    }
    if (state === 'inside' && backSteps < Config.maxBackSteps) {
      Panel.setStatus('正在返回淘宝首页…');
      var backed = backGesture();
      if (backed === 'paused') continue;
      if (backed === 'swiped') {
        backSteps++;
        watchdog.reset();
        waitBetweenSteps();
        continue;
      }
    }
    if ((state === 'other' || state === 'unknown') && !launched) {
      var started = Control.runIfActive(function () {
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        launchApp(Config.appName);
        return 'started';
      });
      if (started === 'paused') continue;
      launched = true;
      watchdog.reset();
      waitBetweenSteps();
      continue;
    }
    if (watchdog.due()) {
      var restarted = watchdog.recover();
      if (restarted.ok) continue;
      return { ok: false, code: 'ENTRY_ERROR',
        message: state === 'other' ? '淘宝未进入前台' : '未能进入芭芭农场' };
    }
    Control.wait(pollDelay());
  }
}

// 点击“集肥料”打开任务列表；已在列表页时直接返回成功且不再执行“打开”步骤；10 秒仍未出现任务列表则重启淘宝。
// 点击后只等待并重新确认状态（不重复点击、不盲目点“关闭”），避免慢加载时误点面板自带的 × 把面板关掉。
function openTaskPanel() {
  var watchdog = PageWatchdog(Config.pageTimeout);
  var tapped = false;
  var announced = false;
  var popupLogged = false;
  var answerStage = 0;
  while (true) {
    Control.checkpoint();
    var state;
    try {
      state = Panel.withHidden(function () {
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        var texts = snapshotTexts();
        if (farmPopupInTexts(texts)) return 'popup';
        if (panelInTexts(texts)) return 'panel';
        if (answerInTexts(texts)) return 'answer';
        return 'farm';
      });
    } catch (error) {
      if (fatal(error)) throw error;
      return { ok: false, code: 'PANEL_ERROR', message: '读取任务列表失败' };
    }
    if (state === 'paused') continue;
    if (state === 'popup') {
      if (!popupLogged) {
        popupLogged = true;
        Log.info('检测到农场弹窗（施肥升级等提示），先关闭弹窗');
      }
      if (watchdog.due()) {
        var popupRestarted = watchdog.recover();
        if (popupRestarted.ok) {
          tapped = false;
          popupLogged = false;
          continue;
        }
        return popupRestarted.code === 'TIMEOUT' ?
          { ok: false, code: 'PANEL_ERROR', message: '未能关闭农场弹窗' } : popupRestarted;
      }
      Panel.setStatus('正在关闭农场弹窗…');
      var popupResult = closeFarmPopup();
      if (popupResult === 'paused') continue;
      if (popupResult === 'closed') {
        watchdog.reset();
        waitBetweenSteps();
        continue;
      }
      Control.wait(pollDelay());
      continue;
    }
    if (state === 'panel') {
      if (!announced) Log.info('任务列表已打开，无需重新打开');
      return { ok: true };
    }
    if (!announced) {
      // 确认不在任务列表页后才进入“打开任务列表”步骤；返回任务列表时面板默认已打开，不再重复打开。
      Panel.setStatus('正在打开任务列表…');
      Log.step('打开集肥料任务列表');
      announced = true;
    }
    if (watchdog.due()) {
      var restarted = watchdog.recover();
      if (restarted.ok) {
        tapped = false;
        answerStage = 0;
        continue;
      }
      return restarted.code === 'TIMEOUT' ?
        { ok: false, code: 'PANEL_ERROR', message: '未能打开任务列表' } : restarted;
    }
    if (state === 'answer') {
      var dismissed = dismissAnswerStep(answerStage);
      if (dismissed === 'paused') continue;
      if (dismissed === 'clicked') tapped = false;
      answerStage++;
      waitBetweenSteps();
      continue;
    }
    if (tapped) {
      // 任务列表加载/动画可能较慢：只等待并在下一轮重新确认状态。
      Control.wait(pollDelay());
      continue;
    }
    var result = Search.waitFor(collectButton, watchdog.remaining(), true);
    if (result === 'clicked') {
      watchdog.reset();
      tapped = true;
      waitBetweenSteps();
      continue;
    }
    if (result === 'error') return { ok: false, code: 'PANEL_ERROR', message: Search.errorMessage('读取集肥料按钮失败') };
    if (result === 'timeout') continue; // 下一轮 due() 触发重启恢复
    // failed：点击未成功，稍后重试
    Control.wait(pollDelay());
  }
}

// 从任意农场内页面回到任务列表：每次返回后确认是否已在农场主页/任务列表；
// 10 秒内未出现预期页面（或已离开淘宝）则退出淘宝并重新进入芭芭农场后继续。
function returnToTaskPanel() {
  Panel.setStatus('正在返回任务列表…');
  Log.step('返回任务列表');
  var backSteps = 0;
  var popupLogged = false;
  var answerStage = 0;
  var watchdog = PageWatchdog(Config.pageTimeout);
  while (true) {
    Control.checkpoint();
    var state;
    try {
      state = Panel.withHidden(function () {
        if (Control.isPaused() || Control.isStopped()) return 'paused';
        var foreground;
        try {
          foreground = foregroundPackage();
        } catch (error) {
          if (fatal(error)) throw error;
          return 'unknown';
        }
        if (!foreground) return 'unknown';
        if (foreground !== PKG) return 'other';
        try {
          var texts = snapshotTexts();
          if (farmPopupInTexts(texts)) return 'popup';
          if (panelInTexts(texts)) return 'panel';
          if (answerInTexts(texts)) return 'answer';
          if (homeInTexts(texts)) return 'home';
        } catch (error) {
          if (fatal(error)) throw error;
          return 'unknown';
        }
        return 'inside';
      });
    } catch (error) {
      if (fatal(error)) throw error;
      return { ok: false, code: 'RETURN_ERROR', message: '读取页面状态失败' };
    }
    if (state === 'paused') continue;
    if (state === 'panel') return { ok: true };
    if (state === 'popup') {
      if (!popupLogged) {
        popupLogged = true;
        Log.info('检测到农场弹窗（施肥升级等提示），先关闭弹窗');
      }
      if (watchdog.due()) {
        var popupRestarted = watchdog.recover();
        if (popupRestarted.ok) {
          backSteps = 0;
          popupLogged = false;
          continue;
        }
        return popupRestarted.code === 'TIMEOUT' ?
          { ok: false, code: 'RETURN_ERROR', message: '未能返回任务列表' } : popupRestarted;
      }
      Panel.setStatus('正在关闭农场弹窗…');
      var popupClosed = closeFarmPopup();
      if (popupClosed === 'paused') continue;
      if (popupClosed === 'closed') {
        watchdog.reset();
        waitBetweenSteps();
        continue;
      }
      Control.wait(pollDelay());
      continue;
    }
    if (state === 'home') return openTaskPanel();
    if (state === 'answer') {
      if (watchdog.due() || backSteps >= Config.maxBackSteps) {
        var answerRestarted = watchdog.recover();
        if (answerRestarted.ok) {
          backSteps = 0;
          answerStage = 0;
          continue;
        }
        return answerRestarted.code === 'TIMEOUT' ?
          { ok: false, code: 'RETURN_ERROR', message: '未能返回任务列表' } : answerRestarted;
      }
      // 按阶段轮换关闭候选（关闭按钮 → 返回手势 → 确认按钮 → 已发放按钮），避免某个候选点了没反应时原地死循环。
      var dismissed = dismissAnswerStep(answerStage);
      if (dismissed === 'paused') continue;
      if (dismissed === 'backed') backSteps++;
      answerStage++;
      waitBetweenSteps();
      continue;
    }
    if (state === 'other' || backSteps >= Config.maxBackSteps || watchdog.due()) {
      var restarted = watchdog.recover();
      if (restarted.ok) {
        backSteps = 0;
        continue;
      }
      return restarted.code === 'TIMEOUT' ?
        { ok: false, code: 'RETURN_ERROR', message: '未能返回任务列表' } : restarted;
    }
    if (state === 'inside') {
      var backed = backGesture();
      if (backed === 'paused') continue;
      if (backed !== 'swiped') {
        Control.wait(pollDelay());
        continue;
      }
      backSteps++;
      waitBetweenSteps();
      continue;
    }
    Control.wait(pollDelay());
  }
}

module.exports = {
  Config: Config,
  foregroundPackage: foregroundPackage,
  farmEntry: farmEntry,
  isFarmHome: isFarmHome,
  isTaskPanel: isTaskPanel,
  isAnswerPage: isAnswerPage,
  answerOption: answerOption,
  isSearchLandingPage: isSearchLandingPage,
  hasBrowsePill: hasBrowsePill,
  isProductDetail: isProductDetail,
  landingKind: landingKind,
  readRows: readRows,
  dumpPage: dumpPage,
  swipeUp: swipeUp,
  swipeDown: swipeDown,
  performSearch: performSearch,
  popupCloseNode: popupCloseNode,
  clearFarmPopup: clearFarmPopup,
  rewardNode: rewardNode,
  collectRewards: collectRewards,
  hasDoneSignal: hasDoneSignal,
  hasBrowseCountdown: hasBrowseCountdown,
  browseEndInfo: browseEndInfo,
  back: backGesture,
  exitTaobao: exitTaobao,
  recoverPage: recoverPage,
  ensureFarmHome: ensureFarmHome,
  openTaskPanel: openTaskPanel,
  returnToTaskPanel: returnToTaskPanel,
  guard: guard,
  riskText: riskText,
  limitText: limitText,
  failure: failure
};

  };
  // 来源：tasks.js
  modules["tasks"] = function (module, exports, require) {
// 任务分类与执行器：每种任务类型封装为独立执行方法，通过注册表扩展新类型。
// 本模块不直接依赖 ui/farm，页面能力全部由 env = { ui, farm } 注入，便于单测。
var DONE_BUTTONS = ['已完成', '已领取', '已做完', '已结束', '明日再来'];
// 仅这 4 类任务的动作按钮可执行；“去逛逛/继续逛”等跨应用、逛其它 App/小程序的入口一律不做。
var ACTIONABLE_BUTTONS = ['去完成', '去领取', '去签到', '去答题', '去浏览', '去搜索', '去查看', '待领取'];

var MAX_PANEL_SWIPES = 20;   // 任务面板最多上滑次数
var MAX_LANDING_STEPS = 5;   // 浏览落地页最多跳转步数

function fail(message) {
  return { ok: false, message: message };
}

function rethrowFatal(error) {
  if (error && (error.code === 'RISK' || error.code === 'RATE_LIMIT')) throw error;
  if (/Interrupted/.test(String(error))) throw error;
}

// 预期结果没出现时先走页面兜底恢复（返回 → 退出淘宝 → 重新进入芭芭农场），
// 由 execute 回到任务列表后重试一次；重试用的 env.noRecover 标记避免反复恢复。
function failRecovered(env, message, reason) {
  var outcome = fail(message);
  if (env.noRecover) return outcome;
  if (!env.farm || typeof env.farm.recoverPage !== 'function') return outcome;
  var result = null;
  try {
    result = env.farm.recoverPage(reason || message);
  } catch (error) {
    rethrowFatal(error);
    result = null;
  }
  if (result && result.ok) outcome.recovered = true;
  else outcome.recoverFailed = true;
  return outcome;
}

// 签到/礼包等原地生效任务：点击后轮询任务行，确认点击确实生效
// （行已完成/消失/进度前进）；点击被弹窗等吞掉时行保持可执行，返回 false 触发恢复重试。
function tapTookEffect(env, task) {
  var ui = env.ui, farm = env.farm;
  for (var i = 0; i < 2; i++) {
    ui.Control.checkpoint();
    ui.Control.wait(i === 0 ? ui.logNormal(1100, 0.3, 650, 1700) : ui.pollDelay());
    var rows = farm.readRows();
    var row = null;
    for (var j = 0; j < rows.length; j++) {
      if (rows[j].title === task.title) { row = rows[j]; break; }
    }
    if (!row) return true; // 行完成后消失
    if (!actionable(row)) return true; // 按钮变为已完成/已领取等
    if (task.row && row.current > task.row.current) return true; // 多轮任务进度前进
  }
  return false;
}

function rowText(row) {
  return [row.title, row.subtitle, row.buttonText].join(' ');
}

function actionable(row) {
  if (DONE_BUTTONS.indexOf(row.buttonText) >= 0) return false;
  if (ACTIONABLE_BUTTONS.indexOf(row.buttonText) < 0) return false;
  return !(row.total > 0 && row.current >= row.total);
}

// ---------- 任务分类 ----------

function classify(row) {
  if (!row || !actionable(row)) return null;
  for (var i = 0; i < KINDS.length; i++) {
    var params = KINDS[i].match(row);
    if (params) return { title: row.title, kind: KINDS[i].name, params: params, row: row };
  }
  return null;
}

function kindOf(task) {
  for (var i = 0; i < KINDS.length; i++) if (KINDS[i].name === task.kind) return KINDS[i];
  return null;
}

// ---------- 任务列表读取 ----------

// 可见列表内容签名：标题 + 按钮 + 行位置。带上行位置后，即使滑动后可见行标题不变
// （只滚动了半行/部分行），签名也会变化，不会误判“已到底部”。
function panelSignature(rows) {
  return rows.map(function (row) {
    return row.rawTitle + '|' + row.buttonText + '|' + Math.round(row.top || 0);
  }).join(';');
}

function kindLabel(kind) {
  for (var i = 0; i < KINDS.length; i++) if (KINDS[i].name === kind) return KINDS[i].label;
  return kind;
}

// 读取任务列表可见行（空读保护）：不能把“读不到行”当成“列表已到底部”。
// - 当前不在任务列表（弹层/返回手势带走页面）时先 returnToTaskPanel 回到任务列表再读；
// - 仍在任务列表但读不到行（下拉刷新/加载动画/节点暂不可用）时按轮询间隔等待后重读。
// 返回 { ok: true, rows } 或 { ok: false, code: 'PANEL' | 'EMPTY', rows: [] }。
function readPanelRows(env, reason) {
  var ui = env.ui, farm = env.farm;
  var tries = 6;
  for (var i = 0; i < tries; i++) {
    ui.Control.checkpoint();
    var rows = farm.readRows();
    if (rows && rows.length) return { ok: true, rows: rows };
    var onPanel = true;
    if (typeof farm.isTaskPanel === 'function') {
      try {
        onPanel = farm.isTaskPanel();
      } catch (error) {
        rethrowFatal(error);
        onPanel = true;
      }
    }
    if (!onPanel) {
      ui.Log.warn((reason || '读取任务列表') + '时不在任务列表，重新打开任务列表');
      if (typeof farm.returnToTaskPanel !== 'function') return { ok: false, code: 'PANEL', rows: [] };
      var back = farm.returnToTaskPanel();
      if (!back || !back.ok) return { ok: false, code: 'PANEL', rows: [] };
      continue;
    }
    if (i < tries - 1) {
      ui.Log.warn('任务列表暂时读取为空（' + (reason || '读取任务列表') + '），等待页面刷新后重读（第 ' + (i + 1) + ' 次）');
      ui.Control.wait(ui.pollDelay(i));
    }
  }
  return { ok: false, code: 'EMPTY', rows: [] };
}

// 解释一行任务为何不执行，写入日志便于排查任务识别/跳过规则。
function skipDetail(row) {
  if (DONE_BUTTONS.indexOf(row.buttonText) >= 0) return '按钮已完成[' + row.buttonText + ']';
  if (ACTIONABLE_BUTTONS.indexOf(row.buttonText) < 0) return '按钮不可执行[' + row.buttonText + ']';
  if (row.total > 0 && row.current >= row.total) return '进度已完成(' + row.current + '/' + row.total + ')';
  return '未匹配4类任务';
}

// 把任务列表滚回顶部：向下滑动直到面板内容连续两次不再变化（说明已到顶部），
// 避免列表停留在下方时只往上滑、漏掉上方可执行任务。
// 单次滑动可能被页面吞掉/卡住导致内容未变化，只判一次会误以为已到顶部，因此需再次滑动确认。
function scrollPanelToTop(env, initialSignature) {
  var ui = env.ui, farm = env.farm;
  if (typeof farm.swipeDown !== 'function') return;
  var signature = initialSignature || '', stuck = 0;
  for (var i = 0; i < MAX_PANEL_SWIPES; i++) {
    ui.Log.info('向下滑动回列表顶部（第 ' + (i + 1) + ' 次）');
    var moved = farm.swipeDown();
    if (moved !== 'swiped') {
      ui.Log.warn('下滑回顶未执行：' + moved);
      continue;
    }
    ui.waitListStep();
    ui.Control.checkpoint();
    farm.guard();
    var read = readPanelRows(env, '下滑回顶');
    if (!read.ok) {
      ui.Log.warn('下滑回顶时任务列表无法读取（' + read.code + '），停止回顶');
      return;
    }
    var next = panelSignature(read.rows);
    if (next === signature) {
      stuck++;
      if (stuck >= 2) return;
      ui.Log.info('下滑后任务列表没有变化，再下滑一次确认是否已到顶部');
    } else {
      stuck = 0;
    }
    signature = next;
  }
}

function rowByTitle(rows, title) {
  for (var i = 0; i < rows.length; i++) if (rows[i].title === title) return rows[i];
  return null;
}

// 在任务面板中按标题查找任务行：先看当前可见行，找不到则先回到顶部再向下翻找；
// 滑到底仍未找到返回 null。currentRows 为调用方刚读取的可见行（可选，避免重复读取）。
function findRowByTitle(env, title, currentRows) {
  var ui = env.ui, farm = env.farm;
  ui.Control.checkpoint();
  if (!currentRows) {
    farm.guard();
    currentRows = farm.readRows();
  }
  var rows = currentRows;
  var found = rowByTitle(rows, title);
  if (found) return found;
  ui.Log.info('按标题查找任务行：当前屏未找到「' + title + '」（可见 ' + rows.length + ' 行），回顶后上滑查找');
  scrollPanelToTop(env, panelSignature(rows));
  var signature = '', stuck = 0, hasBase = false, lastSwipeOk = false;
  for (var swipes = 0; swipes <= MAX_PANEL_SWIPES; swipes++) {
    ui.Control.checkpoint();
    farm.guard();
    var read = readPanelRows(env, '按标题查找任务行');
    if (!read.ok) {
      ui.Log.warn('按标题查找任务行时任务列表无法读取（' + read.code + '）：' + title);
      return null;
    }
    rows = read.rows;
    found = rowByTitle(rows, title);
    if (found) {
      if (swipes > 0) ui.Log.info('上滑 ' + swipes + ' 次后找到任务行：' + title);
      return found;
    }
    var next = panelSignature(rows);
    if (swipes === MAX_PANEL_SWIPES) {
      ui.Log.info('未能找到任务行：' + title + '（已上滑 ' + swipes + ' 次，已达上限）');
      return null;
    }
    // 只有“上滑手势执行成功且列表内容没变化”才累计到底部确认：
    // 首次读取只建立基准；手势失败（lastSwipeOk=false）时内容不变是预期内的，不据此判到底部。
    if (hasBase && lastSwipeOk) {
      if (next === signature) {
        stuck++;
        if (stuck >= 2) {
          ui.Log.info('未能找到任务行：' + title + '（已上滑 ' + swipes + ' 次，列表到底）');
          return null;
        }
        ui.Log.info('上滑后任务列表没有变化，再上滑一次确认是否已到底部');
      } else {
        stuck = 0;
      }
    }
    hasBase = true;
    signature = next;
    ui.Log.info('上滑查找任务行（第 ' + (swipes + 1) + ' 次）');
    var moved = farm.swipeUp();
    lastSwipeOk = moved === 'swiped';
    if (!lastSwipeOk) ui.Log.warn('上滑查找未执行：' + moved + '，手势无效不计入到底部确认');
    ui.waitListStep();
  }
  return null;
}

// 从任务面板找到第一个可执行任务；每行都会在控制台打印便于排查。
// 当前可见区域没有可执行任务时，先回到列表顶部再向下翻找，避免漏掉上方任务。
function findNext(env, accept) {
  var ui = env.ui, farm = env.farm;
  var logged = {};
  function pick(rows) {
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var key = row.rawTitle + '|' + row.subtitle + '|' + row.buttonText;
      var task = classify(row);
      var accepted = !!task && (!accept || accept(task));
      if (!logged[key]) {
        logged[key] = true;
        var note = accepted ? '可执行：' + kindLabel(task.kind) :
          (task ? '暂不执行：连续失败已达重试上限' : '跳过：' + skipDetail(row));
        ui.Log.info('任务行：' + row.rawTitle + ' | ' + row.subtitle + ' | ' + row.buttonText + ' → ' + note);
      }
      if (!accepted) continue;
      return task;
    }
    return null;
  }
  ui.Control.checkpoint();
  // 任务间隔期间可能弹出施肥升级等营销弹窗覆盖任务面板：先识别并关闭弹窗，再读取任务行
  // （弹窗本身不会报风控，但会吞掉对任务按钮的点击，导致同一任务反复重试）。
  var popup = farm.clearFarmPopup();
  if (!popup.ok) {
    ui.Log.warn(popup.message);
    // 弹窗始终关不掉（未知弹层遮挡）：先走页面兜底恢复，再回任务列表重新尝试关闭。
    if (typeof farm.recoverPage === 'function') {
      var recovered = farm.recoverPage(popup.message);
      if (recovered && recovered.ok) {
        farm.returnToTaskPanel();
        popup = farm.clearFarmPopup();
        if (!popup.ok) {
          ui.Log.warn(popup.message);
          return null;
        }
      } else {
        return null;
      }
    } else {
      return null;
    }
  }
  if (popup.closed) ui.Log.info('农场弹窗已关闭，继续查找任务');
  env.lastFind = '';
  var read = readPanelRows(env, '查找任务');
  if (!read.ok) {
    ui.Log.warn('查找任务时任务列表无法读取（' + read.code + '），不判定已到底部');
    env.lastFind = read.code === 'EMPTY' ? 'empty' : 'panel';
    return null;
  }
  var rows = read.rows;
  var task = pick(rows);
  if (task) return task;
  ui.Log.info('当前屏幕没有可执行任务（可见 ' + rows.length + ' 行），开始回顶/上滑查找');
  scrollPanelToTop(env, panelSignature(rows));
  var signature = '', swipes = 0, stuck = 0, hasBase = false, lastSwipeOk = false;
  while (true) {
    ui.Control.checkpoint();
    farm.guard();
    read = readPanelRows(env, '上滑查找任务');
    if (!read.ok) {
      ui.Log.warn('上滑查找任务时任务列表无法读取（' + read.code + '），不判定已到底部');
      env.lastFind = read.code === 'EMPTY' ? 'empty' : 'panel';
      return null;
    }
    rows = read.rows;
    task = pick(rows);
    if (task) {
      if (swipes > 0) ui.Log.info('上滑 ' + swipes + ' 次后找到任务：' + task.title);
      return task;
    }
    var next = panelSignature(rows);
    if (swipes >= MAX_PANEL_SWIPES) {
      ui.Log.info('已上滑 ' + swipes + ' 次仍未找到可执行任务（已达上限）');
      env.lastFind = 'limit';
      return null;
    }
    // 只有“上滑手势执行成功且列表内容没变化”才累计到底部确认：
    // 首次读取只建立基准（之前 signature 为空时，空读/首屏都会被误判成“没有变化”）；
    // 手势失败（lastSwipeOk=false）时内容不变是预期内的，不据此判到底部。
    if (hasBase && lastSwipeOk) {
      if (next === signature) {
        // 滑动后内容没变可能是单次手势被页面吞掉/卡住，再上滑一次确认；连续两次不变才算到底部。
        stuck++;
        if (stuck >= 2) {
          ui.Log.info('任务列表已滑动到底部，没有更多可执行任务（已上滑 ' + swipes + ' 次）');
          env.lastFind = 'bottom';
          return null;
        }
        ui.Log.info('上滑后任务列表没有变化，再上滑一次确认是否已到底部');
      } else {
        stuck = 0;
      }
    }
    hasBase = true;
    signature = next;
    swipes++;
    ui.Log.info('上滑翻找任务（第 ' + swipes + ' 次）');
    var moved = farm.swipeUp();
    lastSwipeOk = moved === 'swiped';
    if (!lastSwipeOk) ui.Log.warn('上滑翻找任务未执行：' + moved + '，手势无效不计入到底部确认');
    ui.waitListStep();
  }
}

function clickRowButton(env, task) {
  for (var i = 0; i < 3; i++) {
    env.ui.Control.checkpoint();
    // 首次点击直接复用 findNext 刚读到的任务行节点，避免再次扫描整页重读列表；
    // 复用节点点击失败（页面刷新导致节点失效）时回退为按标题重新查找。
    var cached = i === 0 && task.row && task.row.buttonNode;
    var row = cached ? task.row : findRowByTitle(env, task.title);
    if (!row) return 'missing';
    env.ui.Log.info('点击任务按钮：' + row.title + ' | ' + row.buttonText);
    var clicked = env.ui.tapNode(row.buttonNode);
    if (clicked === 'clicked') return 'clicked';
    if (clicked === 'paused') continue;
    if (cached) {
      env.ui.Log.warn('复用任务行点击失败，重新查找任务行');
      continue;
    }
    return 'failed';
  }
  return 'failed';
}

function dismissRewards(env) {
  env.ui.Control.checkpoint();
  var result = env.farm.collectRewards();
  if (result === 'failed') env.ui.Log.warn('关闭奖励弹层失败');
}

function waitUntil(env, condition, timeout) {
  var ui = env.ui;
  var start = ui.Control.activeNow();
  while (ui.Control.activeNow() - start < timeout) {
    ui.Control.checkpoint();
    try {
      // 页面上出现风控时，condition（farm.isAnswerPage 的同屏快照）会抛 RISK/RATE_LIMIT。
      if (condition()) return true;
    } catch (error) {
      rethrowFatal(error);
    }
    ui.Control.wait(ui.pollDelay());
  }
  return false;
}

// 读取当前前台包名（读不到或出错时返回空串），用于识别页面是否已离开淘宝。
function foregroundOf(farm) {
  try {
    if (typeof farm.foregroundPackage === 'function') return farm.foregroundPackage() || '';
  } catch (error) {
    rethrowFatal(error);
  }
  return '';
}

// 页面识别失败时输出诊断：当前前台包名（是否离开淘宝）+ 页面文本快照，便于排查真机布局差异。
function dumpDiagnosis(env, reason) {
  var ui = env.ui, farm = env.farm;
  var foreground = foregroundOf(farm);
  var pkg = farm.Config && farm.Config.packageName;
  var foreign = !!(pkg && foreground && foreground !== pkg);
  if (foreground) {
    ui.Log.info(reason + '，当前前台：' + foreground + (foreign ? '（已离开淘宝）' : ''));
  }
  if (typeof farm.dumpPage === 'function') farm.dumpPage(reason + '，当前页面文本', foreign);
  return { foreground: foreground, foreign: foreign };
}

// ---------- 各类型任务执行方法 ----------

// 签到 / 领肥料礼包：点击按钮后原地生效，不做任何额外操作（不领弹层、不返回），直接进入下一个任务。
// 任务列表页不做步骤间隔，只靠 entry 里的任务间隔冷却。
function runTap(task, env) {
  var clicked = clickRowButton(env, task);
  if (clicked !== 'clicked') {
    return failRecovered(env, clicked === 'missing' ? '未找到任务行' : '点击任务按钮失败', '任务按钮点击失败');
  }
  env.farm.guard();
  if (!tapTookEffect(env, task)) {
    return failRecovered(env, '点击后任务状态未变化', '点击任务后任务状态未变化');
  }
  return { ok: true, message: '已点击，继续下一任务' };
}

// 答题：点击后弹出题目，默认选择 A；答题后只需返回任务列表（不滑动、不点奖励）。
function runAnswer(task, env) {
  var ui = env.ui, farm = env.farm;
  var clicked = clickRowButton(env, task);
  if (clicked !== 'clicked') {
    return failRecovered(env, clicked === 'missing' ? '未找到任务行' : '点击答题按钮失败', '任务按钮点击失败');
  }
  if (!waitUntil(env, farm.isAnswerPage, farm.Config.pageTimeout)) {
    dumpDiagnosis(env, '未识别到答题页');
    return failRecovered(env, '未出现答题弹层', '未识别到答题页');
  }
  ui.Log.step('正在作答', '默认选择 A');
  ui.Control.wait(ui.logNormal(1500, 0.3, 800, 2500));
  var option = farm.answerOption('A');
  if (!option) {
    dumpDiagnosis(env, '未找到答题选项 A');
    var close = farm.popupCloseNode();
    if (close) ui.tapNode(close);
    return failRecovered(env, '未找到答案选项', '未找到答题选项 A');
  }
  if (ui.tapNode(option) !== 'clicked') return failRecovered(env, '点击答案选项失败', '点击答案选项失败');
  ui.Control.wait(ui.logNormal(1200, 0.35, 700, 2200));
  // 风控检查由随后 returnToTaskPanel 的同屏快照完成，这里不再重复扫描。
  return { ok: true, message: '已作答，返回任务列表' };
}

// 浏览类落地页识别：按页面类型选择浏览方式——
// 搜索落地页先完成搜索；自带倒计时/浮窗页、带“详情 >”入口页、普通信息流/商品列表页
// 一律留在当前页原地滑动浏览，不点击商品卡片或详情入口进入详情页；
// 只有点击去完成后已经直接落在商品/视频详情页时，在该页停留浏览后返回上一页判断完成。
function reachBrowsePage(env) {
  var ui = env.ui, farm = env.farm;
  var foreignSteps = 0;
  for (var step = 0; step < MAX_LANDING_STEPS; step++) {
    ui.Control.checkpoint();
    var kind;
    try {
      // landingKind 内部一次快照同时完成风控检查与页面分类。
      kind = farm.landingKind();
    } catch (error) {
      rethrowFatal(error);
      kind = 'unknown';
    }
    ui.Log.info('浏览落地页识别：' + kind + '（第 ' + (step + 1) + ' 步）');
    if (kind === 'browse') return { ok: true, detail: true };
    if (kind === 'done') {
      ui.Log.info('页面已出现任务完成标志，直接视为浏览完成');
      return { ok: true, done: true };
    }
    if (kind === 'panel') {
      // 点击任务按钮后页面仍停留在任务列表（点击被弹窗吞掉/未跳转）：恢复后重试。
      return failRecovered(env, '点击任务后仍停留在任务列表', '点击任务后仍停留在任务列表');
    }
    if (kind === 'search') {
      var searched = farm.performSearch();
      if (!searched.ok) {
        // 搜索发现没有推荐词是页面内容问题，重进也不会出现推荐词，不触发恢复。
        if (searched.code === 'NO_SUGGESTION') return fail(searched.message);
        return failRecovered(env, searched.message, searched.message);
      }
      continue;
    }
    if (kind === 'detail') {
      // 情况3 落地页带“详情 >”入口：留在当前页滑动浏览，不再点入口进入详情页。
      ui.Log.info('落地页带“详情 >”入口：留在当前页滑动浏览（不点详情入口）');
      return { ok: true };
    }
    if (kind === 'inline') {
      // 自带倒计时胶囊/浮窗的页面（搜索结果页数字胶囊“13 滑动浏览得肥料 +400”，或
      // 商品列表页右侧“滑动浏览得肥料”小浮窗，计时结束浮窗文字变为“任务完成”）：
      // 留在本页滑动浏览直至任务完成，不点击商品进入详情。
      ui.Log.info('搜索/信息流页自带倒计时/浮窗：留在当前页滑动浏览（不进入详情页）');
      return { ok: true };
    }
    if (kind === 'feed') {
      // 普通商品列表/瀑布流页：同样留在本页滑动浏览，不点击商品进入详情页。
      ui.Log.info('信息流/商品列表页：留在当前页滑动浏览（不进入详情页）');
      return { ok: true };
    }
    // unknown：页面仍在加载/过渡中，稍候再看；前台已离开淘宝（跳到其它 App/桌面）连续 2 步即失败。
    var diagnosis = dumpDiagnosis(env, '浏览落地页未识别（第 ' + (step + 1) + ' 步）');
    if (diagnosis.foreign) foreignSteps++;
    if (foreignSteps >= 2) {
      return failRecovered(env, '已离开淘宝（' + diagnosis.foreground + '），未进入浏览页面', '已离开淘宝');
    }
    ui.Control.wait(ui.logNormal(1600, 0.3, 900, 3200));
  }
  return failRecovered(env, '未能进入浏览页面', '浏览落地页未识别');
}

// 浏览页滑动节奏：每 3–5 秒上滑一次（拟人化弧线滑动 + 随机停顿）。
function swipeIntervalMs(ui) {
  return ui.randInt(3000, 5000);
}

// 原地滑动浏览：留在当前页每 3–5 秒上滑一次，直到出现任务完成标志，
// 或此前出现过浏览倒计时/浮窗、之后倒计时消失（都视为任务完成）。
// 页面从未出现过倒计时且一直没出现完成标志时，等待到安全预算用完触发页面恢复重试。
// 浮窗只显示“浏览商品”，不再显示倒计时秒数。
function browseInPlace(env, task) {
  var ui = env.ui, farm = env.farm;
  var seconds = browseSeconds(task);
  var budget = Math.max((seconds > 0 ? seconds * 1000 : 12000) + 6000, 12000);
  var start = ui.Control.activeNow();
  var end = start + budget;
  var nextSwipeAt = start + swipeIntervalMs(ui);
  var sawCounting = false;
  while (true) {
    ui.Control.checkpoint();
    // 一次快照同时判断完成标志、倒计时与风控，避免每轮多次全树扫描。
    var info = farm.browseEndInfo();
    if (info.done) {
      ui.Log.info('检测到任务完成标志');
      return { ok: true };
    }
    if (info.counting) sawCounting = true;
    else if (sawCounting) {
      ui.Log.info('浏览倒计时已消失，视为任务结束');
      return { ok: true };
    }
    var now = ui.Control.activeNow();
    if (now >= end) break;
    if (now >= nextSwipeAt) {
      var moved = farm.swipeUp();
      if (moved !== 'swiped' && moved !== 'paused') ui.Log.warn('浏览页上滑未执行：' + moved);
      nextSwipeAt = now + swipeIntervalMs(ui);
      continue;
    }
    var part = Math.min(ui.logNormal(1000, 0.3, 800, 1500), end - now, nextSwipeAt - now);
    if (part > 0) ui.Control.wait(part);
  }
  return failRecovered(env, '浏览任务未完成：浏览倒计时仍存在', '浏览倒计时仍存在');
}

// 任务副标题声明的浏览秒数（如“浏览15秒得”）；匹配不到返回 0。
function browseSeconds(task) {
  return task && task.params && task.params.seconds > 0 ? task.params.seconds : 0;
}

// 随机停留时长（8–12s）短于任务副标题要求（如“浏览15秒”）时需补足的等待毫秒数；
// 额外留 1s 缓冲，覆盖页面倒计时起始时刻与页面加载耗时的差异。
function browseRemainMs(task, stayedMs) {
  var seconds = browseSeconds(task);
  if (!seconds) return 0;
  return Math.max(0, seconds * 1000 + 1000 - stayedMs);
}

// 详情页停留浏览：每 3–5 秒上滑一次；详情页看不到完成标志，结束后由调用方返回上一页判断。
function browseStay(env, ms) {
  var ui = env.ui, farm = env.farm;
  var start = ui.Control.activeNow();
  var end = start + ms;
  var nextSwipeAt = start + swipeIntervalMs(ui);
  while (ui.Control.activeNow() < end) {
    ui.Control.checkpoint();
    farm.guard();
    var now = ui.Control.activeNow();
    if (now >= nextSwipeAt) {
      var moved = farm.swipeUp();
      if (moved !== 'swiped' && moved !== 'paused') ui.Log.warn('浏览页上滑未执行：' + moved);
      nextSwipeAt = now + swipeIntervalMs(ui);
      continue;
    }
    var part = Math.min(ui.logNormal(1000, 0.3, 800, 1500), end - now, nextSwipeAt - now);
    if (part > 0) ui.Control.wait(part);
  }
}

// 从详情页返回上一页：详情页本身不会出现完成标志与倒计时变化，需回到上一页判断。
function returnToPrevPage(env) {
  var ui = env.ui, farm = env.farm;
  for (var i = 0; i < 3; i++) {
    ui.Control.checkpoint();
    farm.guard();
    var backed = farm.back();
    if (backed === 'swiped') {
      ui.waitBetweenSteps();
      return { ok: true };
    }
    if (backed === 'paused') continue;
    ui.Log.warn('返回上一页失败：' + backed);
    ui.Control.wait(ui.logNormal(900, 0.3, 700, 1400));
  }
  return failRecovered(env, '返回上一页失败', '返回上一页失败');
}

// 返回上一页后判断浏览任务是否结束：出现任务完成标志，或浏览倒计时已消失，都视为任务结束。
function waitBrowseFinished(env) {
  var ui = env.ui, farm = env.farm;
  for (var i = 0; i < 4; i++) {
    ui.Control.checkpoint();
    // 一次快照同时判断完成标志与倒计时（含风控检查），避免每轮多次全树扫描。
    var info = farm.browseEndInfo();
    if (info.done) {
      ui.Log.info('检测到任务完成标志');
      return { ok: true };
    }
    if (!info.counting) {
      ui.Log.info('浏览倒计时已消失，视为任务结束');
      return { ok: true };
    }
    if (i < 3) ui.Control.wait(ui.logNormal(1000, 0.3, 800, 1500));
  }
  return failRecovered(env, '浏览任务未完成：浏览倒计时仍存在', '浏览倒计时仍存在');
}

// 浏览完成后返回任务列表前的随机等待：500–2300ms，其中 90% 在 1800ms 内。
function returnDelayMs(ui) {
  if (Math.random() < 0.9) return ui.randInt(500, 1800);
  return ui.randInt(1800, 2300);
}

function waitBeforeReturn(env) {
  var ui = env.ui;
  var delay = returnDelayMs(ui);
  ui.Log.info('浏览结束，随机等待 ' + delay + ' ms 后返回任务列表');
  ui.Control.wait(delay);
}

// 浏览任务：点击去完成 → 识别落地页（搜索页先搜索）→ 留在浏览页每 3–5 秒滑动浏览至任务完成
// → 领奖励 → 随机等待后返回任务列表。
function runBrowse(task, env) {
  var ui = env.ui;
  var clicked = clickRowButton(env, task);
  if (clicked !== 'clicked') {
    return failRecovered(env, clicked === 'missing' ? '未找到任务行' : '点击去完成按钮失败', '任务按钮点击失败');
  }
  var reached = reachBrowsePage(env);
  if (!reached.ok) return reached;
  if (!reached.done) {
    if (reached.detail) {
      // 点击去完成后直接落在商品/视频详情页：详情页看不到完成标志，停留滑动浏览后返回上一页判断。
      ui.Log.step('浏览商品', '留在详情页滑动浏览，每 3–5 秒上滑一次');
      var ms = ui.randInt(8000, 12000);
      var remain = browseRemainMs(task, ms);
      ui.Log.info('当前已在商品/视频详情页：停留浏览约 ' + Math.max(1, Math.round((ms + remain) / 1000)) + ' 秒后返回上一页判断完成');
      if (remain > 0) {
        ui.Log.info('随机停留短于任务浏览时长，继续留在浏览页补足等待约 ' + Math.max(1, Math.round(remain / 1000)) + ' 秒');
      }
      browseStay(env, ms + remain);
      var prev = returnToPrevPage(env);
      if (!prev.ok) return prev;
      var finished = waitBrowseFinished(env);
      if (!finished.ok) return finished;
    } else {
      ui.Log.step('浏览商品', '留在当前页滑动浏览，每 3–5 秒上滑一次');
      var inPlace = browseInPlace(env, task);
      if (!inPlace.ok) return inPlace;
    }
  }
  dismissRewards(env);
  waitBeforeReturn(env);
  return { ok: true, message: '浏览完成' };
}

// 任务类型注册表：match 返回参数对象（不匹配返回 null），run 为独立执行方法。
var KINDS = [
  {
    name: 'browse',
    label: '浏览任务',
    match: function (row) {
      var match = /浏览\s*(\d+)\s*(?:秒|s)/i.exec(row.subtitle || '');
      if (!match) return null;
      var seconds = Number(match[1]);
      return seconds > 0 && seconds <= 120 ? { seconds: seconds } : null;
    },
    run: runBrowse
  },
  {
    name: 'answer',
    label: '答题任务',
    match: function (row) {
      if (/答题/.test(row.buttonText || '')) return {};
      return /答题|问答/.test([row.title, row.subtitle].join(' ')) ? {} : null;
    },
    run: runAnswer
  },
  {
    name: 'sign',
    label: '签到任务',
    match: function (row) {
      // 只认“去签到”按钮或明确的每日签到任务；标题里带“签到”但按钮是去逛逛等跨应用任务不执行。
      if (/签到/.test(row.buttonText || '')) return {};
      return /每日签到|签到领|签到得/.test([row.title, row.subtitle].join(' ')) ? {} : null;
    },
    run: runTap,
    requiresReturn: false // 点击后无需返回，留在任务列表继续下一个任务
  },
  {
    name: 'gift',
    label: '领肥料礼包',
    match: function (row) {
      return /领肥料礼包/.test(rowText(row)) ? {} : null;
    },
    run: runTap,
    requiresReturn: false // 点击后无需返回，留在任务列表继续下一个任务
  }
];

// ---------- 执行入口 ----------

// 重试任务时不复用旧行节点（页面重启后节点已失效），用恢复后任务列表里重新读到的行（row）。
function retryTask(task, row) {
  return { title: task.title, kind: task.kind, params: task.params, row: row || null };
}

// 执行一个任务：运行执行器 → 返回任务列表（sign/gift 原地完成无需返回）。
// 执行器因预期结果没出现而触发页面恢复（recovered）时，回到任务列表后重试一次；
// 恢复（退出淘宝重进）后任务列表可能已刷新：只按当前可见行判断是否还值得重试，
// 不再按标题回顶/翻页找已消失的旧任务行（真机大列表逐行读取很慢）。
// 任务列表自己会刷新/筛选任务状态，这里不再校验进度；atPanel 标记供 entry 判断是否还需打开任务列表。
function execute(env, task) {
  var ui = env.ui, farm = env.farm;
  var kind = kindOf(task);
  ui.Log.step('执行任务', (kind ? kind.label : task.kind) + '：' + task.title);
  var outcome = kind ? kind.run(task, env) : fail('未知任务类型');
  var atPanelAfterRecover = false; // 恢复后跳过/视为已完成（未重试），已停在任务列表，无需再返回
  if (kind && outcome && outcome.recovered) {
    ui.Log.warn(outcome.message + '，返回任务列表后重试：' + task.title);
    var backToPanel = farm.returnToTaskPanel();
    if (!backToPanel.ok) {
      var backFail = fail(backToPanel.message);
      backFail.atPanel = false;
      return backFail;
    }
    var fresh = rowByTitle(farm.readRows(), task.title);
    if (!fresh) {
      ui.Log.warn('任务列表已刷新，未找到任务行：' + task.title + '，跳过重试');
      outcome = fail('任务列表已刷新，任务行已消失');
      atPanelAfterRecover = true;
    } else if (!actionable(fresh)) {
      ui.Log.info('恢复后任务已是完成状态，视为完成：' + task.title);
      outcome = { ok: true, message: '恢复后任务已完成' };
      atPanelAfterRecover = true;
    } else {
      outcome = kind.run(retryTask(task, fresh), { ui: ui, farm: farm, noRecover: true });
    }
  }
  if (!atPanelAfterRecover && (!kind || kind.requiresReturn !== false || !!(outcome && (outcome.recovered || outcome.recoverFailed)))) {
    var back = farm.returnToTaskPanel();
    if (!back.ok) {
      var failBack = fail(back.message);
      failBack.atPanel = false;
      return failBack;
    }
  }
  outcome.atPanel = true;
  return outcome;
}

module.exports = {
  DONE_BUTTONS: DONE_BUTTONS,
  classify: classify,
  findNext: findNext,
  execute: execute
};

  };
  // 来源：account.js
  modules["account"] = function (module, exports, require) {
// 账号切换模块：芭芭农场任务列表没有可执行任务时，自动切换淘宝账号继续执行。
// 流程：回到淘宝首页 → 我的淘宝 → 设置 → 切换账号 → 记录当前账号为已执行 →
// 切换到下一个未执行账号；所有账号都执行过则返回 done，由入口终止程序。
var ui = require('./ui');
var farm = require('./farm');
var Control = ui.Control, Panel = ui.Panel, Log = ui.Log;
var waitBetweenSteps = ui.waitBetweenSteps;

var PKG = farm.Config.packageName;

var Config = {
  pageTimeout: farm.Config.pageTimeout,
  maxSettingsSwipes: 3
};

// 账号列表里的非账号功能行。
var NOISE_RE = /添加账号|切换其他账号|管理账号|退出登录|登录其他账号|更多账号|账号与安全|安全中心/;
// 账号卡片里的状态徽标/操作文案，不参与账号名拼接。
var BADGE_RE = /当前登录|切换|确定|取消|登录/;

// ---------- 基础查询 ----------

function count(nodes) {
  if (!nodes) return 0;
  if (typeof nodes.size === 'function') return nodes.size();
  return nodes.length || 0;
}

function at(nodes, index) {
  return typeof nodes.get === 'function' ? nodes.get(index) : nodes[index];
}

function list(nodes) {
  var out = [];
  for (var i = 0; i < count(nodes); i++) out.push(at(nodes, i));
  return out;
}

function label(value) {
  return text(value).packageName(PKG).findOnce() || desc(value).packageName(PKG).findOnce();
}

function hasLabel(value) {
  return !!(textContains(value).packageName(PKG).findOnce() ||
    descContains(value).packageName(PKG).findOnce());
}

function settingsEntry() {
  return label('设置') || descContains('设置').packageName(PKG).findOnce();
}

// ---------- 页面识别 ----------

// 淘宝首页：底部菜单包含“首页”与“我的淘宝/我的/购物车”。
function isTaobaoHome() {
  return !!label('首页') && !!(label('我的淘宝') || label('我的') || label('购物车'));
}

// 切换账号页：出现“当前登录”标记或添加/切换其他账号入口；设置页里的“切换账号”入口除外。
function isSwitchAccountPage() {
  if (hasLabel('当前登录') || hasLabel('添加账号') || hasLabel('切换其他账号')) return true;
  return !!label('切换账号') && !label('设置');
}

// ---------- 节点辅助 ----------

// 读取节点 text/desc；真机上无文案节点会返回 null，绝不能转成字符串 "null" 拼进账号名。
function readText(node, method) {
  try {
    var value = node && typeof node[method] === 'function' ? node[method]() : '';
    if (value === null || value === undefined) return '';
    return String(value).trim();
  } catch (error) {
    return '';
  }
}

function nodeTexts(node, out, depth) {
  if (!node || depth > 10 || out.length >= 30) return out;
  var textValue = readText(node, 'text');
  var descValue = readText(node, 'desc');
  if (textValue) out.push(textValue);
  else if (descValue) out.push(descValue);
  var childCount = 0;
  try { childCount = node.childCount ? node.childCount() : 0; } catch (error) { childCount = 0; }
  for (var i = 0; i < childCount; i++) {
    var child = null;
    try { child = node.child(i); } catch (error2) { child = null; }
    if (child) nodeTexts(child, out, depth + 1);
  }
  return out;
}

function rectOf(node) {
  try {
    var rect = node && node.bounds ? node.bounds() : null;
    if (!rect || !(rect.right > rect.left && rect.bottom > rect.top)) return null;
    return rect;
  } catch (error) {
    return null;
  }
}

function rectOverlaps(rect, other) {
  return rect.left < other.right && rect.right > other.left &&
    rect.top < other.bottom && rect.bottom > other.top;
}

function containsPoint(rect, x, y) {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function sameRect(a, b) {
  return !!a && !!b && a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

// 从账号卡片/行文本中去掉“当前登录/切换”等徽标与按钮文案，剩余部分作为账号名。
function accountNameFrom(texts) {
  var parts = [];
  for (var i = 0; i < texts.length; i++) {
    var value = texts[i];
    if (!value || BADGE_RE.test(value)) continue;
    if (parts.indexOf(value) < 0) parts.push(value);
  }
  return parts.join(' ').trim().slice(0, 40);
}

function waitForNode(finder, timeout) {
  var start = Control.activeNow();
  while (Control.activeNow() - start < timeout) {
    Control.checkpoint();
    farm.guard();
    var node = null;
    try { node = finder(); } catch (error) {
      if (error && (error.code === 'RISK' || error.code === 'RATE_LIMIT')) throw error;
    }
    if (node) return node;
    Control.wait(ui.pollDelay());
  }
  return null;
}

function tapNode(node, name) {
  if (!node) return false;
  var result = ui.tapNode(node);
  if (result === 'clicked') return true;
  if (result !== 'paused') Log.warn('点击失败：' + name);
  return false;
}

// ---------- 页面导航 ----------

// 回到淘宝首页：前台不是淘宝则启动淘宝；在淘宝内则左滑返回直到识别到首页。
function goTaobaoHome() {
  Panel.setStatus('正在返回淘宝首页…');
  var start = Control.activeNow();
  while (Control.activeNow() - start < Config.pageTimeout * 2) {
    Control.checkpoint();
    farm.guard();
    var foreground = farm.foregroundPackage();
    if (foreground !== PKG) {
      Control.runIfActive(function () {
        if (!Control.isPaused() && !Control.isStopped()) launchApp(farm.Config.appName);
      });
      waitBetweenSteps();
      continue;
    }
    if (isTaobaoHome()) return true;
    var backed = farm.back();
    if (backed === 'paused') continue;
    Control.wait(ui.pollDelay());
  }
  return false;
}

// 回到淘宝首页 → 我的淘宝 → 设置 → 切换账号。
function openSwitchAccountPage() {
  if (isSwitchAccountPage()) return true;
  Panel.setStatus('正在前往切换账号…');
  Log.info('返回淘宝首页');
  if (!goTaobaoHome()) {
    Log.warn('未能回到淘宝首页');
    return false;
  }
  Log.info('点击底部菜单：我的淘宝');
  var tab = label('我的淘宝') || label('我的');
  if (!tab || !tapNode(tab, '我的淘宝')) {
    Log.warn('未找到我的淘宝入口');
    return false;
  }
  waitBetweenSteps();
  var settings = waitForNode(settingsEntry, Config.pageTimeout);
  if (!settings) {
    Log.warn('未找到设置入口');
    return false;
  }
  Log.info('点击右上角设置');
  if (!tapNode(settings, '设置')) return false;
  waitBetweenSteps();
  // 设置页可能需要在页面内向下滑动才能看到“切换账号”。
  var entry = null;
  for (var attempt = 0; attempt <= Config.maxSettingsSwipes && !entry; attempt++) {
    entry = waitForNode(function () { return label('切换账号'); }, attempt === 0 ? 2500 : 800);
    if (entry || isSwitchAccountPage()) break;
    if (attempt < Config.maxSettingsSwipes) {
      farm.swipeUp();
      waitBetweenSteps();
    }
  }
  if (isSwitchAccountPage()) return true;
  if (!entry) {
    Log.warn('设置页未找到切换账号入口');
    return false;
  }
  Log.info('点击切换账号');
  if (!tapNode(entry, '切换账号')) return false;
  waitBetweenSteps();
  var opened = waitForNode(function () { return isSwitchAccountPage() ? true : null; }, Config.pageTimeout);
  if (!opened) {
    Log.warn('未进入切换账号页');
    return false;
  }
  return true;
}

// ---------- 账号列表 ----------

// 账号行里的“切换”按钮文案（真机常见：账号行不可点，行尾是独立的「切换」按钮）。
// 只匹配精确的“切换”，避免把页面标题“切换账号”当成按钮。
var SWITCH_RE = /^\s*切换\s*$/;
// 切换时的二次确认弹窗按钮，按优先级尝试。
var CONFIRM_LABELS = ['确认切换', '确定切换', '立即切换', '确定', '确认'];

function rectKeyOf(rect) {
  return [rect.left, rect.top, rect.right, rect.bottom].join(',');
}

function onScreen(rect) {
  return !!rect && rect.bottom > 0 && rect.top < device.height;
}

function rectMatchesAny(rect, rects) {
  if (!rect || !rects) return false;
  for (var i = 0; i < rects.length; i++) if (sameRect(rect, rects[i])) return true;
  return false;
}

// 查找当前屏上的「切换」按钮（文本或描述精确匹配），按屏内从上到下排序。
function switchButtons() {
  var nodes = [];
  try {
    nodes = nodes.concat(list(textMatches(SWITCH_RE).packageName(PKG).find()));
  } catch (error) {}
  try {
    nodes = nodes.concat(list(descMatches(SWITCH_RE).packageName(PKG).find()));
  } catch (error2) {}
  var out = [], seen = {};
  for (var i = 0; i < nodes.length; i++) {
    var rect = rectOf(nodes[i]);
    if (!onScreen(rect)) continue;
    var key = rectKeyOf(rect);
    if (seen[key]) continue;
    seen[key] = true;
    out.push({ node: nodes[i], rect: rect });
  }
  out.sort(function (a, b) { return a.rect.top - b.rect.top; });
  return out;
}

// 从行内锚点（「切换」按钮或“当前登录”标记）沿父节点向上找整行容器：
// 高度不超过屏幕 35%，且不能包含其它「切换」按钮（防止一路爬到整个列表/页面）。
function rowContainerOf(anchor, switches) {
  var anchorRect = rectOf(anchor);
  var node = null;
  try { node = anchor.parent ? anchor.parent() : null; } catch (error) { node = null; }
  var best = null;
  for (var depth = 0; node && depth < 12; depth++) {
    var rect = rectOf(node);
    if (!rect) break;
    var height = rect.bottom - rect.top, width = rect.right - rect.left;
    if (height <= 0 || height > device.height * 0.35) break;
    var blocks = false;
    if (switches) {
      for (var i = 0; i < switches.length; i++) {
        var other = switches[i];
        if (other.node === anchor || (anchorRect && sameRect(other.rect, anchorRect))) continue;
        if (containsPoint(rect, other.rect.centerX(), other.rect.centerY())) { blocks = true; break; }
      }
    }
    if (blocks) break;
    if (width >= device.width * 0.4) best = { node: node, rect: rect };
    if (width >= device.width * 0.9) break;
    try { node = node.parent ? node.parent() : null; } catch (error2) { node = null; }
  }
  if (best) return best;
  return anchorRect ? { node: anchor, rect: anchorRect } : null;
}

// 以锚点为入口解析账号行：读取行内文本 → 过滤非账号功能行 → 提取账号名与“当前登录”状态。
function entryFromAnchor(anchor, switches, markerRect, currentHint) {
  var container = rowContainerOf(anchor, switches);
  if (!container) return null;
  var texts = nodeTexts(container.node, [], 0);
  var joined = texts.join(' ');
  if (!joined || NOISE_RE.test(joined)) return null;
  var name = accountNameFrom(texts);
  if (!name) return null;
  var current = !!currentHint || /当前登录/.test(joined) ||
    !!(markerRect && rectOverlaps(container.rect, markerRect));
  return { name: name, current: current, node: container.node, switchNode: null, rect: container.rect, top: container.rect.top };
}

// 以行尾「切换」按钮为锚点解析账号行（真机样式：行本身不可点，只能点该行的切换按钮）。
function entriesFromSwitches(switches, markerRect) {
  var out = [];
  for (var i = 0; i < switches.length; i++) {
    var entry = entryFromAnchor(switches[i].node, switches, markerRect, false);
    if (!entry) continue;
    entry.switchNode = switches[i].node;
    out.push(entry);
  }
  return out;
}

// 以“当前登录”标记为锚点解析当前账号行（当前账号行通常没有「切换」按钮）。
function entriesFromMarker(switches, markerRect) {
  if (!markerRect) return [];
  var anchors = [];
  try { anchors = anchors.concat(list(textContains('当前登录').packageName(PKG).find())); } catch (error) {}
  try { anchors = anchors.concat(list(descContains('当前登录').packageName(PKG).find())); } catch (error2) {}
  var out = [], seen = {};
  for (var i = 0; i < anchors.length; i++) {
    var rect = rectOf(anchors[i]);
    if (!onScreen(rect)) continue;
    var key = rectKeyOf(rect);
    if (seen[key]) continue;
    seen[key] = true;
    var entry = entryFromAnchor(anchors[i], switches, markerRect, true);
    if (entry) out.push(entry);
  }
  return out;
}

// 读取切换账号页的账号行：合并三种来源（整行可点击卡片 / 行尾「切换」按钮 / “当前登录”标记），
// 按屏内从上到下排序，并按账号名去重。
function accountCards() {
  var marker = null;
  try {
    marker = textContains('当前登录').packageName(PKG).findOnce() ||
      descContains('当前登录').packageName(PKG).findOnce();
  } catch (error) {}
  var markerRect = marker ? rectOf(marker) : null;
  var switches = switchButtons();
  var cards = [];

  // 1) 整行可点击的账号卡片（部分版本）。
  var nodes = list(clickable(true).packageName(PKG).find());
  var seen = {};
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    var rect = rectOf(node);
    if (!rect) continue;
    var width = rect.right - rect.left, height = rect.bottom - rect.top;
    if (width < device.width * 0.5 || height < device.height * 0.045 || height > device.height * 0.35) continue;
    if (!onScreen(rect)) continue;
    var rectKey = rectKeyOf(rect);
    if (seen[rectKey]) continue;
    seen[rectKey] = true;
    var texts = nodeTexts(node, [], 0);
    var joined = texts.join(' ');
    if (!joined || NOISE_RE.test(joined)) continue;
    var name = accountNameFrom(texts);
    if (!name) continue;
    var current = /当前登录/.test(joined) || !!(markerRect && rectOverlaps(rect, markerRect));
    cards.push({ name: name, current: current, node: node, switchNode: null, rect: rect, top: rect.top });
  }

  // 2) 行尾带独立「切换」按钮的账号行（真机常见）。
  cards = cards.concat(entriesFromSwitches(switches, markerRect));

  // 3) 当前账号行（通常没有「切换」按钮，以“当前登录”标记为锚点）。
  cards = cards.concat(entriesFromMarker(switches, markerRect));

  cards.sort(function (a, b) { return a.top - b.top; });

  // 同一账号可能被多种来源/嵌套容器命中，按账号名去重；
  // 重复条目优先保留带「切换」按钮的条目，并合并“当前登录”标记。
  var unique = [], byName = {};
  for (var k = 0; k < cards.length; k++) {
    var card = cards[k];
    var existing = byName[card.name];
    if (existing) {
      if (card.current) existing.current = true;
      if (!existing.switchNode && card.switchNode) {
        existing.node = card.node;
        existing.rect = card.rect;
        existing.switchNode = card.switchNode;
        existing.top = card.top;
      }
      continue;
    }
    byName[card.name] = card;
    unique.push(card);
  }
  unique.sort(function (a, b) { return a.top - b.top; });
  return unique;
}

// 从当前账号下面的账号开始找第一个未执行过的账号，列表到底后从头回绕，保证所有账号都能轮到。
function pickNextAccount(accounts, executed, currentIndex) {
  if (currentIndex < 0) currentIndex = accounts.length - 1;
  for (var step = 1; step <= accounts.length; step++) {
    var index = (currentIndex + step) % accounts.length;
    if (index === currentIndex) continue;
    var account = accounts[index];
    if (executed[account.name]) {
      Log.info('账号已执行过，跳过：' + account.name);
      continue;
    }
    return account;
  }
  return null;
}

function tapCard(card) {
  // 优先点击该账号行的「切换」按钮（真机样式）；没有独立切换按钮时再点击整行卡片。
  if (card.switchNode) {
    var clickedSwitch = ui.tapNode(card.switchNode);
    if (clickedSwitch === 'clicked') return true;
    if (clickedSwitch === 'paused') return false;
    var switchRect = rectOf(card.switchNode);
    if (switchRect && ui.tapPoint(switchRect.centerX(), switchRect.centerY()) === true) return true;
  }
  var clicked = ui.tapNode(card.node);
  if (clicked === 'clicked') return true;
  if (clicked === 'paused') return false;
  var rect = card.rect;
  if (!rect) return false;
  return ui.tapPoint(rect.centerX(), rect.centerY()) === true;
}

// 查找切换账号时的二次确认弹窗按钮：优先“确定/确认/确认切换”等文案；
// 最后兜底页面上精确的“切换”，但排除账号行里已知的「切换」按钮位置（ignoreRects），
// 避免确认弹窗未出现时误点其它账号行的切换按钮。
function findConfirmButton(ignoreRects) {
  var labels = CONFIRM_LABELS.concat(['切换']);
  for (var i = 0; i < labels.length; i++) {
    var found = [];
    try { found = found.concat(list(text(labels[i]).packageName(PKG).find())); } catch (error) {}
    try { found = found.concat(list(desc(labels[i]).packageName(PKG).find())); } catch (error2) {}
    for (var j = 0; j < found.length; j++) {
      var rect = rectOf(found[j]);
      if (!onScreen(rect)) continue;
      if (rectMatchesAny(rect, ignoreRects)) continue;
      return found[j];
    }
  }
  return null;
}

// 等待账号切换完成：离开切换账号页，或当前登录标记已移到目标账号。
function waitSwitched(target, ignoreRects) {
  var start = Control.activeNow();
  while (Control.activeNow() - start < Config.pageTimeout) {
    Control.checkpoint();
    farm.guard();
    var onSwitchPage = false;
    try { onSwitchPage = isSwitchAccountPage(); } catch (error) {}
    if (!onSwitchPage) return true;
    var cards = [];
    try { cards = accountCards(); } catch (error2) {}
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].current && cards[i].name === target.name) return true;
    }
    // 切换时可能出现二次确认弹窗：只点弹窗上的确认按钮。
    var confirm = findConfirmButton(ignoreRects);
    if (confirm) {
      ui.tapNode(confirm);
      waitBetweenSteps();
      continue;
    }
    Control.wait(ui.pollDelay());
  }
  return false;
}

// 执行一轮切换账号：记录当前账号为已执行，切换到下一个未执行账号。
// expectTarget：上一轮恢复前点击切换的账号名——若它已成为当前账号（切换实际已生效、只是等待超时），
// 直接视为切换成功，避免误把它记为已执行而跳过它的任务。
function attemptSwitch(records, expectTarget) {
  if (!openSwitchAccountPage()) {
    return { ok: false, retry: true, code: 'ACCOUNT_ERROR', message: '未能进入切换账号页' };
  }
  var accounts = accountCards();
  if (!accounts.length) {
    Log.warn('未能读取账号列表');
    return { ok: false, retry: true, code: 'ACCOUNT_ERROR', message: '未能读取账号列表' };
  }
  var currentIndex = -1, current = null;
  var labels = [];
  for (var i = 0; i < accounts.length; i++) {
    labels.push((accounts[i].current ? '*' : '') + accounts[i].name);
    if (accounts[i].current) { currentIndex = i; current = accounts[i]; }
  }
  Log.info('账号列表（共 ' + accounts.length + ' 个）：' + labels.join('、'));
  if (!current) {
    Log.warn('未找到当前登录账号');
    return { ok: false, retry: true, code: 'ACCOUNT_ERROR', message: '未找到当前登录账号' };
  }
  if (expectTarget && current.name === expectTarget) {
    Log.info('已切换账号：' + current.name);
    return { ok: true, switched: true, done: false, account: current.name, message: '已切换账号：' + current.name };
  }
  if (!records[current.name]) {
    records[current.name] = true;
    Log.info('记录已执行账号：' + current.name);
  }
  var next = pickNextAccount(accounts, records, currentIndex);
  if (!next) {
    Log.info('所有账号都已执行过芭芭农场任务');
    return { ok: true, switched: false, done: true, message: '所有账号任务已完成' };
  }
  Log.info('切换到账号：' + next.name);
  // 记录当前页所有账号行的「切换」按钮位置，等待切换时用于排除误点。
  var ignoreRects = [];
  var pageSwitches = switchButtons();
  for (var s = 0; s < pageSwitches.length; s++) ignoreRects.push(pageSwitches[s].rect);
  if (!tapCard(next)) {
    Log.warn('点击切换账号失败：' + next.name);
    return { ok: false, retry: true, target: next.name, code: 'ACCOUNT_ERROR', message: '点击切换账号失败' };
  }
  waitBetweenSteps();
  if (!waitSwitched(next, ignoreRects)) {
    Log.warn('等待账号切换完成超时：' + next.name);
    return { ok: false, retry: true, target: next.name, code: 'ACCOUNT_ERROR', message: '等待账号切换超时' };
  }
  Log.info('已切换账号：' + next.name);
  return { ok: true, switched: true, done: false, account: next.name, message: '已切换账号：' + next.name };
}

// 切换账号主入口：记录当前账号为已执行，切换到下一个未执行账号。
// 预期页面/结果没出现（进入切换账号页失败、读取账号失败、点击/等待切换失败）时，
// 先返回并退出淘宝重新进入后重试一次。
// 返回 { ok, switched, done, account, message }：
//   switched=true 切换成功可继续跑农场任务；done=true 所有账号都执行过，应终止。
function switchAccount(executed) {
  var records = executed || {};
  Panel.setStatus('正在切换账号…');
  Log.step('切换账号');
  Control.checkpoint();
  farm.guard();
  var outcome = attemptSwitch(records);
  if (!outcome.ok && outcome.retry) {
    Log.warn(outcome.message + '，先返回并退出淘宝重新进入后重试');
    var recovered = null;
    try {
      recovered = farm.recoverPage(outcome.message);
    } catch (error) {
      if (error && (error.code === 'RISK' || error.code === 'RATE_LIMIT')) throw error;
      if (/Interrupted/.test(String(error))) throw error;
      recovered = null;
    }
    if (recovered && recovered.ok) outcome = attemptSwitch(records, outcome.target);
  }
  return outcome;
}

module.exports = {
  Config: Config,
  isTaobaoHome: isTaobaoHome,
  isSwitchAccountPage: isSwitchAccountPage,
  accountCards: accountCards,
  switchAccount: switchAccount
};

  };
  // 来源：entry.js
  modules["entry"] = function (module, exports, require) {
// 编排入口：进入芭芭农场 → 打开任务列表 → 逐个执行可执行任务 → 没有可执行任务时自动切换账号 → 汇总结果。
var ui = require('./ui');
var farm = require('./farm');
var tasks = require('./tasks');
var account = require('./account');

var Config = {
  maxTasksPerRun: 20,        // 单次运行最多执行任务数（每个账号）；多轮任务（如“搜一搜 x/11”）需多次执行，留足余量
  maxAttemptsPerTask: 2,     // 同一任务连续失败最多重试次数（成功不计数，风控/限流中断不计数）
  maxSwitchAccounts: 10,     // 单次运行最多切换账号次数，防止账号列表异常时死循环
  maxPanelRetries: 3,        // 任务列表连续读取为空/打不开时，不切账号、等待后重试的最大次数
  cooldownMedian: 900,       // 任务间冷却（对数正态，毫秒，钳制 0.5–1.8s）
  cooldownSigma: 0.5,
  cooldownMin: 500,
  cooldownMax: 1800,
  riskCooldownMin: 30000,    // 触发风控后的冷却时长（30s）
  riskCooldownMax: 30000,
  maxRiskRetries: 2,         // 连续 3 次风控（2 次冷却重试后仍风控）则终止
  limitCooldownMin: 30000,   // 触发限流后的冷却时长（30s）
  limitCooldownMax: 30000,
  maxLimitRetries: 2         // 连续 3 次限流（2 次冷却重试后仍限流）则终止
};

function makeResult(records, halted, code, message) {
  return { ok: !halted, halted: !!halted, code: code || '', message: message || '', records: records };
}

function summaryText(result) {
  var ok = 0;
  for (var i = 0; i < result.records.length; i++) if (result.records[i].ok) ok++;
  if (result.halted) return result.message;
  if (!result.records.length) return result.message || '没有可执行的任务';
  return '完成 ' + ok + '/' + result.records.length + ' 个任务';
}

function run() {
  var env = { ui: ui, farm: farm };
  var records = [], attempts = {}, failures = {}, limitRetries = 0, riskRetries = 0, prepared = false, needRecover = false;
  var executedAccounts = {}, switches = 0, accountTasks = 0, panelRetries = 0;
  var panelReady = false; // 上一个任务结束后已确认停留在任务列表，无需再执行打开步骤

  var finished = '';
  while (accountTasks < Config.maxTasksPerRun) {
    ui.Control.checkpoint();
    try {
      if (needRecover) {
        // 风控冷却结束后退出淘宝重新进入，离开风险提示页再继续任务。
        needRecover = false;
        ui.Log.info('风控冷却结束，退出淘宝重新进入芭芭农场继续');
        if (!farm.exitTaobao()) return makeResult(records, true, 'ENTRY_ERROR', '退出淘宝失败');
        ui.waitBetweenSteps();
        var restarted = farm.ensureFarmHome();
        if (!restarted.ok) return makeResult(records, true, restarted.code, restarted.message);
        prepared = true;
        panelReady = false;
      }
      // 风控检查已并入 ensureFarmHome / openTaskPanel / 各任务执行器里的同屏快照，这里不再重复扫描。
      if (!prepared) {
        var entry = farm.ensureFarmHome();
        if (!entry.ok) return makeResult(records, true, entry.code, entry.message);
        prepared = true;
        panelReady = false;
      }
      if (!panelReady) {
        var panel = farm.openTaskPanel();
        if (!panel.ok) return makeResult(records, true, panel.code, panel.message);
      } else {
        ui.Log.info('任务列表已打开，无需重新打开');
      }
      panelReady = false; // 任务执行后会重新确认是否停留在任务列表
      var task = tasks.findNext(env, function (candidate) {
        // 只按连续失败次数限制重试：多轮任务（如“搜一搜 x/11”）成功后仍可继续执行，
        // 风控/限流中断的尝试也不消耗任务的重试额度（否则恢复后任务会被误判为“已达尝试上限”）。
        return (failures[candidate.title] || 0) < Config.maxAttemptsPerTask;
      });
      if (!task) {
        // 任务列表读取为空/打不开不等于“没有更多任务”：不切换账号，稍等后重试，
        // 避免刷新/加载卡顿把当前账号还有的任务漏掉后直接切号。
        if (env.lastFind === 'empty' || env.lastFind === 'panel') {
          panelRetries++;
          if (panelRetries <= Config.maxPanelRetries) {
            ui.Log.warn('任务列表暂时无法读取（' + env.lastFind + '），不切换账号，稍后重试（第 ' + panelRetries + ' 次）');
            panelReady = false;
            ui.Control.wait(ui.randInt(3000, 5000));
            continue;
          }
          ui.Log.warn('任务列表连续读取失败（' + env.lastFind + '），放弃当前账号查找');
        }
        panelRetries = 0;
        // 任务列表没有可执行任务：切换账号继续；所有账号都执行过则终止。
        if (switches >= Config.maxSwitchAccounts) {
          finished = '已达账号切换上限';
          break;
        }
        var switched = account.switchAccount(executedAccounts);
        if (!switched.ok) {
          ui.Log.warn('切换账号失败：' + switched.message);
          finished = '没有更多可执行任务';
          break;
        }
        if (!switched.switched) {
          finished = switched.message || '所有账号任务已完成';
          break;
        }
        switches++;
        attempts = {};
        failures = {};
        accountTasks = 0;
        limitRetries = 0;
        riskRetries = 0;
        prepared = false; // 新账号需重新进入芭芭农场
        continue;
      }
      attempts[task.title] = (attempts[task.title] || 0) + 1;
      panelRetries = 0;
      accountTasks++;
      ui.Log.step('开始任务', task.title + '（第 ' + attempts[task.title] + ' 次）');
      var outcome = tasks.execute(env, task);
      panelReady = !!(outcome && outcome.atPanel);
      records.push({ title: task.title, kind: task.kind, ok: outcome.ok, message: outcome.message });
      // 只有失败累计连续失败次数；成功后清零，多轮任务仍会继续被选中执行直到进度完成。
      if (outcome.ok) failures[task.title] = 0;
      else failures[task.title] = (failures[task.title] || 0) + 1;
      ui.Log.info((outcome.ok ? '任务完成：' : '任务未完成：') + task.title + '（' + outcome.message + '）');
    } catch (error) {
      if (error && error.code === 'RISK') {
        if (riskRetries >= Config.maxRiskRetries) return makeResult(records, true, 'RISK', error.message);
        riskRetries++;
        ui.Log.warn(error.message + '，冷却后重试（第 ' + riskRetries + ' 次）');
        ui.Panel.setStatus('触发风控，冷却中…');
        ui.Control.wait(ui.randInt(Config.riskCooldownMin, Config.riskCooldownMax));
        needRecover = true;
        continue;
      }
      if (error && error.code === 'RATE_LIMIT') {
        if (limitRetries >= Config.maxLimitRetries) return makeResult(records, true, 'RATE_LIMIT', error.message);
        limitRetries++;
        ui.Log.warn(error.message + '，冷却后重试');
        ui.Panel.setStatus('任务限流，冷却中…');
        ui.Control.wait(ui.randInt(Config.limitCooldownMin, Config.limitCooldownMax));
        continue;
      }
      if (ui.Control.isStopped()) throw error;
      ui.Log.error('执行任务出错：' + error);
      return makeResult(records, true, 'ERROR', '执行出错：' + String(error).slice(0, 60));
    }
    limitRetries = 0; // 本轮正常执行，重置连续限流/风控计数
    riskRetries = 0;
    // 任务列表自己会刷新任务状态，不再校验进度；任务之间只等待冷却时间，随后直接找下一个可执行任务。
    ui.Panel.setStatus('任务间隔冷却…');
    ui.Control.wait(ui.logNormal(Config.cooldownMedian, Config.cooldownSigma, Config.cooldownMin, Config.cooldownMax));
  }
  if (!finished && accountTasks >= Config.maxTasksPerRun) finished = '已达单次任务上限';
  return makeResult(records, false, '', finished);
}

function main() {
  try {
    ui.init();
  } catch (error) {
    if (ui.Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    return; // init 内部已提示
  }
  var result;
  try {
    result = run();
  } catch (error) {
    if (ui.Control.isStopped() || /Interrupted/.test(String(error))) throw error;
    ui.Log.error('脚本异常：' + error);
    ui.finish('执行失败：' + String(error).slice(0, 60));
    return;
  }
  var message = summaryText(result);
  ui.Log.info('执行结果：' + message);
  for (var i = 0; i < result.records.length; i++) {
    var record = result.records[i];
    ui.Log.info((record.ok ? '成功：' : '未完成：') + record.title + '（' + record.message + '）');
  }
  ui.finish(message);
}

module.exports = { main: main, run: run };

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
    if (name === "./ui" || name === "./ui.js") return load("ui");
    if (name === "./farm" || name === "./farm.js") return load("farm");
    if (name === "./tasks" || name === "./tasks.js") return load("tasks");
    if (name === "./account" || name === "./account.js") return load("account");
    throw new Error("不支持的模块：" + name);
  }
  load("entry").main();
}());

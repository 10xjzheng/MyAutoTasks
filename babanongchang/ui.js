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

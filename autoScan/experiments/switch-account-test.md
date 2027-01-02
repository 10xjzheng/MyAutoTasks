# 切号页验证脚本（switch-account-test.js）

```javascript
// 切号页验证脚本（独立运行，不依赖 autoScan 正式代码）。
// 在微信「切换账号」页运行：找出一个非“当前使用”的账号卡片，点击并把结果显示出来。
// 日志通过悬浮窗展示（模仿正式代码 wechat.js 的 Panel：左侧机器人可拖动，右侧状态区显示当前步骤）。
//
// 用法：手机打开 微信 → 我 → 设置 → 切换账号，停在“轻触头像以切换账号”页面后运行本脚本。
// 依据布局分析结果：
//   - 页面标题：TextView text="轻触头像以切换账号"
//   - 账号昵称：id("dn") className TextView text="小岸"，卡片容器 = 昵称.parent().parent()
//   - 当前账号行内带 TextView text="当前使用"
//   - 功能行带 TextView text="添加账号"

var WECHAT = 'com.tencent.mm';
var PAGE_TITLE = '轻触头像以切换账号';
var FORBIDDEN_TEXTS = ['当前使用', '添加账号', '添加帐号', '登录', '退出'];

// 悬浮窗：只展示当前步骤日志，模仿 wechat.js 的 Panel（拖拽 + 状态文字）。
var Panel = (function () {
  var window = null;
  var status = '正在准备…';

  function render() {
    if (!window) return;
    var target = window;
    try {
      ui.run(function () {
        if (target !== window) return;
        target.statusText.setText(status);
      });
    } catch (error) {
      // 悬浮窗关闭时可能仍有一次排队中的界面更新。
    }
  }

  function show() {
    if (window) return;
    var created = null;
    try {
      created = floaty.rawWindow(
      <horizontal gravity="top">
        <frame id="dragIcon" w="48dp" h="46dp" bg="#e52c3d50" gravity="center">
          <text text="🤖" textSize="25sp" gravity="center" />
        </frame>
        <frame id="statusBar" w="230dp" h="150dp" padding="8" bg="#d9222a36" gravity="center_vertical">
          <text id="statusText" text="正在准备…" textSize="11sp" textColor="#ffe494" />
        </frame>
      </horizontal>
      );
      var currentY = Math.floor(device.height * 0.18);
      created.setPosition(0, currentY);
      window = created;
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

  return { show: show, setStatus: setStatus };
})();

// 每一步：同时写入日志和悬浮窗。
function step(title, detail) {
  console.log('【' + title + '】' + detail);
  Panel.setStatus('【' + title + '】\n' + detail);
}

function randInt(min, max) {
  var low = Math.floor(min), high = Math.floor(max);
  if (high <= low) return low;
  return low + Math.floor(Math.random() * (high - low + 1));
}

function pageTitle() {
  return className('android.widget.TextView').text(PAGE_TITLE).findOnce();
}

function textsInside(row) {
  var texts = [];
  var nodes = row.find(className('android.widget.TextView'));
  for (var i = 0; nodes && i < nodes.size(); i++) {
    var node = nodes.get(i);
    var value = String(node.text() || node.desc() || '').trim();
    if (value) texts.push(value);
  }
  return texts;
}

// 账号卡片里最靠左的 ImageView 视为头像。
function avatarBounds(row) {
  var images = row.find(className('android.widget.ImageView'));
  var best = null, bestX = Infinity;
  for (var i = 0; images && i < images.size(); i++) {
    var rect = images.get(i).bounds();
    if (rect.right - rect.left <= 0 || rect.bottom - rect.top <= 0) continue;
    if (rect.centerX() < bestX) { bestX = rect.centerX(); best = rect; }
  }
  return best;
}

// 枚举所有账号卡片：昵称节点 id("dn") 向上两级即卡片容器，按屏内从上到下排序。
function collectAccountRows() {
  var rows = [], seen = {};
  var nodes = id('dn').className('android.widget.TextView').find();
  for (var i = 0; nodes && i < nodes.size(); i++) {
    var nameNode = nodes.get(i);
    var name = String(nameNode.text() || '').trim();
    if (!name) continue;
    var row = nameNode.parent();
    if (row) row = row.parent();
    if (!row) continue;
    var rect = row.bounds();
    var key = [rect.left, rect.top, rect.right, rect.bottom].join(',');
    if (seen[key]) continue;
    seen[key] = true;
    rows.push({ name: name, node: row, bounds: rect });
  }
  rows.sort(function (a, b) { return a.bounds.top - b.bounds.top; });
  return rows;
}

// 计算每行诊断信息：行内文本、头像、是否被排除及原因。
function inspectRows(rows) {
  var lines = [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    var texts = textsInside(row.node);
    var joined = texts.join('|');
    var avatar = avatarBounds(row.node);
    var reason = '';
    if (!avatar) reason = '无头像';
    for (var k = 0; !reason && k < FORBIDDEN_TEXTS.length; k++) {
      if (joined.indexOf(FORBIDDEN_TEXTS[k]) >= 0 || row.name.indexOf(FORBIDDEN_TEXTS[k]) >= 0) {
        reason = '含「' + FORBIDDEN_TEXTS[k] + '」';
      }
    }
    row.texts = texts;
    row.joined = joined;
    row.avatar = avatar;
    row.blockedReason = reason;
    lines.push('行' + (i + 1) + '：' + row.name + ' [' + joined + '] 头像=' + (avatar ? '有' : '无') +
      (reason ? ' → 排除（' + reason + '）' : ' → 可点击') + ' top=' + row.bounds.top);
  }
  return lines;
}

// 拟人化点击参数：随机落点（在目标内缩范围内）+ 随机按压时长。
function planTap(rect) {
  var width = rect.right - rect.left, height = rect.bottom - rect.top;
  var jitterX = Math.min(12, Math.floor(width * 0.15));
  var jitterY = Math.min(12, Math.floor(height * 0.15));
  var x = rect.centerX() + randInt(-jitterX, jitterX);
  var y = rect.centerY() + randInt(-jitterY, jitterY);
  x = Math.max(rect.left + 2, Math.min(rect.right - 2, x));
  y = Math.max(rect.top + 2, Math.min(rect.bottom - 2, y));
  return { x: x, y: y, duration: randInt(80, 160) };
}

function main() {
  var foreground = String(currentPackage() || '');
  if (foreground !== WECHAT) {
    step('1/5 页面检查', '当前前台不是微信：' + foreground +
      '\n请先打开 微信 → 我 → 设置 → 切换账号 再运行本脚本');
    return;
  }
  var title = pageTitle();
  if (!title) {
    step('1/5 页面检查', '前台包名：' + foreground + '\n未找到「' + PAGE_TITLE +
      '」\n请先打开 微信 → 我 → 设置 → 切换账号 再运行本脚本');
    return;
  }
  step('1/5 页面检查', '前台包名：' + foreground + '\n已识别「' + PAGE_TITLE + '」，确认在切换账号页');

  var rows = collectAccountRows();
  if (!rows.length) {
    // 诊断：列出当前页所有 TextView，便于确认布局是否变化。
    var all = className('android.widget.TextView').find();
    var texts = [];
    for (var i = 0; all && i < all.size(); i++) {
      var value = String(all.get(i).text() || '').trim();
      if (value) texts.push(value);
    }
    step('2/5 枚举账号节点', '未找到 id("dn") 昵称节点\n页面文本：' + texts.join(' / '));
    return;
  }
  var lines = inspectRows(rows);
  step('2/5 枚举账号节点', 'id("dn") 节点 ' + rows.length + ' 个\n' + lines.join('\n'));

  var candidates = [];
  for (var j = 0; j < rows.length; j++) {
    if (!rows[j].blockedReason) candidates.push(rows[j]);
  }
  if (!candidates.length) {
    step('3/5 过滤候选', '所有账号行都被排除，没有可切换的非当前账号');
    return;
  }
  var names = [];
  for (var m = 0; m < candidates.length; m++) names.push(candidates[m].name);
  var target = candidates[0];
  step('3/5 过滤候选', '可点击（从上到下）：' + names.join('、') + '\n将选择第一个：' + target.name);

  var tapRect = target.avatar || target.bounds;
  var tap = planTap(tapRect);
  step('4/5 准备点击', '选中账号：' + target.name +
    '\n点击区域：' + (target.avatar ? '头像' : '整行') + ' [' + tapRect.left + ',' + tapRect.top + ',' +
    tapRect.right + ',' + tapRect.bottom + ']\n落点：(' + tap.x + ',' + tap.y + ')，按压 ' + tap.duration + 'ms');
  press(tap.x, tap.y, tap.duration);

  var left = false, waited = 0;
  while (waited < 8000) {
    sleep(500);
    waited += 500;
    if (!pageTitle()) { left = true; break; }
  }
  var home = !!(text('微信').findOnce() && text('通讯录').findOnce());
  if (left) {
    step('5/5 切换结果', '已离开切换账号页（耗时约 ' + waited + 'ms）' +
      '\n前台包名：' + currentPackage() +
      '\n微信首页：' + (home ? '已识别（微信/通讯录 tab 存在）' : '未识别（tab 未同时出现）'));
  } else {
    step('5/5 切换结果', '等待 8s 后仍停留在切换账号页，切换未生效' +
      '\n前台包名：' + currentPackage());
  }
}

try {
  Panel.show();
  auto.waitFor();
  main();
  sleep(15000); // 弹窗停留 15s 方便查看结果，之后脚本结束、浮窗关闭
} catch (error) {
  step('脚本异常', String(error));
  toastLog('脚本异常：' + error);
  sleep(10000);
}
```

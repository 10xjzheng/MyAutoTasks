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

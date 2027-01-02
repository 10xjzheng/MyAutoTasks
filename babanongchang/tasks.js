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

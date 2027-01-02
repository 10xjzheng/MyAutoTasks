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

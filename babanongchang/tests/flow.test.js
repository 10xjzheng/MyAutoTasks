const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// 读取四个模块源码；仅把 Hamibot 的 XML 悬浮窗布局字面量替换为字符串，便于 Node 运行。
function moduleSource(file) {
  let source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  if (file === 'ui.js') {
    const start = source.indexOf('<horizontal gravity="top">');
    const end = source.indexOf('</horizontal>', start) + '</horizontal>'.length;
    assert(start >= 0 && end > start, '悬浮窗布局不存在');
    source = source.slice(0, start) + '"<layout>"' + source.slice(end);
  }
  return source;
}

const files = ['ui', 'farm', 'tasks', 'account', 'entry'];
let bundle = 'var __modules = {}, __cache = {};\n';
for (const id of files) {
  bundle += '__modules[' + JSON.stringify(id) + '] = function (module, exports, require) {\n' +
    moduleSource(id + '.js') + '\n};\n';
}
bundle += [
  'function __load(id) {',
  '  if (__cache[id]) return __cache[id].exports;',
  '  if (!__modules[id]) throw new Error("未知模块：" + id);',
  '  var module = { exports: {} };',
  '  __cache[id] = module;',
  '  __modules[id](module, module.exports, function (name) {',
  '    var key = String(name).replace(/^\\.\\//, "").replace(/\\.js$/, "");',
  '    return __load(key);',
  '  });',
  '  return module.exports;',
  '}',
  '__load("entry").main();',
  ''
].join('\n');

const PKG = 'com.taobao.taobao';

const DEFAULT_ROWS = [
  {title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'},
  {title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去完成', action: 'answer'},
  {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
  {title: '逛逛支付宝芭芭农场', subtitle: '还可领', current: 0, total: 1, buttonText: '去完成', action: 'skip'}
];

function bounds(left, top, right, bottom) {
  return {
    left, top, right, bottom,
    centerX: () => Math.floor((left + right) / 2),
    centerY: () => Math.floor((top + bottom) / 2)
  };
}

function createHarness(options = {}) {
  const startNow = 1700000000000;
  let now = startNow;
  let screen = options.startScreen || 'taobaoHome';
  let panel = null, hidden = false, touchable = true, status = '', resumeAt = null, pausedOnce = false;
  const limitRecoverAt = options.transientLimit ? startNow + 30000 : null;
  let registry = [];
  let queries = 0; // 整树查询次数：每次 textMatches/descMatches 等 selector 的 find/findOnce 调用都算一次
  // 各页面上按节点求值的正则选择器次数（textMatches/descMatches）：真机上每个节点都会走一次
  // Rhino 正则求值并新建 Java Matcher，大信息流页反复快照会耗尽 Java 堆（OOM），应保持为 0。
  const regexByScreen = {};
  let backs = 0, swipes = 0, downSwipes = 0, feedSwipes = 0, productSwipes = 0, answerSwipes = 0, homes = 0, launches = 0, skipClicks = 0;
  const browseSwipeTimes = []; // 浏览页上滑手势发生时的虚拟时间，用于校验 3–5 秒滑动节奏
  // 浏览落地页（原地滑动浏览页 / 详情页）：停留期间页面完成计时前进。
  const BROWSE_SCREENS = ['searchResults', 'detailLanding', 'productDetail', 'videoDetail'];
  let panelCloses = 0, panelOpensAt = null;
  let farmPopupVisible = !!options.marketingPopup, popupCloses = 0;
  let signSwallowed = false, browseSwallowed = false, answerSwallowed = false, switchSwallowed = false;
  let productStartedAt = null, productDone = false, rewardClaimed = false, stuckPanelUsed = false;
  let panelHiddenTop = options.panelHiddenTop || 0;
  let panelSwallowed = false; // 首次在任务面板上滑被页面吞掉（内容不变），模拟真机手势未生效
  let panelFailSwipes = options.panelFailSwipes || 0; // 前 N 次面板上滑手势执行失败（gesture 返回 false，列表不动）
  let panelBlankUntil = -1, panelBlankTriggered = false; // 面板顶部下滑触发下拉刷新：期间读不到任务行
  // 页面浏览完成计时（默认 7 秒）；原地滑动浏览场景用 detailMs 控制任务何时完成。
  const detailMs = options.detailMs || 7000;

  // 多账号：每个账号有自己的任务行；默认只有一个账号（使用 options.rows）。
  const accountDefs = options.accounts || [{name: '默认账号', rows: options.rows || DEFAULT_ROWS}];
  function cloneRows(account) {
    return account.rows.map(r => Object.assign({}, r));
  }
  const state = {
    accountIndex: 0,
    rows: cloneRows(accountDefs[0]),
    searchText: ''
  };
  const statuses = [], statusEvents = [], actions = [], pressPoints = [];
  const logs = [], toasts = [], searches = [];
  let riskUsedOnce = false;
  let pendingSwitchIndex = null;

  function collection(items) {
    return {size: () => items.length, get: i => items[i], empty: () => items.length === 0};
  }

  function verifyAction(name) {
    assert(hidden && !touchable, name + '前应收起悬浮窗');
    if (resumeAt !== null) assert(now >= resumeAt, '暂停期间不能执行操作');
    actions.push(name);
  }

  function completeRow(action) {
    const row = state.rows.find(r => r.action === action);
    if (!row) return;
    if (options.noProgress && options.noProgress.includes(row.title)) return;
    if (options.incrementalProgress) {
      // 多轮任务（如“搜一搜 x/11”）：每完成一次进度 +1，未达总数时按钮仍为去完成。
      row.current = Math.min(row.total, row.current + 1);
      if (row.current >= row.total) row.buttonText = '已完成';
      return;
    }
    row.current = row.total;
    row.buttonText = '已完成';
  }

  function go(next) {
    screen = next;
    if (next === 'productDetail' || next === 'videoDetail' || next === 'searchResults' || next === 'detailLanding') {
      productStartedAt = now;
      productDone = false;
      rewardClaimed = false;
    }
    if (next === 'searchResults' && options.pauseOn === 'searchResults' && !pausedOnce) {
      pausedOnce = true;
      resumeAt = now + 800;
      panel.pauseButton.handler();
    }
  }

  function doSwitch(idx) {
    pendingSwitchIndex = null;
    if (idx === null || idx === undefined || idx === state.accountIndex) { go('switchAccounts'); return; }
    state.accountIndex = idx;
    state.rows = cloneRows(accountDefs[idx]);
    go('taobaoHome');
  }

  function clickRow(row) {
    if (row.action === 'browse') {
      // 模拟首次点击被弹窗等吞掉：按压成功但页面毫无反应（仍停留在任务列表）。
      if (options.swallowFirstBrowseClick && !browseSwallowed) { browseSwallowed = true; return; }
      if (options.riskOnBrowse && (!options.riskOnce || !riskUsedOnce)) {
        riskUsedOnce = true;
        go('riskPage');
      }
      else if (options.browseForeign) go('outside');
      else if (options.browseLanding === 'detail') go('detailLanding');
      else if (options.browseLanding === 'productDetail') go('productDetail');
      else go('searchLanding');
    } else if (row.action === 'answer') {
      if (options.swallowFirstAnswerClick && !answerSwallowed) { answerSwallowed = true; return; }
      go('answerPopup');
    } else if (row.action === 'sign') {
      if (options.swallowFirstSignClick && !signSwallowed) { signSwallowed = true; return; }
      completeRow('sign');
      if (options.vanishOnComplete && options.vanishOnComplete.includes('sign')) {
        state.rows = state.rows.filter(r => r.action !== 'sign');
      }
      if (options.popupAfterTask === 'sign') farmPopupVisible = true;
      go('panel');
    } else if (row.action === 'skip') {
      skipClicks++;
    }
  }

  // ---------- 节点树 ----------

  function matches(node, sel) {
    sel = sel._sel || sel;
    switch (sel.kind) {
      case 'text': return node.text() === sel.value;
      case 'desc': return node.desc() === sel.value;
      case 'textContains': return node.text().indexOf(sel.value) >= 0;
      case 'descContains': return node.desc().indexOf(sel.value) >= 0;
      case 'textMatches': {
        regexByScreen[screen] = (regexByScreen[screen] || 0) + 1;
        const re = sel.value;
        return new RegExp('^(?:' + re.source + ')$').test(node.text());
      }
      case 'descMatches': {
        regexByScreen[screen] = (regexByScreen[screen] || 0) + 1;
        const re = sel.value;
        return new RegExp('^(?:' + re.source + ')$').test(node.desc());
      }
      case 'className': return node.className() === sel.value;
      case 'clickable': return node.clickable() === !!sel.value;
      default: return false;
    }
  }

  function visitAll(node, visit) {
    visit(node);
    for (const child of node._children) visitAll(child, visit);
  }

  function makeNode(spec, parentNode) {
    const item = {
      _children: [],
      text: () => spec.text || '',
      desc: () => spec.desc || '',
      className: () => spec.className || 'android.widget.TextView',
      bounds: () => spec.bounds,
      parent: () => parentNode,
      childCount: () => item._children.length,
      child: index => item._children[index] || null,
      children: () => item._children.slice(),
      clickable: () => !!spec.action,
      click() {
        verifyAction(spec.label || spec.text || spec.desc || '控件');
        if (spec.action) spec.action();
        return true;
      },
      find(sel) {
        const out = [];
        for (const child of item._children) {
          visitAll(child, node => { if (matches(node, sel)) out.push(node); });
        }
        return collection(out);
      },
      findOne(sel) {
        let found = null;
        for (const child of item._children) {
          if (found) break;
          visitAll(child, node => { if (!found && matches(node, sel)) found = node; });
        }
        return found;
      }
    };
    if (spec.action) registry.push(item);
    item._popup = !!spec.popup;
    if (spec.onSetText) item.setText = spec.onSetText;
    item._children = (spec.children || []).map(child => makeNode(child, item));
    return item;
  }

  function textSpec(text, rect, extra) {
    return Object.assign({text, bounds: rect}, extra || {});
  }

  function root(children) {
    return {className: 'android.widget.FrameLayout', bounds: bounds(0, 0, 1080, 2400), children};
  }

  function rowSpec(row, index, offset) {
    const top = 360 + (offset || 0) + index * 200;
    const layout = options.rowLayout || 'combined';
    const children = [];
    if (layout === 'split') {
      children.push(textSpec(row.title, bounds(40, top + 20, 600, top + 80), {label: row.title + '标题'}));
      children.push(textSpec('(' + row.current + '/' + row.total + ')', bounds(620, top + 20, 780, top + 80)));
    } else if (layout === 'noprog') {
      children.push(textSpec(row.title, bounds(40, top + 20, 760, top + 80), {label: row.title + '标题'}));
    } else {
      children.push(textSpec(row.title + '(' + row.current + '/' + row.total + ')',
        bounds(40, top + 20, 760, top + 80), {label: row.title + '进度'}));
    }
    children.push(textSpec(row.subtitle, bounds(40, top + 90, 760, top + 140)));
    if (options.badgeRows && options.badgeRows.includes(row.action)) {
      children.push(textSpec('待领取', bounds(580, top + 55, 750, top + 110),
        {className: 'android.widget.Button'}));
    }
    children.push(textSpec(row.buttonText, bounds(800, top + 40, 1040, top + 140),
      {className: 'android.widget.Button', label: row.title + '按钮', action: () => clickRow(row)}));
    return {
      className: 'android.widget.LinearLayout',
      bounds: bounds(0, top, 1080, top + 180),
      children
    };
  }

  // 顶部独立签到卡片：与任务列表不同容器，按钮深层嵌套，带“待领取”徽标；bare 时没有标题文本。
  function signCardSpec(row) {
    let button = textSpec(row.buttonText, bounds(800, 400, 1040, 500),
      {className: 'android.widget.Button', label: row.title + '按钮', action: () => clickRow(row)});
    for (let i = 0; i < 8; i++) {
      button = {className: 'android.widget.LinearLayout', bounds: bounds(800, 400, 1040, 500), children: [button]};
    }
    const children = [];
    if (options.signCard !== 'bare') {
      children.push(textSpec(row.title, bounds(40, 250, 420, 310)));
      children.push(textSpec(row.subtitle, bounds(40, 320, 420, 360)));
    }
    children.push(textSpec('待领取', bounds(500, 420, 660, 475), {className: 'android.widget.Button'}));
    children.push(button);
    return {
      className: 'android.widget.FrameLayout',
      bounds: bounds(0, 220, 1080, 540),
      children
    };
  }

  // 农场施肥升级营销弹窗：模态覆盖在农场首页/任务面板上（底层任务行仍可被无障碍读取），
  // 底部圆形关闭按钮在“立即施肥”按钮正下方；点“立即施肥”会消耗肥料，测试里绝不能点到。
  function farmPopupSpec() {
    return [
      textSpec('再施肥18次', bounds(140, 1180, 940, 1260)),
      textSpec('你的果树可升级至11级', bounds(140, 1260, 940, 1330)),
      {text: '立即施肥', bounds: bounds(240, 1400, 840, 1540), className: 'android.widget.Button',
        label: '立即施肥', popup: true, action: () => {}},
      {desc: '关闭', bounds: bounds(490, 1600, 590, 1700), label: '弹窗关闭', popup: true,
        action: () => { farmPopupVisible = false; popupCloses++; }}
    ];
  }

  function screenSpec() {
    switch (screen) {
      case 'taobaoHome':
        return root([
          {desc: '芭芭农场', bounds: bounds(40, 200, 320, 280), label: '芭芭农场入口', action: () => go('farmHome')},
          textSpec('首页', bounds(40, 2260, 200, 2380)),
          textSpec('视频', bounds(240, 2260, 400, 2380)),
          textSpec('消息', bounds(440, 2260, 600, 2380)),
          textSpec('购物车', bounds(640, 2260, 800, 2380)),
          textSpec('我的淘宝', bounds(860, 2260, 1020, 2380), {label: '我的淘宝', action: () => go('mine')})
        ]);
      case 'mine':
        return root([
          textSpec('我的淘宝', bounds(40, 120, 400, 190)),
          {text: '设置', bounds: bounds(880, 120, 1040, 190), label: '设置', action: () => go('settings')},
          textSpec('收藏', bounds(80, 400, 300, 470)),
          textSpec('足迹', bounds(400, 400, 620, 470))
        ]);
      case 'settings':
        return root([
          textSpec('设置', bounds(40, 120, 300, 190)),
          textSpec('账号与安全', bounds(40, 260, 500, 340)),
          textSpec('消息通知', bounds(40, 380, 500, 460)),
          {text: '切换账号', bounds: bounds(40, 2100, 520, 2260), label: '切换账号',
            action: () => go('switchAccounts')}
        ]);
      case 'switchAccounts': {
        const nodes = [textSpec('切换账号', bounds(40, 120, 400, 190))];
        accountDefs.forEach((acc, idx) => {
          const top = 300 + idx * 260;
          const current = idx === state.accountIndex;
          if (options.switchRowButtons) {
            // 真机样式：账号行本身不可点击，非当前账号行尾有独立的「切换」按钮。
            const rowChildren = [textSpec(acc.name, bounds(120, top + 40, 700, top + 110))];
            if (current) rowChildren.push(textSpec('当前登录', bounds(760, top + 40, 980, top + 110)));
            else rowChildren.push({
              text: '切换', bounds: bounds(860, top + 60, 1000, top + 140),
              className: 'android.widget.Button', label: '切换按钮:' + acc.name,
              action: () => {
                if (options.switchConfirm) {
                  pendingSwitchIndex = idx;
                  go('switchConfirm');
                } else doSwitch(idx);
              }
            });
            nodes.push({
              className: 'android.widget.LinearLayout',
              bounds: bounds(40, top, 1040, top + 220),
              children: rowChildren
            });
            return;
          }
          const children = [textSpec(acc.name, bounds(120, top + 40, 700, top + 110))];
          if (current) children.push(textSpec('当前登录', bounds(760, top + 40, 980, top + 110)));
          nodes.push({
            className: 'android.widget.LinearLayout',
            bounds: bounds(40, top, 1040, top + 220),
            label: '账号卡片:' + acc.name,
            action: () => {
              if (idx === state.accountIndex) return;
              // 模拟首次点击账号卡片被吞掉：页面无反应，仍停留在切换账号页。
              if (options.swallowFirstSwitchTap && !switchSwallowed) { switchSwallowed = true; return; }
              state.accountIndex = idx;
              state.rows = cloneRows(accountDefs[idx]);
              go('taobaoHome');
            },
            children
          });
        });
        return root(nodes);
      }
      case 'switchConfirm':
        // 切换账号二次确认弹窗：覆盖在切换账号页上，点“确定”后才真正切换。
        return root([
          textSpec('切换账号', bounds(40, 120, 400, 190)),
          textSpec('确定切换至该账号吗？', bounds(140, 1100, 940, 1180)),
          {text: '取消', bounds: bounds(180, 1400, 500, 1520), label: '取消切换',
            action: () => { pendingSwitchIndex = null; go('switchAccounts'); }},
          {text: '确定', bounds: bounds(560, 1400, 900, 1520), label: '确认切换',
            action: () => doSwitch(pendingSwitchIndex)}
        ]);
      case 'farmHome':
        return root([
          textSpec('芭芭农场', bounds(40, 120, 300, 180)),
          textSpec('免费领水果', bounds(320, 120, 640, 180)),
          textSpec('合种', bounds(100, 2200, 260, 2300)),
          textSpec('省钱包', bounds(300, 2200, 460, 2300)),
          textSpec('施肥', bounds(520, 2200, 700, 2300)),
          textSpec('集肥料', bounds(760, 2180, 1000, 2320), {label: '集肥料', action: () => {
            if (options.stuckPanelOnce && !stuckPanelUsed) { stuckPanelUsed = true; go('stuckPage'); }
            else if (options.slowPanelMs) { panelOpensAt = now + options.slowPanelMs; go('openingPanel'); }
            else go('panel');
          }}),
          textSpec('超惠买', bounds(900, 2200, 1060, 2300))
        ].concat(options.marketingPopup && farmPopupVisible ? farmPopupSpec() : []));
      case 'openingPanel':
        // 真机面板加载较慢：此时仍显示农场首页，且面板自带的 × 已出现。
        return root([
          textSpec('芭芭农场', bounds(40, 120, 300, 180)),
          textSpec('合种', bounds(100, 2200, 260, 2300)),
          textSpec('施肥', bounds(520, 2200, 700, 2300)),
          textSpec('集肥料', bounds(760, 2180, 1000, 2320), {label: '集肥料',
            action: () => { panelOpensAt = now + options.slowPanelMs; }}),
          textSpec('×', bounds(940, 110, 1040, 210), {label: '面板关闭',
            action: () => { panelCloses++; go('farmHome'); }})
        ]);
      case 'panel': {
        const panelBlank = !!options.panelBlankMs && now < panelBlankUntil;
        const card = options.signCard && !panelBlank ? [signCardSpec(state.rows[0])] : [];
        const listRows = panelBlank ? [] :
          (options.signCard ? state.rows.slice(1) : state.rows);
        const visibleRows = options.scrollablePanel
          ? listRows.slice(panelHiddenTop, options.panelWindow ? panelHiddenTop + options.panelWindow : listRows.length)
          : listRows;
        const rowNodes = visibleRows.map((row, index) =>
          rowSpec(row, index + (options.scrollablePanel ? panelHiddenTop : 0) + (options.signCard ? 1 : 0),
            options.signCard ? 300 : 0));
        return root([
          textSpec('做任务赚肥料', bounds(40, 120, 600, 190)),
          textSpec('肥料明细', bounds(700, 120, 1000, 190)),
          textSpec('前往支付宝-芭芭农场', bounds(40, 1900, 700, 1960))
        ].concat(card).concat(rowNodes)
          .concat(options.giantButtons ? [
            {text: '去完成', className: 'android.widget.Button', bounds: bounds(943, 2683, 1172, 3761)}
          ] : [])
          // 真机面板右上角自带 ×：营销弹窗出现时必须点弹窗自己的关闭按钮，不能误点它把面板关掉。
          .concat(options.marketingPopup ? [
            {text: '×', bounds: bounds(940, 110, 1040, 210), label: '面板关闭',
              action: () => { panelCloses++; go('farmHome'); }}
          ] : [])
          .concat(options.marketingPopup && farmPopupVisible ? farmPopupSpec() : []));
      }
      case 'searchLanding':
        return root([
          textSpec('搜索有福利', bounds(40, 100, 420, 170)),
          textSpec('搜索后浏览立得奖励', bounds(40, 200, 720, 270)),
          {className: 'android.widget.EditText', desc: '搜索宝贝', text: state.searchText,
            bounds: bounds(40, 300, 900, 390), label: '搜索输入框', action: () => {},
            onSetText: word => { state.searchText = String(word); return true; }},
          {text: '搜索', bounds: bounds(920, 300, 1060, 390), label: '搜索按钮', action: () => {
            assert(state.searchText, '搜索前应先输入关键词');
            searches.push(state.searchText);
            go('searchResults');
          }},
          textSpec('历史搜索', bounds(40, 900, 340, 960)),
          textSpec('桂格即食燕麦片', bounds(40, 1000, 500, 1060)),
          textSpec('搜索发现', bounds(40, 1200, 400, 1260))
        ].concat(options.noSuggestions ? [] : [
          textSpec('羽绒服', bounds(40, 1320, 240, 1380)),
          textSpec('保温杯', bounds(260, 1320, 460, 1380)),
          textSpec('尿不湿', bounds(40, 1400, 240, 1460))
        ]));
      case 'searchResults': {
        const cardBounds = options.narrowFeedCards ? bounds(200, 600, 400, 1200) : bounds(30, 600, 520, 1200);
        const nodes = [
          textSpec(options.plainFeed ? '猜你喜欢' : '搜索有福利', bounds(40, 100, 420, 170)),
          // 真机搜索结果页顶部同样带搜索框 + 搜索按钮，用于验证不会被当成搜索落地页重复搜索。
          {className: 'android.widget.EditText', desc: '搜索宝贝', text: state.searchText,
            bounds: bounds(40, 300, 900, 390), label: '搜索结果输入框', action: () => {},
            onSetText: word => { state.searchText = String(word); return true; }},
          {text: '搜索', bounds: bounds(920, 300, 1060, 390), label: '搜索结果搜索按钮', action: () => {
            searches.push('重复搜索:' + state.searchText);
          }},
          {className: 'android.widget.LinearLayout', bounds: cardBounds,
            label: '首个商品', action: () => go(options.videoDetail ? 'videoDetail' : 'productDetail')},
          {className: 'android.widget.LinearLayout',
            bounds: options.narrowFeedCards ? bounds(660, 600, 1060, 1200) : bounds(550, 600, 1060, 1200),
            label: '第二个商品', action: () => go(options.videoDetail ? 'videoDetail' : 'productDetail')}
        ];
        if (options.floatingPill) {
          // 情况3 商品列表页右侧中间小浮窗：计时中显示“滑动浏览得肥料”，计时结束文字变为“任务完成”。
          nodes.push(textSpec(productDone ? '任务完成' : '滑动浏览得肥料', bounds(960, 906, 1070, 1094)));
        } else if (options.stuckBrowseCountdown) {
          nodes.push(textSpec('13 滑动浏览得肥料 +400', bounds(40, 220, 720, 290)));
        } else if (productDone && !options.noDoneSignalOnBack) {
          // 完成提示只出现在上一页（搜索结果页），详情页不显示。
          nodes.push(textSpec('任务完成', bounds(200, 800, 880, 900)));
          nodes.push(textSpec('恭喜获得肥料 +400', bounds(200, 920, 880, 1010)));
          if (!rewardClaimed) {
            nodes.push({text: '领取奖励', bounds: bounds(300, 1100, 780, 1220), label: '浏览奖励',
              action: () => { rewardClaimed = true; }});
          }
        } else if (!productDone && !options.plainFeed) {
          // 情况3 搜索结果页自带数字倒计时胶囊；普通信息流（plainFeed）没有，需点击商品进详情。
          nodes.push(textSpec('13 滑动浏览得肥料 +400', bounds(40, 220, 720, 290)));
        }
        // 模拟真机信息流的大节点量（大量商品标题/卖点文案），用来验证全树快照不走正则选择器。
        for (let n = 0; n < (options.feedExtraNodes || 0); n++) {
          nodes.push(textSpec('推荐商品' + n + ' 限时特惠', bounds(40, 1300 + (n % 12) * 40, 900, 1330 + (n % 12) * 40)));
        }
        return root(nodes);
      }
      case 'videoDetail':
        // 视频详情页本身不出现完成标志，只保留浏览胶囊。
        return root([
          textSpec('滑动浏览得肥料', bounds(980, 1000, 1070, 1500)),
          textSpec('说点什么...', bounds(40, 2180, 600, 2280)),
          textSpec('点赞', bounds(700, 2180, 820, 2280)),
          textSpec('评论', bounds(860, 2180, 980, 2280))
        ]);
      case 'detailLanding': {
        const nodes = [
          textSpec('天猫', bounds(40, 100, 180, 160)),
          textSpec('黑白调C2儿童学习桌橡胶木', bounds(200, 100, 920, 160)),
          {text: '详情 >', bounds: bounds(40, 220, 280, 290), label: '查看详情', action: () => go('productDetail')},
          textSpec('加入购物车', bounds(40, 2240, 460, 2360)),
          textSpec('立即购买', bounds(520, 2240, 1040, 2360))
        ];
        if (productDone) {
          nodes.push(textSpec('任务完成', bounds(200, 800, 880, 900)));
          if (!rewardClaimed) {
            nodes.push({text: '领取奖励', bounds: bounds(300, 1100, 780, 1220), label: '浏览奖励',
              action: () => { rewardClaimed = true; }});
          }
        } else {
          nodes.push(textSpec('滑动浏览得肥料', bounds(980, 1000, 1070, 1500)));
        }
        return root(nodes);
      }
      case 'productDetail':
        // 商品详情页本身不出现完成标志，只保留浏览胶囊。
        return root([
          textSpec('天猫', bounds(40, 100, 180, 160)),
          textSpec('黑白调C2儿童学习桌橡胶木', bounds(200, 100, 920, 160)),
          textSpec('滑动浏览得肥料', bounds(980, 1000, 1070, 1500)),
          textSpec('加入购物车', bounds(40, 2240, 460, 2360)),
          textSpec('立即购买', bounds(520, 2240, 1040, 2360))
        ]);
      case 'browseDone':
        return root([
          textSpec('任务完成', bounds(200, 800, 880, 900)),
          textSpec('恭喜获得肥料 +400', bounds(200, 920, 880, 1010)),
          {text: '领取奖励', bounds: bounds(300, 1100, 780, 1220), label: '浏览奖励',
            action: () => go('productDetail')}
        ]);
      case 'answerPopup':
        if (options.answerVariant === 'loose') {
          // 真机不同答题弹层：没有“答题赚肥料”标题，选项为“A 湿度控制”（空格分隔、无点号）。
          return root([
            textSpec('今天的问题', bounds(300, 300, 780, 380)),
            textSpec('栽培竹荪的关键是?', bounds(100, 500, 980, 580)),
            {text: 'A 湿度控制', bounds: bounds(100, 700, 980, 800), label: '选项A',
              action: () => { completeRow('answer'); go('answerResult'); }},
            {text: 'B 注意施肥', bounds: bounds(100, 850, 980, 950), label: '选项B',
              action: () => go('answerResult')}
          ]);
        }
        return root([
          textSpec('答题赚肥料', bounds(300, 300, 780, 380)),
          textSpec('栽培竹荪的关键是?', bounds(100, 500, 980, 580)),
          {text: 'A.湿度控制', bounds: bounds(100, 700, 980, 800), label: '选项A',
            action: () => { completeRow('answer'); go('answerResult'); }},
          {text: 'B.注意施肥', bounds: bounds(100, 850, 980, 950), label: '选项B',
            action: () => go('answerResult')},
          {desc: '关闭', bounds: bounds(940, 300, 1040, 400), label: '关闭答题',
            action: () => go('panel')}
        ]);
      case 'answerResult':
        if (options.answerResultVariant === 'looseClose') {
          // 真机答题结果弹层：关闭按钮描述是“关闭弹窗”（不是精确的“关闭”），且结果页返回手势无效。
          return root([
            textSpec('答题赚肥料', bounds(300, 300, 780, 380)),
            textSpec('回答正确', bounds(300, 500, 780, 580)),
            textSpec('解析', bounds(100, 620, 980, 700)),
            textSpec('500肥料已发放', bounds(200, 800, 880, 920)),
            {desc: '关闭弹窗', bounds: bounds(940, 300, 1040, 400), label: '关闭答题结果',
              action: () => go('farmHome')}
          ]);
        }
        if (options.answerResultVariant === 'stuckClose') {
          // 关闭按钮点了没反应、返回手势也无效：轮换到“500肥料已发放”结果按钮后才关闭。
          return root([
            textSpec('答题赚肥料', bounds(300, 300, 780, 380)),
            textSpec('回答正确', bounds(300, 500, 780, 580)),
            {desc: '关闭', bounds: bounds(940, 300, 1040, 400), label: '关闭答题结果', action: () => {}},
            {text: '500肥料已发放', bounds: bounds(200, 800, 880, 920), label: '已发放按钮',
              action: () => go('farmHome')}
          ]);
        }
        return root([
          textSpec('回答正确', bounds(300, 500, 780, 580)),
          textSpec('奖励已发放 +200', bounds(200, 620, 880, 700)),
          {text: '开心收下', bounds: bounds(300, 800, 780, 920), label: '答题奖励',
            action: () => go('panel')}
        ]);
      case 'signReward':
        return root([
          textSpec('签到成功', bounds(300, 500, 780, 580)),
          {text: '领取奖励', bounds: bounds(300, 800, 780, 920), label: '签到奖励',
            action: () => { completeRow('sign'); go('panel'); }}
        ]);
      case 'riskPage':
        return root([
          textSpec('操作过于频繁，请稍后再试', bounds(100, 600, 980, 700)),
          {text: '我知道了', bounds: bounds(300, 900, 780, 1020), label: '我知道了',
            action: () => go('panel')}
        ]);
      case 'limitPage':
        return root([
          textSpec('芭芭农场', bounds(40, 120, 300, 180)),
          textSpec('系统繁忙，请稍后重试', bounds(100, 600, 980, 700))
        ]);
      default:
        return root([]);
    }
  }

  function tree() {
    registry = [];
    // 持久风控：任何页面快照都会看到风控提示页（模拟账号被持续限制）。
    if (options.riskPersists && screen !== 'outside') screen = 'riskPage';
    return makeNode(screenSpec(), null);
  }

  const backMap = options.browseLanding === 'detail' ? {
    panel: 'farmHome', farmHome: 'taobaoHome', taobaoHome: 'outside',
    mine: 'taobaoHome', settings: 'mine', switchAccounts: 'settings',
    detailLanding: 'panel', productDetail: 'detailLanding', browseDone: 'productDetail',
    answerPopup: 'panel', answerResult: 'panel', signReward: 'panel', riskPage: 'panel', limitPage: 'panel',
    searchLanding: 'farmHome', searchResults: 'searchLanding'
  } : {
    panel: 'farmHome', farmHome: 'taobaoHome', taobaoHome: 'outside',
    mine: 'taobaoHome', settings: 'mine', switchAccounts: 'settings',
    searchLanding: 'farmHome', searchResults: 'searchLanding', detailLanding: 'searchResults',
    productDetail: 'searchResults', videoDetail: 'searchResults', browseDone: 'productDetail',
    answerPopup: 'panel', answerResult: 'panel', signReward: 'panel', riskPage: 'panel', limitPage: 'panel'
  };

  function selector(kind, value) {
    const sel = {kind, value, scoped: false};
    const query = {
      _sel: sel,
      packageName(pkg) { assert.strictEqual(pkg, PKG); sel.scoped = true; return query; },
      clickable(flag) { sel.kind = 'clickable'; sel.value = !!flag; return query; },
      find() {
        queries++;
        const rootNode = tree(), out = [];
        visitAll(rootNode, node => { if (matches(node, sel)) out.push(node); });
        return collection(out);
      },
      findOnce() {
        queries++;
        const rootNode = tree();
        let found = null;
        visitAll(rootNode, node => { if (!found && matches(node, sel)) found = node; });
        return found;
      }
    };
    return query;
  }

  function button() {
    return {handler: null, click(fn) { this.handler = fn; return this; }};
  }
  function dragView() {
    return {touchHandler: null, setOnTouchListener(fn) { this.touchHandler = fn; }};
  }
  function view(name) {
    return {
      setText(value) {
        if (name !== 'status') return;
        status = String(value);
        statuses.push(status);
        statusEvents.push({text: status, at: now});
      }
    };
  }

  function sleep(ms) {
    now += ms;
    // 浏览落地页（搜索结果页原地滑动态、详情入口页、商品/视频详情页）停留期间计时前进，按时长判定浏览完成。
    const onBrowseScreen = BROWSE_SCREENS.indexOf(screen) >= 0;
    if (onBrowseScreen && productStartedAt !== null && !productDone) {
      const reached = now - productStartedAt >= detailMs;
      if (reached) {
        productDone = true;
        if (!options.stuckBrowseCountdown) completeRow('browse');
      }
    }
    if (screen === 'limitPage' && limitRecoverAt !== null && now >= limitRecoverAt) screen = 'farmHome';
    if (screen === 'openingPanel' && panelOpensAt !== null && now >= panelOpensAt) {
      screen = 'panel';
      panelOpensAt = null;
    }
    if (resumeAt !== null && now >= resumeAt && panel && status === '已暂停') panel.pauseButton.handler();
    if (now > startNow + 1800000) throw new Error('模拟运行超时');
  }

  function appPackage() {
    return screen === 'outside' ? 'com.android.launcher' : PKG;
  }

  const context = {
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    },
    Math,
    device: {width: 1080, height: 2400},
    threads: {
      atomic(initial) { let value = initial; return {get: () => value, set: next => { value = next; }}; },
      lock() { return {lock() {}, unlock() {}}; }
    },
    auto: {
      waitFor() { if (options.accessibilityFails) throw new Error('无障碍不可用'); },
      setWindowFilter(filter) { assert.strictEqual(filter({}), true); },
      get rootInActiveWindow() {
        return {packageName: () => appPackage()};
      },
      get windows() {
        const pkg = appPackage();
        return [
          {getType: () => 4, isActive: () => true, isFocused: () => false,
            getRoot: () => ({getPackageName: () => 'com.hamibot'})},
          {getType: () => 1, isActive: () => true, isFocused: () => true,
            getRoot: () => ({getPackageName: () => pkg})}
        ];
      }
    },
    floaty: {rawWindow() {
      if (options.panelFails) throw new Error('悬浮窗不可用');
      panel = {
        pauseButton: button(), exitButton: button(), dragIcon: dragView(), statusBar: dragView(),
        pauseIcon: view('pauseIcon'), pauseText: view('pauseText'), statusText: view('status'),
        setPosition() {}, setTouchable(value) { touchable = value; },
        setSize(width) { hidden = width === 0; }, close() {}
      };
      return panel;
    }},
    ui: {run(fn) { return fn(); }},
    hamibot: {exit() { throw new Error('用户退出'); }},
    console: {
      show() {},
      log(...args) { logs.push(args.join(' ')); },
      error(...args) { logs.push(args.join(' ')); }
    },
    toast(message) { toasts.push(String(message)); },
    sleep,
    home() {
      screen = 'outside';
      homes++;
      // 模拟恢复退出淘宝重进后任务列表已刷新：旧任务行消失，或任务行已变为已完成。
      if (options.vanishOnRecover) {
        state.rows = state.rows.filter(r => options.vanishOnRecover.indexOf(r.title) < 0);
      }
      if (options.completedOnRecover) {
        const row = state.rows.find(r => r.title === options.completedOnRecover);
        if (row) { row.current = row.total; row.buttonText = '已完成'; }
      }
      return true;
    },
    launchApp(name) {
      assert.strictEqual(name, '淘宝');
      launches++;
      if (screen === 'outside') screen = 'taobaoHome';
      return true;
    },
    text: value => selector('text', value),
    desc: value => selector('desc', value),
    textContains: value => selector('textContains', value),
    descContains: value => selector('descContains', value),
    textMatches: value => selector('textMatches', value),
    descMatches: value => selector('descMatches', value),
    className: value => selector('className', value),
    clickable: flag => selector('clickable', flag),
    setText(word) { state.searchText = String(word); return true; },
    back() { throw new Error('应使用左滑返回手势，而不是 back()'); },
    gesture(duration, ...points) {
      assert(points.length >= 3, '滑动应沿曲线路径');
      for (const p of points) assert(p[0] >= 0 && p[0] <= 1080 && p[1] >= 0 && p[1] <= 2400, '滑动点应在屏幕内');
      const start = points[0], end = points[points.length - 1];
      // 滑动开始应先原地按压停留一小段（起点重复点），模拟手指按住屏幕的时间。
      let movedIndex = 1;
      while (movedIndex < points.length && points[movedIndex][0] === start[0] && points[movedIndex][1] === start[1]) movedIndex++;
      assert(movedIndex >= 2 && movedIndex < points.length, '滑动应包含触点按压停留时间');
      if (start[0] <= 30) {
        verifyAction('左滑返回');
        assert(duration >= 200 && duration <= 450, '返回手势时长应带随机抖动');
        assert(end[0] - start[0] >= 200 && Math.abs(end[1] - start[1]) <= 80, '应从左边缘向右滑动');
        assert.notStrictEqual(screen, 'outside', '不能在其他应用执行返回');
        backs++;
        if (options.stuckBack && (screen === 'productDetail' || screen === 'searchResults')) return true;
        if (options.stuckAnswerBack && screen === 'answerResult') return true;
        screen = backMap[screen];
        assert(screen, '未知页面的返回目标');
        return true;
      }
      verifyAction('滑动');
      assert(duration >= 400 && duration <= 1100, '滑动时长应带随机抖动');
      if (start[1] > end[1]) {
        swipes++;
        if (screen === 'searchResults') feedSwipes++;
        if (screen === 'productDetail' || screen === 'videoDetail' || screen === 'detailLanding') productSwipes++;
        if (BROWSE_SCREENS.indexOf(screen) >= 0) browseSwipeTimes.push(now);
        if (screen === 'answerPopup' || screen === 'answerResult') answerSwipes++;
        if (screen === 'panel' && options.scrollablePanel && panelFailSwipes > 0) {
          // 手势执行失败：列表不动，模拟真机滑动手势被系统/页面吞掉返回 false。
          panelFailSwipes--;
          return false;
        }
        if (screen === 'panel' && options.scrollablePanel) {
          const maxTop = Math.max(0, state.rows.length - (options.panelWindow || 1));
          if (options.panelSwallowFirstSwipe && !panelSwallowed) panelSwallowed = true;
          else if (panelHiddenTop < maxTop) panelHiddenTop++;
        }
      } else {
        assert(end[1] > start[1], '滑动应自下向上或自上向下');
        downSwipes++;
        if (screen === 'panel' && options.scrollablePanel) {
          if (panelHiddenTop > 0) panelHiddenTop--;
          else if (options.panelBlankMs && !panelBlankTriggered) {
            // 面板在顶部继续下滑触发下拉刷新：任务行暂时读不到，稍后恢复。
            panelBlankTriggered = true;
            panelBlankUntil = now + options.panelBlankMs;
          }
        }
      }
      return true;
    },
    press(x, y, duration) {
      assert(x >= 0 && x <= 1080 && y >= 0 && y <= 2400, '按压点应在屏幕内');
      assert(duration >= 60 && duration <= 180, '按压时长应带随机抖动');
      let hit = null, bestArea = Infinity;
      for (const node of registry) {
        const rect = node.bounds();
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
          const area = (rect.right - rect.left) * (rect.bottom - rect.top);
          if (area < bestArea) { bestArea = area; hit = node; }
        }
      }
      assert(hit, '按压点应落在可点击控件内');
      pressPoints.push([x, y, duration, hit.text() || hit.desc() || '控件']);
      // 营销弹窗为模态遮罩：显示期间底层控件的触摸会被弹窗吞掉（物理按压成功但毫无反应），
      // 复现“点击去签到看似成功、任务行却始终未完成”的死循环。
      if (farmPopupVisible && !hit._popup && (screen === 'panel' || screen === 'farmHome')) return true;
      return hit.click();
    },
    click() { throw new Error('本测试不应使用无障碍点击兜底'); }
  };

  vm.runInNewContext(bundle, context, {timeout: 60000});

  return {
    context, logs, toasts, statuses, statusEvents, actions, pressPoints, searches,
    snapshot() {
      return {screen, backs, swipes, downSwipes, feedSwipes, productSwipes, answerSwipes, homes, launches, skipClicks,
        browseSwipeTimes: browseSwipeTimes.slice(),
        hidden, touchable, status, now, queries, regexByScreen: Object.assign({}, regexByScreen),
        panelCloses, popupCloses, farmPopupVisible,
        rows: state.rows.map(r => Object.assign({}, r))};
    }
  };
}

function lastToast(harness) {
  return harness.toasts[harness.toasts.length - 1];
}

// 校验浏览页上滑节奏：至少 minCount 次，相邻两次手势间隔在 3–5 秒附近
// （随机间隔 3000–5000ms + 每次滑动前收起浮窗/按压停顿的随机抖动）。
function assertSwipeGaps(times, label, minCount) {
  const need = minCount || 2;
  assert(times.length >= need, label + '：应上滑至少 ' + need + ' 次，实际 ' + times.length);
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    assert(gap >= 2500 && gap <= 5500, label + '：相邻上滑间隔应约 3–5 秒，实际 ' + gap + 'ms');
  }
}

// 校验所有浏览任务完成后的返回等待日志在 500–2300ms 范围内（90% 在 1800ms 内）。
function assertReturnDelays(harness) {
  const delays = harness.logs.map(l => /随机等待 (\d+) ms 后返回任务列表/.exec(l))
    .filter(Boolean).map(m => Number(m[1]));
  assert(delays.length > 0, '浏览完成后应记录随机等待返回任务列表的时长');
  assert(delays.every(n => n >= 500 && n <= 2300), '返回任务列表前的随机等待应在 500–2300ms 内：' + delays.join(','));
  return delays;
}

function assertNoCountdownStatus(harness, label) {
  assert(!harness.statuses.some(s => /浏览倒计时|等待浏览完成|等待浏览倒计时/.test(s)),
    label + '：浮窗不应再显示浏览倒计时');
}

// ---------- 场景1：默认主流程（搜索落地页 → 搜索结果页每 3–5 秒上滑原地浏览至任务完成） ----------
{
  const main = createHarness({detailMs: 15000});
  assert.strictEqual(lastToast(main), '完成 3/3 个任务', '应完成浏览、答题、签到三个任务');
  assert.strictEqual(main.searches.length, 1, '搜索一次即可进入浏览页');
  assert(['羽绒服', '保温杯', '尿不湿'].includes(main.searches[0]), '应随机选择搜索发现词');
  assert.strictEqual(main.snapshot().skipClicks, 0, '不能点击逛逛支付宝任务');
  assert(main.snapshot().backs >= 3, '返回任务列表应使用左滑返回手势');
  assert(main.snapshot().feedSwipes >= 2, '搜索结果页应每 3–5 秒上滑一次直至任务完成');
  assertSwipeGaps(main.snapshot().browseSwipeTimes, '默认主流程');
  assert.strictEqual(main.snapshot().productSwipes, 0, '不进入商品/视频详情页');
  assert.strictEqual(main.snapshot().answerSwipes, 0, '答题任务只需要返回，不滑动');
  assert.strictEqual(main.snapshot().homes, 0, '正常流程不应退出淘宝');
  assert(!main.snapshot().hidden && main.snapshot().touchable, '结束后悬浮窗应恢复');
  assert(main.logs.some(l => l.includes('任务行：逛精选好物(0/1) | 浏览15秒得 | 去完成')), '控制台应记录任务行');
  assert(main.logs.some(l => l.includes('任务行：逛逛支付宝芭芭农场')), '控制台应记录被跳过的任务行');
  assert(!main.logs.some(l => l.includes('进度校验')), '任务列表自动刷新状态，不再单独校验进度');
  for (const statusText of ['正在进入芭芭农场…', '正在打开任务列表…', '浏览商品', '正在作答', '搜索商品']) {
    assert(main.statuses.some(s => s.includes(statusText)), '浮窗应显示步骤：' + statusText);
  }
  assertNoCountdownStatus(main, '默认主流程');
  assert(main.logs.some(l => l.includes('浏览商品 | 留在当前页滑动浏览，每 3–5 秒上滑一次')), '日志应记录原地滑动浏览步骤');
  assert(!main.logs.some(l => l.includes('搜索/信息流页自带倒计时/浮窗：先上滑一次')), '不再只上滑一次');
  assertReturnDelays(main);
  const okLogs = main.logs.filter(l => l.includes('任务完成：'));
  assert.deepStrictEqual(
    okLogs.map(l => /任务完成：([^（]+)/.exec(l)[1]),
    ['逛精选好物', '农场百科问答', '每日签到']);
  const done = main.actions;
  assert(done.indexOf('芭芭农场入口') < done.indexOf('集肥料'), '先进农场再打开任务列表');
  assert.strictEqual(done.filter(a => a === '集肥料').length, 2,
    '任务完成后返回的任务列表默认已打开并自动刷新，不应关闭重开');
  assert(done.includes('搜索按钮') && !done.includes('首个商品') && !done.includes('第二个商品'),
    '搜索页进入结果页后原地滑动浏览，不点击商品卡片进入详情');
  assert(done.includes('选项A'), '答题默认选择 A');
  assert(done.includes('浏览奖励'), '应领取浏览任务奖励');
  assert(!done.includes('答题奖励'), '答题后只需返回，不点奖励弹层');
  assert(!done.includes('签到奖励'), '签到点击后不做额外操作');
}

// ---------- 场景1b：普通信息流（卡片尺寸不满足）也留在当前页滑动浏览，不再点击商品进详情 ----------
{
  const narrow = createHarness({
    plainFeed: true,
    narrowFeedCards: true,
    detailMs: 15000,
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(narrow), '完成 1/1 个任务', '普通信息流应留在本页滑动浏览完成');
  assert(narrow.snapshot().feedSwipes >= 2, '信息流页应每 3–5 秒上滑一次直至任务完成');
  assertSwipeGaps(narrow.snapshot().browseSwipeTimes, '普通信息流');
  assert.strictEqual(narrow.snapshot().productSwipes, 0, '不再进入商品/视频详情页');
  assert(!narrow.actions.includes('首个商品') && !narrow.actions.includes('第二个商品'),
    '普通信息流也不再点击商品卡片进入详情');
  assert(narrow.logs.some(l => l.includes('信息流/商品列表页：留在当前页滑动浏览（不进入详情页）')));
  assert(narrow.logs.some(l => l.includes('任务完成：逛精选好物')));
  assert.strictEqual(narrow.searches.length, 1, '搜索结果页顶部有搜索框+搜索按钮，也不能被当成搜索落地页重复搜索');
}

// ---------- 场景1c：情况3样式（搜索有福利页带数字倒计时胶囊）留在当前页每 3–5 秒滑动浏览直至完成 ----------
{
  const feed = createHarness({
    videoDetail: true,
    detailMs: 15000,
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(feed), '完成 1/1 个任务', '浏览页原地滑动浏览直至完成应完成任务');
  assert(feed.snapshot().feedSwipes >= 2, '信息流页应每 3–5 秒上滑一次直至任务完成');
  assertSwipeGaps(feed.snapshot().browseSwipeTimes, '情况3原地浏览');
  assert.strictEqual(feed.snapshot().productSwipes, 0, '不进入视频/商品详情页');
  assert(!feed.actions.includes('首个商品') && !feed.actions.includes('第二个商品'),
    '情况3样式不点击商品卡片进入视频/商品详情');
  assert(feed.logs.some(l => l.includes('搜索/信息流页自带倒计时/浮窗：留在当前页滑动浏览（不进入详情页）')));
  assert(feed.logs.some(l => l.includes('任务完成：逛精选好物')));
  assert(feed.logs.some(l => l.includes('检测到任务完成标志')),
    '原地倒计时结束后应在本页检测任务完成标志');
  assertNoCountdownStatus(feed, '情况3原地浏览');
}

// ---------- 场景1c2：普通信息流/商品列表页（即使配置 videoDetail）也留在当前页滑动浏览，不进入视频详情 ----------
{
  const plainVideo = createHarness({
    plainFeed: true,
    videoDetail: true,
    detailMs: 15000,
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(plainVideo), '完成 1/1 个任务', '普通信息流应留在当前页滑动浏览完成');
  assert(plainVideo.snapshot().feedSwipes >= 2, '信息流页应每 3–5 秒上滑一次直至任务完成');
  assertSwipeGaps(plainVideo.snapshot().browseSwipeTimes, '普通信息流 videoDetail 配置');
  assert.strictEqual(plainVideo.snapshot().productSwipes, 0, '不进入视频详情页');
  assert(!plainVideo.actions.includes('首个商品') && !plainVideo.actions.includes('第二个商品'),
    '普通信息流也不点击商品卡片进入视频详情');
  assert(plainVideo.logs.some(l => l.includes('浏览落地页识别：feed')), '普通信息流应识别为 feed');
  assert(!plainVideo.logs.some(l => l.includes('浏览落地页识别：browse')), '不再进入视频详情页');
  assert(plainVideo.logs.some(l => l.includes('信息流/商品列表页：留在当前页滑动浏览（不进入详情页）')));
  assert(plainVideo.logs.some(l => l.includes('任务完成：逛精选好物')));
  assert.strictEqual(plainVideo.searches.length, 1, '搜索只应执行一次，结果页不能重复搜索');
}

// ---------- 场景1d：没有完成标志但浏览倒计时已消失，也视为任务结束 ----------
{
  const plain = createHarness({
    noDoneSignalOnBack: true,
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(plain), '完成 1/1 个任务', '倒计时消失应视为任务结束');
  assert(plain.logs.some(l => l.includes('浏览倒计时已消失，视为任务结束')));
  assert(plain.logs.some(l => l.includes('任务完成：逛精选好物')));
}

// ---------- 场景1e：浏览倒计时仍在，则判定任务未完成并重试 ----------
{
  const stuck = createHarness({
    stuckBrowseCountdown: true,
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(stuck), '完成 0/2 个任务', '倒计时仍存在时不能判定完成');
  assert.strictEqual(stuck.logs.filter(l => l.includes('任务未完成：逛精选好物')).length, 2,
    '未完成的浏览任务最多尝试两次');
  assert(stuck.logs.some(l => l.includes('浏览任务未完成：浏览倒计时仍存在')));
}

// ---------- 场景1i：多轮浏览任务成功后仍继续执行，不被尝试上限误判为“无任务” ----------
{
  const multi = createHarness({
    incrementalProgress: true,
    rows: [{title: '搜一搜你喜欢的商品', subtitle: '浏览15秒得 +400', current: 4, total: 7, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(multi), '完成 3/3 个任务', '多轮任务应连续执行到进度满为止，成功不消耗重试次数');
  assert.strictEqual(multi.snapshot().rows[0].current, 7, '进度应推进到 7/7');
  assert.strictEqual(multi.snapshot().rows[0].buttonText, '已完成', '多轮任务完成后按钮应变为已完成');
  assert.strictEqual(multi.logs.filter(l => l.includes('任务完成：搜一搜你喜欢的商品')).length, 3);
  assert(!multi.logs.some(l => l.includes('连续失败已达重试上限')), '成功后不能被当成已达重试上限跳过');
}

// ---------- 场景1j：无胶囊的普通信息流页停留较久（浏览15秒）时，每 3–5 秒滑动直至出现完成标志 ----------
{
  const longTask = createHarness({
    plainFeed: true,
    detailMs: 15000,
    rows: [{title: '看严选推荐商品', subtitle: '浏览15秒+900', current: 16, total: 18, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(longTask), '完成 1/1 个任务', '无胶囊信息流页也应留在本页滑动浏览直到任务完成');
  assert.strictEqual(longTask.snapshot().homes, 0, '不应触发退出淘宝重进');
  assert(!longTask.logs.some(l => l.includes('未出现预期结果')), '不应触发页面兜底恢复');
  assert(longTask.logs.some(l => l.includes('检测到任务完成标志')), '等待期间应按完成标志判定结束');
  assert(longTask.logs.some(l => l.includes('任务完成：看严选推荐商品')));
  assert.strictEqual(longTask.snapshot().productSwipes, 0, '不进入商品/视频详情页');
  assert(longTask.snapshot().feedSwipes >= 2, '等待任务完成期间应每 3–5 秒上滑一次');
  assertSwipeGaps(longTask.snapshot().browseSwipeTimes, '长时间原地浏览');
  assertNoCountdownStatus(longTask, '长时间原地浏览');
  assert(!longTask.logs.some(l => l.includes('继续留在浏览页补足等待约')), '原地浏览无需详情页补足等待分支');
}

// ---------- 场景1k：原地倒计时页任务时长（15 秒）较长时，每 3–5 秒滑动直至倒计时结束/完成 ----------
{
  const inlineLong = createHarness({
    detailMs: 15000,
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(inlineLong), '完成 1/1 个任务', '原地倒计时页应等到倒计时结束判定完成');
  assert.strictEqual(inlineLong.snapshot().homes, 0, '原地等待即可完成，不应退出淘宝重进');
  assert(!inlineLong.logs.some(l => l.includes('未出现预期结果')), '不应触发页面兜底恢复');
  assert(inlineLong.logs.some(l => l.includes('任务完成：逛精选好物')));
  assert.strictEqual(inlineLong.snapshot().productSwipes, 0, '不进入商品/视频详情');
  assert(inlineLong.snapshot().feedSwipes >= 2, '等待倒计时期间应每 3–5 秒上滑一次');
  assertSwipeGaps(inlineLong.snapshot().browseSwipeTimes, '长时间原地倒计时');
  assertNoCountdownStatus(inlineLong, '长时间原地倒计时');
}

// ---------- 场景1l：情况3 商品列表页右侧“滑动浏览得肥料”小浮窗，每 3–5 秒滑动等待浮窗变“任务完成” ----------
{
  const pillPage = createHarness({
    floatingPill: true,
    detailMs: 15000,
    rows: [{title: '发现精选好物', subtitle: '浏览15秒得奖励 +800', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(pillPage), '完成 1/1 个任务', '浮窗页应留在本页滑动等待浮窗变为“任务完成”后判定完成');
  assert.strictEqual(pillPage.snapshot().homes, 0, '不应触发退出淘宝重进');
  assert(!pillPage.logs.some(l => l.includes('未出现预期结果')), '不应触发页面兜底恢复');
  assert(pillPage.logs.some(l => l.includes('浏览落地页识别：inline')), '带“滑动浏览得肥料”浮窗的商品列表页应识别为原地浏览页 inline');
  assert(!pillPage.logs.some(l => l.includes('先上滑一次再进入商品详情')), '不应把浮窗页当普通信息流页点进商品详情');
  assert(!pillPage.actions.includes('首个商品') && !pillPage.actions.includes('第二个商品'), '不点击商品卡片进入详情');
  assert(pillPage.logs.some(l => l.includes('检测到任务完成标志')), '浮窗文字变为“任务完成”应被识别为完成');
  assert(pillPage.logs.some(l => l.includes('任务完成：发现精选好物')));
  assert(pillPage.snapshot().feedSwipes >= 2, '浮窗页每 3–5 秒上滑一次直至任务完成');
  assertSwipeGaps(pillPage.snapshot().browseSwipeTimes, '浮窗页原地浏览');
  assert.strictEqual(pillPage.snapshot().productSwipes, 0, '不进入商品/视频详情');
  assertNoCountdownStatus(pillPage, '浮窗页原地浏览');
  assertReturnDelays(pillPage);
}

// ---------- 场景1f：真机答题弹层没有标题标记、选项为空格分隔时仍能识别并作答 ----------
{
  const loose = createHarness({
    answerVariant: 'loose',
    rows: [{title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去答题', action: 'answer'}]
  });
  assert.strictEqual(lastToast(loose), '完成 1/1 个任务', '宽松格式的答题弹层应能识别并作答');
  assert(loose.actions.includes('选项A'), '应点击空格分隔的 A 选项');
  assert(loose.logs.some(l => l.includes('正在作答')), '答题页应被识别');
}

// ---------- 场景1g：任务面板加载慢且自带 × 关闭按钮时，只等待不误点关闭 ----------
{
  const slow = createHarness({
    slowPanelMs: 4000,
    rows: [{title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}]
  });
  assert.strictEqual(lastToast(slow), '完成 1/1 个任务', '慢加载面板应等待出现而不是关闭重开');
  assert(!slow.actions.includes('面板关闭'), '等待任务列表加载时不能点击面板关闭按钮');
  assert.strictEqual(slow.actions.filter(a => a === '集肥料').length, 1, '只应点击一次集肥料按钮');
}

// ---------- 场景1h：浏览任务点去完成后离开淘宝，连续两步后提前失败 ----------
{
  const foreign = createHarness({
    browseForeign: true,
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(foreign), '完成 0/2 个任务', '离开淘宝时浏览任务不能完成');
  assert(foreign.logs.some(l => l.includes('当前前台：com.android.launcher')), '应记录当前前台包名');
  assert(foreign.logs.some(l => l.includes('已离开淘宝')), '应说明已离开淘宝');
  assert(!foreign.logs.some(l => l.includes('浏览落地页识别：unknown（第 3 步）')),
    '前台离开淘宝后应提前失败，不应等到步数上限');
  assert(foreign.snapshot().homes >= 1, '离开淘宝后应退出并重新进入');
}

// ---------- 场景2：搜索发现没有推荐词时不搜索兜底词（不再搜索 iPhone） ----------
{
  const fallback = createHarness({noSuggestions: true});
  assert.strictEqual(fallback.searches.length, 0, '没有搜索发现推荐词时不应输入兜底搜索词或搜索 iPhone');
  assert(fallback.logs.some(l => l.includes('未找到搜索发现推荐词')), '应记录未找到搜索发现推荐词');
  assert(!fallback.logs.some(l => l.includes('iPhone')), '不应再搜索 iPhone');
}

// ---------- 场景3：情况3 落地页带“详情 >”入口——留在当前页滑动浏览，不再点击详情入口 ----------
{
  const detail = createHarness({
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}],
    browseLanding: 'detail'
  });
  assert.strictEqual(lastToast(detail), '完成 1/1 个任务');
  assert(!detail.actions.includes('查看详情'), '不再点击详情入口进入详情页');
  assert(!detail.logs.some(l => l.includes('搜索商品')), '情况3 不需要搜索');
  assert(detail.snapshot().productSwipes >= 1, '详情入口页应每 3–5 秒上滑一次');
  assert(detail.logs.some(l => l.includes('落地页带“详情 >”入口：留在当前页滑动浏览（不点详情入口）')));
  assert.strictEqual(detail.snapshot().homes, 0, '正常流程不应退出淘宝');
  assert(detail.logs.some(l => l.includes('任务完成：逛精选好物')));
  assert.strictEqual(detail.logs.filter(l => l.includes('打开集肥料任务列表')).length, 1,
    '任务列表面板已打开时不应再走“打开集肥料任务列表”步骤');
  assert(detail.logs.some(l => l.includes('任务列表已打开，无需重新打开')), '应记录跳过打开任务列表');
}

// ---------- 场景1m：点击去完成后直接落在商品详情页 → 停留滑动浏览（含补足等待）后返回上一页判断完成 ----------
{
  const directDetail = createHarness({
    browseLanding: 'productDetail',
    detailMs: 7000,
    rows: [{title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(directDetail), '完成 1/1 个任务', '直接落在详情页时应停留浏览后返回上一页判断完成');
  assert(directDetail.logs.some(l => l.includes('浏览落地页识别：browse')), '直接落在商品详情页应识别为 browse');
  assert(directDetail.logs.some(l => l.includes('当前已在商品/视频详情页')), '应记录详情页停留浏览');
  assert(directDetail.logs.some(l => l.includes('继续留在浏览页补足等待约')), '随机停留短于“浏览15秒”时应在详情页补足等待');
  assert(directDetail.snapshot().productSwipes >= 2, '详情页停留期间每 3–5 秒上滑一次');
  assertSwipeGaps(directDetail.snapshot().browseSwipeTimes, '详情页停留');
  assert(directDetail.snapshot().backs >= 1, '补足等待后应返回上一页判断完成');
  assert(directDetail.logs.some(l => l.includes('任务完成：逛精选好物')));
  assert.strictEqual(directDetail.snapshot().homes, 0, '不应触发退出淘宝重进');
  assertNoCountdownStatus(directDetail, '详情页停留');
  assertReturnDelays(directDetail);
}

// ---------- 场景3b：从其他应用启动淘宝 ----------
{
  const cold = createHarness({
    startScreen: 'outside',
    rows: [{title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}]
  });
  assert.strictEqual(lastToast(cold), '完成 1/1 个任务');
  assert.strictEqual(cold.snapshot().launches, 1, '前台不是淘宝时应启动淘宝');
  assert(!cold.actions.includes('签到奖励'), '签到点击后不领弹层、不返回，直接继续下一任务');
}

// ---------- 场景4：风控提示冷却 30 秒后退出重进并继续 ----------
{
  const risky = createHarness({riskOnBrowse: true, riskOnce: true});
  assert.strictEqual(lastToast(risky), '完成 3/3 个任务', '风控冷却后应继续执行任务');
  assert(risky.logs.some(l => l.includes('操作过于频繁')), '应记录命中风控关键词');
  assert(risky.logs.some(l => l.includes('冷却后重试')), '风控应冷却后重试而不是立即停止');
  const index = risky.statusEvents.findIndex(e => e.text === '触发风控，冷却中…');
  assert(index >= 0, '浮窗应提示风控冷却');
  const delta = risky.statusEvents[index + 1].at - risky.statusEvents[index].at;
  assert(delta === 30000, '风控冷却应为 30s，实际 ' + delta);
  assert(risky.snapshot().homes >= 1, '风控冷却后应退出淘宝重新进入，离开风险提示页');
  assert(risky.logs.some(l => l.includes('风控冷却结束，退出淘宝重新进入芭芭农场继续')));
}

// ---------- 场景4b：连续 3 次风控（2 次冷却重试后仍风控）则终止 ----------
{
  const persistent = createHarness({riskPersists: true, startScreen: 'taobaoHome'});
  assert(/风控提示/.test(lastToast(persistent)), '连续 3 次风控后应终止并提示风控');
  assert(persistent.logs.some(l => l.includes('操作过于频繁')));
  assert.strictEqual(persistent.logs.filter(l => l.includes('冷却后重试')).length, 2,
    '连续风控 3 次终止（冷却重试 2 次）');
  assert.strictEqual(persistent.statusEvents.filter(e => e.text === '触发风控，冷却中…').length, 2,
    '风控冷却 2 次后才终止');
  const index = persistent.statusEvents.findIndex(e => e.text === '触发风控，冷却中…');
  assert(persistent.statusEvents[index + 1].at - persistent.statusEvents[index].at === 30000, '风控冷却应为 30s');
  assert.strictEqual(persistent.actions.filter(a => a === '我知道了').length, 0, '风控提示页上不点击继续操作');
  assert.strictEqual(persistent.snapshot().skipClicks, 0);
}

// ---------- 场景5：任务限流冷却后恢复 ----------
{
  const transient = createHarness({startScreen: 'limitPage', transientLimit: true});
  assert.strictEqual(lastToast(transient), '完成 3/3 个任务', '限流冷却后应继续执行');
  assert(transient.logs.some(l => l.includes('冷却后重试')));
  const index = transient.statusEvents.findIndex(e => e.text === '任务限流，冷却中…');
  assert(index >= 0, '浮窗应提示任务限流冷却');
  const delta = transient.statusEvents[index + 1].at - transient.statusEvents[index].at;
  assert(delta === 30000, '限流冷却应为 30s，实际 ' + delta);
}

// ---------- 场景6：任务持续限流则放弃 ----------
{
  const limited = createHarness({startScreen: 'limitPage'});
  assert.strictEqual(lastToast(limited), '任务暂不可用（系统繁忙）');
  assert.strictEqual(limited.logs.filter(l => l.includes('冷却后重试')).length, 2, '连续限流 3 次终止（冷却重试 2 次）');
  assert.strictEqual(limited.actions.length, 0, '限流期间不应有任何点击');
}

// ---------- 场景7：暂停与恢复 ----------
{
  const paused = createHarness({pauseOn: 'searchResults'});
  assert.strictEqual(lastToast(paused), '完成 3/3 个任务', '暂停后应能恢复继续执行');
  assert(paused.statuses.includes('已暂停'));
}

// ---------- 场景8：任务列表自动刷新状态，签到完成后直接按最新列表继续下一个任务 ----------
{
  const auto = createHarness({
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
    ]
  });
  assert.strictEqual(lastToast(auto), '完成 2/2 个任务');
  assert.strictEqual(auto.actions.filter(a => a === '每日签到按钮').length, 1,
    '签到完成后列表自动标记已完成，不应再次点击同一任务');
  assert(!auto.logs.some(l => l.includes('进度校验')), '不应单独校验进度');
}

// ---------- 场景9：真机任务行布局兼容（进度独立节点 / 无进度节点 / 按钮非 Button 类） ----------
{
  const split = createHarness({rowLayout: 'split'});
  assert.strictEqual(lastToast(split), '完成 3/3 个任务', '进度为独立节点时仍应识别任务行');
  assert(split.logs.some(l => l.includes('任务行：逛精选好物(0/1) | 浏览15秒得 | 去完成')), '独立进度应拼回标题');

  const plain = createHarness({
    rowLayout: 'noprog',
    rows: [{title: '每日签到', subtitle: '签到领肥料', buttonText: '去签到', action: 'sign'}]
  });
  assert.strictEqual(lastToast(plain), '完成 1/1 个任务', '任务行没有进度文案时仍应识别');

  const empty = createHarness({
    rows: [{title: '逛逛会场', subtitle: '点击立得', current: 0, total: 1, buttonText: '去逛逛', action: 'skip'}]
  });
  assert(/所有账号任务已完成/.test(lastToast(empty)), '无匹配任务类型且只有当前账号时给出结论');
  assert(empty.logs.some(l => l.includes('任务行：逛逛会场(0/1) | 点击立得 | 去逛逛')),
    '按钮文案为“去逛逛”也应被识别为任务行');

  const signFirst = createHarness({
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '立即去签到', action: 'sign'},
      {title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
    ]
  });
  assert.strictEqual(lastToast(signFirst), '完成 2/2 个任务');
  const firstDone = signFirst.logs.filter(l => l.includes('任务完成：'))
    .map(l => /任务完成：([^（]+)/.exec(l)[1]);
  assert.deepStrictEqual(firstDone, ['每日签到', '逛精选好物'], '签到在首行时应最先执行');
}

// ---------- 场景10：同排“待领取”徽标按钮与异常巨大 bounds 按钮不影响任务行 ----------
{
  const badge = createHarness({
    badgeRows: ['sign'],
    giantButtons: true,
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
    ]
  });
  assert.strictEqual(lastToast(badge), '完成 2/2 个任务', '同排徽标按钮不应导致任务行丢失');
  assert(badge.logs.some(l => l.includes('任务行：每日签到(0/1) | 签到领肥料 | 去签到')),
    '签到行应被正确解析，待领取徽标不计入标题');
  const badgeDone = badge.logs.filter(l => l.includes('任务完成：'))
    .map(l => /任务完成：([^（]+)/.exec(l)[1]);
  assert.deepStrictEqual(badgeDone, ['每日签到', '逛精选好物'], '签到应最先执行');
  assert(!badge.logs.some(l => l.includes('任务按钮未能解析出标题：待领取')),
    '待领取徽标不应作为任务按钮上报');
}

// ---------- 场景11：顶部独立签到卡片（不同容器、深层嵌套、无标题） ----------
{
  const card = createHarness({
    signCard: 'titled',
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
    ]
  });
  assert.strictEqual(lastToast(card), '完成 2/2 个任务', '独立签到卡片应被识别并执行');
  assert(card.logs.some(l => l.includes('任务行：每日签到 | 签到领肥料 | 去签到')),
    '签到卡片标题应能被解析');
  const cardDone = card.logs.filter(l => l.includes('任务完成：'))
    .map(l => /任务完成：([^（]+)/.exec(l)[1]);
  assert.deepStrictEqual(cardDone, ['每日签到', '逛精选好物'], '签到卡片位于顶部应最先执行');

  const bare = createHarness({
    signCard: 'bare',
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
    ]
  });
  assert.strictEqual(lastToast(bare), '完成 2/2 个任务', '签到卡片没有标题文本时仍应执行');
  assert(bare.logs.some(l => l.includes('任务行：去签到 |  | 去签到')),
    '无标题签到卡片应使用按钮文案兜底标题');
  const bareDone = bare.logs.filter(l => l.includes('任务完成：'))
    .map(l => /任务完成：([^（]+)/.exec(l)[1]);
  assert.deepStrictEqual(bareDone, ['去签到', '逛精选好物'], '无标题签到卡片也应最先执行');
}

// ---------- 场景13：返回卡住超时后退出淘宝并重新进入农场 ----------
{
  const stuck = createHarness({stuckBack: true});
  assert.strictEqual(lastToast(stuck), '完成 3/3 个任务', '返回超时重启淘宝后应继续完成剩余任务');
  assert.strictEqual(stuck.snapshot().homes, 1, '超时后应退出淘宝回到桌面');
  assert.strictEqual(stuck.snapshot().launches, 1, '退出后应重新启动淘宝进入农场');
  assert(stuck.logs.some(l => l.includes('秒内未出现预期页面，退出淘宝重新进入芭芭农场')),
    '应记录超时恢复日志');
}

// ---------- 场景14：打开任务列表卡住超时后退出淘宝并重新进入农场 ----------
{
  const stuckPanel = createHarness({stuckPanelOnce: true});
  assert.strictEqual(lastToast(stuckPanel), '完成 3/3 个任务', '任务列表超时重启后应继续完成任务');
  assert.strictEqual(stuckPanel.snapshot().homes, 1, '超时后应退出淘宝回到桌面');
  assert.strictEqual(stuckPanel.snapshot().launches, 1, '退出后应重新启动淘宝进入农场');
  assert(stuckPanel.logs.some(l => l.includes('秒内未出现预期页面，退出淘宝重新进入芭芭农场')),
    '应记录超时恢复日志');
}

// ---------- 场景15：任务列表停留在下方时先回到顶部，不漏掉上方可执行任务 ----------
{
  const scrolled = createHarness({
    scrollablePanel: true,
    panelHiddenTop: 2,
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '已完成任务A', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务B', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'}
    ]
  });
  assert.strictEqual(lastToast(scrolled), '完成 1/1 个任务', '应回到列表顶部找到上方可执行任务');
  assert(scrolled.snapshot().downSwipes >= 2, '当前屏无任务时应先向下滑动回到顶部');
  assert(scrolled.actions.includes('每日签到按钮'), '应点击上方签到按钮');
}

// ---------- 场景15b：长任务列表首屏无任务时持续上滑到底部找到任务；全部完成后再确认到底部才切换账号 ----------
{
  const rows = [
    {title: '已完成任务1', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
    {title: '已完成任务2', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
    {title: '已完成任务3', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
    {title: '已完成任务4', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
    {title: '已完成任务5', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
    {title: '已完成任务6', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
    {title: '已完成任务7', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
    {title: '底部每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
    {title: '已完成任务8', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'}
  ];
  const long = createHarness({scrollablePanel: true, panelWindow: 3, rows});
  assert.strictEqual(lastToast(long), '完成 1/1 个任务', '长列表应持续上滑找到底部可执行任务');
  assert(long.logs.some(l => l.includes('上滑 5 次后找到任务：底部每日签到')),
    '应连续上滑多次到底部任务所在屏才找到任务');
  assert(long.logs.some(l => l.includes('任务列表已滑动到底部，没有更多可执行任务')),
    '全部任务完成并确认到底部后才判定无任务');
  assert(long.logs.filter(l => l.includes('上滑翻找任务（第 1 次）')).length === 2,
    '找到任务后再次找任务应重新从头扫描（并确认到底部）');
  assert(long.logs.some(l => l.includes('上滑后任务列表没有变化，再上滑一次确认是否已到底部')),
    '到底部前应先再上滑一次确认');
  assert(long.actions.includes('底部每日签到按钮'), '应点击底部签到任务');
}

// ---------- 场景15c：首次上滑被页面吞掉（内容没变化）时不提前切换账号，再上滑确认后继续查找 ----------
{
  const swallowed = createHarness({
    scrollablePanel: true,
    panelWindow: 3,
    panelSwallowFirstSwipe: true,
    rows: [
      {title: '已完成任务1', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务2', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务3', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '已完成任务4', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务5', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务6', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务7', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'}
    ]
  });
  assert.strictEqual(lastToast(swallowed), '完成 1/1 个任务', '上滑被吞后应再上滑继续查找，而不是直接切换账号');
  assert(swallowed.logs.some(l => l.includes('上滑后任务列表没有变化，再上滑一次确认是否已到底部')),
    '第一次上滑内容没变化时应再上滑一次确认');
  assert(swallowed.logs.some(l => l.includes('上滑 2 次后找到任务：每日签到')),
    '重新上滑生效后应找到任务');
  assert(swallowed.logs.findIndex(l => l.includes('任务完成：每日签到')) >= 0 &&
    swallowed.logs.findIndex(l => l.includes('任务完成：每日签到')) <
      swallowed.logs.findIndex(l => l.includes('已滑动到底部')),
    '应完成任务后再确认到底部');
  assert(swallowed.actions.includes('每日签到按钮'), '应点击找到的签到任务');
}

// ---------- 场景15d：任务列表下拉刷新期间读取为空，不误判“已到底部”提前切换账号 ----------
{
  const refreshed = createHarness({
    scrollablePanel: true,
    panelWindow: 3,
    panelBlankMs: 3000,
    rows: [
      {title: '已完成任务1', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务2', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务3', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '已完成任务4', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务5', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务6', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'}
    ]
  });
  assert.strictEqual(lastToast(refreshed), '完成 1/1 个任务', '下拉刷新空读后应继续查找并完成任务');
  assert(refreshed.logs.some(l => l.includes('任务列表暂时读取为空')), '应记录空读等待重试日志');
  const doneIndex = refreshed.logs.findIndex(l => l.includes('任务完成：每日签到'));
  const bottomIndex = refreshed.logs.findIndex(l => l.includes('已滑动到底部'));
  assert(doneIndex >= 0 && bottomIndex > doneIndex, '空读期间不能提前判定到底部并切换账号');
  assert(refreshed.actions.includes('每日签到按钮'), '应点击找到的签到任务');
}

// ---------- 场景15e：上滑手势连续执行失败时不误判“已到底部”，继续上滑找到任务 ----------
{
  const failedSwipes = createHarness({
    scrollablePanel: true,
    panelWindow: 3,
    panelFailSwipes: 2,
    rows: [
      {title: '已完成任务1', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务2', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务3', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务4', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '已完成任务5', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务6', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'},
      {title: '已完成任务7', subtitle: '', current: 1, total: 1, buttonText: '已完成', action: 'skip'}
    ]
  });
  assert.strictEqual(lastToast(failedSwipes), '完成 1/1 个任务', '手势失败后应继续上滑查找而不是判定到底部');
  assert(failedSwipes.logs.some(l => l.includes('手势无效不计入到底部确认')), '应记录手势失败不计入到底部确认');
  assert(failedSwipes.logs.some(l => l.includes('上滑 4 次后找到任务：每日签到')), '手势恢复后应继续上滑找到任务');
  assert(failedSwipes.actions.includes('每日签到按钮'), '应点击找到的签到任务');
}

// ---------- 场景12：初始化失败 ----------
{
  const noPanel = createHarness({panelFails: true});
  assert(/悬浮窗创建失败/.test(noPanel.toasts[0]), '悬浮窗创建失败时应提示');
  assert.throws(() => noPanel.context.__load('ui').init(), e => e.code === 'PANEL_ERROR');

  const noAccessibility = createHarness({accessibilityFails: true});
  assert.throws(() => noAccessibility.context.__load('ui').init(), e => e.code === 'ACCESSIBILITY_ERROR');
}

// ---------- 场景16：任务列表没有可执行任务时自动切换账号，全部账号执行完终止 ----------
{
  const multi = createHarness({
    accounts: [
      {name: '账号A', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
        {title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
      ]},
      {name: '账号B', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
        {title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去完成', action: 'answer'}
      ]}
    ]
  });
  assert.strictEqual(lastToast(multi), '完成 4/4 个任务', '应完成两个账号的全部任务');
  assert(multi.logs.some(l => l.includes('记录已执行账号：账号A')), '应记录当前账号为已执行');
  assert(multi.logs.some(l => l.includes('切换到账号：账号B')), '应切换到下一个未执行账号');
  assert(multi.logs.some(l => l.includes('已切换账号：账号B')));
  assert(multi.logs.some(l => l.includes('账号已执行过，跳过：账号A')), '回绕时应跳过已执行账号');
  assert(multi.logs.some(l => l.includes('所有账号都已执行过芭芭农场任务')));
  assert(multi.actions.includes('我的淘宝') && multi.actions.includes('设置') &&
    multi.actions.includes('切换账号') && multi.actions.includes('账号卡片:账号B'),
    '应按 我的淘宝 → 设置 → 切换账号 切换账号');
  assert.strictEqual(multi.actions.filter(a => a === '芭芭农场入口').length, 2,
    '切换账号后应重新进入芭芭农场执行任务');
  const doneTitles = multi.logs.filter(l => l.includes('任务完成：'))
    .map(l => /任务完成：([^（]+)/.exec(l)[1]);
  assert.deepStrictEqual(doneTitles, ['每日签到', '逛精选好物', '每日签到', '农场百科问答']);
  assert(multi.actions.includes('账号卡片:账号A') === false, '当前账号任务完成后不应再切回当前账号');
}

// ---------- 场景16b：无任务的账号记录后继续切换下一个未执行账号 ----------
{
  const skipEmpty = createHarness({
    accounts: [
      {name: '账号A', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}
      ]},
      {name: '账号B', rows: [
        {title: '逛逛会场', subtitle: '点击立得', current: 0, total: 1, buttonText: '去逛逛', action: 'skip'}
      ]},
      {name: '账号C', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}
      ]}
    ]
  });
  assert.strictEqual(lastToast(skipEmpty), '完成 2/2 个任务', '无任务账号跳过并继续下一个账号');
  const switchedLogs = skipEmpty.logs.filter(l => l.includes('切换到账号：')).map(l => l.trim());
  assert(switchedLogs.some(l => l.includes('账号B')) && switchedLogs.some(l => l.includes('账号C')));
  assert(skipEmpty.logs.some(l => l.includes('记录已执行账号：账号B')), '无任务账号也应记录为已执行');
  assert(skipEmpty.logs.some(l => l.includes('所有账号都已执行过芭芭农场任务')));
}

// ---------- 场景16c：真机账号行样式——行本身不可点，点击目标账号行尾的「切换」按钮（带二次确认） ----------
{
  const rowButtons = createHarness({
    switchRowButtons: true,
    switchConfirm: true,
    accounts: [
      {name: '账号A', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
        {title: '逛精选好物', subtitle: '浏览15秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
      ]},
      {name: '账号B', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
        {title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去完成', action: 'answer'}
      ]}
    ]
  });
  assert.strictEqual(lastToast(rowButtons), '完成 4/4 个任务', '行尾切换按钮 + 二次确认也应完成两个账号的任务');
  assert(rowButtons.actions.includes('切换按钮:账号B'), '应点击目标账号行尾的切换按钮');
  assert(rowButtons.actions.includes('确认切换'), '出现二次确认弹窗时应点击确定');
  assert.strictEqual(rowButtons.actions.filter(a => a === '切换按钮:账号B').length, 1,
    '确认弹窗出现后不应重复点击账号行的切换按钮');
  assert(rowButtons.logs.some(l => l.includes('账号列表（共 2 个）：*账号A、账号B')),
    '应识别出两个账号且当前账号带 * 标记');
  assert(!rowButtons.logs.some(l => l.includes('null')), '无文案节点不应拼出 null 账号名');
  assert(rowButtons.logs.some(l => l.includes('已切换账号：账号B')));
  assert(rowButtons.logs.some(l => l.includes('所有账号都已执行过芭芭农场任务')));
}

// ---------- 场景16d：真机账号行样式——无二次确认时点击「切换」按钮直接生效 ----------
{
  const direct = createHarness({
    switchRowButtons: true,
    accounts: [
      {name: '账号A', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}
      ]},
      {name: '账号B', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}
      ]}
    ]
  });
  assert.strictEqual(lastToast(direct), '完成 2/2 个任务', '无二次确认时点击切换按钮后应直接切换');
  assert(direct.actions.includes('切换按钮:账号B'), '应点击目标账号行尾的切换按钮');
  assert(!direct.actions.includes('确认切换'), '无确认弹窗时不应点击确认按钮');
  assert(direct.logs.some(l => l.includes('已切换账号：账号B')));
}

// ---------- 场景17：整屏快照合并后，签到+浏览两个任务的整树查询次数保持在预算内 ----------
{
  const perf = createHarness({
    detailMs: 1800,
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '逛精选好物', subtitle: '浏览2秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
    ]
  });
  assert.strictEqual(lastToast(perf), '完成 2/2 个任务');
  const q = perf.snapshot().queries;
  assert(q <= 150, '整树查询次数超出预算：' + q);
}

// ---------- 场景18：大信息流页（数百节点）原地滑动浏览，整屏快照不使用正则选择器，避免 Rhino 正则 Matcher 堆积 OOM ----------
{
  const bigFeed = createHarness({
    plainFeed: true,
    feedExtraNodes: 200,
    detailMs: 4000, // 大于点搜索后的结果加载等待（≤3.2s），确保落地时任务尚未完成、仍走 feed 原地滑动浏览
    rows: [{title: '逛精选好物', subtitle: '浏览2秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(bigFeed), '完成 1/1 个任务', '大信息流页应能正常识别并完成浏览任务');
  assert(!bigFeed.actions.includes('首个商品') && !bigFeed.actions.includes('第二个商品'),
    '大信息流页也不再点击商品卡片进入详情');
  assert(!bigFeed.logs.some(l => l.includes('浏览落地页识别：browse')), '不再进入商品详情页');
  const regex = bigFeed.snapshot().regexByScreen;
  assert(!regex.searchLanding, '搜索落地页（推荐词扫描）不应使用正则选择器');
  assert(!regex.searchResults, '信息流页的整屏快照/奖励弹层不应使用正则选择器');
  assert(!regex.productDetail, '商品详情页的整屏快照不应使用正则选择器');
  assert((regex.panel || 0) > 0, '任务面板（小页面）仍可使用正则选择器识别任务按钮');
}

// ---------- 场景19：进入农场/任务面板时出现施肥升级营销弹窗（模态覆盖），先关闭弹窗再执行任务 ----------
{
  const popup = createHarness({
    marketingPopup: true,
    popupAfterTask: 'sign',
    detailMs: 1800,
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '逛精选好物', subtitle: '浏览2秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
    ]
  });
  assert.strictEqual(lastToast(popup), '完成 2/2 个任务', '营销弹窗应先被关闭，任务全部完成');
  assert.strictEqual(popup.snapshot().popupCloses, 2, '进入农场时与签到后出现的弹窗都应点击弹窗自己的关闭按钮');
  assert(!popup.actions.includes('立即施肥'), '绝不能点击“立即施肥”（会消耗肥料）');
  assert(!popup.actions.includes('面板关闭'), '不能误点任务面板右上角自带的 ×');
  assert.strictEqual(popup.snapshot().panelCloses, 0, '任务面板不应被误关');
  assert(!popup.snapshot().farmPopupVisible, '结束时弹窗应已全部关闭');
  assert(popup.logs.some(l => l.includes('检测到农场弹窗')), '日志应记录识别到农场弹窗');
  assert(popup.actions.indexOf('弹窗关闭') < popup.actions.indexOf('每日签到按钮'),
    '应先关闭弹窗，再点击任务按钮');
  assert.strictEqual(popup.logs.filter(l => l.includes('开始任务') && l.includes('每日签到')).length, 1,
    '签到任务点击一次后应完成，不应反复重试');
  assert(!popup.logs.some(l => l.includes('任务未完成：每日签到')), '签到任务不应出现未完成重试');
  assert(!popup.logs.some(l => l.includes('开始任务 | 每日签到（第 2 次）')), '不应重复执行同一任务');
  assert(popup.logs.some(l => l.includes('农场弹窗已关闭，继续查找任务')),
    '任务间隔出现弹窗时应在读取任务行前关闭');
}

// ---------- 场景19b：任务面板已打开时被施肥升级弹窗覆盖（真机日志“卡在去签到”复现） ----------
{
  const covered = createHarness({
    startScreen: 'panel',
    marketingPopup: true,
    detailMs: 1800,
    rows: [
      {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'},
      {title: '逛精选好物', subtitle: '浏览2秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}
    ]
  });
  assert.strictEqual(lastToast(covered), '完成 2/2 个任务', '被弹窗覆盖的任务面板应先关弹窗再执行任务');
  assert.strictEqual(covered.snapshot().popupCloses, 1, '应点击弹窗自己的关闭按钮');
  assert(!covered.actions.includes('立即施肥'), '绝不能点击“立即施肥”');
  assert(!covered.actions.includes('面板关闭'), '不能误点任务面板自带的 ×');
  assert.strictEqual(covered.snapshot().panelCloses, 0, '任务面板不应被误关');
  assert(covered.logs.some(l => l.includes('任务列表已打开，无需重新打开')), '关闭弹窗后应识别到任务面板已打开');
  assert.strictEqual(covered.logs.filter(l => l.includes('开始任务') && l.includes('每日签到')).length, 1,
    '签到任务应一次完成，不应像真机日志那样反复重试去签到');
  assert(!covered.logs.some(l => l.includes('开始任务 | 每日签到（第 2 次）')));
  assert(!covered.logs.some(l => l.includes('已达单次任务上限')));
}

// ---------- 场景20a：签到点击被吞（任务状态未变化）→ 返回并重启淘宝后重试成功 ----------
{
  const swallowed = createHarness({
    swallowFirstSignClick: true,
    rows: [{title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}]
  });
  assert.strictEqual(lastToast(swallowed), '完成 1/1 个任务', '点击未生效时恢复重试后应完成签到');
  assert.strictEqual(swallowed.actions.filter(a => a === '每日签到按钮').length, 2, '应点击两次签到按钮（首次被吞后重试）');
  assert(swallowed.logs.some(l => l.includes('点击后任务状态未变化')), '应记录点击后任务状态未变化');
  assert(swallowed.logs.some(l => l.includes('任务完成：每日签到')));
  assert(!swallowed.logs.some(l => l.includes('任务未完成：每日签到')), '恢复重试成功不应记录任务未完成');
  assert.strictEqual(swallowed.snapshot().homes, 1, '应退出淘宝一次');
  assert.strictEqual(swallowed.snapshot().launches, 1, '应重新启动淘宝进入农场');
  assert(swallowed.snapshot().backs >= 1, '退出前应先左滑返回');
  assert(!swallowed.logs.some(l => l.includes('已达单次任务上限')));
}

// ---------- 场景20b：浏览点击被吞（仍停留在任务列表）→ 返回并重启淘宝后重试成功 ----------
{
  const swallowed = createHarness({
    swallowFirstBrowseClick: true,
    detailMs: 1800,
    rows: [{title: '逛精选好物', subtitle: '浏览2秒得', current: 0, total: 1, buttonText: '去完成', action: 'browse'}]
  });
  assert.strictEqual(lastToast(swallowed), '完成 1/1 个任务', '点击未跳转时恢复重试后应完成浏览');
  assert.strictEqual(swallowed.actions.filter(a => a === '逛精选好物按钮').length, 2, '应点击两次去完成（首次被吞后重试）');
  assert(swallowed.logs.some(l => l.includes('浏览落地页识别：panel（第 1 步）')),
    '停留在任务列表时应识别为 panel，而不是误判为自带倒计时的浏览页');
  assert(swallowed.logs.some(l => l.includes('点击任务后仍停留在任务列表')));
  assert(swallowed.logs.some(l => l.includes('任务完成：逛精选好物')));
  assert(!swallowed.logs.some(l => l.includes('任务未完成：逛精选好物')));
  assert.strictEqual(swallowed.snapshot().homes, 1, '应退出淘宝一次');
  assert.strictEqual(swallowed.snapshot().launches, 1, '应重新启动淘宝进入农场');
}

// ---------- 场景20c：答题点击被吞（未出现答题弹层）→ 返回并重启淘宝后重试成功 ----------
{
  const swallowed = createHarness({
    swallowFirstAnswerClick: true,
    rows: [{title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去答题', action: 'answer'}]
  });
  assert.strictEqual(lastToast(swallowed), '完成 1/1 个任务', '未出现答题弹层时恢复重试后应完成答题');
  assert.strictEqual(swallowed.actions.filter(a => a === '农场百科问答按钮').length, 2, '应点击两次去答题（首次被吞后重试）');
  assert(swallowed.logs.some(l => l.includes('未识别到答题页')));
  assert(swallowed.logs.some(l => l.includes('未出现答题弹层')));
  assert(swallowed.logs.some(l => l.includes('任务完成：农场百科问答')));
  assert(!swallowed.logs.some(l => l.includes('任务未完成：农场百科问答')));
  assert.strictEqual(swallowed.snapshot().homes, 1, '应退出淘宝一次');
  assert.strictEqual(swallowed.snapshot().launches, 1, '应重新启动淘宝进入农场');
}

// ---------- 场景20d：切换账号点击被吞（等待切换超时）→ 返回并重启淘宝后重试成功 ----------
{
  const swallowed = createHarness({
    swallowFirstSwitchTap: true,
    accounts: [
      {name: '账号A', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}
      ]},
      {name: '账号B', rows: [
        {title: '每日签到', subtitle: '签到领肥料', current: 0, total: 1, buttonText: '去签到', action: 'sign'}
      ]}
    ]
  });
  assert.strictEqual(lastToast(swallowed), '完成 2/2 个任务', '切换账号点击未生效时恢复重试后应完成两个账号的任务');
  assert.strictEqual(swallowed.actions.filter(a => a === '账号卡片:账号B').length, 2,
    '应点击两次账号卡片（首次被吞后重试）');
  assert(swallowed.logs.some(l => l.includes('等待账号切换超时')), '应记录等待切换超时');
  assert(swallowed.logs.some(l => l.includes('已切换账号：账号B')));
  assert(swallowed.logs.some(l => l.includes('所有账号都已执行过芭芭农场任务')));
  assert.strictEqual(swallowed.snapshot().homes, 1, '应退出淘宝一次');
  assert.strictEqual(swallowed.snapshot().launches, 1, '应重新启动淘宝进入农场');
}

// ---------- 场景20e：恢复重进后任务列表已刷新、旧任务行消失 → 不按标题回顶/翻页长扫描，直接跳过重试做下一个任务 ----------
{
  const refreshed = createHarness({
    stuckBrowseCountdown: true,
    vanishOnRecover: ['发现精选好物'],
    rows: [
      {title: '发现精选好物', subtitle: '浏览15秒得奖励 +800', current: 0, total: 1, buttonText: '去完成', action: 'browse'},
      {title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去答题', action: 'answer'}
    ]
  });
  assert.strictEqual(lastToast(refreshed), '完成 1/2 个任务', '消失的任务行跳过重试，下一个可执行任务应正常完成');
  assert(refreshed.logs.some(l => l.includes('任务列表已刷新，未找到任务行：发现精选好物，跳过重试')),
    '恢复后旧任务行消失时应直接跳过重试');
  assert(!refreshed.logs.some(l => l.includes('按标题查找任务行')), '不应回顶/上滑按标题找已消失的旧任务行');
  assert(!refreshed.logs.some(l => l.includes('上滑查找任务行')), '不应逐页上滑查找旧任务行');
  assert(refreshed.logs.some(l => l.includes('任务完成：农场百科问答')), '应继续完成列表中的下一个可执行任务');
  assert.strictEqual(refreshed.snapshot().homes, 1, '恢复只退出淘宝一次');
  assert.strictEqual(refreshed.snapshot().launches, 1, '恢复只重新启动淘宝一次');
}

// ---------- 场景20f：恢复重进后任务行已是完成状态 → 直接视为完成，不再点击已完成的按钮 ----------
{
  const completed = createHarness({
    stuckBrowseCountdown: true,
    completedOnRecover: '发现精选好物',
    rows: [
      {title: '发现精选好物', subtitle: '浏览15秒得奖励 +800', current: 0, total: 1, buttonText: '去完成', action: 'browse'},
      {title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去答题', action: 'answer'}
    ]
  });
  assert.strictEqual(lastToast(completed), '完成 2/2 个任务', '恢复后任务已是完成状态应视为完成并继续后续任务');
  assert(completed.logs.some(l => l.includes('恢复后任务已是完成状态，视为完成：发现精选好物')));
  assert(!completed.logs.some(l => l.includes('按标题查找任务行')), '不应按标题查找任务行');
  assert(!completed.logs.some(l => l.includes('任务未完成：发现精选好物')), '已是完成状态不应记为未完成');
  assert.strictEqual(completed.actions.filter(a => a === '发现精选好物按钮').length, 1,
    '恢复后行已完成，不应再次点击已完成按钮');
  assert(completed.logs.some(l => l.includes('任务完成：农场百科问答')));
}

// ---------- 场景21a：真机答题结果弹层关闭按钮描述为“关闭弹窗”（非精确“关闭”），且返回手势无效 ----------
{
  const looseClose = createHarness({
    answerResultVariant: 'looseClose',
    stuckAnswerBack: true,
    rows: [{title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去答题', action: 'answer'}]
  });
  assert.strictEqual(lastToast(looseClose), '完成 1/1 个任务', '答题结果弹层应通过描述含“关闭”的关闭按钮退出并完成');
  assert(looseClose.actions.includes('关闭答题结果'), '应点击描述为“关闭弹窗”的关闭按钮');
  assert.strictEqual(looseClose.snapshot().homes, 0, '关闭结果弹层不应退出淘宝');
  assert(looseClose.logs.some(l => l.includes('任务完成：农场百科问答')));
}

// ---------- 场景21b：答题结果弹层关闭按钮点了没反应且返回手势无效，轮换到“已发放”结果按钮关闭 ----------
{
  const stuckClose = createHarness({
    answerResultVariant: 'stuckClose',
    stuckAnswerBack: true,
    rows: [{title: '农场百科问答', subtitle: '每天答题领肥料', current: 0, total: 1, buttonText: '去答题', action: 'answer'}]
  });
  assert.strictEqual(lastToast(stuckClose), '完成 1/1 个任务', '关闭按钮无效时应轮换其它关闭策略退出弹层');
  assert(stuckClose.actions.includes('关闭答题结果'), '先尝试关闭按钮');
  assert(stuckClose.actions.includes('已发放按钮'), '关闭按钮无效后应轮换点击“500肥料已发放”结果按钮');
  assert(!stuckClose.logs.some(l => l.includes('未能返回任务列表')), '不应卡在答题结果弹层直到超时');
  assert.strictEqual(stuckClose.snapshot().homes, 0, '轮换关闭弹层不应退出淘宝');
}

console.log('通过：主流程、无推荐词不搜索、结果页不重复搜索、多轮任务继续执行、情况3落地页、风控冷却重试与连续终止、限流、暂停、失败重试、账号切换（整行卡片与行尾切换按钮）、大信息流页无正则选择器、营销弹窗关闭、页面异常恢复重试、答题结果弹层关闭与初始化。');

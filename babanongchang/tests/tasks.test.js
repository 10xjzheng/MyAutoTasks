const assert = require('assert');
const tasks = require('../tasks');

function row(title, subtitle, buttonText, current, total) {
  current = current || 0;
  if (total === undefined) total = 1;
  return {title, rawTitle: title + '(' + current + '/' + total + ')', subtitle,
    buttonText, current, total};
}

// 截图中的真实任务行样本。
const samples = [
  // 浏览任务：副标题“浏览{number}秒得”
  [row('看严选推荐商品', '浏览15秒得', '去完成', 8, 18), 'browse', {seconds: 15}],
  [row('搜一搜你心仪的宝贝', '浏览15秒得', '去完成', 1, 11), 'browse', {seconds: 15}],
  [row('逛精选好物', '浏览15秒得', '去完成', 0, 7), 'browse', {seconds: 15}],
  [row('看精选好物', '浏览 30 秒得肥料', '去完成'), 'browse', {seconds: 30}],
  // 已完成的行不可执行
  [row('农场百科问答', '每天答题领肥料', '已完成', 1, 1), null],
  [row('看严选推荐商品', '浏览15秒得', '去完成', 18, 18), null],
  // 答题任务：按钮或标题/副标题含“答题/问答”
  [row('农场百科问答', '每天答题领肥料', '去完成', 0, 1), 'answer', {}],
  [row('今日问答', '', '去答题'), 'answer', {}],
  [row('种树小知识', '问答赢肥料', '去完成'), 'answer', {}],
  // 签到与领肥料礼包
  [row('每日签到', '签到领肥料', '去签到'), 'sign', {}],
  [row('领肥料礼包', '每天可领一次', '去领取'), 'gift', {}],
  // 不匹配 4 类任务或按钮不可执行：不执行（不按平台/敏感词过滤）
  [row('逛逛支付宝芭芭农场', '还可领', '去完成'), null],
  [row('下单领好礼', '浏览15秒得', '去完成'), 'browse', {seconds: 15}],
  [row('关注店铺', '关注得肥料', '去完成'), null],
  [row('看直播领肥料', '浏览15秒得', '去完成'), 'browse', {seconds: 15}],
  [row('邀请好友助力', '邀请3人得500肥料', '去完成'), null],
  // 真机截图中的任务行
  [row('去淘宝成就点击签到', '完成任务得 +300', '去逛逛'), null],
  [row('去头条极速版刷热点', '逛逛得 +300', '去完成'), null],
  [row('去头条刷热点领现金', '逛逛得 +300', '去完成'), null],
  [row('去快手极速版领福利', '登录并浏览可得 +600', '去完成'), null],
  [row('去中国移动抽百元话费', '登录并浏览可得 +300', '去完成'), null],
  [row('去玩支付宝蚂蚁庄园', '逛逛得 +300', '去完成'), null],
  [row('玩一玩经营百货城游戏', '完成1次得肥料', '去完成'), null],
  [row('浏览全场1元淘宝工厂', '先浏览赚肥料,下单再得肥料', '去完成'), null],
  [row('逛一逛支付宝蚂蚁森林', '逛逛得 +300', '去逛逛'), null],
  [row('去逛逛评价社区', '点击立得', '去逛逛'), null],
  [row('点外卖领红包', '浏览15秒得 +300', '去完成'), 'browse', {seconds: 15}],
  [row('美团签到领福利', '每日签到得 +200', '去签到'), 'sign', {}],
  [row('逛外卖神券会场', '每日签到得 +200', '去签到'), 'sign', {}],
  // 真机截图中的正常任务
  [row('搜一搜你喜欢的商品', '浏览15秒得 +300', '去完成', 0, 2), 'browse', {seconds: 15}],
  // 真机任务列表截图（2027-01）：发现精选好物 / 农场百科问答 / 去红包签到得肥料 / 去省钱卡领红包 / 领肥料礼包
  [row('发现精选好物', '浏览15秒得 +900', '去完成', 0, 18), 'browse', {seconds: 15}],
  [row('农场百科问答', '每天答题领肥料 +150~500', '去答题', 0, 1), 'answer', {}],
  [row('去红包签到得肥料', '浏览10s得 +300', '去完成', 0, 1), 'browse', {seconds: 10}],
  [row('去省钱卡领红包', '浏览5s得 +300', '去完成', 0, 1), 'browse', {seconds: 5}],
  [row('领肥料礼包', '7点/12点/20点/22点可领 +400', '去领取', 0, 1), 'gift', {}],
  // 真机任务列表截图（2027-01）：跨应用/非 4 类任务不执行
  [row('飞猪惊喜折扣订酒店', '下单可赚最高8万+肥料 +80000', '去完成', 0, 1), null],
  [row('去美团短视频领现金', '逛逛得 +300~600', '去完成', 0, 1), null],
  [row('浏览国货严选红包抵扣', '先赚200肥料再膨胀赚4万+ +200', '去完成', 0, 1), null],
  [row('开启通知不错过提醒', '成功开启得 +300', '去开启', 0, 1), null],
  // 不认识的落地页类型：不执行
  [row('品牌x农场狂补周', '浏览会场赚500肥料', '去完成'), null],
  [row('去逛逛评价社区', '点击立得', '去逛逛'), null],
  [row('逛逛会场', '', '继续逛'), null],
  // 时长非法或按钮不可执行
  [row('逛精选好物', '浏览300秒得', '去完成'), null],
  [row('逛精选好物', '浏览0秒得', '去完成'), null],
  [row('逛逛', '浏览15秒得', '去看看'), null],
  [row('明日再来', '浏览15秒得', '明日再来'), null],
  [row('已领取的任务', '浏览15秒得', '已领取'), null]
];

for (const [input, kind, params] of samples) {
  const result = tasks.classify(input);
  if (kind === null) {
    assert.strictEqual(result, null, '应跳过：' + JSON.stringify(input));
  } else {
    assert(result, '应识别：' + JSON.stringify(input));
    assert.strictEqual(result.kind, kind, input.title);
    assert.strictEqual(result.title, input.title);
    assert.deepStrictEqual(result.params, params);
    assert.strictEqual(result.row, input);
  }
}
assert.strictEqual(tasks.classify(null), null);
assert(tasks.DONE_BUTTONS.includes('已完成'));
console.log('通过：任务分类规则。');

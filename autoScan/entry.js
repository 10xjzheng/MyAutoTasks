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

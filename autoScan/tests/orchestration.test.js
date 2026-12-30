const assert = require('assert');
const { runPlan } = require('../entry.js');

const TYPES = [
  'MCN_MINGYUAN_DATA_COLLECT',
  'PARTNER_MINGYUAN_DATA_COLLECT',
  'PARTNER_CHENGGUO_DATA_COLLECT',
  'MCN_MINGYUAN_PUBLISH_VIDEO'
];

const SHORT = { pollTimeoutMs: 200, pollIntervalMs: 10, requestTimeoutMs: 80,
  startTimeoutMs: 80, expiredRetries: 1, cooldownMinMs: 0, cooldownMaxMs: 0 };

function simulate(spec, options = SHORT) {
  const events = [];
  const sessions = Object.create(null);
  const attempts = Object.create(null);
  let time = 0;
  let activeSession = null;
  let stopRequested = false;

  function scenario(type, attempt) {
    const list = (spec.types && spec.types[type]) || [];
    return list[Math.min(attempt - 1, list.length - 1)] || {};
  }

  function record(kind, details = {}) {
    events.push({ kind, time, ...details });
    assert(events.length < 10000, '编排没有在有限时间内结束');
  }

  const deps = {
    now: () => time,
    api: {
      start(type, timeoutMs) {
        assert(TYPES.includes(type), '只能发送文档约定的扫码类型');
        assert(Number.isFinite(timeoutMs) && timeoutMs > 0, '发码请求必须设置超时');
        attempts[type] = (attempts[type] || 0) + 1;
        const attempt = attempts[type];
        const item = scenario(type, attempt);
        const sessionId = 'session-' + TYPES.indexOf(type) + '-' + attempt;
        record('start', { type, attempt, timeoutMs, sessionId });
        time += item.startDelay || 0;
        if (item.startError) return { ok: false, ...item.startError };
        if (item.missingSession) return { ok: true, data: { type, notify: { sent: true } } };
        sessions[sessionId] = { type, item, polls: 0, scanned: false };
        activeSession = sessionId;
        return { ok: true, data: { sessionId, type, status: 'WAITING_SCAN',
          notify: item.missingNotify ? undefined : { sent: item.notifySent !== false } } };
      },
      getStatus(sessionId, timeoutMs) {
        const session = sessions[sessionId];
        assert(session, '查询必须使用当前发码接口返回的 sessionId');
        assert(session.scanned, '扫码操作完成前不能查询状态');
        assert(Number.isFinite(timeoutMs) && timeoutMs > 0, '查询请求必须设置超时');
        record('poll', { type: session.type, sessionId, timeoutMs });
        session.polls++;
        const delay = session.item.pollDelay || 0;
        if (delay > timeoutMs) {
          time += timeoutMs;
          return { ok: false, code: 'TIMEOUT', message: '请求超时' };
        }
        time += delay;
        const statuses = session.item.statuses || ['CONFIRMED'];
        const status = statuses[Math.min(session.polls - 1, statuses.length - 1)];
        return { ok: true, data: { sessionId, type: session.type, status,
          terminal: ['CONFIRMED', 'EXPIRED', 'ACCOUNT_MISMATCH', 'FAILED', 'SUPERSEDED'].includes(status),
          enterpriseList: status === 'NEED_SELECT_ENTERPRISE' ? [
            { enterpriseName: '甲企业', enterpriseOpenId: 'enterprise-a' },
            { enterpriseName: '乙企业', enterpriseOpenId: 'enterprise-b' }
          ] : [] } };
      }
    },
    wechat: {
      setStatus(message) { record('progress', { message: String(message) }); },
      checkpoint() {
        record('checkpoint');
        if (stopRequested) throw new Error('用户退出');
      },
      wait(ms) {
        assert(Number.isFinite(ms) && ms >= 0, '等待时间必须有效');
        record('wait', { ms });
        time += ms;
      },
      scanAuthorization() {
        const session = sessions[activeSession];
        assert(session, '必须先创建会话再扫码');
        record('scan', { type: session.type, sessionId: activeSession });
        time += session.item.scanDelay || 0;
        if (session.item.scanResult) return session.item.scanResult;
        session.scanned = true;
        record('scanComplete', { type: session.type, sessionId: activeSession });
        return { ok: true, message: '已点击授权' };
      },
      switchWeChatAccount() {
        record('switch');
        return spec.switchResult || { ok: true, identityVerified: false, message: '返回微信首页' };
      },
      selectEnterprise(keyword) {
        const session = sessions[activeSession];
        assert(typeof keyword === 'string' && keyword, '选择企业必须带企业关键字');
        record('selectEnterprise', { keyword, type: session && session.type });
        if (session && session.item.enterpriseDelay) time += session.item.enterpriseDelay;
        if (session && session.item.enterpriseResult) return session.item.enterpriseResult;
        return { ok: true, message: '已选择企业“' + keyword + '”' };
      }
    }
  };

  if (spec.stopAfterStart) {
    const original = deps.api.start;
    deps.api.start = function (type, timeoutMs) {
      const result = original(type, timeoutMs);
      stopRequested = true;
      return result;
    };
  }

  let result, error;
  try { result = runPlan(deps, options); }
  catch (caught) {
    if (!spec.captureError) throw caught;
    error = caught;
  }
  return { result, error, events, attempts, sessions, time };
}

function operations(run) {
  return run.events.filter(e => ['start', 'scan', 'poll', 'switch'].includes(e.kind));
}

function resultFor(run, type) {
  return run.result.results.find(r => r.type === type);
}

// 正常流程：先完成第一个账号的三种类型，再切号并执行第四种。
const normal = simulate({ types: {
  [TYPES[0]]: [{ statuses: ['WAITING_SCAN', 'SCANNED', 'CONFIRMED'] }]
} });
assert.strictEqual(normal.result.halted, false);
assert.deepStrictEqual(normal.result.results.map(r => r.type), TYPES);
assert(normal.result.results.every(r => r.status === 'CONFIRMED' && r.attempts === 1));
assert.deepStrictEqual(operations(normal).map(e => e.kind + ':' + (e.type || '')), [
  'start:' + TYPES[0], 'scan:' + TYPES[0], 'poll:' + TYPES[0], 'poll:' + TYPES[0], 'poll:' + TYPES[0],
  'start:' + TYPES[1], 'scan:' + TYPES[1], 'poll:' + TYPES[1],
  'start:' + TYPES[2], 'scan:' + TYPES[2], 'poll:' + TYPES[2],
  'switch:', 'start:' + TYPES[3], 'scan:' + TYPES[3], 'poll:' + TYPES[3]
]);
for (const result of normal.result.results) {
  assert.strictEqual(result.sessionId, 'session-' + TYPES.indexOf(result.type) + '-1');
}
assert(normal.events.some(e => e.kind === 'progress'), '浮窗应收到流程进度');
assert(normal.events.some(e => e.kind === 'checkpoint'), '流程应响应暂停与退出');

// 等待用户扫码的时间不计入扫码完成后的状态查询预算。
const slowScan = simulate({ types: { [TYPES[0]]: [{ scanDelay: 65000 }] } });
assert.strictEqual(resultFor(slowScan, TYPES[0]).status, 'CONFIRMED');

// 服务端长轮询受总时限约束；超时后（经过冷却）进入下一种类型。
for (const options of [SHORT, {}]) {
  const pollBudget = options.pollTimeoutMs || 60000;
  // 默认冷却区间为 30–90s，上限 90s；SHORT 下冷却为 0。
  const cooldownMax = options.cooldownMaxMs === undefined ? 90000 : options.cooldownMaxMs;
  const longPoll = simulate({ types: {
    [TYPES[0]]: [{ statuses: ['WAITING_SCAN'], pollDelay: options.pollTimeoutMs ? 50 : 40000 }]
  } }, options);
  assert.strictEqual(resultFor(longPoll, TYPES[0]).status, 'TIMEOUT');
  const scanFinished = longPoll.events.find(e => e.kind === 'scanComplete' && e.type === TYPES[0]);
  const nextStart = longPoll.events.find(e => e.kind === 'start' && e.type === TYPES[1]);
  assert(nextStart.time - scanFinished.time <= pollBudget + cooldownMax, '长轮询不能超过总查询时限');
  for (const call of longPoll.events.filter(e => e.kind === 'poll' && e.type === TYPES[0])) {
    const remaining = pollBudget - (call.time - scanFinished.time);
    assert(call.timeoutMs <= remaining, '单次请求超时不能超过剩余时间');
  }
  assert.strictEqual(resultFor(longPoll, TYPES[1]).status, 'CONFIRMED');
}

// 失效后必须新建会话并重新扫码，不能拿旧 sessionId 继续查询。
for (const firstAttempt of [
  { scanResult: { ok: false, code: 'QR_EXPIRED', message: '二维码已失效' } },
  { statuses: ['EXPIRED'] }
]) {
  const retried = simulate({ types: { [TYPES[0]]: [firstAttempt, { statuses: ['CONFIRMED'] }] } });
  assert.strictEqual(resultFor(retried, TYPES[0]).status, 'CONFIRMED');
  assert.strictEqual(resultFor(retried, TYPES[0]).attempts, 2);
  assert.strictEqual(resultFor(retried, TYPES[0]).sessionId, 'session-0-2');
  assert.deepStrictEqual(retried.events.filter(e => e.kind === 'scan' && e.type === TYPES[0]).map(e => e.sessionId),
    ['session-0-1', 'session-0-2']);
  assert(retried.events.some(e => e.kind === 'poll' && e.sessionId === 'session-0-2'));
  // 失效后重新发码前先停 8–20s，避免立即重试的机械节奏。
  const firstExpire = retried.events.find(e => (e.kind === 'scan' || e.kind === 'poll') && e.sessionId === 'session-0-1');
  const retryStart = retried.events.find(e => e.kind === 'start' && e.type === TYPES[0] && e.attempt === 2);
  const retryGap = retryStart.time - firstExpire.time;
  assert(retryGap >= 8000 && retryGap <= 20000, '失效重试前应等待随机延迟');
}

const repeatedlyExpired = simulate({ types: { [TYPES[0]]: [
  { statuses: ['EXPIRED'] }, { statuses: ['EXPIRED'] }
] } });
assert.strictEqual(repeatedlyExpired.attempts[TYPES[0]], 2);
assert.notStrictEqual(resultFor(repeatedlyExpired, TYPES[0]).status, 'CONFIRMED');
assert.strictEqual(resultFor(repeatedlyExpired, TYPES[1]).status, 'CONFIRMED');

// 未能确认二维码发群时，不能启动扫码，也不能自动重新发码。
for (const firstAttempt of [
  { notifySent: false }, { missingNotify: true }, { missingSession: true },
  { startError: { code: 'TIMEOUT', message: '请求结果未知', outcomeUnknown: true } }
]) {
  const failedStart = simulate({ types: { [TYPES[0]]: [firstAttempt] } });
  assert.strictEqual(failedStart.attempts[TYPES[0]], 1);
  assert(!failedStart.events.some(e => e.kind === 'scan' && e.type === TYPES[0]));
  assert(!failedStart.events.some(e => e.kind === 'poll' && e.type === TYPES[0]));
  assert.notStrictEqual(resultFor(failedStart, TYPES[0]).status, 'CONFIRMED');
  assert.strictEqual(resultFor(failedStart, TYPES[1]).status, 'CONFIRMED');
}

const failedScan = simulate({ types: { [TYPES[0]]: [
  { scanResult: { ok: false, code: 'SCAN_FAILED', message: '微信页面读取失败' } }
] } });
assert.notStrictEqual(resultFor(failedScan, TYPES[0]).status, 'CONFIRMED');
assert(!failedScan.events.some(e => e.kind === 'poll' && e.type === TYPES[0]));
assert.strictEqual(resultFor(failedScan, TYPES[1]).status, 'CONFIRMED');

// 普通错误继续下一项；账号不匹配则停止，不能再切号或发码。
for (const status of ['FAILED', 'SUPERSEDED']) {
  const failed = simulate({ types: { [TYPES[0]]: [{ statuses: [status] }] } });
  assert.notStrictEqual(resultFor(failed, TYPES[0]).status, 'CONFIRMED');
  assert.strictEqual(failed.sessions['session-0-1'].polls, 1, '终止状态不能继续猜测或重复查询');
  assert.strictEqual(resultFor(failed, TYPES[1]).status, 'CONFIRMED');
}

// 需要选择企业：按当前扫码类型选择对应企业，选完重新计时并继续轮询直到确认。
const enterpriseOk = simulate({ types: { [TYPES[0]]: [{
  statuses: ['NEED_SELECT_ENTERPRISE', 'NEED_SELECT_ENTERPRISE', 'CONFIRMED'], enterpriseDelay: 150
}] } });
assert.strictEqual(resultFor(enterpriseOk, TYPES[0]).status, 'CONFIRMED');
assert.strictEqual(enterpriseOk.sessions['session-0-1'].polls, 3, '选择企业后应继续轮询等待确认');
assert.deepStrictEqual(enterpriseOk.events.filter(e => e.kind === 'selectEnterprise').map(e => e.keyword),
  ['明源'], '每次扫码只按类型选择一次企业');

// 橙果类任务选择“橙果”，明源类选择“明源”。
const enterpriseMap = simulate({ types: { [TYPES[2]]: [{
  statuses: ['NEED_SELECT_ENTERPRISE', 'CONFIRMED']
}] } });
assert.strictEqual(resultFor(enterpriseMap, TYPES[2]).status, 'CONFIRMED');
assert.deepStrictEqual(enterpriseMap.events.filter(e => e.kind === 'selectEnterprise').map(e => [e.type, e.keyword]),
  [[TYPES[2], '橙果']]);

// 选择企业失败：本项记为需要选择企业，不再重复查询，继续下一项。
const enterpriseFail = simulate({ types: { [TYPES[1]]: [{
  statuses: ['NEED_SELECT_ENTERPRISE'], enterpriseResult: { ok: false, message: '未找到企业选项“明源”' }
}] } });
assert.strictEqual(resultFor(enterpriseFail, TYPES[1]).status, 'NEED_SELECT_ENTERPRISE');
assert.strictEqual(enterpriseFail.sessions['session-1-1'].polls, 1, '选择失败后不能重复查询');
assert.strictEqual(enterpriseFail.result.halted, false);
assert.strictEqual(resultFor(enterpriseFail, TYPES[2]).status, 'CONFIRMED');

// 选择企业时出现风控提示：停止整条流程，不再发下一张码。
const enterpriseRisk = simulate({ types: { [TYPES[1]]: [{
  statuses: ['NEED_SELECT_ENTERPRISE'],
  enterpriseResult: { ok: false, code: 'RISK_PAGE', message: '微信出现风险提示（环境异常），已停止' }
}] } });
assert.strictEqual(resultFor(enterpriseRisk, TYPES[1]).status, 'RISK_PAGE');
assert.strictEqual(enterpriseRisk.result.halted, true);
assert(!enterpriseRisk.events.some(e => e.kind === 'start' && e.type === TYPES[2]));

const mismatch = simulate({ types: { [TYPES[1]]: [{ statuses: ['ACCOUNT_MISMATCH'] }] } });
assert.strictEqual(mismatch.result.halted, true);
assert(!mismatch.events.some(e => e.kind === 'start' && (e.type === TYPES[2] || e.type === TYPES[3])));
assert(!mismatch.events.some(e => e.kind === 'switch'));

const switchFailed = simulate({ switchResult: { ok: false, message: '无法确认账号' } });
assert.strictEqual(switchFailed.result.halted, true);
assert(!switchFailed.events.some(e => e.kind === 'start' && e.type === TYPES[3]));

// 扫码阶段出现风控提示时立即停止整条流程：不重试、不发下一张码、不切号。
const riskPage = simulate({ types: { [TYPES[0]]: [{
  scanResult: { ok: false, code: 'RISK_PAGE', message: '微信出现风险提示（环境异常），已停止' }
}] } });
assert.strictEqual(resultFor(riskPage, TYPES[0]).status, 'RISK_PAGE');
assert.strictEqual(riskPage.attempts[TYPES[0]], 1, '风控提示不能触发重试');
assert.strictEqual(riskPage.result.halted, true);
assert(!riskPage.events.some(e => e.kind === 'start' && e.type !== TYPES[0]));
assert(!riskPage.events.some(e => e.kind === 'switch'));

// 两项扫码之间有随机冷却等待，避免连续高频登录写操作。
const cooled = simulate({ types: { [TYPES[0]]: [{ statuses: ['CONFIRMED'] }] } },
  {...SHORT, cooldownMinMs: 700, cooldownMaxMs: 700});
const cooledLastPoll = cooled.events.filter(e => e.kind === 'poll' && e.type === TYPES[0]).pop();
const cooledNextStart = cooled.events.find(e => e.kind === 'start' && e.type === TYPES[1]);
assert(cooledNextStart.time - cooledLastPoll.time >= 700, '两项扫码之间应先冷却');
assert.strictEqual(resultFor(cooled, TYPES[1]).status, 'CONFIRMED');

// 默认冷却：第 1 项后首次 20–60s，其余任务间（含切号前）30–90s。
const defaultCooled = simulate({ types: {
  [TYPES[0]]: [{ statuses: ['CONFIRMED'] }],
  [TYPES[1]]: [{ statuses: ['CONFIRMED'] }],
  [TYPES[2]]: [{ statuses: ['CONFIRMED'] }]
} }, {});
function gapAfterLastPoll(run, type, nextKind) {
  const lastPoll = run.events.filter(e => e.kind === 'poll' && e.type === type).pop();
  const next = run.events.find(e => e.kind === nextKind && e.time > lastPoll.time);
  assert(next, '冷却后应继续下一步');
  return next.time - lastPoll.time;
}
const firstGap = gapAfterLastPoll(defaultCooled, TYPES[0], 'start');
const secondGap = gapAfterLastPoll(defaultCooled, TYPES[1], 'start');
const switchGap = gapAfterLastPoll(defaultCooled, TYPES[2], 'switch');
assert(firstGap >= 20000 && firstGap <= 60000, '第 1 项后首次冷却应在 20–60s');
assert(secondGap >= 30000 && secondGap <= 90000, '第 2 项后冷却应在 30–90s');
assert(switchGap >= 30000 && switchGap <= 90000, '切号前冷却应在 30–90s');

// 第一步返回后立即收到退出，不能继续扫码或发下一张码。
const stopped = simulate({ stopAfterStart: true, captureError: true });
if (stopped.error) assert.match(String(stopped.error), /用户退出/);
else assert.strictEqual(stopped.result.halted, true);
assert(!stopped.events.some(e => e.kind === 'scan' || (e.kind === 'start' && e.type !== TYPES[0])));

console.log('通过：四类顺序、长轮询时限、过期重扫、通知失败、账号校验与切号边界。');

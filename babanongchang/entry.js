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

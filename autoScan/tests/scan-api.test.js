const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const apiModule = require('../scan-api');

const TYPE = 'MCN_MINGYUAN_DATA_COLLECT';
const OTHER_TYPE = 'PARTNER_MINGYUAN_DATA_COLLECT';
const SESSION = 'scn/中文?x=1';

function startResponse(overrides) {
  return Object.assign({sessionId: SESSION, type: TYPE, status: 'WAITING_SCAN',
    terminal: false, notify: {sent: true}}, overrides || {});
}

function statusResponse(overrides) {
  return Object.assign({sessionId: SESSION, type: TYPE, status: 'CONFIRMED',
    terminal: true}, overrides || {});
}

function mockedClient(initialResponse) {
  const calls = [];
  let next = initialResponse;
  const client = apiModule.create({baseUrl: 'http://127.0.0.1:3100/wxScan/', transport: {
    request(method, url, body, timeout) {
      calls.push({method, url, body, timeout});
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(method, url, body, timeout) : next;
    }
  }});
  return {client, calls, setResponse(value) {next = value;}};
}

// 先发码再使用同一会话查询；所有请求使用注入的内存 transport。
const normal = mockedClient({statusCode: 200, body: startResponse()});
assert(normal.client.start(TYPE, 47000).ok);
assert.deepStrictEqual(normal.calls[0], {
  method: 'POST', url: 'http://127.0.0.1:3100/wxScan/api/agent/scan/start',
  body: {type: TYPE, notify: true}, timeout: 47000
});
normal.setResponse({statusCode: 200, body: JSON.stringify(statusResponse())});
assert(normal.client.getStatus(SESSION, 14000).ok);
assert.deepStrictEqual(normal.calls[1], {
  method: 'GET', url: 'http://127.0.0.1:3100/wxScan/api/agent/scan/scn%2F%E4%B8%AD%E6%96%87%3Fx%3D1',
  body: null, timeout: 14000
});

// 200 并不代表发群成功；不允许在模糊结果后自动重发。
for (const item of [
  {body: startResponse({notify: {sent: false}}), code: 'NOTIFY_FAILED', unknown: false},
  {body: startResponse({notify: undefined}), code: 'NOTIFY_UNKNOWN', unknown: true},
  {body: '{bad json', code: 'INVALID_RESPONSE', unknown: true},
  {body: startResponse({type: OTHER_TYPE}), code: 'INVALID_RESPONSE', unknown: true}
]) {
  const mock = mockedClient({statusCode: 200, body: item.body});
  const result = mock.client.start(TYPE, 5000);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, item.code);
  assert.strictEqual(result.outcomeUnknown, item.unknown);
  assert.strictEqual(result.retryable, false);
  assert.strictEqual(mock.calls.length, 1, '发码不得自动重试');
  if (item.code === 'NOTIFY_FAILED') assert.strictEqual(result.sessionId, SESSION);
}

const startTimeout = mockedClient(new Error('SocketTimeoutException: timed out'));
const unknownStart = startTimeout.client.start(TYPE, 45000);
assert.strictEqual(unknownStart.code, 'HTTP_TIMEOUT');
assert.strictEqual(unknownStart.outcomeUnknown, true);
assert.strictEqual(unknownStart.retryable, false);
assert.strictEqual(startTimeout.calls.length, 1);

const serverError = mockedClient({statusCode: 502, body: '{"code":"QRCODE_CREATE_FAILED","message":"上游错误"}'});
const serverFailure = serverError.client.start(TYPE, 5000);
assert.strictEqual(serverFailure.code, 'QRCODE_CREATE_FAILED');
assert.strictEqual(serverFailure.outcomeUnknown, true);
assert.strictEqual(serverError.calls.length, 1);

// 会话、类型和状态必须一致；等待和选企业状态返回给编排层处理。
for (const status of ['WAITING_SCAN', 'SCANNED', 'NEED_SELECT_ENTERPRISE']) {
  normal.setResponse({statusCode: 200, body: statusResponse({status, terminal: false, waitTimedOut: true})});
  assert.strictEqual(normal.client.getStatus(SESSION, 2000).data.status, status);
}
for (const value of [
  statusResponse({sessionId: 'different'}), statusResponse({type: OTHER_TYPE}),
  statusResponse({status: 'UNKNOWN'}), statusResponse({terminal: false})
]) {
  normal.setResponse({statusCode: 200, body: value});
  assert.strictEqual(normal.client.getStatus(SESSION, 2000).code, 'INVALID_RESPONSE');
}
normal.setResponse({statusCode: 404, body: '{"code":"SESSION_NOT_FOUND","message":"会话不存在"}'});
assert.strictEqual(normal.client.getStatus(SESSION, 2000).code, 'SESSION_NOT_FOUND');
normal.setResponse({statusCode: 503, body: '{"code":"UPSTREAM_TIMEOUT"}'});
assert.strictEqual(normal.client.getStatus(SESSION, 2000).retryable, true);

// 非法配置和输入不能触发传输；特殊 sessionId 必须编码。
const beforeInvalid = normal.calls.length;
assert.strictEqual(normal.client.start('INVALID', 1000).code, 'INVALID_TYPE');
assert.strictEqual(normal.client.getStatus('', 1000).code, 'INVALID_SESSION_ID');
assert.strictEqual(normal.client.getStatus(SESSION, 0).code, 'INVALID_TIMEOUT');
assert.strictEqual(normal.calls.length, beforeInvalid);
for (const baseUrl of ['javascript:alert(1)', 'http://user@host', 'http://host/?token=x',
  'http://host/a/../b', 'http://host:99999', 'http://host\\other']) {
  const invalid = apiModule.create({baseUrl, transport: {request() {throw Error('不得请求');}}});
  assert.strictEqual(invalid.start(TYPE, 1000).code, 'INVALID_BASE_URL');
}
assert.strictEqual(apiModule.create({transport: null}).start(TYPE, 1000).code, 'INVALID_TRANSPORT');
const dotSession = mockedClient({statusCode: 200, body: statusResponse({sessionId: '..'})});
assert(dotSession.client.getStatus('..', 1000).ok);
assert(dotSession.calls[0].url.endsWith('/%2E%2E'));

// 模拟 Java/线程运行时，验证默认 transport 的超时参数和取消；不创建真实网络连接。
function nativeRuntime(mode) {
  let now = 1000000;
  const workers = [], connections = [];
  const threads = {
    atomic(initial) {let value = initial; return {get: () => value, set: n => {value = n;}};},
    start(fn) {
      const worker = {fn, joins: [], interrupts: 0,
        join(ms) {
          this.joins.push(ms);
          if (mode === 'interrupt') throw Error('InterruptedException');
          if (mode === 'timeout') {now += ms; return;}
          fn();
        },
        interrupt() {this.interrupts++;}
      };
      workers.push(worker);
      if (mode === 'late-start') now += 2000;
      return worker;
    }
  };
  const java = {
    net: {URL: function (url) {
      this.openConnection = function () {
        const connection = {url, headers: {}, method: null, body: '', disconnects: 0,
          setRequestMethod(value) {this.method = value;},
          setConnectTimeout(value) {this.connectTimeout = value;},
          setReadTimeout(value) {this.readTimeout = value;},
          setUseCaches(value) {this.useCaches = value;},
          setInstanceFollowRedirects(value) {this.followRedirects = value;},
          setRequestProperty(key, value) {this.headers[key] = value;},
          setDoOutput(value) {this.output = value;},
          getOutputStream() {return this;},
          getResponseCode() {if (mode === 'late-response') now += 2000; return 200;},
          getInputStream() {return {lines: [JSON.stringify(this.method === 'POST' ? startResponse() : statusResponse())]};},
          disconnect() {this.disconnects++;}
        };
        connections.push(connection);
        return connection;
      };
    }},
    io: {
      OutputStreamWriter: function (connection) {
        this.write = text => {connection.body = text;}; this.flush = () => {}; this.close = () => {};
      },
      InputStreamReader: function (stream) {this.stream = stream;},
      BufferedReader: function (reader) {
        this.readLine = () => reader.stream.lines.length ? reader.stream.lines.shift() : null;
        this.close = () => {};
      }
    },
    lang: {StringBuilder: function () {let text = ''; this.append = value => {text += value;}; this.toString = () => text;}}
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'scan-api.js'), 'utf8');
  const exports = {};
  vm.runInNewContext(source, {exports, java, threads, Date: {now: () => now}}, {filename: 'scan-api.js'});
  return {client: exports.create({baseUrl: 'http://127.0.0.1:3100/wxScan'}), workers, connections};
}

const native = nativeRuntime('success');
assert(native.client.start(TYPE, 45000).ok);
assert(native.client.getStatus(SESSION, 12000).ok);
assert.strictEqual(native.connections[0].connectTimeout, 45000);
assert.strictEqual(native.connections[0].readTimeout, 45000);
assert.strictEqual(native.connections[0].followRedirects, false);
assert.strictEqual(native.connections[0].headers['Content-Type'], 'application/json; charset=utf-8');
assert.strictEqual(JSON.parse(native.connections[0].body).notify, true);
assert.strictEqual(native.connections[1].connectTimeout, 12000);
assert.strictEqual(native.connections[1].method, 'GET');

// 延迟启动的工作线程即使之后运行，也不能继续发出 POST。
const pending = nativeRuntime('timeout');
for (let i = 0; i < 2; i++) {
  const result = pending.client.start(TYPE, 1000);
  assert.strictEqual(result.code, 'HTTP_TIMEOUT');
  assert.strictEqual(result.outcomeUnknown, true);
  assert.strictEqual(result.retryable, false);
  assert.strictEqual(pending.workers[i].interrupts, 1);
  pending.workers[i].fn();
  assert.strictEqual(pending.connections.length, 0);
}

// 期限已过时不能调用 join(0)，迟到的结果也不能当作成功。
const lateStart = nativeRuntime('late-start');
assert.strictEqual(lateStart.client.start(TYPE, 1000).code, 'HTTP_TIMEOUT');
assert.deepStrictEqual(lateStart.workers[0].joins, []);
lateStart.workers[0].fn();
assert.strictEqual(lateStart.connections.length, 0);

const lateResponse = nativeRuntime('late-response');
const late = lateResponse.client.start(TYPE, 1000);
assert.strictEqual(late.code, 'HTTP_TIMEOUT');
assert.strictEqual(late.outcomeUnknown, true);
assert.strictEqual(lateResponse.workers[0].interrupts, 1);
assert.strictEqual(lateResponse.workers.length, 2, '超时后应异步断开连接');
lateResponse.workers[1].fn();
assert(lateResponse.connections[0].disconnects >= 1);

const interrupted = nativeRuntime('interrupt');
assert.throws(() => interrupted.client.start(TYPE, 1000), /Interrupted/);
assert.strictEqual(interrupted.workers[0].interrupts, 1);

console.log('通过：发码、状态契约、失败分支、请求时限及取消模拟。');

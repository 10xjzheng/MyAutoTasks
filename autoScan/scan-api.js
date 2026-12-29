// wxScan 接口适配：只负责一次请求与响应校验，不编排流程，也不自动重试。
var DEFAULT_BASE_URL = 'http://10.11.29.19:3100/wxScan';
var DEFAULT_TIMEOUT_MS = 45000;
var TYPES = {
  MCN_MINGYUAN_DATA_COLLECT: true,
  PARTNER_MINGYUAN_DATA_COLLECT: true,
  PARTNER_CHENGGUO_DATA_COLLECT: true,
  MCN_MINGYUAN_PUBLISH_VIDEO: true
};
var STATUSES = {
  WAITING_SCAN: false,
  SCANNED: false,
  NEED_SELECT_ENTERPRISE: false,
  EXPIRED: true,
  CONFIRMED: true,
  ACCOUNT_MISMATCH: true,
  FAILED: true,
  SUPERSEDED: true
};

function failure(code, message, retryable, outcomeUnknown, extras) {
  var result = { ok: false, code: code, message: message,
    retryable: !!retryable, outcomeUnknown: !!outcomeUnknown };
  if (extras) {
    for (var key in extras) {
      if (Object.prototype.hasOwnProperty.call(extras, key)) result[key] = extras[key];
    }
  }
  return result;
}

function validBaseUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  var match = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?(\/[^?#\s\\]*)?$/i.exec(value);
  if (!match || (match[3] && (Number(match[3]) < 1 || Number(match[3]) > 65535))) return null;
  var path = match[4] || '';
  if (/(^|\/)\.{1,2}(\/|$)/.test(path)) return null;
  return value.replace(/\/+$/, '');
}

function normalizeTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS;
  if (typeof value !== 'number' || !isFinite(value)) return null;
  value = Math.floor(value);
  return value >= 1 && value <= 2147483647 ? value : null;
}

// Hamibot 文档未定义单次请求的 timeout 选项。在线程中使用 Android 原生
// HttpURLConnection，并以 join 限制整个调用时间；超时后中断并异步断开连接。
function defaultTransport() {
  return {
    request: function (method, url, body, timeoutMs) {
      var state = { connection: null, response: null, error: null, finishedAt: null };
      var done = threads.atomic(0), cancelled = threads.atomic(0);
      var deadline = Date.now() + timeoutMs;
      var worker = threads.start(function () {
        var connection = null, writer = null, reader = null;
        try {
          if (Number(cancelled.get()) === 1) return;
          connection = new java.net.URL(url).openConnection();
          state.connection = connection;
          connection.setRequestMethod(method);
          connection.setConnectTimeout(timeoutMs);
          connection.setReadTimeout(timeoutMs);
          connection.setUseCaches(false);
          connection.setInstanceFollowRedirects(false);
          connection.setRequestProperty('Accept', 'application/json');
          if (method === 'POST') {
            if (Number(cancelled.get()) === 1) return;
            connection.setDoOutput(true);
            connection.setRequestProperty('Content-Type', 'application/json; charset=utf-8');
            writer = new java.io.OutputStreamWriter(connection.getOutputStream(), 'UTF-8');
            if (Number(cancelled.get()) === 1) return;
            writer.write(JSON.stringify(body));
            writer.flush();
            writer.close();
            writer = null;
          }
          var status = Number(connection.getResponseCode());
          var input = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
          var buffer = new java.lang.StringBuilder();
          if (input) {
            reader = new java.io.BufferedReader(new java.io.InputStreamReader(input, 'UTF-8'));
            var line;
            while ((line = reader.readLine()) !== null) buffer.append(line);
          }
          state.response = { statusCode: status, body: String(buffer.toString()) };
        } catch (error) {
          state.error = String(error);
        } finally {
          try { if (writer) writer.close(); } catch (ignoreWriter) {}
          try { if (reader) reader.close(); } catch (ignoreReader) {}
          try { if (connection) connection.disconnect(); } catch (ignoreConnection) {}
          state.finishedAt = Date.now();
          done.set(1);
        }
      });

      try {
        var remaining = deadline - Date.now();
        // join(0) 表示无限等待，期限已到时不能调用。
        if (remaining > 0) worker.join(remaining);
      } catch (error) {
        cancelled.set(1);
        try { worker.interrupt(); } catch (ignoreInterrupt) {}
        throw error;
      }
      if (Number(done.get()) !== 1 || state.finishedAt > deadline) {
        cancelled.set(1);
        try { worker.interrupt(); } catch (ignoreInterrupt) {}
        // disconnect 可能等待底层网络，不在编排线程中阻塞。
        var connection = state.connection;
        if (connection) {
          try { threads.start(function () { try { connection.disconnect(); } catch (ignoreDisconnect) {} }); }
          catch (ignoreStart) {}
        }
        var timeout = new Error('HTTP request timed out');
        timeout.code = 'HTTP_TIMEOUT';
        throw timeout;
      }
      if (state.error) throw new Error(state.error);
      if (!state.response) throw new Error('HTTP response unavailable');
      return state.response;
    }
  };
}

function parseBody(body) {
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (error) { return null; }
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

function requestError(error, isStart) {
  var detail = String(error || '');
  var timedOut = (error && error.code === 'HTTP_TIMEOUT') || /timed?\s*out|timeout/i.test(detail);
  return failure(timedOut ? 'HTTP_TIMEOUT' : 'NETWORK_ERROR',
    timedOut ? '接口请求超时' : '接口连接失败', !isStart, isStart);
}

function validType(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TYPES, value);
}

function validStatus(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(STATUSES, value);
}

function create(options) {
  options = options || {};
  var baseUrl = validBaseUrl(options.baseUrl === undefined ? DEFAULT_BASE_URL : options.baseUrl);
  var transport = options.transport === undefined ? defaultTransport() : options.transport;
  var expectedTypes = Object.create(null);

  function request(method, path, body, timeoutMs) {
    if (!baseUrl) return failure('INVALID_BASE_URL', '接口地址无效', false, false);
    if (!transport || typeof transport.request !== 'function') {
      return failure('INVALID_TRANSPORT', '接口传输配置无效', false, false);
    }
    var timeout = normalizeTimeout(timeoutMs);
    if (timeout === null) return failure('INVALID_TIMEOUT', '接口请求超时时间无效', false, false);
    var isStart = method === 'POST';
    var response;
    try {
      response = transport.request(method, baseUrl + path, body, timeout);
    } catch (error) {
      if (/Interrupted/.test(String(error))) throw error;
      return requestError(error, isStart);
    }
    var httpStatus = response && Number(response.statusCode);
    if (!response || !isFinite(httpStatus) || httpStatus < 100 || httpStatus > 599 || Math.floor(httpStatus) !== httpStatus) {
      return failure('INVALID_RESPONSE', '接口响应无效', !isStart, isStart);
    }
    var data = parseBody(response.body);
    if (httpStatus !== 200) {
      var code = data && typeof data.code === 'string' && /^[A-Z0-9_]+$/.test(data.code) ?
        data.code : 'HTTP_' + httpStatus;
      var message = data && typeof data.message === 'string' ? data.message.slice(0, 160) : '接口请求失败';
      return failure(code, message, !isStart && (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500),
        isStart && (httpStatus < 400 || httpStatus === 408 || httpStatus >= 500), { httpStatus: httpStatus });
    }
    if (!data) return failure('INVALID_RESPONSE', '接口响应不是有效 JSON 对象', !isStart, isStart);
    return { ok: true, data: data };
  }

  function start(type, timeoutMs) {
    if (!validType(type)) return failure('INVALID_TYPE', '不支持的扫码类型', false, false);
    var result = request('POST', '/api/agent/scan/start', { type: type, notify: true }, timeoutMs);
    if (!result.ok) return result;
    var data = result.data;
    if (typeof data.sessionId !== 'string' || !data.sessionId.trim() || data.type !== type ||
        data.status !== 'WAITING_SCAN' || (data.terminal !== undefined && data.terminal !== false)) {
      return failure('INVALID_RESPONSE', '发起扫码响应不完整或不匹配', false, true);
    }
    if (!data.notify || typeof data.notify.sent !== 'boolean') {
      return failure('NOTIFY_UNKNOWN', '无法确认二维码是否已发送', false, true, { sessionId: data.sessionId });
    }
    if (!data.notify.sent) {
      return failure('NOTIFY_FAILED', '二维码发送失败', false, false, { sessionId: data.sessionId });
    }
    expectedTypes[data.sessionId] = type;
    return result;
  }

  function getStatus(sessionId, timeoutMs) {
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 2048 || /[\x00-\x1f\x7f]/.test(sessionId)) {
      return failure('INVALID_SESSION_ID', '扫码会话 ID 无效', false, false);
    }
    var encoded;
    try {
      encoded = encodeURIComponent(sessionId);
      // 防止特殊 ID 被 URL 路径规范化为上级目录。
      if (sessionId === '.' || sessionId === '..') encoded = encoded.replace(/\./g, '%2E');
    } catch (error) {
      return failure('INVALID_SESSION_ID', '扫码会话 ID 无效', false, false);
    }
    var result = request('GET', '/api/agent/scan/' + encoded, null, timeoutMs);
    if (!result.ok) return result;
    var data = result.data;
    var knownType = expectedTypes[sessionId];
    if (data.sessionId !== sessionId || !validType(data.type) ||
        (knownType && knownType !== data.type) || !validStatus(data.status) ||
        (data.terminal !== undefined && data.terminal !== STATUSES[data.status])) {
      return failure('INVALID_RESPONSE', '扫码状态响应不完整或不匹配', false, false);
    }
    return result;
  }

  return { start: start, getStatus: getStatus };
}

exports.create = create;

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const sourceBuild = path.join(__dirname, '..', 'build.js');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'hamibot-build-test-'));
const destination = path.join(fixture, 'dist', 'main.js');

function write(name, contents) {
  fs.writeFileSync(path.join(fixture, name), contents, 'utf8');
}

function build() {
  return spawnSync(process.execPath, [path.join(fixture, 'build.js')], { encoding: 'utf8' });
}

try {
  fs.copyFileSync(sourceBuild, path.join(fixture, 'build.js'));

  // E4X 布局是 Hamibot 扩展语法，Node 不支持；先验证原样保留，再仅在内存中替换以运行测试。
  const xml = '<vertical gravity="top">\n  <text text="机器人" />\n</vertical>';
  const wechat = [
    'count = (typeof count === "undefined" ? 0 : count) + 1;',
    'function layout() { return ' + xml + '; }',
    'module.exports = { value: 7, layout: layout };',
    ''
  ].join('\n');
  write('wechat.js', wechat);
  write('scan-api.js', 'var wx = require("./wechat.js"); exports.value = wx.value + 1; exports.wx = wx;\n');
  write('entry.js', [
    'var wx = require("./wechat");',
    'var api = require("./scan-api");',
    'module.exports = {',
    '  main: function () { result = [wx.value, api.value, count, api.wx === wx, wx.layout()]; },',
    '  runPlan: function () {}',
    '};',
    ''
  ].join('\n'));

  const success = build();
  assert.strictEqual(success.status, 0, success.stderr);
  const bundle = fs.readFileSync(destination, 'utf8');
  assert(bundle.includes(wechat), '打包时必须保留完整的微信模块及 XML 布局');
  const runtime = {};
  vm.runInNewContext(bundle.replace(xml, '"原始布局"'), runtime);
  assert.deepStrictEqual(Array.from(runtime.result), [7, 8, 1, true, '原始布局'],
    '应执行入口 main，并缓存同一模块的不同别名');

  write('entry.js', 'module.exports = { main: function () { require("fs"); } };\n');
  const unsupported = build();
  assert.strictEqual(unsupported.status, 0, unsupported.stderr);
  const unsupportedBundle = fs.readFileSync(destination, 'utf8').replace(xml, '"布局"');
  assert.throws(() => vm.runInNewContext(unsupportedBundle, {}), /不支持的模块/);

  fs.unlinkSync(path.join(fixture, 'scan-api.js'));
  const failed = build();
  assert.notStrictEqual(failed.status, 0, '缺少源码时应构建失败');
  assert(!fs.existsSync(destination), '构建失败后不能保留旧产物供插件误上传');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(destination)), [], '失败时不应留下临时产物');

  console.log('通过：入口执行、模块缓存、XML 保留及构建失败清理。');
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

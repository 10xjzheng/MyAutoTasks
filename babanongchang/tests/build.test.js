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
  const ui = [
    'count = (typeof count === "undefined" ? 0 : count) + 1;',
    'function layout() { return ' + xml + '; }',
    'module.exports = { value: 7, layout: layout };',
    ''
  ].join('\n');
  write('ui.js', ui);
  write('farm.js', 'var ui = require("./ui"); exports.value = ui.value + 1; exports.ui = ui;\n');
  write('tasks.js', 'var farm = require("./farm.js"); exports.value = farm.value + 1; exports.farm = farm;\n');
  write('account.js', 'exports.value = 100;\n');
  write('entry.js', [
    'var ui = require("./ui");',
    'var sim = require("./tasks");',
    'module.exports = {',
    '  main: function () { result = [ui.value, sim.value, count, sim.farm.ui === ui, ui.layout()]; },',
    '  run: function () {}',
    '};',
    ''
  ].join('\n'));

  const success = build();
  assert.strictEqual(success.status, 0, success.stderr);
  const bundle = fs.readFileSync(destination, 'utf8');
  assert(bundle.includes(ui), '打包时必须保留完整的 ui 模块及 XML 布局');
  const runtime = {};
  vm.runInNewContext(bundle.replace(xml, '"原始布局"'), runtime);
  assert.deepStrictEqual(Array.from(runtime.result), [7, 9, 1, true, '原始布局'],
    '应执行入口 main，并缓存同一模块的不同别名');

  write('entry.js', 'module.exports = { main: function () { require("fs"); } };\n');
  const unsupported = build();
  assert.strictEqual(unsupported.status, 0, unsupported.stderr);
  const unsupportedBundle = fs.readFileSync(destination, 'utf8').replace(xml, '"布局"');
  assert.throws(() => vm.runInNewContext(unsupportedBundle, {}), /不支持的模块/);

  fs.unlinkSync(path.join(fixture, 'tasks.js'));
  const failed = build();
  assert.notStrictEqual(failed.status, 0, '缺少源码时应构建失败');
  assert(!fs.existsSync(destination), '构建失败后不能保留旧产物供插件误上传');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(destination)), [], '失败时不应留下临时产物');

  console.log('通过：入口执行、模块缓存、XML 保留及构建失败清理。');
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

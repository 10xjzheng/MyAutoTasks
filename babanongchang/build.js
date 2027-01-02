/*
 * 将本地五个 CommonJS 模块打包为 Hamibot 在线编辑器使用的单文件。
 * 运行：node build.js
 *
 * 不解析或转换源码，尤其保留 Hamibot 的 XML 布局语法。模块间只能通过
 * require('./ui')、require('./farm')、require('./tasks')、require('./account') 加载本地模块。
 */
var fs = require('fs');
var path = require('path');

var root = __dirname;
var output = path.join(root, 'dist', 'main.js');
var temporary = output + '.tmp-' + process.pid;
var inputs = [
  { id: 'ui', file: 'ui.js' },
  { id: 'farm', file: 'farm.js' },
  { id: 'tasks', file: 'tasks.js' },
  { id: 'account', file: 'account.js' },
  { id: 'entry', file: 'entry.js' }
];

function removeIfPresent(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function build() {
  // 插件在构建任务失败后仍可能尝试上传，先清理旧产物避免误传。
  removeIfPresent(output);

  var chunks = [
    '// 由 build.js 生成，请修改源文件后重新构建。',
    '(function () {',
    '  var modules = {};',
    '  var cache = {};'
  ];

  inputs.forEach(function (input) {
    var source = fs.readFileSync(path.join(root, input.file), 'utf8');
    chunks.push('  // 来源：' + input.file);
    chunks.push('  modules[' + JSON.stringify(input.id) + '] = function (module, exports, require) {');
    chunks.push(source);
    chunks.push('  };');
  });

  var requireLines = inputs.filter(function (input) { return input.id !== 'entry'; }).map(function (input) {
    return '    if (name === "./' + input.id + '" || name === "./' + input.id + '.js") return load("' + input.id + '");';
  });
  chunks.push(
    '  function load(id) {',
    '    if (Object.prototype.hasOwnProperty.call(cache, id)) return cache[id].exports;',
    '    if (!Object.prototype.hasOwnProperty.call(modules, id)) throw new Error("未知模块：" + id);',
    '    var module = { exports: {} };',
    '    cache[id] = module;',
    '    try {',
    '      modules[id](module, module.exports, localRequire);',
    '    } catch (error) {',
    '      delete cache[id];',
    '      throw error;',
    '    }',
    '    return module.exports;',
    '  }',
    '  function localRequire(name) {'
  );
  chunks = chunks.concat(requireLines);
  chunks = chunks.concat([
    '    throw new Error("不支持的模块：" + name);',
    '  }',
    '  load("entry").main();',
    '}());',
    ''
  ]);

  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(temporary, chunks.join('\n'), 'utf8');
  fs.renameSync(temporary, output);
  process.stdout.write('构建完成：' + output + '\n');
}

try {
  build();
} catch (error) {
  try { removeIfPresent(temporary); } catch (cleanupError) {}
  process.stderr.write('构建失败：' + error.message + '\n');
  process.exitCode = 1;
}

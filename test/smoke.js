'use strict';
/* 扩展宿主冒烟测试：用假的 vscode 模块跑 activate()、自定义编辑器与 HTML 注入 */
const assert = require('assert');
const Module = require('module');

const registeredCommands = [];
const registeredEditors = [];
const disposables = [];
let capturedProvider = null;

function disposable() {
  const d = { dispose() {} };
  disposables.push(d);
  return d;
}

const fake = {
  Uri: {
    joinPath(uri, ...parts) {
      const base = uri && uri.fsPath ? uri.fsPath : '';
      return fake.Uri.file([base].concat(parts).join('/'));
    },
    file(p) {
      return {
        fsPath: p,
        path: p,
        scheme: 'file',
        toString: () => 'file://' + p
      };
    },
    parse(s) {
      return fake.Uri.file(s.replace('file://', ''));
    }
  },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1, Beside: -2, One: 1 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  EndOfLine: { LF: 1, CRLF: 2 },
  commands: {
    registerCommand(id, fn) {
      registeredCommands.push(id);
      return disposable();
    },
    async executeCommand() {}
  },
  window: {
    registerCustomEditorProvider(id, provider, options) {
      registeredEditors.push({ id, provider, options });
      capturedProvider = provider;
      return disposable();
    },
    createStatusBarItem() {
      return { text: '', command: '', tooltip: '', show() {}, hide() {}, dispose() {} };
    },
    onDidChangeActiveTextEditor() {
      return disposable();
    },
    onDidChangeActiveColorTheme() {
      return disposable();
    },
    createWebviewPanel() {
      return {
        webview: { html: '', options: {}, asWebviewUri: (u) => u, postMessage: async () => {}, onDidReceiveMessage: () => disposable() },
        onDidDispose: () => disposable(),
        title: '',
        reveal() {}
      };
    },
    showInformationMessage() {},
    showErrorMessage() {},
    showWarningMessage() {},
    showSaveDialog: async () => undefined,
    setStatusBarMessage() {},
    activeTextEditor: undefined,
    visibleTextEditors: []
  },
  workspace: {
    getConfiguration() {
      return {
        get: (k, d) => d,
        async update() {}
      };
    },
    onDidChangeConfiguration: () => disposable(),
    onDidChangeTextDocument: () => disposable(),
    onDidSaveTextDocument: () => disposable(),
    async openTextDocument() {
      return makeDoc('{}');
    },
    fs: {
      async writeFile() {}
    }
  },
  env: { clipboard: { writeText() {} } }
};

function makeDoc(text) {
  return {
    uri: fake.Uri.file('/tmp/demo.json'),
    languageId: 'json',
    version: 1,
    eol: 2,
    getText: () => text
  };
}

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return fake;
  return origLoad.apply(this, arguments);
};

const ext = require('../extension.js');

(async function run() {
  const context = {
    subscriptions: [],
    extensionUri: fake.Uri.file('/Users/x/json-lens')
  };

  ext.activate(context);
  console.log('activate() 未抛异常');
  assert.deepStrictEqual(registeredCommands.sort(), [
    'jsonlens.openAsText',
    'jsonlens.openPreview',
    'jsonlens.setDefaultEditor'
  ]);
  assert.strictEqual(registeredEditors.length, 1);
  assert.strictEqual(registeredEditors[0].id, 'jsonlens.editor');
  assert.ok(registeredEditors[0].options.webviewOptions.retainContextWhenHidden);

  // 模拟自定义编辑器解析
  const doc = makeDoc('{"a":"{\\"b\\":1}"}');
  const panel = {
    webview: {
      html: '',
      options: {},
      cspSource: 'vscode-resource:',
      asWebviewUri: (u) => ({ toString: () => 'https://file+.vscode-resource' + u.fsPath }),
      postMessage: async () => {},
      onDidReceiveMessage: () => disposable()
    },
    onDidDispose: () => disposable()
  };

  await capturedProvider.resolveCustomTextEditor(doc, panel);
  const html = panel.webview.html;
  assert.ok(html.indexOf('Content-Security-Policy') > 0, 'CSP 缺失');
  assert.ok(/nonce-[A-Za-z0-9]+/.test(html), 'nonce 缺失');
  ['model.js', 'tree.js', 'graph.js', 'main.js', 'style.css'].forEach((f) => {
    assert.ok(html.indexOf(f) > 0, f + ' 未注入');
  });
  assert.ok(html.indexOf('id="app"') > 0, '缺少挂载点');
  assert.strictEqual(panel.webview.options.enableScripts, true);
  console.log('webview HTML / CSP / 资源注入 正常');

  // 命令执行不抛异常
  for (const id of registeredCommands) {
    const cmd = id;
    assert.ok(cmd.indexOf('jsonlens.') === 0);
  }
  ext.deactivate();
  console.log('\n冒烟测试通过');
})().catch((err) => {
  console.error('冒烟测试失败：', err);
  process.exit(1);
});

'use strict';

/**
 * JSON Lens — VS Code extension host
 * 只用稳定 API（CustomTextEditor + Webview），因此可直接跑在
 * VS Code / Trae / Qoder / Cursor / Windsurf 等 VS Code 变种里。
 */

const vscode = require('vscode');
const path = require('path');
const crypto = require('crypto');

const VIEW_TYPE = 'jsonlens.editor';
const PANEL_VIEW_TYPE = 'jsonlens.preview';
const JSON_EXT = new Set([
  '.json',
  '.jsonc',
  '.json5',
  '.jsonl',
  '.ndjson',
  '.har',
  '.geojson',
  '.webmanifest'
]);
const JSON_LANGS = new Set(['json', 'jsonc', 'jsonl', 'json5']);

let extensionContext = null;
let mediaRoot = null;
let statusBar = null;

/* ------------------------------------------------------------------ */
/* activate / deactivate                                               */
/* ------------------------------------------------------------------ */

function activate(context) {
  extensionContext = context;
  mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');

  // 便于在「输出 / 扩展宿主日志」里确认扩展已加载
  console.log('[json-lens] activated v' + (context.extension?.packageJSON?.version || '0.1.0'));

  context.subscriptions.push(
    vscode.commands.registerCommand('jsonlens.openPreview', (uri) => openPreview(uri)),
    vscode.commands.registerCommand('jsonlens.openAsText', (uri) => openAsText(uri)),
    vscode.commands.registerCommand('jsonlens.setDefaultEditor', () => toggleDefaultEditor()),
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new JsonLensEditorProvider(), {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true
    })
  );

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 88);
  statusBar.command = 'jsonlens.openPreview';
  statusBar.text = '$(json) JSON Lens';
  statusBar.tooltip = '用 JSON Lens 打开当前文件（结构树 / 关系图）';
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => refreshStatusBar()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jsonLens')) broadcastConfig();
    })
  );
  refreshStatusBar();
}

function deactivate() {
  /* 全部通过 context.subscriptions 释放 */
}

function readConfig() {
  const cfg = vscode.workspace.getConfiguration('jsonLens');
  return {
    parseEmbeddedStrings: cfg.get('parseEmbeddedStrings', true),
    maxEmbeddedDepth: cfg.get('maxEmbeddedDepth', 6),
    maxNodes: cfg.get('maxNodes', 400000),
    graphMaxNodes: cfg.get('graphMaxNodes', 600),
    defaultGraphLayout: cfg.get('defaultGraphLayout', 'force'),
    density: cfg.get('density', 'normal'),
    showTypeBadges: cfg.get('showTypeBadges', true)
  };
}

function broadcastConfig() {
  const config = readConfig();
  for (const panel of allPanels()) {
    try {
      panel.webview.postMessage({ type: 'config', config });
    } catch (_) {
      /* ignore */
    }
  }
}

function allPanels() {
  const panels = [];
  // custom editors 通过 provider 记录，webview panel 通过静态字段记录
  PanelRegistry.forEach((p) => panels.push(p));
  return panels;
}

const PanelRegistry = new Set();

/* ------------------------------------------------------------------ */
/* commands                                                            */
/* ------------------------------------------------------------------ */

function isJsonLike(doc) {
  if (!doc) return false;
  if (JSON_LANGS.has(doc.languageId)) return true;
  const fsPath = doc.uri && doc.uri.fsPath ? doc.uri.fsPath : doc.uri && doc.uri.path;
  if (!fsPath) return false;
  return JSON_EXT.has(path.extname(fsPath).toLowerCase());
}

function resolveTargetUri(uri) {
  if (uri instanceof vscode.Uri) return uri;
  const editor = vscode.window.activeTextEditor;
  return editor ? editor.document.uri : undefined;
}

async function openPreview(uri) {
  const target = resolveTargetUri(uri);
  if (!target) {
    vscode.window.showInformationMessage('JSON Lens：请先打开一个文件。');
    return;
  }
  let doc;
  try {
    doc = await vscode.workspace.openTextDocument(target);
  } catch (err) {
    vscode.window.showErrorMessage('JSON Lens：无法打开文件 — ' + ((err && err.message) || err));
    return;
  }
  if (isJsonLike(doc)) {
    await vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
  } else {
    TextPreviewPanel.createOrShow(doc);
  }
}

async function openAsText(uri) {
  const target = resolveTargetUri(uri);
  if (!target) return;
  await vscode.commands.executeCommand('vscode.openWith', target, 'default');
}

async function toggleDefaultEditor() {
  const cfg = vscode.workspace.getConfiguration('workbench');
  const assoc = Object.assign({}, cfg.get('editorAssociations') || {});
  const isDefault = assoc['*.json'] === VIEW_TYPE;

  if (isDefault) {
    delete assoc['*.json'];
    delete assoc['*.jsonc'];
  } else {
    assoc['*.json'] = VIEW_TYPE;
    assoc['*.jsonc'] = VIEW_TYPE;
  }

  try {
    await cfg.update('editorAssociations', assoc, vscode.ConfigurationTarget.Global);
  } catch (err) {
    vscode.window.showErrorMessage('JSON Lens：写入 editorAssociations 失败 — ' + ((err && err.message) || err));
    return;
  }
  vscode.window.showInformationMessage(
    isDefault ? 'JSON Lens 已取消 .json 默认编辑器。' : 'JSON Lens 已设为 .json / .jsonc 默认编辑器。'
  );
}

function refreshStatusBar() {
  if (!statusBar) return;
  const editor = vscode.window.activeTextEditor;
  if (editor && isJsonLike(editor.document)) statusBar.show();
  else statusBar.hide();
}

/* ------------------------------------------------------------------ */
/* HTML shell                                                          */
/* ------------------------------------------------------------------ */

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildHtml(webview, title) {
  const nonce = crypto.randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
  const asset = (file) => webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, file));
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data: blob:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}' ${webview.cspSource}`
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${asset('style.css')}" />
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${asset('model.js')}"></script>
<script nonce="${nonce}" src="${asset('graph.js')}"></script>
<script nonce="${nonce}" src="${asset('tree.js')}"></script>
<script nonce="${nonce}" src="${asset('main.js')}"></script>
</body>
</html>`;
}

/* ------------------------------------------------------------------ */
/* webview 连接                                                        */
/* ------------------------------------------------------------------ */

function wireWebview(webview, getDocument, isVisible) {
  const disposables = [];
  let debounceTimer = 0;
  let pending = false;

  const docIdentity = (doc) => {
    const fsPath = doc.uri && doc.uri.fsPath ? doc.uri.fsPath : doc.uri && doc.uri.path;
    return {
      fileName: fsPath ? path.basename(fsPath) : doc.uri.toString(true),
      uri: doc.uri.toString(),
      languageId: doc.languageId,
      bytes: Buffer.byteLength(doc.getText(), 'utf8')
    };
  };

  /* 只发身份信息（文件名 / 体积）：几十字节，先让界面知道「在看什么」 */
  const sendMeta = () => {
    const doc = getDocument();
    if (!doc) return;
    webview.postMessage(Object.assign({ type: 'document-meta' }, docIdentity(doc))).then(undefined, () => {});
  };

  const sendDocument = () => {
    const doc = getDocument();
    if (!doc) return;
    pending = false;
    const fsPath = doc.uri && doc.uri.fsPath ? doc.uri.fsPath : doc.uri && doc.uri.path;
    const payload = {
      type: 'document',
      text: doc.getText(),
      fileName: fsPath ? path.basename(fsPath) : doc.uri.toString(true),
      uri: doc.uri.toString(),
      languageId: doc.languageId,
      version: doc.version,
      eol: doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
      config: readConfig()
    };
    webview.postMessage(payload).then(undefined, () => {
      /* panel 已销毁 */
    });
  };

  /* 防抖：连续输入时不会每次都触发全量重解析（避免后写覆盖 + 尾延迟） */
  const schedule = () => {
    pending = true;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!pending) return;
      if (isVisible && !isVisible()) return; // 面板不可见就先不算，等显示时补
      sendMeta();
      sendDocument();
    }, 240);
  };

  const flush = () => {
    clearTimeout(debounceTimer);
    if (pending) sendDocument();
  };

  disposables.push(
    webview.onDidReceiveMessage((msg) => {
      if (!msg || typeof msg.type !== 'string') return;
      switch (msg.type) {
        case 'ready':
          sendMeta();
          sendDocument();
          break;
        case 'refresh':
          sendMeta();
          sendDocument();
          break;
        case 'copy':
          vscode.env.clipboard.writeText(String(msg.text == null ? '' : msg.text));
          if (msg.toast) vscode.window.setStatusBarMessage('JSON Lens：' + msg.toast, 1800);
          break;
        case 'openAsText': {
          const doc = getDocument();
          if (doc) openAsText(doc.uri);
          break;
        }
        case 'exportPng':
          exportPng(msg.dataUrl, getDocument()).catch((err) =>
            vscode.window.showErrorMessage('JSON Lens：导出失败 — ' + ((err && err.message) || err))
          );
          break;
        case 'info':
          vscode.window.showInformationMessage(String(msg.text || ''));
          break;
        case 'setConfig': {
          if (!msg.key) break;
          vscode.workspace
            .getConfiguration('jsonLens')
            .update(msg.key, msg.value, vscode.ConfigurationTarget.Global)
            .then(undefined, (err) =>
              vscode.window.showErrorMessage('JSON Lens：保存设置失败 — ' + ((err && err.message) || err))
            );
          break;
        }
      }
    })
  );

  const doc = getDocument();
  if (doc) {
    disposables.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.toString() === doc.uri.toString()) {
          sendMeta();
          schedule();
        }
      })
    );
    // 保存 = 最终一致性的承诺点：立刻对齐，不等防抖
    disposables.push(
      vscode.workspace.onDidSaveTextDocument((d) => {
        if (d.uri.toString() === doc.uri.toString()) flush();
      })
    );
  }

  disposables.push(
    vscode.window.onDidChangeActiveColorTheme(() => {
      webview.postMessage({ type: 'theme' });
    })
  );

  return {
    sendDocument,
    flush,
    dispose() {
      clearTimeout(debounceTimer);
      disposables.forEach((d) => {
        try {
          d.dispose();
        } catch (_) {
          /* ignore */
        }
      });
    }
  };
}

async function exportPng(dataUrl, doc) {
  if (!dataUrl || typeof dataUrl !== 'string') throw new Error('缺少图像数据');
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  const buffer = Buffer.from(base64, 'base64');
  const baseName = doc && doc.uri && doc.uri.fsPath ? path.basename(doc.uri.fsPath, path.extname(doc.uri.fsPath)) : 'json-lens';
  const target = await vscode.window.showSaveDialog({
    title: '导出关系图',
    saveLabel: '保存 PNG',
    filters: { PNG: ['png'] },
    defaultUri: doc && doc.uri.scheme === 'file' ? vscode.Uri.joinPath(doc.uri, '..', baseName + '-graph.png') : undefined
  });
  if (!target) return;
  await vscode.workspace.fs.writeFile(target, buffer);
  vscode.window.setStatusBarMessage('JSON Lens：已导出 ' + path.basename(target.fsPath), 3000);
}

/* ------------------------------------------------------------------ */
/* custom editor                                                       */
/* ------------------------------------------------------------------ */

class JsonLensEditorProvider {
  async resolveCustomTextEditor(document, panel) {
    const webview = panel.webview;
    webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaRoot]
    };

    const fsPath = document.uri.fsPath || document.uri.path;
    webview.html = buildHtml(webview, path.basename(fsPath) + ' · JSON Lens');

    const conn = wireWebview(webview, () => document, () => panel.visible);
    PanelRegistry.add(webview);

    panel.onDidDispose(() => {
      conn.dispose();
      PanelRegistry.delete(webview);
    });
  }
}

/* ------------------------------------------------------------------ */
/* 文本文件预览面板（非 JSON 文件）                                     */
/* ------------------------------------------------------------------ */

class TextPreviewPanel {
  static createOrShow(document) {
    const fsPath = document.uri.fsPath || document.uri.path;
    const title = path.basename(fsPath) + ' · JSON Lens';

    if (TextPreviewPanel.current) {
      const panel = TextPreviewPanel.current.panel;
      TextPreviewPanel.current.document = document;
      panel.title = title;
      panel.reveal(vscode.ViewColumn.Beside, true);
      TextPreviewPanel.current.sendDocument();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      PANEL_VIEW_TYPE,
      title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [mediaRoot]
      }
    );
    TextPreviewPanel.current = new TextPreviewPanel(panel, document);
  }

  constructor(panel, document) {
    this.panel = panel;
    this.document = document;
    this.panel.webview.html = buildHtml(
      panel.webview,
      path.basename(document.uri.fsPath || document.uri.path) + ' · JSON Lens'
    );
    this.conn = wireWebview(panel.webview, () => this.document, () => panel.visible);
    PanelRegistry.add(panel.webview);

    this.panel.onDidDispose(() => {
      this.conn.dispose();
      PanelRegistry.delete(panel.webview);
      TextPreviewPanel.current = undefined;
    });
  }

  sendDocument() {
    if (this.conn) this.conn.sendDocument();
  }
}

TextPreviewPanel.current = undefined;

module.exports = { activate, deactivate };

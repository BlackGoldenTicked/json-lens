/*
 * JSON Lens — Webview 主控制器
 * ---------------------------------------------------------------
 * 体验约定（可验证）：
 *   1. 首帧目标 < 16ms：外壳 + 骨架屏，绝不先白屏
 *   2. >200k 字符：骨架屏 → 前缀解析出真内容 → 全量替换（渐进式披露，
 *      让「看得到的结果」先动，而不是让「等待」动）
 *   3. 文档变更：防抖 + 保留旧视图（stale-while-revalidate）+ 版本令牌，
 *      旧版本结果永不覆盖新版本（后写覆盖）
 *   4. 解析失败不清空现场，改为顶部横幅 + 重试（错误可恢复）
 *   5. 展开/折叠可撤销（⌘Z）、命令面板（⌘K）
 *   6. 展开状态 / 选中路径 / 搜索词 / 视图 / 分栏 / 行高 全部持久化
 */
(function () {
  'use strict';

  var M = window.JsonLensModel;
  var api = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  var demo = window.__JSON_LENS_DEMO__ || null;
  var REDUCE =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var SMALL_CHARS = 200000; // 同步直出上限（此规模本来就 <40ms，不必多等一帧）
  var PREFIX_CHARS = 260000; // 大文件首屏前缀，只为「先看到东西」
  var ROW_H = { compact: 22, normal: 24, comfy: 28 };

  var state = {
    text: '',
    fileName: 'untitled',
    config: {},
    parsed: null,
    view: 'split',
    layout: 'force',
    density: 'normal',
    selectedPath: null,
    split: 0.52,
    parseMs: 0,
    treeMs: 0,
    rev: 0,
    graphRev: -1,
    savedTree: null,
    banner: null
  };

  var tree = null;
  var graph = null;
  var el = {};
  var undoStack = [];

  var SHELL = [
    '<div class="jl">',
    '  <header class="jl-bar">',
    '    <div class="jl-id">',
    '      <span class="jl-logo" aria-hidden="true">{…}</span>',
    '      <span class="jl-name" id="jlName">untitled</span>',
    '      <span class="jl-fmt" id="jlFmt">json</span>',
    '      <span class="jl-stats" id="jlStats"></span>',
    '      <span class="jl-busy" id="jlBusy" role="status" aria-live="polite" hidden></span>',
    '    </div>',
    '    <span class="jl-grow"></span>',
    '    <div class="jl-search">',
    '      <span class="jl-search-ico">⌕</span>',
    '      <input id="jlSearch" type="text" placeholder="搜索 key / value，或 $ 路径　⌘K 命令" spellcheck="false" autocomplete="off" aria-label="搜索 key 或 value；也可以输入 $ 开头的路径" />',
    '      <span class="jl-search-count" id="jlSearchCount"></span>',
    '    </div>',
    '    <div class="jl-seg" id="jlViewSeg" role="tablist">',
    '      <button data-view="tree" role="tab">结构</button>',
    '      <button data-view="split" role="tab" class="on">分栏</button>',
    '      <button data-view="graph" role="tab">图形</button>',
    '    </div>',
    '    <div class="jl-tools">',
    '      <button id="jlExpand" title="展开全部容器（⌘→ 逐层）">展开</button>',
    '      <button id="jlCollapse" title="折叠到根节点（可 ⌘Z 撤销）">折叠</button>',
    '      <button id="jlMore" title="更多设置" aria-haspopup="true">⋯</button>',
    '    </div>',
    '  </header>',
    '  <div class="jl-prog" id="jlProg" aria-hidden="true"><i></i></div>',
    '  <div class="jl-banner" id="jlBanner" role="alert" hidden>',
    '    <span class="jl-banner-ico">!</span>',
    '    <span class="jl-banner-t" id="jlBannerT"></span>',
    '    <span class="jl-grow"></span>',
    '    <button class="jl-banner-act" id="jlBannerRetry">重试</button>',
    '    <button class="jl-banner-x" id="jlBannerClose" aria-label="关闭提示">✕</button>',
    '  </div>',
    '  <div class="jl-main" id="jlMain" data-view="split">',
    '    <section class="jl-pane" id="jlTreePane">',
    '      <div class="jl-ph"><span class="jl-ph-t">结构</span><span class="jl-ph-hint" id="jlTreeHint"></span>',
    '        <span class="jl-rowhint" id="jlRowCount"></span>',
    '      </div>',
    '      <div class="jl-tree-host" id="jlTreeHost"></div>',
    '    </section>',
    '    <div class="jl-splitter" id="jlSplitter" role="separator" aria-orientation="vertical" title="拖动调整宽度"></div>',
    '    <section class="jl-pane" id="jlGraphPane">',
    '      <div class="jl-ph"><span class="jl-ph-t">关系</span><span class="jl-ph-hint" id="jlGraphHint"></span>',
    '        <span class="jl-zoom" id="jlZoom">',
    '          <button id="jlLayout" title="切换布局：力导向 / 树形 / 放射">力导向</button>',
    '          <button id="jlZoomOut" title="缩小">−</button>',
    '          <button id="jlZoomPct" class="jl-zoom-pct" title="当前缩放（点击适应画布）">100%</button>',
    '          <button id="jlZoomIn" title="放大">＋</button>',
    '        </span>',
    '        <span class="jl-legend" aria-hidden="true">',
    '          <i class="lg lg-object"></i>对象<i class="lg lg-array"></i>数组<i class="lg lg-string"></i>字符串<i class="lg lg-number"></i>数字<i class="lg lg-embedded"></i>内嵌 JSON',
    '        </span>',
    '      </div>',
    '      <div class="jl-graph-host" id="jlGraphHost"></div>',
    '    </section>',
    '  </div>',
    '  <footer class="jl-foot">',
    '    <span class="jl-crumbs" id="jlCrumbs">$</span>',
    '    <span class="jl-foot-meta" id="jlFootMeta"></span>',
    '    <span class="jl-grow"></span>',
    '    <span class="jl-foot-acts">',
    '      <button id="jlCopyPath" title="复制完整 JSON 路径">复制路径</button>',
    '      <button id="jlCopyValue" title="复制当前节点的值">复制值</button>',
    '      <button id="jlCopyJson" title="复制当前子树的紧凑 JSON">复制子树</button>',
    '    </span>',
    '  </footer>',
    '  <div class="jl-menu" id="jlMenu" hidden role="menu">',
    '    <label class="jl-menu-row jl-menu-check"><input type="checkbox" id="jlOptEmbed" checked /><span>解析字符串里的 JSON</span></label>',
    '    <label class="jl-menu-row">递归层数',
    '      <select id="jlOptDepth"><option value="3">3</option><option value="6">6</option><option value="10">10</option><option value="20">20</option></select>',
    '    </label>',
    '    <label class="jl-menu-row">行高',
    '      <select id="jlOptDensity"><option value="compact">紧凑</option><option value="normal">标准</option><option value="comfy">宽松</option></select>',
    '    </label>',
    '    <div class="jl-menu-sep"></div>',
    '    <button class="jl-menu-act" id="jlMenuPalette">命令面板<span class="jl-menu-kbd">⌘K</span></button>',
    '    <button class="jl-menu-act" id="jlMenuCopyAll">复制完整 JSON</button>',
    '    <button class="jl-menu-act" id="jlMenuPng">导出关系图 PNG</button>',
    '    <button class="jl-menu-act" id="jlMenuOpenText">以 VS Code 文本方式打开</button>',
    '    <div class="jl-menu-sep"></div>',
    '    <div class="jl-menu-keys">',
    '      <span><b>↑ ↓</b> 移动　<b>← →</b> 折叠/展开</span>',
    '      <span><b>PgUp PgDn</b> 翻页　<b>Home End</b> 首尾</span>',
    '      <span><b>/</b> 搜索　<b>Enter</b> 下一个命中</span>',
    '      <span><b>⌘Z</b> 撤销展开　<b>⌘K</b> 命令面板</span>',
    '    </div>',
    '    <div class="jl-menu-note">设置写入 VS Code 配置（jsonLens.*），对所有窗口生效。</div>',
    '  </div>',
    '  <div class="jl-pal" id="jlPalette" hidden role="dialog" aria-modal="true" aria-label="命令面板">',
    '    <div class="jl-pal-box">',
    '      <input id="jlPalInput" type="text" placeholder="输入命令，或 $ 开头跳到某个路径" spellcheck="false" autocomplete="off" />',
    '      <div class="jl-pal-list" id="jlPalList" role="listbox"></div>',
    '      <div class="jl-pal-foot"><b>↑↓</b> 选择　<b>Enter</b> 执行　<b>Esc</b> 关闭</div>',
    '    </div>',
    '  </div>',
    '</div>'
  ].join('\n');

  /* ----------------------------------------------------------------
   * 下一帧：rAF 优先，60ms 定时器兜底。
   * webview 被隐藏 / 后台节流时 rAF 可能长时间不触发，
   * 兜底保证解析流水线一定向前走（降级而不是死等）。
   * ---------------------------------------------------------------- */
  /* 让出主线程：优先 rAF（每帧推进一片，界面跟得上），
     后台标签页里 rAF 会被节流，用定时器兜底，保证流水线一定往前走 */
  function scheduleChunk(fn) {
    var done = false;
    var timer = 0;
    var raf = requestAnimationFrame(function () {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    });
    timer = setTimeout(function () {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      fn();
    }, 32);
  }

  function nextFrame(fn) {
    var done = false;
    var raf = requestAnimationFrame(function () {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    });
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      fn();
    }, 60);
  }

  function boot() {
    var app = document.getElementById('app');
    app.innerHTML = SHELL;

    el = {
      root: app.querySelector('.jl'),
      name: document.getElementById('jlName'),
      fmt: document.getElementById('jlFmt'),
      stats: document.getElementById('jlStats'),
      busy: document.getElementById('jlBusy'),
      prog: document.getElementById('jlProg'),
      banner: document.getElementById('jlBanner'),
      bannerT: document.getElementById('jlBannerT'),
      bannerRetry: document.getElementById('jlBannerRetry'),
      bannerClose: document.getElementById('jlBannerClose'),
      search: document.getElementById('jlSearch'),
      searchCount: document.getElementById('jlSearchCount'),
      viewSeg: document.getElementById('jlViewSeg'),
      main: document.getElementById('jlMain'),
      treePane: document.getElementById('jlTreePane'),
      treeHost: document.getElementById('jlTreeHost'),
      treeHint: document.getElementById('jlTreeHint'),
      rowCount: document.getElementById('jlRowCount'),
      graphPane: document.getElementById('jlGraphPane'),
      graphHost: document.getElementById('jlGraphHost'),
      graphHint: document.getElementById('jlGraphHint'),
      splitter: document.getElementById('jlSplitter'),
      crumbs: document.getElementById('jlCrumbs'),
      footMeta: document.getElementById('jlFootMeta'),
      menu: document.getElementById('jlMenu'),
      btnExpand: document.getElementById('jlExpand'),
      btnCollapse: document.getElementById('jlCollapse'),
      btnMore: document.getElementById('jlMore'),
      optEmbed: document.getElementById('jlOptEmbed'),
      optDepth: document.getElementById('jlOptDepth'),
      optDensity: document.getElementById('jlOptDensity'),
      menuPalette: document.getElementById('jlMenuPalette'),
      menuCopyAll: document.getElementById('jlMenuCopyAll'),
      menuPng: document.getElementById('jlMenuPng'),
      menuOpenText: document.getElementById('jlMenuOpenText'),
      btnLayout: document.getElementById('jlLayout'),
      zoom: document.getElementById('jlZoom'),
      zoomIn: document.getElementById('jlZoomIn'),
      zoomOut: document.getElementById('jlZoomOut'),
      zoomPct: document.getElementById('jlZoomPct'),
      copyPath: document.getElementById('jlCopyPath'),
      copyValue: document.getElementById('jlCopyValue'),
      copyJson: document.getElementById('jlCopyJson'),
      pal: document.getElementById('jlPalette'),
      palInput: document.getElementById('jlPalInput'),
      palList: document.getElementById('jlPalList')
    };

    var saved = null;
    if (api && api.getState) {
      try {
        saved = api.getState();
      } catch (_) {
        saved = null;
      }
    }
    state.view = (saved && saved.view) || 'split';
    state.layout = (saved && saved.layout) || 'force';
    state.density = (saved && saved.density) || 'normal';
    state.densityFromUser = !!(saved && saved.density);
    state.split = (saved && typeof saved.split === 'number' && saved.split) || 0.52;
    state.savedTree = (saved && saved.tree) || null;

    tree = new window.JsonLensTree(el.treeHost, {
      rowHeight: ROW_H[state.density] || 24,
      onSelect: function (node) {
        selectNode(node);
        persist();
      },
      onCopy: function (text, toastText) {
        copy(text, toastText);
      },
      onPaint: function (total) {
        el.rowCount.textContent = total ? fmtNum(total) + ' 行' : '';
      }
    });

    graph = new window.JsonLensGraph(el.graphHost, {
      onSelect: function (path) {
        tree.selectByPath(path);
      },
      onActivate: function (path) {
        setView('split');
        tree.selectByPath(path);
      },
      onView: function (k) {
        if (el.zoomPct) el.zoomPct.textContent = Math.round(k * 100) + '%';
      }
    });

    bindToolbar();
    bindSearch();
    bindSplitter();
    bindMenu();
    bindKeyboard();
    bindPalette();
    bindBanner();

    setView(state.view, true);
    applyLayoutLabel();
    if (el.optDensity) el.optDensity.value = state.density;

    if (demo) {
      applyDocument({
        text: demo.text,
        fileName: demo.fileName,
        config: demo.config || {}
      });
      if (demo.selectPath) {
        setTimeout(function () {
          tree.selectByPath(demo.selectPath);
        }, 60);
      }
    } else if (api) {
      api.postMessage({ type: 'ready' });
    } else {
      showEmpty('未接收到文档内容', '请从编辑器重新打开 JSON Lens。', [
        { label: '重新载入', run: function () { location.reload(); } }
      ]);
    }
  }

  /* ---------------------------------------------------------------- */

  function bindToolbar() {
    el.viewSeg.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-view]');
      if (!btn) return;
      setView(btn.dataset.view);
    });

    /* 意图触发预取：指针在「图形」上停留 260ms 就先把图算出来，别等点击 */
    el.viewSeg.addEventListener('mouseover', function (e) {
      var btn = e.target.closest('button[data-view]');
      if (!btn || btn.dataset.view === 'tree') return;
      if (state._prefetchTimer) clearTimeout(state._prefetchTimer);
      state._prefetchTimer = setTimeout(function () {
        state._prefetchTimer = 0;
        prewarmGraph();
      }, 260);
    });
    el.viewSeg.addEventListener('mouseout', function () {
      if (state._prefetchTimer) clearTimeout(state._prefetchTimer);
      state._prefetchTimer = 0;
    });

    el.btnExpand.addEventListener('click', function () {
      if (!state.parsed || !state.parsed.root) return;
      pushUndo();
      var clipped = tree.expandAll(5000);
      persist();
      if (clipped) toast('已展开前 5000 个容器', { label: '撤销', run: undoExpansion });
    });

    el.btnCollapse.addEventListener('click', function () {
      if (!state.parsed || !state.parsed.root) return;
      pushUndo();
      tree.collapseAll();
      tree.scroll.scrollTop = 0;
      persist();
      toast('已折叠到根节点', { label: '撤销', run: undoExpansion });
    });

    el.btnLayout.addEventListener('click', function () {
      var order = ['force', 'tree', 'radial'];
      var next = order[(order.indexOf(state.layout) + 1) % order.length];
      state.layout = next;
      graph.applyLayout(next);
      state._graphAutoFit = true;
      applyLayoutLabel();
      if (state.view === 'tree') setView('split');
      persist();
    });

    el.btnMore.addEventListener('click', function (e) {
      e.stopPropagation();
      toggleMenu();
    });

    el.zoomIn.addEventListener('click', function () {
      if (state.view === 'tree') setView('split');
      graph.zoomBy(1.25);
    });
    el.zoomOut.addEventListener('click', function () {
      if (state.view === 'tree') setView('split');
      graph.zoomBy(0.8);
    });
    el.zoomPct.addEventListener('click', function () {
      if (state.view === 'tree') setView('split');
      graph.fit();
    });

    el.copyPath.addEventListener('click', function () {
      var node = tree.selected;
      if (!node) return toast('先选中一个节点');
      copy(node.path, '已复制路径');
    });
    el.copyValue.addEventListener('click', function () {
      var node = tree.selected;
      if (!node) return toast('先选中一个节点');
      copy(tree.copyValue(node), '已复制值');
    });
    el.copyJson.addEventListener('click', function () {
      var node = tree.selected;
      if (!node) return toast('先选中一个节点');
      var text;
      try {
        text = JSON.stringify(M.nodeToValue(node));
      } catch (_) {
        text = tree.copyValue(node);
      }
      copy(text, '已复制紧凑 JSON');
    });

    // 面包屑可点：任意一层祖先都能直接跳过去
    el.crumbs.addEventListener('click', function (e) {
      var seg = e.target.closest('[data-path]');
      if (!seg) return;
      var path = seg.dataset.path;
      if (path && path !== state.selectedPath) tree.selectByPath(path);
    });

    document.addEventListener('click', function (e) {
      if (!el.menu.hidden && !e.target.closest('#jlMenu') && !e.target.closest('#jlMore')) {
        el.menu.hidden = true;
        el.menu.classList.remove('in');
      }
    });
  }

  function toggleMenu() {
    var open = el.menu.hidden;
    el.menu.hidden = !open;
    el.menu.classList.toggle('in', open);
    if (open) {
      el.menu.style.transformOrigin = 'top right';
    }
  }

  function applyLayoutLabel() {
    var map = { force: '力导向', tree: '树形', radial: '放射' };
    el.btnLayout.textContent = map[state.layout] || '布局';
  }

  function bindMenu() {
    el.optEmbed.checked = state.config.parseEmbeddedStrings !== false;
    el.optDepth.value = String(state.config.maxEmbeddedDepth || 6);

    el.optEmbed.addEventListener('change', function () {
      setConfig('parseEmbeddedStrings', el.optEmbed.checked);
      reparse(false, 'toggle');
    });
    el.optDepth.addEventListener('change', function () {
      setConfig('maxEmbeddedDepth', Number(el.optDepth.value));
      reparse(false, 'toggle');
    });
    el.optDensity.addEventListener('change', function () {
      state.density = el.optDensity.value;
      tree.setRowHeight(ROW_H[state.density] || 24);
      persist();
    });
    el.menuPalette.addEventListener('click', function () {
      el.menu.hidden = true;
      openPalette();
    });
    el.menuCopyAll.addEventListener('click', function () {
      if (!state.parsed || !state.parsed.root) return;
      copy(JSON.stringify(M.nodeToValue(state.parsed.root), null, 2), '已复制完整 JSON');
      el.menu.hidden = true;
    });
    el.menuPng.addEventListener('click', function () {
      el.menu.hidden = true;
      if (state.view === 'tree') setView('split');
      var dataUrl = graph.exportPng();
      if (api) api.postMessage({ type: 'exportPng', dataUrl: dataUrl, fileName: state.fileName });
      else toast('演示模式下不导出');
    });
    el.menuOpenText.addEventListener('click', function () {
      if (api) api.postMessage({ type: 'openAsText' });
      el.menu.hidden = true;
    });
  }

  function setConfig(key, value) {
    state.config[key] = value;
    if (api) api.postMessage({ type: 'setConfig', key: key, value: value });
  }

  /* ---------------------------------------------------------------- */
  /* 搜索：防抖 + 无结果空状态（空状态要有出路，不只是变红）          */

  function bindSearch() {
    var timer = 0;
    el.search.addEventListener('input', function () {
      clearTimeout(timer);
      var q = el.search.value;
      timer = setTimeout(function () {
        // 以 $ 开头 = 按路径定位（$.payload#1.items[0].sku 这种语法）
        if (q.charAt(0) === '$') {
          var path = q.trim();
          var ok = tree.selectByPath(path);
          if (ok) {
            el.searchCount.textContent = '路径';
            el.searchCount.classList.remove('none');
            clearNoResult();
          } else {
            renderSearchCount(path, 0, '没有这个路径。路径语法：$.key[0].sub，或 $.payload#1.items[0].sku');
          }
          persist();
          return;
        }
        var total = tree.setQuery(q);
        renderSearchCount(q, total);
        persist();
      }, 90);
    });

    el.search.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        var res = tree.nextMatch(e.shiftKey ? -1 : 1);
        if (res) el.searchCount.textContent = res.index + '/' + res.total;
      } else if (e.key === 'Escape') {
        el.search.value = '';
        tree.setQuery('');
        el.searchCount.textContent = '';
        tree.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        tree.focus();
      }
    });
  }

  function renderSearchCount(q, total, emptyHint) {
    el.searchCount.textContent = q ? (total > 800 ? '800+' : String(total)) : '';
    el.searchCount.classList.toggle('none', !!q && total === 0);
    var box = el.treeHost.querySelector('.jl-noresult');
    if (q && total === 0) {
      if (!box) {
        box = document.createElement('div');
        box.className = 'jl-noresult';
        box.innerHTML =
          '<div class="jl-noresult-t">没有匹配的节点</div>' +
          '<div class="jl-noresult-p"></div>' +
          '<button class="jl-btn" type="button">清除搜索</button>';
        box.querySelector('button').addEventListener('click', clearSearch);
        el.treeHost.appendChild(box);
      }
      box.querySelector('.jl-noresult-p').textContent =
        emptyHint ||
        ('「' + (q.length > 40 ? q.slice(0, 40) + '…' : q) + '」没有命中 key 或 value。试试更短的词。');
    } else if (box) {
      box.remove();
    }
  }

  function clearNoResult() {
    var box = el.treeHost.querySelector('.jl-noresult');
    if (box) box.remove();
  }

  function clearSearch() {
    el.search.value = '';
    tree.setQuery('');
    el.searchCount.textContent = '';
    el.search.focus();
    persist();
  }

  function bindSplitter() {
    var dragging = false;
    el.splitter.addEventListener('mousedown', function (e) {
      e.preventDefault();
      dragging = true;
      document.body.classList.add('col-resizing');
    });
    window.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      var rect = el.main.getBoundingClientRect();
      var ratio = (e.clientX - rect.left) / rect.width;
      state.split = Math.max(0.18, Math.min(0.85, ratio));
      applySplit();
    });
    window.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove('col-resizing');
      graph.resize();
      persist();
    });
  }

  function applySplit() {
    if (state.view === 'split') {
      el.main.style.gridTemplateColumns =
        'calc((100% - 6px) * ' + state.split.toFixed(4) + ') 6px 1fr';
    } else {
      el.main.style.gridTemplateColumns = '';
    }
  }

  function bindKeyboard() {
    document.addEventListener('keydown', function (e) {
      var tag = (e.target && e.target.tagName) || '';
      var inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      var mod = e.metaKey || e.ctrlKey;

      if (mod && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        openPalette();
        return;
      }
      if (!inField && (e.key === '?' || (e.key === 'F1' && !mod))) {
        e.preventDefault();
        openPalette();
        return;
      }
      if (inField) return;

      if (mod && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
        if (undoExpansion()) {
          e.preventDefault();
          toast('已撤销上一步展开');
        }
        return;
      }
      if (e.key === '/' || (mod && e.key === 'f')) {
        e.preventDefault();
        el.search.focus();
        el.search.select();
      } else if (e.key === 'Escape') {
        el.menu.hidden = true;
        hideBanner();
      }
    });
  }

  /* ---------------------------------------------------------------- */
  /* 命令面板：识别优于回忆（不用记快捷键，也能看到能做什么）         */

  var pal = { open: false, items: [], index: 0 };

  function bindPalette() {
    el.palList.addEventListener('click', function (e) {
      var row = e.target.closest('.jl-pal-item');
      if (!row) return;
      pal.index = Number(row.dataset.i);
      runPalette();
    });
    el.pal.addEventListener('mousedown', function (e) {
      if (e.target === el.pal) closePalette();
    });
    el.palInput.addEventListener('input', function () {
      renderPalette(el.palInput.value);
    });
    el.palInput.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        movePalette(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        movePalette(-1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        runPalette();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closePalette();
      }
    });
  }

  function openPalette() {
    pal.open = true;
    el.pal.hidden = false;
    el.pal.classList.add('in');
    el.menu.hidden = true;
    el.palInput.value = '';
    el.palInput.focus();
    renderPalette('');
  }

  function closePalette() {
    pal.open = false;
    el.pal.hidden = true;
    el.pal.classList.remove('in');
    tree.focus();
  }

  function actions() {
    var list = [
      { label: '视图：结构', hint: '只保留结构树', run: function () { setView('tree'); } },
      { label: '视图：分栏', hint: '左树右图', run: function () { setView('split'); } },
      { label: '视图：图形', hint: '只看关系图', run: function () { setView('graph'); } },
      { label: '展开全部容器', hint: '上限 5000', run: function () { el.btnExpand.click(); } },
      { label: '折叠到根节点', hint: '⌘Z 可撤销', run: function () { el.btnCollapse.click(); } },
      { label: '行高：紧凑', run: function () { setDensity('compact'); } },
      { label: '行高：标准', run: function () { setDensity('normal'); } },
      { label: '行高：宽松', run: function () { setDensity('comfy'); } },
      { label: '关系图：适应画布', run: function () { if (state.view === 'tree') setView('split'); graph.fit(); } },
      { label: '关系图布局：力导向', run: function () { setLayout('force'); } },
      { label: '关系图布局：树形', run: function () { setLayout('tree'); } },
      { label: '关系图布局：放射', run: function () { setLayout('radial'); } },
      { label: '导出关系图 PNG', run: function () { el.menuPng.click(); } },
      { label: '复制完整 JSON', run: function () { el.menuCopyAll.click(); } },
      { label: '复制当前路径', run: function () { el.copyPath.click(); } },
      { label: '解析字符串里的 JSON：开 / 关', run: function () { el.optEmbed.checked = !el.optEmbed.checked; el.optEmbed.dispatchEvent(new Event('change')); } },
      { label: '搜索 key / value', hint: '/', run: function () { el.search.focus(); el.search.select(); } },
      { label: '以 VS Code 文本方式打开', run: function () { if (api) api.postMessage({ type: 'openAsText' }); else toast('演示模式下不可用'); } }
    ];
    if (undoStack.length) {
      list.unshift({ label: '撤销上一步展开 / 折叠', hint: '⌘Z', run: undoExpansion });
    }
    return list;
  }

  function setDensity(name) {
    state.density = name;
    if (el.optDensity) el.optDensity.value = name;
    tree.setRowHeight(ROW_H[name] || 24);
    persist();
  }

  function setLayout(name) {
    state.layout = name;
    graph.applyLayout(name);
    applyLayoutLabel();
    if (state.view === 'tree') setView('split');
    persist();
  }

  function renderPalette(q) {
    var query = (q || '').trim();
    var items;

    if (query.charAt(0) === '$') {
      items = pathItems(query);
    } else {
      items = actions()
        .map(function (a) {
          return { a: a, s: fuzzy(query, a.label) };
        })
        .filter(function (x) {
          return x.s > 0;
        })
        .sort(function (x, y) {
          return y.s - x.s;
        })
        .slice(0, 12)
        .map(function (x) {
          return { label: x.a.label, hint: x.a.hint || '', run: x.a.run };
        });
    }

    pal.items = items;
    pal.index = 0;
    paintPalette();
  }

  function pathItems(prefix) {
    if (!tree.root) return [];
    var out = [];
    var lower = prefix.toLowerCase();
    // 先按路径语法直接命中（精确路径最常用）
    var exact = M.resolvePath(tree.root, prefix);
    if (exact) {
      out.push({
        label: exact.path,
        hint: '精确路径 · ' + exact.type,
        run: function () {
          tree.selectByPath(exact.path);
        }
      });
    }
    // 再给前缀候选：优先用搜索索引里的节点（不用为整棵树建 path Map）
    var nodes = null;
    if (tree.searchIndex && tree.searchIndex.order) nodes = tree.searchIndex.order;
    if (nodes) {
      for (var i = 0; i < nodes.length && out.length < 40; i++) {
        var p = nodes[i].path;
        if (p.toLowerCase().indexOf(lower) === 0) {
          out.push({
            label: p,
            hint: nodes[i].type,
            run: makePathJump(p)
          });
        }
      }
    } else {
      var map = tree._ensureByPath();
      map.forEach(function (node, p) {
        if (out.length >= 30) return;
        if (p.toLowerCase().indexOf(lower) === 0) {
          out.push({
            label: p,
            hint: node.type,
            run: makePathJump(p)
          });
        }
      });
    }
    out.sort(function (a, b) {
      return a.label.length - b.label.length;
    });
    return out.slice(0, 12);
  }

  function makePathJump(p) {
    return function () {
      tree.selectByPath(p);
    };
  }

  function paintPalette() {
    var parts = [];
    for (var i = 0; i < pal.items.length; i++) {
      var it = pal.items[i];
      parts.push(
        '<div class="jl-pal-item' +
          (i === pal.index ? ' on' : '') +
          '" data-i="' +
          i +
          '" role="option">' +
          '<span class="jl-pal-l">' +
          escapeHtml(it.label) +
          '</span>' +
          (it.hint ? '<span class="jl-pal-h">' + escapeHtml(it.hint) + '</span>' : '') +
          '</div>'
      );
    }
    if (!parts.length) parts.push('<div class="jl-pal-none">没有匹配的命令</div>');
    el.palList.innerHTML = parts.join('');
  }

  function movePalette(d) {
    if (!pal.items.length) return;
    pal.index = (pal.index + d + pal.items.length) % pal.items.length;
    paintPalette();
    var on = el.palList.querySelector('.jl-pal-item.on');
    if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
  }

  function runPalette() {
    var it = pal.items[pal.index];
    if (!it) return;
    closePalette();
    it.run();
  }

  function fuzzy(q, s) {
    if (!q) return 1;
    q = q.toLowerCase();
    var t = String(s).toLowerCase();
    var i = 0;
    var score = 0;
    var last = -2;
    for (var j = 0; j < t.length && i < q.length; j++) {
      if (t[j] === q[i]) {
        score += j === last + 1 ? 3 : 1;
        if (j === 0) score += 3;
        last = j;
        i++;
      }
    }
    return i === q.length ? score : 0;
  }

  /* ---------------------------------------------------------------- */

  function setView(view, silent) {
    state.view = view;
    el.main.dataset.view = view;
    var buttons = el.viewSeg.querySelectorAll('button[data-view]');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].classList.toggle('on', buttons[i].dataset.view === view);
      buttons[i].setAttribute('aria-selected', buttons[i].dataset.view === view ? 'true' : 'false');
    }
    applySplit();
    if (view !== 'tree') {
      requestAnimationFrame(function () {
        graph.resize();
        if (!silent) graph._dirty = true;
      });
      if (!silent) prewarmGraph();
    }
    if (!silent) persist();
  }

  var _persistTimer = 0;
  function persist() {
    if (!api || !api.setState) return;
    clearTimeout(_persistTimer);
    _persistTimer = setTimeout(persistNow, 420);
  }

  function persistNow() {
    if (!api || !api.setState) return;
    var expanded = tree && tree.root ? tree.collectExpanded(400) : [];
    try {
      api.setState({
        view: state.view,
        layout: state.layout,
        density: state.density,
        split: state.split,
        tree: {
          expanded: expanded,
          selected: state.selectedPath || '',
          query: el.search.value || ''
        }
      });
    } catch (_) {
      /* ignore */
    }
  }

  function copy(text, message) {
    if (api) api.postMessage({ type: 'copy', text: text, toast: message || '' });
    else if (navigator.clipboard) navigator.clipboard.writeText(text);
    toast(message || '已复制');
  }

  /* toast 带可选动作：撤销优于确认（不拦你，但给回头路） */
  function toast(text, action) {
    if (!text) return;
    var box = document.createElement('div');
    box.className = 'jl-toast';
    box.setAttribute('role', 'status');
    var span = document.createElement('span');
    span.textContent = text;
    box.appendChild(span);
    if (action) {
      var btn = document.createElement('button');
      btn.className = 'jl-toast-act';
      btn.type = 'button';
      btn.textContent = action.label;
      btn.addEventListener('click', function () {
        action.run();
        kill();
      });
      box.appendChild(btn);
    }
    el.root.appendChild(box);
    var timer = setTimeout(out, action ? 4200 : 1500);
    function kill() {
      clearTimeout(timer);
      out();
    }
    function out() {
      box.classList.add('out');
      setTimeout(function () {
        box.remove();
      }, 240);
    }
  }

  /* 展开状态的撤销栈：只在批量操作前压栈，避免常态化开销 */
  function pushUndo() {
    if (!tree || !tree.root) return;
    undoStack.push(tree.snapshotExpansion());
    if (undoStack.length > 12) undoStack.shift();
  }

  function undoExpansion() {
    var snap = undoStack.pop();
    if (!snap) return false;
    tree.restoreExpansion(snap);
    persist();
    return true;
  }

  /* ---------------------------------------------------------------- */

  function renderMeta() {
    el.name.textContent = state.fileName || 'untitled';
    el.name.title = state.fileName || '';
    var p = state.parsed;
    var fmt = p ? p.meta.format : 'text';
    var label =
      { json: 'JSON', jsonl: 'JSONL', 'text+json': 'TEXT + JSON', text: 'TEXT', empty: 'EMPTY' }[fmt] || fmt;
    el.fmt.textContent = label;
    el.fmt.dataset.fmt = fmt;

    if (!p) {
      el.stats.textContent = state.bytes ? fmtBytes(state.bytes) : '';
      return;
    }
    var s = [];
    s.push(fmtBytes(p.meta.bytes));
    if (p.stats) {
      s.push(fmtNum(p.stats.nodes) + ' 节点');
      s.push('深度 ' + p.stats.maxDepth);
      if (p.stats.embedded) s.push(p.stats.embedded + ' 处内嵌 JSON');
      if (p.stats.truncated) s.push('已截断');
    }
    s.push(state.parseMs.toFixed(0) + ' ms');
    el.stats.textContent = s.join(' · ');
    el.stats.title = '解析耗时 ' + state.parseMs.toFixed(1) + ' ms · ' + fmtNum(p.meta.bytes) + ' 字节';
  }

  function fmtNum(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function applyDocument(msg) {
    var firstLoad = !state.parsed;
    state.text = msg.text == null ? '' : String(msg.text);
    state.fileName = msg.fileName || 'untitled';
    state.bytes = msg.bytes || state.text.length;
    state.config = Object.assign(
      { parseEmbeddedStrings: true, maxEmbeddedDepth: 6, graphMaxNodes: 600 },
      msg.config || {}
    );
    if (el.optEmbed) {
      el.optEmbed.checked = state.config.parseEmbeddedStrings !== false;
      el.optDepth.value = String(state.config.maxEmbeddedDepth || 6);
    }
    // 用户没手动选过行高时，跟随 VS Code 配置（合理的默认设置来自设置项，不是硬编码）
    if (!state.densityFromUser && msg.config && msg.config.density && ROW_H[msg.config.density]) {
      state.density = msg.config.density;
      tree.setRowHeight(ROW_H[state.density]);
      if (el.optDensity) el.optDensity.value = state.density;
    }
    hideBanner();
    renderMeta();
    reparse(firstLoad);
  }

  /* 只更新身份信息：文件名/大小先到，正文后到 —— 先把「我在看什么」画出来 */
  function applyMeta(msg) {
    if (msg.fileName) {
      state.fileName = msg.fileName;
      el.name.textContent = state.fileName;
      el.name.title = state.fileName;
    }
    if (msg.bytes) {
      state.bytes = msg.bytes;
      if (!state.parsed) el.stats.textContent = fmtBytes(msg.bytes);
    }
    if (!state.parsed && !tree.root && state.text.length === 0) {
      showSkeleton();
      setBusy(true, '读取 ' + fmtBytes(state.bytes || 0) + ' …');
    }
  }

  var _openToken = 0;
  var _graphToken = 0;

  /* ----------------------------------------------------------------
   * 打开流程
   *   ≤200k   同步直出（本来就快，多等一帧反而闪）
   *   >200k   骨架屏 → 双帧 → 前缀解析出真内容 → 全量替换 → 关系图
   * ---------------------------------------------------------------- */
  function reparse(firstLoad) {
    var token = ++_openToken;
    state.rev = token;
    var chars = state.text ? state.text.length : 0;

    if (chars <= SMALL_CHARS) {
      hideSkeleton();
      try {
        doReparse(token, firstLoad, true);
      } catch (err) {
        // 小文档也可能因为极端输入挂掉：同样不清场，挂横幅
        showParseError(err);
      } finally {
        setBusy(false);
        setProgress(false);
      }
      return;
    }

    // stale-while-revalidate：已经有树就别清场，旧结果留在屏幕上
    var haveOld = !!(state.parsed && tree.root) && !firstLoad;
    if (haveOld) state._scrollKeep = tree.scroll.scrollTop;
    if (!haveOld) showSkeleton();
    setBusy(true, (haveOld ? '更新中 · ' : '解析中 · ') + fmtBytes(chars));
    setProgress(true, 0.15);

    nextFrame(function () {
      nextFrame(function () {
        if (token !== _openToken) return;
        var big = chars > 600000;
        if (!big) {
          fullPass(token, firstLoad, haveOld);
          return;
        }
        // 大文件走分片建树（见 streamPass）
        // 先给真内容：前缀解析通常 8–20ms，首屏立刻有结构可读
        var painted = false;
        try {
          var looksJson = /^\s*[{[]/.test(state.text);
          var slice = looksJson
            ? jsonPrefixSlice(state.text, PREFIX_CHARS)
            : state.text.slice(0, PREFIX_CHARS);
          var _tp = performance.now();
          if (window.__mark) window.__mark('prefix-parse-start');
          var head = slice ? M.parseSource(slice, parseOpts()) : null;
          if (window.__mark) window.__mark('prefix-parse-end');
          state._prefixMs = performance.now() - _tp;
          state._sliceLen = slice ? slice.length : 0;
          // 前缀必须是「形状正确的一部分」：JSON 需要括号补全成功，
          // 非 JSON 文本的前缀本身就是有意义的（block 顺序稳定）。
          var trustworthy =
            head &&
            head.root &&
            (head.kind === 'json' || head.kind === 'jsonl' || (head.kind === 'text-blocks' && !looksJson));
          if (trustworthy) {
            state.parsed = head;
            state.parseMs = 0;
            renderMeta();
            removeEmpty();
            hideSkeleton();
            el.root.classList.remove('is-empty');
            tree.setRoot(head.root, { preserve: false });
            el.treeHint.textContent =
              '预览 ' + fmtNum(head.stats.nodes) + ' 节点 · 全文解析中…';
            el.graphHint.textContent = '';
            state.graphRev = -1;
            painted = true;
            setProgress(true, 0.45);
          }
        } catch (_) {
          /* 前缀解析失败就直落全量 */
        }
        nextFrame(function () {
          if (token !== _openToken) return;
          // 前缀树只是「先给点内容看」，不算「已有内容需要保留」
          streamPass(token, firstLoad, haveOld);
        });
      });
    });
  }

  /* 把 JSON 文本按「安全边界」截断：扫到第一个不完整元素前的逗号，
     再补齐对应的 ] / }，得到一棵形状正确、path 稳定的部分树。
     这样大对象也能先看到真内容，而不是等全量解析。 */
  function jsonPrefixSlice(text, limit) {
    var n = Math.min(limit, text.length);
    var stack = [];
    var inStr = false;
    var esc = false;
    var lastCut = -1;
    var lastStack = null;
    for (var i = 0; i < n; i++) {
      var c = text.charCodeAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === 92) esc = true;
        else if (c === 34) inStr = false;
        continue;
      }
      if (c === 34) {
        inStr = true;
      } else if (c === 123 || c === 91) {
        stack.push(c);
      } else if (c === 125 || c === 93) {
        stack.pop();
      } else if (c === 44 && stack.length >= 1 && stack.length <= 3) {
        lastCut = i;
        lastStack = stack.slice();
      }
    }
    if (lastCut < n * 0.4 || !lastStack || !lastStack.length) return null;
    var head = text.slice(0, lastCut);
    for (var k = lastStack.length - 1; k >= 0; k--) head += lastStack[k] === 91 ? ']' : '}';
    return head;
  }

  function parseOpts() {
    return {
      parseEmbeddedStrings: state.config.parseEmbeddedStrings !== false,
      maxEmbeddedDepth: Number(state.config.maxEmbeddedDepth) || 6,
      maxNodes: Number(state.config.maxNodes) || 400000
    };
  }

  function fullPass(token, firstLoad, preserve) {
    if (token !== _openToken) return;
    setProgress(true, 0.7);
    try {
      doReparse(token, firstLoad, false, preserve);
    } catch (err) {
      showParseError(err);
    } finally {
      if (token === _openToken) {
        setBusy(false);
        setProgress(false);
        hideSkeleton();
      }
    }
  }

  /* ----------------------------------------------------------------
   * 分片建树：大文件不再一次占住主线程
   *   JSON.parse 是一次原生调用（2MB ≈ 20ms，本身就不算长任务），
   *   真正的大头是建树 —— 把它切成 ~8ms 一片，一片一片地喂给界面，
   *   用户能看着树一点点长出来，主线程也不会被卡住。
   * ---------------------------------------------------------------- */
  function streamPass(token, firstLoad, preserve) {
    setProgress(true, 0.6);
    var t0 = performance.now();
    state._mark = { streamStart: t0 };
    if (window.__mark) window.__mark('stream-start');
    try {
      M.parseSourceStream(state.text, parseOpts(), {
        sliceMs: 8,
        maxNodes: 12000,
        yield: scheduleChunk,
        onPrepare: function () { state._mark.jsonStart = performance.now(); },
        onRoot: function (root, prepared) {
          if (token !== _openToken) return;
          state._mark.jsonEnd = performance.now();
          state.parsed = prepared;
          state.parseMs = 0;
          renderMeta();
          removeEmpty();
          hideSkeleton();
          el.root.classList.remove('is-empty');
          tree.setRoot(root, { preserve: false });
          el.treeHint.textContent = '正在建树…';
        },
        onProgress: function (root, stats) {
          if (token !== _openToken) return;
          state._mark.chunks = (state._mark.chunks || 0) + 1;
          state._mark.lastChunkAt = performance.now();
          if (window.__mark && state._mark.chunks % 5 === 0) window.__mark('chunk' + state._mark.chunks);
          state.parsed.stats = stats;
          renderMeta();
          tree.refresh();
          el.treeHint.textContent = '正在建树 · ' + fmtNum(stats.nodes) + ' 节点';
          setProgress(true, 0.6 + 0.25 * Math.min(1, stats.nodes / 250000));
        },
        onDone: function (prepared) {
          if (token !== _openToken) return;
          state._mark.buildEnd = performance.now();
          if (window.__mark) window.__mark('build-end');
          state.parseMs = performance.now() - t0;
          state._streamMs = state.parseMs;
          applyParsed(prepared, token, firstLoad, false, preserve);
          setBusy(false);
          setProgress(false);
          hideSkeleton();
          scheduleIndexBuild(token, prepared.root);
        }
      });
    } catch (err) {
      showParseError(err);
      setBusy(false);
      setProgress(false);
    }
  }

  /* 搜索索引在后台建：建好之前搜索走逐节点扫描，建好之后是一次 native indexOf */
  function scheduleIndexBuild(token, root) {
    if (!root || !M.buildIndexStream) return;
    var count = 0;
    var stack = [root];
    while (stack.length && count < 20000) {
      var n = stack.pop();
      count++;
      var kids = n.children;
      if (kids) for (var i = 0; i < kids.length; i++) stack.push(kids[i]);
    }
    if (count < 20000) return; // 小树直接扫，不值得建索引
    if (window.__mark) window.__mark('index-start');
    M.buildIndexStream(root, {}, {
      sliceMs: 8,
      maxNodes: 12000,
      yield: scheduleChunk,
      onDone: function (index) {
        if (token !== _openToken) return;
        tree.setSearchIndex(index);
      }
    });
  }

  function doReparse(token, firstLoad, sync, preserve) {
    var t0 = performance.now();
    var prepared;
    try {
      prepared = M.parseSource(state.text, parseOpts());
    } catch (err) {
      throw err;
    }
    if (token !== undefined && token !== _openToken) return;
    state.parseMs = performance.now() - t0;
    applyParsed(prepared, token, firstLoad, sync, preserve);
  }

  /* 解析结果的统一落地：同步解析和分片解析都走这里 */
  function applyParsed(parsed, token, firstLoad, sync, preserve) {
    var t0 = performance.now();
    state.parsed = parsed;
    renderMeta();
    el.treeHint.textContent = '';
    el.graphHint.textContent = '';
    el.root.classList.remove('is-empty');

    if (!parsed.root) {
      tree.setRoot(null);
      graph.setData({ nodes: [], edges: [] });
      state.graphRev = -1;
      showEmpty(
        parsed.kind === 'empty' ? '文件是空的' : '未检测到结构化 JSON',
        parsed.kind === 'empty'
          ? '这个文件里没有任何内容可以渲染。'
          : parsed.error || '文本里没有能解析的 JSON 对象或数组。',
        parsed.kind === 'empty'
          ? []
          : [
              { label: '以文本方式打开', run: function () { if (api) api.postMessage({ type: 'openAsText' }); } },
              {
                label: '搜索 JSON 片段',
                run: function () {
                  var i = state.text.search(/[{[]/);
                  if (i >= 0) toast('第一个 JSON 片段在第 ' + (state.text.slice(0, i).split('\n').length) + ' 行');
                  else toast('这段文本里确实没有 { 或 [');
                }
              }
            ]
      );
      el.treeHint.textContent = parsed.kind === 'empty' ? '' : '纯文本';
      persist();
      return;
    }

    removeEmpty();
    hideSkeleton();

    var keep = !firstLoad || preserve;
    tree.setRoot(parsed.root, { preserve: keep });
    if (preserve) {
      // 增量更新：不留滚动跳变
      if (state._scrollKeep) tree.scroll.scrollTop = state._scrollKeep;
      state._scrollKeep = 0;
    }

    if (!state.restored) {
      state.restored = true;
      restoreTreeState();
    }

    if (parsed.kind === 'text-blocks') {
      el.treeHint.textContent = '文本中检测到 ' + parsed.meta.blocks + ' 个 JSON 片段';
    } else if (parsed.meta.format === 'jsonl') {
      el.treeHint.textContent = parsed.root.childCount + ' 行 JSON';
    } else {
      el.treeHint.textContent = parsed.root.childCount + ' 个顶层字段';
    }

    var tTree = state._streamMs || performance.now() - t0;
    state._streamMs = 0;
    state.treeMs = tTree;
    state.graphRev = -1;
    var gtoken = ++_graphToken;
    if (sync) buildGraph(gtoken, tTree);
    else {
      setProgress(true, 0.88);
      requestAnimationFrame(function () {
        if (gtoken !== _graphToken) return;
        buildGraph(gtoken, tTree);
      });
    }
    persist();
  }

  function showParseError(err) {
    var msg = String((err && err.message) || err || '未知错误');
    if (state.parsed && tree.root) {
      // 现场不丢：旧结果继续可看，只挂一条可恢复的横幅
      showBanner('解析失败，仍显示上一次成功的结果 — ' + msg, '重试', function () {
        reparse(false);
      });
    } else {
      showEmpty('解析失败', msg, [
        { label: '重试', run: function () { reparse(false); } },
        { label: '以文本方式打开', run: function () { if (api) api.postMessage({ type: 'openAsText' }); } }
      ]);
    }
  }

  function prewarmGraph() {
    if (!state.parsed || !state.parsed.root) return;
    if (state.graphRev === state.rev) return;
    var gtoken = ++_graphToken;
    buildGraph(gtoken, state.treeMs || 0);
  }

  function buildGraph(token, tTree) {
    if (token !== _graphToken) return;
    var t1 = performance.now();
    var parsed = state.parsed;
    if (!parsed || !parsed.root) return;
    var g = M.toGraph(parsed.root, { maxNodes: Number(state.config.graphMaxNodes) || 600 });
    if (window.__mark) window.__mark('graph-done');
    var tGraph = performance.now() - t1;
    graph.setData(g);
    state.graphRev = state.rev;
    el.graphHint.textContent =
      fmtNum(g.nodes.length) + ' 节点' + (g.omitted ? ' · 省略 ' + fmtNum(g.omitted) : '');

    window.__jsonlens.timing = {
      parse: state.parseMs,
      tree: tTree,
      graph: tGraph,
      total: (state.parseMs || 0) + (tGraph || 0) + (tTree || 0)
    };

    if (state.selectedPath) {
      tree.selectByPath(state.selectedPath);
      graph.setSelected(state.selectedPath);
    } else {
      updateFoot(tree.selected);
    }
  }

  /* ---------------------------------------------------------------- */
  /* 骨架屏 / 进度 / 横幅                                             */

  function showSkeleton() {
    if (el.treeHost.querySelector('.jl-skel')) return;
    var rows = [];
    var widths = [46, 62, 38, 70, 54, 44, 66, 34];
    for (var i = 0; i < 14; i++) {
      var depth = i === 0 ? 0 : i % 4 === 0 ? 2 : 1;
      rows.push(
        '<div class="jl-skel-row" style="padding-left:' +
          (8 + depth * 16) +
          'px"><i style="width:' +
          widths[i % widths.length] +
          '%"></i></div>'
      );
    }
    var box = document.createElement('div');
    box.className = 'jl-skel';
    box.setAttribute('aria-hidden', 'true');
    box.innerHTML = rows.join('');
    el.treeHost.appendChild(box);
  }

  function hideSkeleton() {
    var box = el.treeHost.querySelector('.jl-skel');
    if (box) box.remove();
  }

  function setProgress(on, ratio) {
    if (!el.prog) return;
    el.prog.hidden = !on;
    el.root.classList.toggle('is-busy', !!on);
    var bar = el.prog.firstChild;
    if (!bar) return;
    if (on && typeof ratio === 'number') {
      bar.style.width = Math.max(6, Math.min(100, Math.round(ratio * 100))) + '%';
      bar.classList.remove('indet');
    } else if (on) {
      bar.classList.add('indet');
    }
  }

  function setBusy(on, label) {
    if (el.busy) {
      el.busy.textContent = on ? label || '处理中…' : '';
      el.busy.hidden = !on;
    }
  }

  function showBanner(text, actionLabel, action) {
    state.banner = action || null;
    el.bannerT.textContent = text;
    el.banner.hidden = false;
    el.banner.classList.add('in');
    if (el.bannerRetry) el.bannerRetry.textContent = actionLabel || '重试';
  }

  function hideBanner() {
    el.banner.hidden = true;
    el.banner.classList.remove('in');
    state.banner = null;
  }

  function bindBanner() {
    el.bannerRetry.addEventListener('click', function () {
      var act = state.banner;
      hideBanner();
      if (act) act();
    });
    el.bannerClose.addEventListener('click', hideBanner);
  }

  /* ---------------------------------------------------------------- */

  function showEmpty(title, detail, actions, previewText) {
    removeEmpty();
    el.main.classList.add('is-empty');
    var box = document.createElement('div');
    box.className = 'jl-empty';
    var preview = '';
    var src = previewText || (state.text ? state.text.split(/\r?\n/).slice(0, 40).join('\n') : '');
    if (src) preview = '<pre class="jl-empty-pre">' + escapeHtml(src) + '</pre>';
    var acts = '';
    var list = actions || [];
    for (var i = 0; i < list.length; i++) {
      acts += '<button class="jl-btn" type="button" data-i="' + i + '">' + escapeHtml(list[i].label) + '</button>';
    }
    box.innerHTML =
      '<div class="jl-empty-card">' +
      '<div class="jl-empty-t">' + escapeHtml(title) + '</div>' +
      (detail ? '<div class="jl-empty-p">' + escapeHtml(detail) + '</div>' : '') +
      preview +
      (acts ? '<div class="jl-empty-acts">' + acts + '</div>' : '') +
      '<div class="jl-empty-keys">⌘K 命令面板　/ 搜索　⌘Z 撤销展开</div>' +
      '</div>';
    el.treeHost.appendChild(box);
    box.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-i]');
      if (!btn) return;
      var it = list[Number(btn.dataset.i)];
      if (it && it.run) it.run();
    });
    el.graphPane.classList.add('muted');
  }

  function removeEmpty() {
    var old = el.treeHost.querySelector('.jl-empty');
    if (old) old.remove();
    el.main.classList.remove('is-empty');
    el.graphPane.classList.remove('muted');
  }

  function escapeHtml(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function restoreTreeState() {
    var s = state.savedTree;
    state.savedTree = null;
    if (!s) return;
    if (s.query) {
      el.search.value = s.query;
      var total = tree.setQuery(s.query);
      renderSearchCount(s.query, total);
    }
    if (s.expanded && s.expanded.length) tree.applyExpandedPaths(s.expanded);
    if (s.selected) tree.selectByPath(s.selected, true);
  }

  function selectNode(node) {
    if (!node) {
      updateFoot(null);
      return;
    }
    state.selectedPath = node.path;
    updateFoot(node);
    if (state.graphRev === state.rev) graph.setSelected(node.path);
  }

  function updateFoot(node) {
    if (!node) {
      el.crumbs.textContent = '$';
      el.footMeta.textContent = '';
      return;
    }
    var path = node.path;
    // 面包屑：把路径切成段，每段都能点（含 `#n` 解码边界的高亮）
    var parts = [];
    var acc = '';
    var i = 0;
    var len = path.length;
    while (i < len) {
      var c = path[i];
      if (c === '.' && i + 1 < len) {
        parts.push(acc);
        acc = '';
        i++;
        continue;
      }
      if (c === '[') {
        var close = path.indexOf(']', i);
        if (close > i) {
          parts.push(acc);
          acc = path.slice(i, close + 1);
          i = close + 1;
          continue;
        }
      }
      acc += c;
      i++;
    }
    parts.push(acc);

    var html = '';
    var walked = '';
    for (var k = 0; k < parts.length; k++) {
      var seg = parts[k];
      if (!seg) continue;
      walked += seg;
      var label = seg.replace(/#(\d+)/g, '<span class="jl-bound">#$1</span>');
      if (k === 0) {
        html += '<span class="jl-crumb" data-path="' + escapeHtml(walked) + '">' + escapeHtml(seg) + '</span>';
      } else {
        var sep = seg.charAt(0) === '[' ? '' : '.';
        html +=
          '<span class="jl-crumb-sep">' + sep + '</span>' +
          '<span class="jl-crumb" data-path="' + escapeHtml(walked) + '">' + label + '</span>';
      }
    }
    el.crumbs.innerHTML = html;
    el.crumbs.title = path;

    var bits = [node.type];
    if (node.type === 'embedded') bits.push('JSON 字符串 ×' + (node.decodeDepth || 1));
    bits.push('深度 ' + node.depth);
    if (node.ed || node.type === 'embedded') bits.push('内嵌第 ' + (node.ed || 1) + ' 层');
    if (node.childCount) bits.push(node.childCount + ' 子节点');
    if (node.type === 'string') bits.push(fmtBytes(M.utf8Length(node.value || '')));
    el.footMeta.textContent = bits.join(' · ');
  }

  /* ---------------------------------------------------------------- */

  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'document') applyDocument(msg);
    else if (msg.type === 'document-meta') applyMeta(msg);
    else if (msg.type === 'config') {
      state.config = Object.assign({}, state.config, msg.config || {});
      if (el.optEmbed) {
        el.optEmbed.checked = state.config.parseEmbeddedStrings !== false;
        el.optDepth.value = String(state.config.maxEmbeddedDepth || 6);
      }
      reparse(false);
    } else if (msg.type === 'theme') {
      graph.refreshTheme();
    }
  });

  window.__jsonlens = {
    timing: null,
    applyDocument: applyDocument,
    setView: setView,
    openPalette: openPalette,
    search: function (q) {
      el.search.value = q;
      var total = tree.setQuery(q);
      renderSearchCount(q, total);
      return total;
    },
    undo: undoExpansion,
    dbg: function () {
      return { prefixMs: state._prefixMs, sliceLen: state._sliceLen, treeMs: state.treeMs, parseMs: state.parseMs, mark: state._mark, indexReady: !!(tree && tree.searchIndex && tree.searchIndex.ready) };
    },
    persistNow: persistNow,
    tree: function () {
      return tree;
    },
    graph: function () {
      return graph;
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

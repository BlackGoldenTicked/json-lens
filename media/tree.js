/*
 * JSON Lens — 结构树（虚拟滚动）
 * ---------------------------------------------------------------
 * 性能要点：
 *   1. 不建 path/id 索引 Map —— 节点自带 parent 指针，行下标用「先序 id」二分查找
 *   2. rows 只存节点引用（深度、子节点都在节点上），展开/折叠不再分配 N 个包装对象
 *   3. 选中只改 class，不重建 DOM（键盘连续导航从毫秒级降到微秒级）
 *   4. 搜索首次扫描后缓存小写副本，反复搜索直接命中缓存
 */
(function (global) {
  'use strict';

  var ROW_H = 24;
  var INDENT = 16;
  var CHEV =
    '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  var ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  var ESC_RE = /[&<>"]/g;
  var NEED_ESC_RE = /[&<>"]/;

  function esc(s) {
    if (typeof s !== 'string') s = s === null || s === undefined ? '' : String(s);
    // 绝大多数键值不含特殊字符：先廉价检测，命中才做替换
    if (!NEED_ESC_RE.test(s)) return s;
    return s.replace(ESC_RE, function (c) {
      return ESC_MAP[c];
    });
  }

  function fmtNum(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function clip(s, n) {
    s = String(s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function highlightText(raw, query) {
    raw = String(raw === null || raw === undefined ? '' : raw);
    if (!query) return esc(raw);
    var lower = raw.toLowerCase();
    var q = String(query).toLowerCase();
    if (lower.indexOf(q) < 0) return esc(raw);
    var out = '';
    var i = 0;
    var idx;
    var guard = 0;
    while ((idx = lower.indexOf(q, i)) >= 0 && guard++ < 40) {
      out += esc(raw.slice(i, idx)) + '<mark>' + esc(raw.slice(idx, idx + q.length)) + '</mark>';
      i = idx + q.length;
    }
    out += esc(raw.slice(i));
    return out;
  }

  function valueClass(type) {
    return 'v v-' + type;
  }

  function TreeView(host, opts) {
    this.host = host;
    this.opts = opts || {};
    this.root = null;
    /* 展开状态用 Uint8Array 存（节点 id 是连续的先序编号）：
       折叠树动辄十几万行，Set.has 在热循环里太贵 */
    this.expFlags = new Uint8Array(256);
    this.rawOpen = new Set();
    this.searchIndex = null; // 搜索索引（后台建好后交给树；不能叫 index，prototy 上有同名 getter）
    this.selected = null;
    this.query = '';
    this.matchIds = new Set();
    this.matchList = [];
    this.matchIndex = -1;
    this.rows = [];
    this.order = [];
    this._orderDirty = true;
    this._orderPartial = false;
    this._moreToBuild = false; // 「按需展开」还有尾巴没建完
    this._buildRounds = 0; // 续建轮数（兜底用）
    this.rowH = (opts && opts.rowHeight) || ROW_H;
    this._byPath = null; // path → node，只在按路径定位时惰性构建
    this._dirty = true;
    this._paintRaf = 0;
    this._selEl = null;
    this._build();
    this.setRowHeight(this.rowH);
  }

  TreeView.prototype._expAdd = function (id) {
    if (id >= this.expFlags.length) {
      var n = this.expFlags.length;
      while (n <= id) n *= 2;
      var next = new Uint8Array(n);
      next.set(this.expFlags);
      this.expFlags = next;
    }
    this.expFlags[id] = 1;
  };

  TreeView.prototype._expHas = function (id) {
    return id >= 0 && id < this.expFlags.length && this.expFlags[id] === 1;
  };

  TreeView.prototype._expDel = function (id) {
    if (id >= 0 && id < this.expFlags.length) this.expFlags[id] = 0;
  };

  TreeView.prototype._expClear = function () {
    this.expFlags = new Uint8Array(256);
  };

  TreeView.prototype._build = function () {
    var scroll = document.createElement('div');
    scroll.className = 'tv-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'tree');

    var spacer = document.createElement('div');
    spacer.className = 'tv-spacer';
    var layer = document.createElement('div');
    layer.className = 'tv-layer';

    spacer.appendChild(layer);
    scroll.appendChild(spacer);
    this.host.appendChild(scroll);

    this.scroll = scroll;
    this.spacer = spacer;
    this.layer = layer;

    var self = this;
    scroll.addEventListener('scroll', function () {
      if (self._paintRaf) return;
      self._paintRaf = requestAnimationFrame(function () {
        self._paintRaf = 0;
        self._paint();
      });
    });
    layer.addEventListener('click', function (e) {
      self._onClick(e);
    });
    layer.addEventListener('dblclick', function (e) {
      var rowEl = e.target.closest('.row');
      if (!rowEl) return;
      var row = self.rows[Number(rowEl.dataset.i)];
      if (!row) return;
      if (row.children && row.children.length) self.toggle(row);
    });
    scroll.addEventListener('keydown', function (e) {
      self._onKey(e);
    });
  };

  /* ---------------------------------------------------------------- */

  TreeView.prototype.setRoot = function (root, options) {
    var first = !this.root;
    var keep = !!(options && options.preserve) && !first;

    // 换树前先把「展开到哪儿、选中谁、滚到哪」按 path 记下来：
    // 节点的先序 id 会随内容变化漂移，path 才是稳定的身份标识
    var keepPaths = keep ? this.collectExpanded(600) : null;
    var keepSel = keep && this.selected ? this.selected.path : null;
    var keepScroll = keep ? this.scroll.scrollTop : 0;

    this.root = root;
    this._byPath = null;
    this._selEl = null;
    this.selected = null;
    this._orderDirty = true; // 换树了：先序表要重建

    if (!root) {
      this.rows = [];
      this._expClear();
      this._dirty = true;
      this._paint();
      return;
    }

    if (keepPaths && keepPaths.length) {
      this._expClear();
      this._expAdd(root.id);
      // 不建整棵树的 path 索引（大文档上是 O(n) 字符串 Map），
      // 只做一次带早退的遍历：命中即删，全部找齐就停
      var want = new Set(keepPaths);
      var st = [root];
      while (st.length) {
        var nd = st.pop();
        if (nd !== root && want.has(nd.path)) {
          if (nd.children && nd.children.length) this._expAdd(nd.id);
          want.delete(nd.path);
          if (!want.size) break;
        }
        var ch = nd.children;
        if (ch) for (var q = ch.length - 1; q >= 0; q--) st.push(ch[q]);
      }
    } else {
      this._expClear();
      this._expAdd(root.id);
      var kids = root.children || [];
      // 顶层是容器就先展开一层，打开即见内容
      if (kids.length <= 400) {
        for (var i = 0; i < kids.length; i++) {
          var k = kids[i];
          if ((k.children && k.children.length) || k.type === 'embedded') this._expAdd(k.id);
        }
      }
    }

    this._dirty = true;
    if (this.query) this.findMatches();
    this._paint();
    if (keepScroll) {
      this.scroll.scrollTop = keepScroll;
      this._paint();
    }
    if (keepSel) {
      var selStack = [this.root];
      while (selStack.length) {
        var s1 = selStack.pop();
        if (s1.path === keepSel) {
          this.select(s1);
          break;
        }
        var k1 = s1.children;
        if (k1) for (var j1 = 0; j1 < k1.length; j1++) selStack.push(k1[j1]);
      }
    }
    this._warmCache();
  };

  /* 空闲时把搜索用的小写副本预热好，用户真正敲字时就不用再等全量扫描 */
  /* 搜索用的规范化小写文本：key + 值，超长字符串只取前 2000 字符避免无谓的大对象 */
  TreeView.prototype._haystack = function (n) {
    var text = this._nodeText(n);
    if (text && text.length > 600) text = text.slice(0, 600);
    return (n.keyLabel + '\u0000' + text).toLowerCase();
  };

  TreeView.prototype._warmCache = function () {
    var self = this;
    var raf =
      typeof global.requestIdleCallback === 'function'
        ? function (fn) {
            global.requestIdleCallback(fn, { timeout: 500 });
          }
        : function (fn) {
            setTimeout(fn, 16);
          };
    if (this._warmTimer) clearTimeout(this._warmTimer);

    var root = this.root;
    var stack = root ? [root] : [];

    function slice() {
      if (self.root !== root) return; // 换了文档，本次预热作废
      // 每片只做 2000 个节点：预热是优化不是正确性，
      // 大文档上也不能拿空闲时间把主线程占满（背压）
      var budget = 2000;
      while (stack.length && budget-- > 0) {
        var n = stack.pop();
        if (n._s === undefined) n._s = self._haystack(n);
        var kids = n.children;
        if (kids) for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
      if (stack.length) raf(slice);
    }
    raf(slice);
  };

  TreeView.prototype.isOpen = function (node) {
    return this._expHas(node.id);
  };

  TreeView.prototype.toggle = function (node, force) {
    if (!node) return;
    // 容器被预算挂起时，展开 = 把它剩下的部分补建出来（按需展开）
    var pending = !!(node._deferred || node._cont);
    if (pending) JsonLensModel.materializeNode(node);
    if ((!node.children || !node.children.length) && !pending) return;
    var open = force === undefined ? !this.isOpen(node) : force;
    if (open) this._expAdd(node.id);
    else this._expDel(node.id);
    this._dirty = true;
    this._paint();
  };

  TreeView.prototype.toggleRaw = function (node) {
    if (!node || node.type !== 'embedded') return;
    if (this.rawOpen.has(node.id)) this.rawOpen.delete(node.id);
    else this.rawOpen.add(node.id);
    this._dirty = true;
    this._paint();
  };

  /* ---------------------------------------------------------------- */

  /* 先序表：整棵树的节点按先序排好。
     有了它，展开/折叠后的行表可以直接扫一遍先序表算出来
     （折叠的节点连同子树整段跳过），比每次 DFS 重新走一遍快好几倍 */
  TreeView.prototype._ensureOrder = function () {
    var root = this.root;
    if (!root) {
      this.order = [];
      this._orderPartial = false;
      this._orderDirty = false;
      return;
    }
    // 建树时顺手记的先序表：直接拿来用，不用再 DFS 一遍
    var shared = root._order;
    if (shared && shared.length) {
      this.order = shared;
      this._orderPartial = !!(root._builder && root._builder.deferred);
      this._orderDirty = false;
      return;
    }
    if (!this._orderDirty && this.order && this.order.length) return;
    this._orderDirty = false;
    var order = [];
    var stack = [root];
    var partial = false;
    while (stack.length) {
      var n = stack.pop();
      if (n._deferred) partial = true;
      order.push(n);
      var kids = n.children;
      if (kids) for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    this.order = order;
    this._orderPartial = partial;
  };

  TreeView.prototype._flattenFast = function () {
    var rows = this.rows;
    rows.length = 0;
    var order = this.order;
    var total = order.length;
    var flags = this.expFlags;
    var i = 0;
    while (i < total) {
      var node = order[i];
      rows.push(node);
      if (flags[node.id] === 1) {
        i++;
        continue;
      }
      // 折叠：整棵子树（深度更深的一段）整段跳过
      var d = node.depth;
      i++;
      while (i < total && order[i].depth > d) i++;
    }
    return rows;
  };

  TreeView.prototype._flatten = function () {
    // 复用缓冲：十几万行的树每次重绘都重新分配数组太浪费
    var rows = this.rows;
    rows.length = 0;
    var root = this.root;
    if (!root) return rows;
    this._ensureOrder();
    if (!this._orderPartial) return this._flattenFast();
    // 有「按需展开」的尾巴时先序表不完整，退回 DFS
    var stack = this._stack || (this._stack = []);
    stack.length = 0;
    stack.push(root);
    var flags = this.expFlags;
    while (stack.length) {
      var n = stack.pop();
      rows.push(n);
      // 只有展开的节点才需要读 children：
      // 没展开的容器不物化子节点，大文件因此不必一次性建完整棵树
      if (flags[n.id] !== 1) continue;
      if (n._deferred || n._cont) {
        JsonLensModel.materializeNode(n);
        this._orderDirty = true;
        // 还没建完：下一帧接着建（别在一次重绘里磨太久）
        if (n._deferred || n._cont) {
          this._buildRounds++;
          // 兜底：万一某段怎么都建不完，别把渲染循环卡死在这儿
          if (this._buildRounds < 600) this._moreToBuild = true;
        }
      }
      var kids = n.children;
      if (!kids || !kids.length) continue;
      for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return rows;
  };

  /* 先序 id 单调递增，直接在 rows 上二分，不需要 id→下标 Map。
     （按需展开时后补的节点 id 可能插在中间，二分找不到就线性兜底） */
  TreeView.prototype.rowIndexOf = function (node) {
    if (!node) return -1;
    var rows = this.rows;
    var lo = 0;
    var hi = rows.length - 1;
    var id = node.id;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      var cur = rows[mid].id;
      if (cur === id) return mid;
      if (cur < id) lo = mid + 1;
      else hi = mid - 1;
    }
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].id === id) return i;
    }
    return -1;
  };

  TreeView.prototype._paint = function () {
    if (!this.root) {
      this.layer.innerHTML = '';
      this.spacer.style.height = '0px';
      this._selEl = null;
      return;
    }
    if (this._dirty) {
      this.rows = this._flatten();
      // 按需展开还没建完 → 下一帧接着建
      var more = this._moreToBuild;
      this._moreToBuild = false;
      this._dirty = more;
    }
    var rows = this.rows;
    this.spacer.style.height = rows.length * this.rowH + 'px';

    var rowH = this.rowH;
    var top = this.scroll.scrollTop;
    var h = this.scroll.clientHeight || 600;
    var start = Math.max(0, Math.floor(top / rowH) - 6);
    var end = Math.min(rows.length, Math.ceil((top + h) / rowH) + 6);

    var parts = [];
    for (var i = start; i < end; i++) parts.push(this._rowHtml(rows[i], i));

    this.layer.style.transform = 'translateY(' + start * rowH + 'px)';
    this.layer.innerHTML = parts.join('');
    this.layer.style.height = Math.max(0, (end - start) * rowH) + 'px';
    this._selEl = null;
    this._syncSelEl();

    if (this.opts.onPaint) this.opts.onPaint(rows.length);
    // 还有「按需展开」的尾巴没建完 → 下一帧再排一次
    if (this._dirty) this._schedulePaint();
  };

  /* 只更新选中态：键盘连续导航 / 图上点选时不再重建 DOM */
  TreeView.prototype._syncSelEl = function () {
    var want = this.selected;
    var cur = this._selEl;
    if (cur && (!want || cur.dataset.id !== String(want.id))) {
      cur.classList.remove('sel');
      this._selEl = null;
      cur = null;
    }
    if (!want || cur) return;
    var el = this.layer.querySelector('.row[data-id="' + want.id + '"]');
    if (el) {
      el.classList.add('sel');
      this._selEl = el;
    }
  };

  TreeView.prototype._rowHtml = function (n, index) {
    var open = this.isOpen(n);
    var hasKids = !!(n.children && n.children.length) || !!(n._deferred || n._cont);
    var cls = 'row';
    if (n.ed > 0) cls += ' ed ed' + Math.min(n.ed, 4);
    if (n.type === 'embedded') cls += ' is-emb';
    if (open) cls += ' open';
    if (this.matchIds.has(n.id)) cls += ' hit';

    var pad = 8 + n.depth * INDENT;
    var html =
      '<div class="' +
      cls +
      '" data-i="' +
      index +
      '" data-id="' +
      n.id +
      '" style="padding-left:' +
      pad +
      'px">';

    html += '<span class="chev">' + (hasKids ? CHEV : '') + '</span>';

    if (n.depth === 0) {
      html += '<span class="key root">' + esc(n.keyLabel) + '</span><span class="colon"> = </span>';
    } else if (n.isIndex) {
      html += '<span class="idx">' + n.key + '</span><span class="colon">:</span>';
    } else {
      html += '<span class="key">' + highlightText(n.keyLabel, this.query) + '</span><span class="colon">:</span>';
    }

    if (n.type === 'embedded') {
      var inline = n.chain && n.chain[0] && n.chain[0].kind === 'inline';
      html += '<span class="pill pill-json">JSON</span>';
      if (inline) html += '<span class="pill pill-inline" title="字符串里夹带的 JSON 片段">内联</span>';
      else if ((n.decodeDepth || 1) > 1) html += '<span class="pill pill-x">×' + n.decodeDepth + '</span>';
      html +=
        '<span class="emb-sum">' +
        (inline && n.inlinePrefix ? clip(n.inlinePrefix, 26) + ' … ' : 'string → ') +
        (n.parsedKind === 'array' ? '[' + n.childCount + ']' : '{' + n.childCount + ' keys}') +
        '</span>';
      if (n.label) html += '<span class="dim">' + esc(n.label) + '</span>';
      if (this.rawOpen.has(n.id)) {
        html += '<span class="rawline">' + esc(clip(n.raw, 400)) + '</span>';
      }
      html +=
        '<span class="acts">' +
        '<button data-act="raw" title="查看原始字符串">raw</button>' +
        '<button data-act="path" title="复制 JSON 路径">path</button>' +
        '<button data-act="value" title="复制原始字符串">copy</button>' +
        '</span>';
      html += '</div>';
      return html;
    }

    if (n.type === 'object' || n.type === 'array') {
      var label = n.type === 'array' ? '[' + n.childCount + ']' : '{' + n.childCount + ' keys}';
      var empty = n.childCount === 0;
      html += '<span class="' + valueClass('container') + (empty ? ' empty' : '') + '">' + label + '</span>';
      if (n._deferred || n._cont)
        html += '<span class="warn" title="超出单次建树预算，展开时按需补建">按需</span>';
      else if (n.truncated) html += '<span class="warn">已截断</span>';
    } else if (n.type === 'string') {
      var v = n.value;
      // 长字符串：首尾都给一点（前置关键信息 + 让人确认结尾是不是自己找的那条）
      var shown = v.length > 180 ? v.slice(0, 130) + ' … ' + v.slice(-40) : v;
      var tip = v.length > 180 ? ' title="' + esc(clip(v, 800)) + '"' : '';
      html += '<span class="v v-string"' + tip + '>"' + highlightText(shown, this.query) + '"</span>';
      if (v.length > 2) {
        html +=
          '<span class="dim">' +
          (v.length > 4096 ? fmtNum(v.length) + ' 字符' : fmtBytes(JsonLensModel.utf8Length(v))) +
          '</span>';
      }
    } else if (n.type === 'number') {
      html += '<span class="v v-number">' + esc(n.value) + '</span>';
    } else if (n.type === 'boolean') {
      html += '<span class="v v-boolean">' + esc(n.value) + '</span>';
    } else {
      html += '<span class="v v-null">null</span>';
    }

    html +=
      '<span class="acts">' +
      '<button data-act="path" title="复制 JSON 路径">path</button>' +
      '<button data-act="value" title="复制值">copy</button>' +
      '</span>';
    html += '</div>';
    return html;
  };

  /* ---------------------------------------------------------------- */

  TreeView.prototype._onClick = function (e) {
    var rowEl = e.target.closest('.row');
    if (!rowEl) return;
    var row = this.rows[Number(rowEl.dataset.i)];
    if (!row) return;
    var actEl = e.target.closest('[data-act]');

    if (actEl) {
      var act = actEl.dataset.act;
      if (act === 'raw') this.toggleRaw(row);
      else if (act === 'path' && this.opts.onCopy) this.opts.onCopy(row.path, '已复制路径');
      else if (act === 'value' && this.opts.onCopy) this.opts.onCopy(this.copyValue(row), '已复制值');
      return;
    }
    if (e.target.closest('.chev')) {
      this.toggle(row);
      return;
    }
    this.select(row);
    this.scroll.focus({ preventScroll: true });
    if (this.opts.onSelect) this.opts.onSelect(row);
  };

  TreeView.prototype.copyValue = function (node) {
    if (node.type === 'embedded') return node.raw;
    if (node.type === 'object' || node.type === 'array') {
      try {
        return JSON.stringify(JsonLensModel.nodeToValue(node), null, 2);
      } catch (_) {
        return node.path;
      }
    }
    if (node.type === 'null') return 'null';
    return String(node.value);
  };

  TreeView.prototype._onKey = function (e) {
    var rows = this.rows;
    if (!rows.length) return;
    var cur = this.rowIndexOf(this.selected);
    var page = Math.max(1, Math.floor((this.scroll.clientHeight || 600) / this.rowH) - 2);
    var handled = true;
    switch (e.key) {
      case 'ArrowDown':
        this.selectIndex(Math.min(rows.length - 1, cur + 1));
        break;
      case 'ArrowUp':
        this.selectIndex(cur <= 0 ? 0 : cur - 1);
        break;
      case 'PageDown':
        this.selectIndex(Math.min(rows.length - 1, (cur < 0 ? 0 : cur) + page));
        break;
      case 'PageUp':
        this.selectIndex(Math.max(0, (cur < 0 ? 0 : cur) - page));
        break;
      case 'Home':
        this.selectIndex(0);
        break;
      case 'End':
        this.selectIndex(rows.length - 1);
        break;
      case 'ArrowRight':
        if (cur >= 0 && rows[cur].children && rows[cur].children.length) {
          if (!this.isOpen(rows[cur])) this.toggle(rows[cur], true);
          else this.selectIndex(Math.min(rows.length - 1, cur + 1));
        }
        break;
      case 'ArrowLeft':
        if (cur >= 0) {
          var node = rows[cur];
          if (this.isOpen(node) && node.children && node.children.length) this.toggle(node, false);
          else if (node.parent && node.parent.id !== this.root.id) {
            var pi = this.rowIndexOf(node.parent);
            if (pi >= 0) this.selectIndex(pi);
          }
        }
        break;
      case 'Enter':
      case ' ':
        if (cur >= 0) this.toggle(rows[cur]);
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
  };

  TreeView.prototype.selectIndex = function (i) {
    var row = this.rows[i];
    if (!row) return;
    this.select(row);
    this.ensureVisible(i);
    if (this.opts.onSelect) this.opts.onSelect(row);
  };

  TreeView.prototype.ensureVisible = function (i) {
    var top = i * this.rowH;
    var bottom = top + this.rowH;
    var before = this.scroll.scrollTop;
    var viewTop = before;
    var viewH = this.scroll.clientHeight;
    var viewBottom = viewTop + viewH;
    if (top < viewTop) this.scroll.scrollTop = top;
    else if (bottom > viewBottom - 4) this.scroll.scrollTop = bottom - viewH + 4;
    // 目标本来就在视口内：不动 DOM，只切选中 class
    if (this.scroll.scrollTop !== before) this._paint();
    else this._syncSelEl();
  };

  TreeView.prototype.select = function (node, options) {
    this.selected = node || null;
    if (this._dirty) {
      this.rows = this._flatten();
      var more = this._moreToBuild;
      this._moreToBuild = false;
      this._dirty = more;
    }
    var i = node && options !== false ? this.rowIndexOf(node) : -1;
    if (i >= 0) {
      this.ensureVisible(i); // 内部会重绘可见窗口（含 sel 同步）
    } else {
      this._syncSelEl(); // 已在可见窗口内：只切 class，不重建 DOM
    }
  };

  TreeView.prototype._ensureByPath = function () {
    if (this._byPath) return this._byPath;
    var map = new Map();
    var stack = [this.root];
    while (stack.length) {
      var n = stack.pop();
      if (!n) continue;
      if (!map.has(n.path)) map.set(n.path, n);
      var kids = n.children;
      if (kids) for (var i = 0; i < kids.length; i++) stack.push(kids[i]);
    }
    this._byPath = map;
    return map;
  };

  TreeView.prototype.selectByPath = function (path, silent) {
    if (!this.root) return false;
    // 先按路径语法直接定位（$.a.b[0].c#1）：不用建整棵树的 path Map
    var node = JsonLensModel.resolvePath(this.root, path);
    if (!node) {
      node = this._ensureByPath().get(path);
      if (!node) return false;
    }
    var p = node.parent;
    var guard = 0;
    while (p && guard++ < 500) {
      this._expAdd(p.id);
      p = p.parent;
    }
    this._dirty = true;
    this.select(node);
    if (!silent && this.opts.onSelect) this.opts.onSelect(node);
    return true;
  };

  TreeView.prototype.walk = function (visit) {
    if (!this.root) return 0;
    var stack = [this.root];
    var count = 0;
    while (stack.length) {
      var n = stack.pop();
      count++;
      if (visit(n) !== false) {
        // 被预算截断的容器：走进去之前先把它剩下的部分补建出来
        if (n._deferred) JsonLensModel.materializeNode(n);
        var kids = n.children;
        if (kids) for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    return count;
  };

  TreeView.prototype.expandAll = function (limit) {
    var max = limit || 5000;
    var count = 0;
    var clipped = false;
    var root = this.root;
    if (!root) return false;
    this._ensureOrder();
    if (!this._orderPartial) {
      // 先序表在手：直接扫一遍，不用走树
      var order = this.order;
      var flags = this.expFlags;
      for (var i = 0; i < order.length; i++) {
        var node = order[i];
        if (!node._c) continue;
        if (count >= max) {
          clipped = true;
          break;
        }
        var id = node.id;
        if (id >= flags.length) {
          this._expAdd(id);
          flags = this.expFlags;
        } else {
          flags[id] = 1;
        }
        count++;
      }
      this._dirty = true;
      this._paint();
      return clipped;
    }
    // 自己走一遍：通用 walk() 的回调 + 全量入栈在大文档上太贵，
    // 这里只把「容器」压栈（叶子没必要），并直接写展开标记
    var stack = [root];
    while (stack.length) {
      var n = stack.pop();
      if (n._deferred) JsonLensModel.materializeNode(n);
      var kids = n.children;
      if (!kids || !kids.length) continue;
      if (count >= max) {
        clipped = true;
        break;
      }
      this._expAdd(n.id);
      count++;
      // 只把容器压栈：叶子没必要进栈
      for (var i = kids.length - 1; i >= 0; i--) {
        var c = kids[i];
        if (c._c) stack.push(c);
      }
    }
    this._dirty = true;
    this._paint();
    return clipped;
  };

  TreeView.prototype.collapseAll = function () {
    this._expClear();
    if (this.root) this._expAdd(this.root.id);
    this._dirty = true;
    this._paint();
  };

  /* 行高：密度切换后保持「看的位置」不跳（按滚动比例换算） */
  TreeView.prototype.setRowHeight = function (h) {
    h = h || ROW_H;
    // 行高写进 CSS 变量：虚拟滚动按 rowH 算位置，CSS 也得用同一个值
    this.host.style.setProperty('--jl-row-h', h + 'px');
    if (h === this.rowH) return this;
    var total = this.rows.length * this.rowH;
    var ratio = total > 0 ? this.scroll.scrollTop / total : 0;
    this.rowH = h;
    this._dirty = true;
    this._paint();
    if (this.rows.length) {
      this.scroll.scrollTop = Math.round(ratio * this.rows.length * h);
      this._paint();
    }
    return this;
  };

  /* ----------------------------------------------------------------
   * 展开状态的快照 / 恢复 / 持久化
   * 运行时用 id Set（O(1) 且无字符串开销），只在「换文档 / 存盘 / 撤销」
   * 这种低频时刻才换算成 path —— 因为 path 才是跨解析稳定的身份标识。
   * ---------------------------------------------------------------- */

  TreeView.prototype.snapshotExpansion = function () {
    return {
      flags: this.expFlags.slice(),
      raw: new Set(this.rawOpen),
      sel: this.selected,
      scroll: this.scroll.scrollTop
    };
  };

  TreeView.prototype.restoreExpansion = function (snap) {
    if (!snap) return;
    if (snap.flags) {
      this.expFlags = snap.flags.slice();
    } else if (snap.ids) {
      // 兼容旧快照
      this._expClear();
      snap.ids.forEach(this._expAdd, this);
    }
    this.rawOpen = new Set(snap.raw);
    this._dirty = true;
    this._paint();
    this.scroll.scrollTop = snap.scroll;
    if (snap.sel) {
      this.select(snap.sel);
      if (this.opts.onSelect) this.opts.onSelect(snap.sel);
    } else {
      this._syncSelEl();
    }
  };

  /* 只遍历展开的分支：已折叠的大子树完全不用碰 */
  TreeView.prototype.collectExpanded = function (limit) {
    var max = limit || 400;
    var out = [];
    if (!this.root) return out;
    var flags = this.expFlags;
    var stack = [this.root];
    while (stack.length && out.length < max) {
      var n = stack.pop();
      var kids = n.children;
      if (kids && kids.length && flags[n.id] === 1) {
        out.push(n.path);
        for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    return out;
  };

  TreeView.prototype.applyExpandedPaths = function (paths) {
    if (!this.root || !paths || !paths.length) return 0;
    var map = this._ensureByPath();
    var n = 0;
    for (var i = 0; i < paths.length; i++) {
      var node = map.get(paths[i]);
      if (node && node.children && node.children.length) {
        this._expAdd(node.id);
        n++;
      }
    }
    this._dirty = true;
    this._paint();
    return n;
  };

  /* ---------------------------------------------------------------- */

  TreeView.prototype._nodeText = function (n) {
    if (n.type === 'embedded') return n.raw || '';
    if (n.type === 'string') return n.value;
    if (n.type === 'object' || n.type === 'array') return '';
    return n.value === undefined ? '' : String(n.value);
  };

  /* 外部（后台）把索引建好后交给树：之后的搜索就是一次 native indexOf */
  TreeView.prototype.setSearchIndex = function (index) {
    this.searchIndex = index || null;
    if (this.query) this.findMatches();
  };

  TreeView.prototype.findMatches = function () {
    var q = this.query.trim().toLowerCase();
    this.matchIds = new Set();
    this.matchList = [];
    this.matchIndex = -1;
    if (!q || !this.root) {
      this._dirty = true;
      return;
    }

    var matchIds = this.matchIds;
    var matchList = this.matchList;
    var hits;

    if (this.searchIndex && this.searchIndex.ready) {
      // 索引就绪：整棵树拼成大字符串，一次 native indexOf 扫完
      hits = JsonLensModel.searchIndex(this.searchIndex, q, 800);
    } else {
      // 回退：逐节点扫（小文档够快，索引还在建时也能用）
      hits = [];
      var self = this;
      this.walk(function (n) {
        if (hits.length >= 800) return false;
        var hay = n._s;
        if (hay === undefined) hay = n._s = self._haystack(n);
        if (hay.indexOf(q) >= 0) hits.push(n);
        return true;
      });
    }

    for (var i = 0; i < hits.length; i++) {
      matchIds.add(hits[i].id);
      matchList.push(hits[i]);
    }

    if (q.length >= 2) {
      var limit = Math.min(matchList.length, 300);
      for (var m = 0; m < limit; m++) this._expandAncestors(matchList[m]);
    }
    this._dirty = true;
  };

  TreeView.prototype._expandAncestors = function (node) {
    var p = node.parent;
    var guard = 0;
    while (p && guard++ < 200) {
      this._expAdd(p.id);
      p = p.parent;
    }
  };

  TreeView.prototype.setQuery = function (q) {
    this.query = q || '';
    this.findMatches();
    // 重绘放到下一帧：搜索本身要尽快把结果交出去，
    // 十几万行重排一次要好几毫秒，不该压在输入回调里
    this._schedulePaint();
    return this.matchList.length;
  };

  /* 树的结构变了（分片建树时）：重排 + 重绘 */
  TreeView.prototype.refresh = function () {
    this._byPath = null;
    this._dirty = true;
    this._paint();
  };

  TreeView.prototype._schedulePaint = function () {
    if (this._paintRaf) return;
    var self = this;
    this._paintRaf = requestAnimationFrame(function () {
      self._paintRaf = 0;
      self._paint();
    });
  };

  TreeView.prototype.nextMatch = function (dir) {
    if (!this.matchList.length) return null;
    this.matchIndex =
      (this.matchIndex + (dir === -1 ? -1 : 1) + this.matchList.length) % this.matchList.length;
    var node = this.matchList[this.matchIndex];
    this.select(node);
    if (this.opts.onSelect) this.opts.onSelect(node);
    return { index: this.matchIndex + 1, total: this.matchList.length };
  };

  TreeView.prototype.focus = function () {
    this.scroll.focus();
  };

  TreeView.prototype.destroy = function () {
    this.host.innerHTML = '';
  };

  global.JsonLensTree = TreeView;
  global.JsonLensTree.ROW_H = ROW_H;

  // 兼容旧调用：path → node 的索引改为惰性构建，只有真按路径查时才付这份钱
  Object.defineProperty(TreeView.prototype, 'index', {
    configurable: true,
    get: function () {
      return this._ensureByPath();
    }
  });
})(window);

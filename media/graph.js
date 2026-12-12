/*
 * JSON Lens — 关系图（Canvas 2D，力导向 / 树形 / 放射）
 */
(function (global) {
  'use strict';

  var TAU = Math.PI * 2;

  function GraphView(host, opts) {
    this.host = host;
    this.opts = opts || {};
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'gv-canvas';
    this.ctx = this.canvas.getContext('2d');

    this.tip = document.createElement('div');
    this.tip.className = 'gv-tip';
    this.tip.hidden = true;

    this.host.appendChild(this.canvas);
    this.host.appendChild(this.tip);

    this.nodes = [];
    this.edges = [];
    this.children = [];
    this.layout = 'force';
    this.view = { x: 0, y: 0, k: 1 };
    this.selectedId = -1;
    this.hoverId = -1;
    this.alpha = 0;
    this.dpr = Math.min(global.devicePixelRatio || 1, 2);
    this.w = 0;
    this.h = 0;
    this._dirty = true;
    this._theme = null;
    this._drag = null;
    this._moved = false;
    this._autoFit = true;
    this._frame = 0;
    this._rafOn = false;
    this._rafId = 0;
    this._itLeft = 0;
    this._itTotal = 0;
    this._grid = new Map();
    this._reduce =
      typeof global.matchMedia === 'function' && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this._lastK = -1;

    this._bind();
    this._resize();

    // 只在需要时重绘：任何 `_dirty = true` 自动排一帧，没活干就彻底停掉 rAF
    var self = this;
    var flag = true;
    Object.defineProperty(this, '_dirty', {
      configurable: true,
      get: function () {
        return flag;
      },
      set: function (v) {
        flag = v;
        if (v && self._boundLoop) self._kick();
      }
    });

    this._loop = this._loop.bind(this);
    this._boundLoop = true;
    this._kick();
  }

  GraphView.prototype._bind = function () {
    var self = this;
    var canvas = this.canvas;

    var onResize = function () {
      self._resize();
    };
    if (global.ResizeObserver) {
      new ResizeObserver(onResize).observe(this.host);
    } else {
      global.addEventListener('resize', onResize);
    }

    canvas.addEventListener(
      'wheel',
      function (e) {
        e.preventDefault();
        var rect = canvas.getBoundingClientRect();
        var mx = e.clientX - rect.left;
        var my = e.clientY - rect.top;
        self._autoFit = false;
        var factor = Math.exp(-e.deltaY * 0.0016);
        var k2 = Math.max(0.06, Math.min(4, self.view.k * factor));
        var scale = k2 / self.view.k;
        self.view.x = mx - (mx - self.view.x) * scale;
        self.view.y = my - (my - self.view.y) * scale;
        self.view.k = k2;
        self._dirty = true;
      },
      { passive: false }
    );

    canvas.addEventListener('mousedown', function (e) {
      var p = self._toWorld(e);
      var hit = self._hit(p.x, p.y);
      self._moved = false;
      if (hit >= 0) {
        self._drag = { id: hit, moved: false };
        self.alpha = Math.max(self.alpha, 0.15);
      } else {
        self._autoFit = false;
        self._drag = { id: -1, sx: e.clientX, sy: e.clientY, ox: self.view.x, oy: self.view.y };
      }
      canvas.classList.add('dragging');
    });

    global.addEventListener('mousemove', function (e) {
      var rect = canvas.getBoundingClientRect();
      var inside = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
      if (!self._drag) {
        if (!inside) {
          if (self.hoverId !== -1) {
            self.hoverId = -1;
            self._dirty = true;
          }
          self.tip.hidden = true;
          return;
        }
        var p = self._toWorld(e);
        var hit = self._hit(p.x, p.y);
        if (hit !== self.hoverId) {
          self.hoverId = hit;
          self._dirty = true;
          if (hit >= 0) self._showTip(hit, e.clientX - rect.left, e.clientY - rect.top);
          else self.tip.hidden = true;
        } else if (hit >= 0) {
          self._moveTip(e.clientX - rect.left, e.clientY - rect.top);
        }
        return;
      }

      if (self._drag.id >= 0) {
        var wp = self._toWorld(e);
        var node = self.nodes[self._drag.id];
        if (node) {
          node.x = wp.x;
          node.y = wp.y;
          node.fixed = true;
          if (self.px) {
            self.px[self._drag.id] = wp.x;
            self.py[self._drag.id] = wp.y;
            self.simFixed[self._drag.id] = 1;
          }
          self._drag.moved = true;
          self.alpha = Math.max(self.alpha, 0.08);
          self._dirty = true;
        }
      } else {
        var dx = e.clientX - self._drag.sx;
        var dy = e.clientY - self._drag.sy;
        if (Math.abs(dx) + Math.abs(dy) > 3) self._moved = true;
        self.view.x = self._drag.ox + dx;
        self.view.y = self._drag.oy + dy;
        self._dirty = true;
      }
    });

    global.addEventListener('mouseup', function () {
      if (!self._drag) return;
      var drag = self._drag;
      self._drag = null;
      canvas.classList.remove('dragging');
      if (drag.id >= 0 && !drag.moved) {
        self.selectAt(drag.id, true);
      }
    });

    canvas.addEventListener('dblclick', function (e) {
      var p = self._toWorld(e);
      var hit = self._hit(p.x, p.y);
      if (hit >= 0 && self.opts.onActivate) self.opts.onActivate(self.nodes[hit].path);
    });

    canvas.addEventListener('mouseleave', function () {
      self.tip.hidden = true;
    });
  };

  GraphView.prototype._resize = function () {
    var rect = this.host.getBoundingClientRect();
    this.w = Math.max(80, rect.width);
    this.h = Math.max(80, rect.height);
    this.dpr = Math.min(global.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.canvas.style.width = this.w + 'px';
    this.canvas.style.height = this.h + 'px';
    if (this._autoFit && this.nodes.length) this.fit();
    this._dirty = true;
  };

  GraphView.prototype._palette = function () {
    if (this._theme) return this._theme;
    var cs = global.getComputedStyle(this.host);
    var pick = function (name, fb) {
      var v = (cs.getPropertyValue(name) || '').trim();
      return v || fb;
    };
    this._theme = {
      edge: pick('--gv-edge', 'rgba(150,160,180,0.35)'),
      object: pick('--gv-object', '#6aa9ff'),
      array: pick('--gv-array', '#4fc3a1'),
      string: pick('--gv-string', '#d99a6c'),
      number: pick('--gv-number', '#9ecb8a'),
      boolean: pick('--gv-boolean', '#6fb3e0'),
      null: pick('--gv-null', '#8b8b8b'),
      embedded: pick('--gv-embedded', '#f0b429'),
      accent: pick('--gv-accent', '#4aa3ff'),
      text: pick('--gv-text', '#c8ccd4'),
      bg: pick('--jl-bg', pick('--vscode-editor-background', '#1e1e1e'))
    };
    return this._theme;
  };

  GraphView.prototype.refreshTheme = function () {
    this._theme = null;
    this._dirty = true;
  };

  /* ---------------------------------------------------------------- */

  GraphView.prototype.setData = function (graph) {
    this.nodes = (graph.nodes || []).map(function (n) {
      return Object.assign({}, n, { x: undefined, y: undefined, vx: 0, vy: 0, fixed: false });
    });
    this.edges = (graph.edges || []).slice();
    this.omitted = graph.omitted || 0;

    var children = this.nodes.map(function () {
      return [];
    });
    for (var i = 0; i < this.edges.length; i++) {
      var e = this.edges[i];
      if (children[e.source]) children[e.source].push(e.target);
    }
    this.children = children;
    this.selectedId = -1;
    this.hoverId = -1;
    this.tip.hidden = true;
    this._autoFit = true;
    this._frame = 0;
    this.applyLayout(this.layout);
  };

  GraphView.prototype.applyLayout = function (name) {
    this.layout = name || 'force';
    this._autoFit = true;
    this._frame = 0;
    if (!this.nodes.length) {
      this._dirty = true;
      return;
    }
    if (this.layout === 'tree') this._layoutTree();
    else if (this.layout === 'radial') this._layoutRadial();
    else this._layoutForce();
    // 系统要求减少动态效果：力导向直接收敛，不做连续动画
    if (this._reduce && this.layout === 'force') this.settle();
    this._dirty = true;
  };

  GraphView.prototype._layoutTree = function () {
    var nodes = this.nodes;
    var children = this.children;
    var order = 0;
    var seen = {};
    var self = this;

    function place(i, depth) {
      if (seen[i]) return nodes[i].x || 0;
      seen[i] = 1;
      var kids = children[i] || [];
      if (!kids.length) {
        nodes[i].x = order * 46;
        order++;
      } else {
        var sum = 0;
        var count = 0;
        for (var k = 0; k < kids.length; k++) {
          var cx = place(kids[k], depth + 1);
          sum += nodes[kids[k]].x;
          count++;
        }
        nodes[i].x = count ? sum / count : order++ * 46;
      }
      nodes[i].y = depth * 104;
      return nodes[i].x;
    }

    place(0, 0);
    // 兜底：未连通的节点排在最后
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].x === undefined) {
        nodes[i].x = order++ * 46;
        nodes[i].y = 0;
      }
      nodes[i].vx = 0;
      nodes[i].vy = 0;
    }
    this.alpha = 0;
    this._syncSim();
    this.fit();
    void self;
  };

  GraphView.prototype._layoutRadial = function () {
    var nodes = this.nodes;
    var children = this.children;
    var seen = {};
    var self = this;

    function leaves(i) {
      if (seen[i] !== undefined) return seen[i];
      var kids = children[i] || [];
      var total = 0;
      if (!kids.length) total = 1;
      else for (var k = 0; k < kids.length; k++) total += leaves(kids[k]);
      seen[i] = total || 1;
      return seen[i];
    }

    function place(i, a0, a1, depth) {
      var mid = (a0 + a1) / 2;
      var r = depth * 96;
      nodes[i].x = Math.cos(mid) * r;
      nodes[i].y = Math.sin(mid) * r;
      var kids = children[i] || [];
      var span = a1 - a0;
      var acc = a0;
      for (var k = 0; k < kids.length; k++) {
        var w = (leaves(kids[k]) / leaves(i)) * span;
        place(kids[k], acc, acc + w, depth + 1);
        acc += w;
      }
    }

    place(0, 0, TAU, 0);
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].x === undefined) {
        nodes[i].x = 0;
        nodes[i].y = 0;
      }
      nodes[i].vx = 0;
      nodes[i].vy = 0;
    }
    this.alpha = 0;
    this._syncSim();
    this.fit();
    void self;
  };

  GraphView.prototype._layoutForce = function () {
    var nodes = this.nodes;
    var n = nodes.length;
    var i;
    // 初始布局：按 BFS 深度排成同心圆，避免完全重合
    var perDepth = {};
    for (i = 0; i < n; i++) {
      var d = nodes[i].depth || 0;
      perDepth[d] = (perDepth[d] || 0) + 1;
      var idx = perDepth[d];
      var radius = 60 + d * 110;
      var total = Math.max(6, (this.children[nodes[i].parent] || []).length || 8);
      var angle = (idx / total) * TAU + d * 0.7;
      nodes[i].x = Math.cos(angle) * radius * (0.75 + (idx % 3) * 0.12);
      nodes[i].y = Math.sin(angle) * radius;
      nodes[i].vx = 0;
      nodes[i].vy = 0;
    }

    this._syncSim();
    this.alpha = 1;
    // 节点越多单帧越贵，迭代次数按规模收敛：大图 36 次足够铺开，小图多迭代几次更精致
    var iterations = n <= 120 ? 200 : n <= 400 ? 80 : 36;
    this._itLeft = iterations;
    this._itTotal = iterations;

    // 小图同步收敛（一次到位）；大图交给动画帧分批算，绝不阻塞界面
    if (n <= 220) {
      for (var t = 0; t < iterations; t++) this._tick();
      this._itLeft = 0;
      this.alpha = 0;
      this._frame = 0;
      this._autoFit = true;
      this.fit();
      this._dirty = true;
    } else {
      this._autoFit = true;
      this._kick();
    }
  };

  /* 有活干才排帧；空闲时不再无谓地跑 60fps */
  GraphView.prototype._kick = function () {
    if (this._rafOn) return;
    this._rafOn = true;
    this._rafId = requestAnimationFrame(this._loop);
  };

  GraphView.prototype._step = function (msBudget) {
    if (!this._itLeft) return false;
    var t0 = performance.now();
    var done = 0;
    while (this._itLeft > 0) {
      this._tick();
      this._itLeft--;
      done++;
      // 收敛了就提前收工，不把剩下的迭代白跑完
      if (this._maxSpeed < 0.4) {
        this._itLeft = 0;
        break;
      }
      if ((done & 3) === 0 && performance.now() - t0 >= msBudget) break;
    }
    this._dirty = true;
    if (this._itLeft === 0) {
      this.alpha = 0;
      this._frame = 0;
      if (this._autoFit) this.fit();
      this._dirty = true;
    }
    return true;
  };

  /* 仿真用的定长数组：位置/速度放 Float64Array，
     空间网格用「开放寻址哈希 + 计数排序」——
     全程零分配（原来的 Map + 每格一个数组，每帧都在造垃圾） */
  GraphView.prototype._allocSim = function (n) {
    var size = 1024;
    while (size < n * 2) size *= 2;
    this.px = new Float64Array(n);
    this.py = new Float64Array(n);
    this.pvx = new Float64Array(n);
    this.pvy = new Float64Array(n);
    this.simFixed = new Uint8Array(n);
    this._gx = new Int32Array(n);
    this._gy = new Int32Array(n);
    this._gslot = new Int32Array(n);
    this._gMask = size - 1;
    this._gKeys = new Int32Array(size).fill(-1);
    this._gKgx = new Int32Array(size);
    this._gKgy = new Int32Array(size);
    this._gCount = new Int32Array(size);
    this._gStart = new Int32Array(size);
    this._gCursor = new Int32Array(size);
    this._gItems = new Int32Array(n);
    this._gUsed = new Int32Array(size);
    this._gUsedN = 0;
  };

  /* 把节点对象上的坐标/速度同步进仿真数组 */
  GraphView.prototype._syncSim = function () {
    var nodes = this.nodes;
    var n = nodes.length;
    if (!this.px || this.px.length !== n) this._allocSim(n);
    for (var i = 0; i < n; i++) {
      var nd = nodes[i];
      this.px[i] = nd.x === undefined ? 0 : nd.x;
      this.py[i] = nd.y === undefined ? 0 : nd.y;
      this.pvx[i] = nd.vx || 0;
      this.pvy[i] = nd.vy || 0;
      this.simFixed[i] = nd.fixed ? 1 : 0;
    }
  };

  /* 排斥力：布局里最热的一段，单独拆成一个方法。
     ① 函数小一点，V8 才肯优化它（混在 _tick 里时冷启动慢 40%）；
     ② 按「格子对」迭代而不是按节点扫 3×3 邻域：
        邻域扫描会把同一对节点算两遍再靠 j<=i 过滤，白跑一半；
        格子对每对只算一次，物理完全等价 */
  GraphView.prototype._repulse = function (alpha) {
    var px = this.px;
    var py = this.py;
    var pvx = this.pvx;
    var pvy = this.pvy;
    var keys = this._gKeys;
    var kgx = this._gKgx;
    var kgy = this._gKgy;
    var counts = this._gCount;
    var starts = this._gStart;
    var items = this._gItems;
    var used = this._gUsed;
    var mask = this._gMask;
    var usedN = this._gUsedN;
    var cell = this._cellSize || 130;
    var cellLimit = cell * cell * 2.2;
    var repulsion = 2600;
    for (var ci = 0; ci < usedN; ci++) {
      var h0 = used[ci];
      var c0x = kgx[h0];
      var c0y = kgy[h0];
      var b0 = starts[h0];
      var b1 = b0 + counts[h0];
      // 5 个「前向」偏移：本格、右、下、右下、左下 —— 每对相邻格子只碰一次
      for (var off = 0; off < 5; off++) {
        var nx;
        var ny;
        if (off === 0) {
          nx = c0x;
          ny = c0y;
        } else if (off === 1) {
          nx = c0x + 1;
          ny = c0y;
        } else if (off === 2) {
          nx = c0x;
          ny = c0y + 1;
        } else if (off === 3) {
          nx = c0x + 1;
          ny = c0y + 1;
        } else {
          nx = c0x - 1;
          ny = c0y + 1;
        }
        var h2 = (Math.imul(nx, 0x9e3779b1) ^ Math.imul(ny, 0x85ebca77)) & mask;
        while (keys[h2] !== -1) {
          if (kgx[h2] === nx && kgy[h2] === ny) break;
          h2 = (h2 + 1) & mask;
        }
        if (keys[h2] === -1) continue;
        var s2 = starts[h2];
        var e2 = s2 + counts[h2];
        if (off === 0) {
          // 同一个格子内：两两配对
          for (var a0 = b0; a0 < b1; a0++) {
            var ia = items[a0];
            var ax = px[ia];
            var ay = py[ia];
            for (var a1 = a0 + 1; a1 < b1; a1++) {
              var ib = items[a1];
              var dx = px[ib] - ax;
              var dy = py[ib] - ay;
              var d2 = dx * dx + dy * dy;
              if (d2 > cellLimit) continue;
              if (d2 < 0.01) {
                dx = (ib % 7) * 0.07 - 0.2;
                dy = (ib % 11) * 0.05 - 0.2;
                d2 = 0.01;
              }
              var dist = Math.sqrt(d2);
              var f = (repulsion * alpha) / d2;
              var fx = (dx / dist) * f;
              var fy = (dy / dist) * f;
              pvx[ia] -= fx;
              pvy[ia] -= fy;
              pvx[ib] += fx;
              pvy[ib] += fy;
            }
          }
        } else {
          // 两个相邻格子之间：全量配对
          for (var c0 = b0; c0 < b1; c0++) {
            var ic = items[c0];
            var cxp = px[ic];
            var cyp = py[ic];
            for (var c1 = s2; c1 < e2; c1++) {
              var jd = items[c1];
              var ex = px[jd] - cxp;
              var ey = py[jd] - cyp;
              var e2d = ex * ex + ey * ey;
              if (e2d > cellLimit) continue;
              if (e2d < 0.01) {
                ex = (jd % 7) * 0.07 - 0.2;
                ey = (jd % 11) * 0.05 - 0.2;
                e2d = 0.01;
              }
              var dist2 = Math.sqrt(e2d);
              var f2 = (repulsion * alpha) / e2d;
              var fx2 = (ex / dist2) * f2;
              var fy2 = (ey / dist2) * f2;
              pvx[ic] -= fx2;
              pvy[ic] -= fy2;
              pvx[jd] += fx2;
              pvy[jd] += fy2;
            }
          }
        }
      }
    }
  };

  GraphView.prototype._tick = function () {
    var nodes = this.nodes;
    var edges = this.edges;
    var n = nodes.length;
    var alpha = this.alpha;
    var i;
    if (!this.px || this.px.length !== n) this._allocSim(n);
    var px = this.px;
    var py = this.py;
    var pvx = this.pvx;
    var pvy = this.pvy;
    var simFixed = this.simFixed;

    // --- 空间网格 ---
    // 格越小 → 每格节点越少 → 邻居对数越少（代价：布局更紧凑一点）
    var cell = this._cellSize || 130;
    var inv = 1 / cell;
    var gx = this._gx;
    var gy = this._gy;
    var gslot = this._gslot;
    var keys = this._gKeys;
    var kgx = this._gKgx;
    var kgy = this._gKgy;
    var counts = this._gCount;
    var starts = this._gStart;
    var cursor = this._gCursor;
    var items = this._gItems;
    var used = this._gUsed;
    var mask = this._gMask;
    var usedN = this._gUsedN;

    for (i = 0; i < usedN; i++) {
      var us = used[i];
      keys[us] = -1;
      counts[us] = 0;
    }
    usedN = 0; // 新的一帧从空开始（上一帧的槽位已经清理过了）
    for (i = 0; i < n; i++) {
      var cx = Math.floor(px[i] * inv);
      var cy = Math.floor(py[i] * inv);
      gx[i] = cx;
      gy[i] = cy;
      var h = (Math.imul(cx, 0x9e3779b1) ^ Math.imul(cy, 0x85ebca77)) & mask;
      while (keys[h] !== -1) {
        if (kgx[h] === cx && kgy[h] === cy) break;
        h = (h + 1) & mask;
      }
      if (keys[h] === -1) {
        keys[h] = 1;
        kgx[h] = cx;
        kgy[h] = cy;
        counts[h] = 0;
        used[usedN++] = h;
      }
      gslot[i] = h;
      counts[h]++;
    }
    this._gUsedN = usedN;

    var acc = 0;
    for (i = 0; i < usedN; i++) {
      var u2 = used[i];
      starts[u2] = acc;
      cursor[u2] = acc;
      acc += counts[u2];
    }
    for (i = 0; i < n; i++) items[cursor[gslot[i]]++] = i;

    // --- 排斥力 ---
    this._repulse(alpha);

    // --- 弹簧 ---
    var spring = 0.028;
    var rest = 78;
    for (i = 0; i < edges.length; i++) {
      var e = edges[i];
      var si = e.source;
      var ti = e.target;
      if (si === undefined || ti === undefined) continue;
      if (!nodes[si] || !nodes[ti]) continue;
      var ex = px[ti] - px[si];
      var ey = py[ti] - py[si];
      var ed = Math.sqrt(ex * ex + ey * ey) || 0.01;
      var force = (ed - rest) * spring * alpha;
      var ux = (ex / ed) * force;
      var uy = (ey / ed) * force;
      if (!simFixed[si]) {
        pvx[si] += ux;
        pvy[si] += uy;
      }
      if (!simFixed[ti]) {
        pvx[ti] -= ux;
        pvy[ti] -= uy;
      }
    }

    // --- 向心力 + 积分 ---
    var damping = 0.82;
    var maxSpeed = 0;
    for (i = 0; i < n; i++) {
      if (simFixed[i]) {
        pvx[i] = 0;
        pvy[i] = 0;
        continue;
      }
      pvx[i] -= px[i] * 0.0026 * alpha;
      pvy[i] -= py[i] * 0.0026 * alpha;
      pvx[i] *= damping;
      pvy[i] *= damping;
      var speed = Math.sqrt(pvx[i] * pvx[i] + pvy[i] * pvy[i]);
      if (speed > 26) {
        pvx[i] = (pvx[i] / speed) * 26;
        pvy[i] = (pvy[i] / speed) * 26;
        speed = 26;
      }
      if (speed > maxSpeed) maxSpeed = speed;
      px[i] += pvx[i];
      py[i] += pvy[i];
    }
    this._maxSpeed = maxSpeed;

    // 回写到节点对象（拖拽/命中测试/画布都读对象上的坐标）
    for (i = 0; i < n; i++) {
      var nd = nodes[i];
      nd.vx = pvx[i];
      nd.vy = pvy[i];
      nd.x = px[i];
      nd.y = py[i];
    }

    this.alpha *= 0.972;
    if (this.alpha < 0.006) this.alpha = 0;
    this._frame++;
    this._dirty = true;
  };

  /* 标签的候选位置：下 → 上 → 右 → 左（世界坐标） */
  GraphView.prototype._labelOffsets = function (tw, rr, lh, k) {
    return [
      { x: -tw / 2, y: rr + 5 / k, w: tw, h: lh },
      { x: -tw / 2, y: -rr - 5 / k - lh, w: tw, h: lh },
      { x: rr + 4 / k, y: -lh / 2, w: tw, h: lh },
      { x: -rr - 4 / k - tw, y: -lh / 2, w: tw, h: lh }
    ];
  };

  GraphView.prototype._radius = function (node) {
    if (node.type === 'embedded') return 7.5;
    if (node.type === 'object') return 5.5 + Math.min(6, Math.log2((node.childCount || 0) + 1) * 1.6);
    if (node.type === 'array') return 5.5 + Math.min(6, Math.log2((node.childCount || 0) + 1) * 1.4);
    return 3.4;
  };

  GraphView.prototype._color = function (node) {
    var p = this._palette();
    if (node.type === 'embedded') return p.embedded;
    var c = p[node.type];
    return c || p.text;
  };

  GraphView.prototype._loop = function () {
    this._rafOn = false;
    var busy = false;

    // 布局未收敛：按 6ms 预算切片推进，界面始终可响应
    if (this._itLeft > 0) {
      busy = this._step(6);
    } else if (this.alpha > 0 && this.nodes.length) {
      this._tick();
      this._dirty = true;
      busy = this.alpha > 0;
    }

    if (this._dirty) {
      this._dirty = false;
      this._draw();
    }
    if (busy) this._kick();
  };

  GraphView.prototype._draw = function () {
    var ctx = this.ctx;
    var w = this.w;
    var h = this.h;
    var k = this.view.k;
    var p = this._palette();

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.save();
    ctx.translate(this.view.x, this.view.y);
    ctx.scale(k, k);

    var i;
    var nodes = this.nodes;

    // 边：按样式分两批画，避免每条边都切换 strokeStyle / lineDash
    var solid = null;
    var dashed = null;
    for (i = 0; i < this.edges.length; i++) {
      var e = this.edges[i];
      var s = nodes[e.source];
      var t = nodes[e.target];
      if (!s || !t) continue;
      if (e.ed > 0) {
        (dashed || (dashed = [])).push(s, t);
      } else {
        (solid || (solid = [])).push(s, t);
      }
    }
    if (solid) {
      ctx.strokeStyle = p.edge;
      ctx.globalAlpha = 0.62;
      ctx.setLineDash([]);
      ctx.lineWidth = 1 / k;
      ctx.beginPath();
      for (i = 0; i < solid.length; i += 2) {
        ctx.moveTo(solid[i].x, solid[i].y);
        ctx.lineTo(solid[i + 1].x, solid[i + 1].y);
      }
      ctx.stroke();
    }
    if (dashed) {
      ctx.strokeStyle = p.embedded;
      ctx.globalAlpha = 0.5;
      ctx.setLineDash([4 / k, 3 / k]);
      ctx.lineWidth = 1.3 / k;
      ctx.beginPath();
      for (i = 0; i < dashed.length; i += 2) {
        ctx.moveTo(dashed[i].x, dashed[i].y);
        ctx.lineTo(dashed[i + 1].x, dashed[i + 1].y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);

    // 节点
    for (i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var r = this._radius(n);
      var color = this._color(n);

      if (n.type === 'embedded') {
        ctx.beginPath();
        ctx.setLineDash([3 / k, 3 / k]);
        ctx.strokeStyle = p.embedded;
        ctx.lineWidth = 1.4 / k;
        ctx.globalAlpha = 0.85;
        ctx.arc(n.x, n.y, r + 4 / k, 0, TAU);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }

      ctx.beginPath();
      if (n.type === 'object' || n.type === 'array') {
        ctx.arc(n.x, n.y, r, 0, TAU);
      } else if (n.type === 'embedded') {
        ctx.arc(n.x, n.y, r, 0, TAU);
      } else {
        var half = r;
        ctx.rect(n.x - half, n.y - half, half * 2, half * 2);
      }
      ctx.fillStyle = color;
      // 叶子节点画得更淡更小：没有标签的小方块最容易显得杂乱
      var leaf = n.type !== 'object' && n.type !== 'array' && n.type !== 'embedded';
      ctx.globalAlpha = n.type === 'null' ? 0.4 : leaf ? 0.55 : 0.92;
      ctx.fill();
      ctx.globalAlpha = 1;

      if (n.id === this.selectedId) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 5 / k, 0, TAU);
        ctx.strokeStyle = p.accent;
        ctx.lineWidth = 2 / k;
        ctx.stroke();
      } else if (n.id === this.hoverId) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 4 / k, 0, TAU);
        ctx.strokeStyle = p.text;
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = 1.4 / k;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    // 标签：按重要性挑选 + 互相避让，避免糊成一团
    if (k > 0.28) {
      var showAll = nodes.length <= 34;
      ctx.font = 10.5 / k + 'px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 3 / k;
      ctx.strokeStyle = p.bg;
      ctx.fillStyle = p.text;
      ctx.globalAlpha = Math.min(1, (k - 0.22) * 2);

      // 重要性排序：选中/悬停 > 内嵌 JSON > 容器（子节点多的更重要） > 叶子
      var cands = [];
      for (i = 0; i < nodes.length; i++) {
        var nd2 = nodes[i];
        var isBox = nd2.type === 'object' || nd2.type === 'array' || nd2.type === 'embedded';
        var picked = nd2.id === this.selectedId || nd2.id === this.hoverId;
        if (!(showAll || isBox || picked)) continue;
        if (k < 0.42 && !isBox && !picked) continue;
        var score = picked ? 100000 : 0;
        if (nd2.type === 'embedded') score += 5000;
        if (isBox) score += 1000 + Math.min(900, (nd2.childCount || 0) * 4);
        cands.push({ n: nd2, s: score });
      }
      cands.sort(function (a, b) {
        return b.s - a.s;
      });

      // 贪心放置：先放重要的，位置冲突就换一边（下 → 上 → 右 → 左）
      var placed = [];
      var maxLabels = 70;
      var maxCand = 160; // 只考察最重要的这些（measureText 不便宜）
      var lh = 12 / k;
      var cLimit = Math.min(cands.length, maxCand);
      for (var c = 0; c < cLimit && placed.length < maxLabels; c++) {
        var nn = cands[c].n;
        var label = nn.label;
        if (label.length > 18) label = label.slice(0, 17) + '…';
        // 文字宽度缓存（世界坐标下与缩放无关）：measureText 很贵，别每帧都量
        var tw = nn._lw;
        if (tw === undefined) {
          tw = ctx.measureText(label).width / k;
          nn._lw = tw;
        }
        var rr = this._radius(nn);
        var offs = this._labelOffsets(tw, rr, lh, k);
        for (var p = 0; p < offs.length; p++) {
          var box = offs[p];
          box.x += nn.x; // 候选位置是相对节点的偏移，这里换算成世界坐标
          box.y += nn.y;
          if (box.w === undefined) box.w = tw;
          if (box.h === undefined) box.h = lh;
          var hitAny = false;
          for (var q = 0; q < placed.length; q++) {
            var b = placed[q];
            if (box.x < b.x + b.w && box.x + box.w > b.x && box.y < b.y + b.h && box.y + box.h > b.y) {
              hitAny = true;
              break;
            }
          }
          if (hitAny) continue;
          placed.push(box);
          ctx.strokeText(label, box.x + box.w / 2, box.y);
          ctx.fillText(label, box.x + box.w / 2, box.y);
          break;
        }
      }
      ctx.globalAlpha = 1;
    }

    ctx.restore();

    if (this.opts.onView && this._lastK !== this.view.k) {
      this._lastK = this.view.k;
      this.opts.onView(this.view.k);
    }
  };

  /* ---------------------------------------------------------------- */

  GraphView.prototype.fit = function () {
    var nodes = this.nodes;
    if (!nodes.length) return;
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    var i;
    for (i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.x === undefined) continue;
      minX = Math.min(minX, n.x);
      maxX = Math.max(maxX, n.x);
      minY = Math.min(minY, n.y);
      maxY = Math.max(maxY, n.y);
    }
    if (!isFinite(minX)) return;
    var pad = 40;
    var bw = Math.max(1, maxX - minX) + pad * 2;
    var bh = Math.max(1, maxY - minY) + pad * 2;
    var k = Math.min(this.w / bw, this.h / bh, 2.2);
    k = Math.max(0.06, k);
    this.view.k = k;
    this.view.x = this.w / 2 - ((minX + maxX) / 2) * k;
    this.view.y = this.h / 2 - ((minY + maxY) / 2) * k;
    this._dirty = true;
  };

  GraphView.prototype._toWorld = function (e) {
    var rect = this.canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left - this.view.x) / this.view.k,
      y: (e.clientY - rect.top - this.view.y) / this.view.k
    };
  };

  GraphView.prototype._hit = function (x, y) {
    var best = -1;
    var bestD = Infinity;
    for (var i = 0; i < this.nodes.length; i++) {
      var n = this.nodes[i];
      if (n.x === undefined) continue;
      var r = this._radius(n) + 6 / this.view.k;
      var dx = n.x - x;
      var dy = n.y - y;
      var d = dx * dx + dy * dy;
      if (d < r * r && d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };

  GraphView.prototype._showTip = function (idx, sx, sy) {
    var n = this.nodes[idx];
    if (!n) return;
    var kind = n.type === 'embedded' ? 'JSON 字符串 ×' + n.decodeDepth : n.type;
    this.tip.innerHTML =
      '<div class="gv-tip-k">' +
      escapeHtml(n.label) +
      '</div><div class="gv-tip-p">' +
      escapeHtml(n.path) +
      '</div><div class="gv-tip-m">' +
      escapeHtml(kind + (n.childCount ? ' · ' + n.childCount + ' 子节点' : '')) +
      '</div>';
    this.tip.hidden = false;
    this._moveTip(sx, sy);
  };

  GraphView.prototype._moveTip = function (sx, sy) {
    var tw = this.tip.offsetWidth;
    var th = this.tip.offsetHeight;
    var x = sx + 14;
    var y = sy + 14;
    if (x + tw > this.w - 8) x = sx - tw - 12;
    if (y + th > this.h - 8) y = sy - th - 12;
    this.tip.style.transform = 'translate(' + Math.max(4, x) + 'px,' + Math.max(4, y) + 'px)';
  };

  function escapeHtml(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  GraphView.prototype.selectAt = function (idx, notify) {
    this.selectedId = idx;
    this._dirty = true;
    if (notify && idx >= 0 && this.opts.onSelect) this.opts.onSelect(this.nodes[idx].path);
  };

  GraphView.prototype.setSelected = function (path) {
    if (!path) {
      this.selectedId = -1;
      this._dirty = true;
      return;
    }
    for (var i = 0; i < this.nodes.length; i++) {
      if (this.nodes[i].path === path) {
        this.selectedId = i;
        this._dirty = true;
        return;
      }
    }
    this.selectedId = -1;
    this._dirty = true;
  };

  GraphView.prototype.focusPath = function (path) {
    for (var i = 0; i < this.nodes.length; i++) {
      var n = this.nodes[i];
      if (n.path !== path) continue;
      this.selectedId = i;
      var k = Math.max(this.view.k, 0.85);
      this.view.k = k;
      this.view.x = this.w / 2 - n.x * k;
      this.view.y = this.h / 2 - n.y * k;
      this._dirty = true;
      return true;
    }
    return false;
  };

  GraphView.prototype.zoomBy = function (factor) {
    var k2 = Math.max(0.06, Math.min(4, this.view.k * factor));
    var cx = this.w / 2;
    var cy = this.h / 2;
    var scale = k2 / this.view.k;
    this.view.x = cx - (cx - this.view.x) * scale;
    this.view.y = cy - (cy - this.view.y) * scale;
    this.view.k = k2;
    this._dirty = true;
  };

  /* 把还没算完的迭代一次性跑完（导出 PNG / 测试用） */
  GraphView.prototype.settle = function () {
    this._settleIters = 0;
    if (this._itLeft > 0) {
      var used = 0;
      while (this._itLeft > 0) {
        this._tick();
        this._itLeft--;
        used++;
        if (this._maxSpeed < 0.4) break;
      }
      this._itLeft = 0;
      this.alpha = 0;
      this._frame = 0;
      if (this._autoFit) this.fit();
      this._dirty = true;
      this._settleIters = used;
    }
    return this;
  };

  GraphView.prototype.exportPng = function () {
    this.settle();
    this._draw();
    return this.canvas.toDataURL('image/png');
  };

  GraphView.prototype.resize = function () {
    this._resize();
  };

  global.JsonLensGraph = GraphView;
})(window);

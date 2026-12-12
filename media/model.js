/*
 * JSON Lens — core model
 * ---------------------------------------------------------------
 * 纯函数解析层，同时被 Webview (window.JsonLensModel) 与 Node 测试
 * (module.exports) 使用。负责：
 *   1. 解析 JSON / JSONL / 文本文件
 *   2. 递归识别「字符串里的 JSON」并展开成子节点（可多层、可双重编码）
 *   3. 在纯文本中定位 JSON 片段
 *   4. 生成关系图数据
 */
(function (global, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    global.JsonLensModel = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULTS = {
    parseEmbeddedStrings: true,
    maxEmbeddedDepth: 6,
    maxChain: 5,
    maxNodes: 400000,
    maxDepth: 80,
    maxJsonBlocks: 200,
    maxScanChars: 2000000
  };

  var IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  var ASCII_ONLY = /^[\x00-\x7f]*$/;
  var ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

  function typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    return typeof v;
  }

  /* 字节数：纯 ASCII（绝大多数 JSON）直接取长度，非 ASCII 交给原生编码器 */
  function utf8Length(str) {
    if (typeof str !== 'string') return 0;
    if (str.length === 0) return 0;
    if (ASCII_ONLY.test(str)) return str.length;
    if (ENCODER) return ENCODER.encode(str).length;
    var n = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) {
        n += 4;
        i++;
      } else n += 3;
    }
    return n;
  }

  function tryJSON(text) {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  }

  /* 统计换行数：用 indexOf 让引擎在 C++ 层扫，别逐字符 charCodeAt */
  function countNewlines(text, end) {
    var limit = Math.min(end === undefined ? text.length : end, text.length);
    var n = 0;
    var i = text.indexOf('\n');
    while (i !== -1 && i < limit) {
      n++;
      i = text.indexOf('\n', i + 1);
    }
    return n;
  }

  /* 预先算出每行起始位置，供「第 N 行」查询用 O(log n) 二分，避免按块重复全量扫描 */
  function lineStarts(text) {
    var starts = [0];
    var i = text.indexOf('\n');
    while (i !== -1) {
      starts.push(i + 1);
      i = text.indexOf('\n', i + 1);
    }
    return starts;
  }

  function lineAt(starts, pos) {
    var lo = 0;
    var hi = starts.length - 1;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  /* 从 start（必须是 { 或 [）开始做括号配对，返回闭合位置下标，失败 -1 */
  function matchBracket(text, start) {
    var inStr = false;
    var escaped = false;
    var depth = 0;
    var len = text.length;
    for (var i = start; i < len; i++) {
      var c = text.charCodeAt(i);
      if (inStr) {
        if (escaped) escaped = false;
        else if (c === 92) escaped = true;
        else if (c === 34) inStr = false;
        continue;
      }
      if (c === 34) {
        inStr = true;
        continue;
      }
      if (c === 123 || c === 91) depth++;
      else if (c === 125 || c === 93) {
        depth--;
        if (depth === 0) return i;
        if (depth < 0) return -1;
      }
    }
    return -1;
  }

  /* 在 text 中找出所有能成功解析成对象/数组的 JSON 片段 */
  function extractJsonBlocks(text, limit) {
    var max = limit || DEFAULTS.maxJsonBlocks;
    var scan = text.length > DEFAULTS.maxScanChars ? text.slice(0, DEFAULTS.maxScanChars) : text;
    var blocks = [];
    var tried = 0;
    var len = scan.length;
    var i = 0;

    while (i < len && blocks.length < max && tried < 4000) {
      // 用 indexOf 找候选起点（原生扫描），比逐字符比较快一个量级
      var b1 = scan.indexOf('{', i);
      var b2 = scan.indexOf('[', i);
      var opener;
      if (b1 < 0) opener = b2;
      else if (b2 < 0) opener = b1;
      else opener = b1 < b2 ? b1 : b2;
      if (opener < 0) break;

      var end = matchBracket(scan, opener);
      if (end < 0) {
        i = opener + 1;
        tried++;
        continue;
      }
      var raw = scan.slice(opener, end + 1);
      if (raw.length >= 2 && raw.length <= 800000) {
        tried++;
        var looksJson = /"[^"\\]*"\s*:/.test(raw) || (raw.charCodeAt(0) === 91 && raw.indexOf(',') > 0);
        if (looksJson) {
          var parsed = tryJSON(raw);
          if (parsed.ok && parsed.value !== null && typeof parsed.value === 'object') {
            blocks.push({ start: opener, end: end + 1, raw: raw, value: parsed.value });
            i = end + 1;
            continue;
          }
        }
      }
      i = opener + 1;
    }
    return blocks;
  }

  /* 从字符串中提取第一个 JSON 片段（用于 "日志前缀 {...} 后缀" 这类） */
  function findInlineBlock(text) {
    var len = text.length > DEFAULTS.maxScanChars ? DEFAULTS.maxScanChars : text.length;
    var i = 0;
    while (i < len) {
      var b1 = text.indexOf('{', i);
      var b2 = text.indexOf('[', i);
      if (b1 < 0) i = b2;
      else if (b2 < 0) i = b1;
      else i = b1 < b2 ? b1 : b2;
      if (i < 0 || i >= len) break;
      var end = matchBracket(text, i);
      if (end < 0) {
        i++;
        continue;
      }
      var raw = text.slice(i, end + 1);
      if (raw.length >= 2 && raw.length <= 800000) {
        var parsed = tryJSON(raw);
        if (parsed.ok && parsed.value !== null && typeof parsed.value === 'object') {
          return { start: i, end: end + 1, text: raw, value: parsed.value };
        }
      }
      i++;
    }
    return null;
  }

  /* 判断一个字符串值能否被解析成 JSON（含多重编码），并返回解码链 */
  function resolveEmbedded(value, ed, opts) {
    if (!opts.parseEmbeddedStrings) return null;
    if (typeof value !== 'string') return null;
    if (value.length < 2 || value.length > 4000000) return null;
    if (ed >= opts.maxEmbeddedDepth) return null;

    // 快速拒绝：不含 { 或 [ 的字符串绝无可能内嵌 JSON 对象（这里不做 trim，省一次分配）
    var hasBrace = value.indexOf('{') >= 0;
    var hasBracket = !hasBrace && value.indexOf('[') >= 0;
    if (!hasBrace && !hasBracket && value.charCodeAt(0) !== 34) return null;

    var cur = value;
    var chain = [];
    var guard = 0;

    while (guard++ < opts.maxChain) {
      var t = cur.length > 0 && (cur.charCodeAt(0) <= 32 || cur.charCodeAt(cur.length - 1) <= 32) ? cur.trim() : cur;
      if (t.length < 2) break;
      var first = t.charCodeAt(0);
      var last = t.charCodeAt(t.length - 1);
      var whole = (first === 123 && last === 125) || (first === 91 && last === 93);
      // 双重编码：值本身就是一个带引号的 JSON 字符串字面量，如 "\"{\\\"a\\\":1}\""
      var quoted = first === 34 && last === 34 && t.length > 1;

      if (whole || quoted) {
        var r = tryJSON(t);
        if (!r.ok) break;
        if (typeof r.value === 'string') {
          chain.push({ kind: 'string', text: cur });
          cur = r.value;
          continue;
        }
        if (r.value && typeof r.value === 'object') {
          chain.push({ kind: 'json', text: cur });
          return { value: r.value, chain: chain, raw: value };
        }
        break;
      }

      // 字符串里夹着 JSON 片段（例如日志行）
      var inline = findInlineBlock(cur);
      if (!inline) break;
      chain.push({
        kind: 'inline',
        text: inline.text,
        prefix: cur.slice(0, inline.start),
        suffix: cur.slice(inline.end),
        raw: cur
      });
      return { value: inline.value, chain: chain, raw: value, prefix: inline.text ? cur.slice(0, inline.start) : '', suffix: cur.slice(inline.end) };
    }
    return null;
  }

  /* 路径片段：手写标识符判断，避免每个键都过一次正则 */
  function isIdent(key) {
    if (!key.length) return false;
    var c = key.charCodeAt(0);
    var ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
    if (!ok) return false;
    for (var i = 1; i < key.length; i++) {
      c = key.charCodeAt(i);
      if (
        (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) ||
        c === 95 || c === 36
      ) continue;
      return false;
    }
    return true;
  }

  function childPath(base, key, isIndex) {
    if (isIndex) return base + '[' + key + ']';
    return base + (isIdent(key) ? '.' + key : '[' + JSON.stringify(key) + ']');
  }

  /* ------------------------------------------------------------------ */
  /* Builder                                                             */
  /* ------------------------------------------------------------------ */

  function Builder(opts) {
    this.opts = opts;
    this.nextId = 1;
    this.stats = {
      nodes: 0,
      embedded: 0,
      strings: 0,
      containers: 0,
      maxDepth: 0,
      truncated: false,
      chars: 0
    };
    /* 迭代建树用的显式栈：每层一个「待填充的容器」。
       好处有两个：① 能按时间预算切片（大文件不再一次卡住主线程）
       ② 不受调用栈深度限制 */
    this.stack = [];
    this.free = [];
    this.done = false;
    this.rootNode = null; // 注意：不能叫 root，会盖掉同名原型方法
    this.ignoreBudget = false;
    /* 建树顺序本来就是先序 ⇒ 顺手记一份先序表，
       树就不用再自己 DFS 一遍算行号了 */
    this.order = [];
    this.deferred = false;
    /* 按需续建的状态：cont = { owner: 发起展开的容器, frames: 没建完的帧链 }
       frames 挂在 builder 上而不是节点上，这样中途被切开的中间容器
       也能靠 node._cont 找回同一条续建链 */
    this.cont = null;
    this.contNodes = null;
  }

  function defaultNow() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  /* 节点 id 与先序编号一致（base 先于子节点创建），父指针在建树时直接挂上，
     上层就不用再为「找父节点 / 算行号」额外建 Map 或跑第二遍 */
  Builder.prototype.base = function (key, isIndex, path, depth, ed, parent) {
    this.stats.nodes++;
    if (depth > this.stats.maxDepth) this.stats.maxDepth = depth;
    return {
      id: this.nextId++,
      key: key,
      keyLabel: typeof key === 'string' ? key : String(key),
      isIndex: !!isIndex,
      path: path,
      depth: depth,
      ed: ed || 0,
      parent: parent || null,
      type: 'null',
      childCount: 0,
      children: null,
      truncated: false,
      _c: false
    };
  };

  /* 只建节点外壳，子节点留给帧来填（这样才能按时间切片推进） */
  Builder.prototype.make = function (key, isIndex, path, value, depth, ed, parent) {
    var node = this.base(key, isIndex, path, depth, ed, parent);
    var t = typeOf(value);
    var opts = this.opts;

    if (t === 'object' || t === 'array') {
      node.type = t;
      node.children = [];
      node._c = true;
      this.stats.containers++;
      return node;
    }

    if (t === 'string') {
      this.stats.strings++;
      node.type = 'string';
      node.value = value;
      node.chars = value.length;
      var emb = resolveEmbedded(value, ed, opts);
      if (emb) {
        node.type = 'embedded';
        node.raw = emb.raw;
        node.chain = emb.chain;
        node.decodeDepth = emb.chain.length;
        node.parsedKind = typeOf(emb.value);
        node.inlinePrefix = emb.prefix || '';
        node.inlineSuffix = emb.suffix || '';
        this.stats.embedded++;
        // `#n` 标记「这里是第 n 层 JSON 字符串解码边界」
        node._emb = emb.value;
        node._embPath = path + '#' + node.decodeDepth;
        node.children = [];
        node._c = true;
      }
      return node;
    }

    node.type = t; // number | boolean | null
    node.value = value;
    return node;
  };

  /* 压入一个待填充的容器帧（帧对象回收复用：几十万容器也不额外分配） */
  Builder.prototype.push = function (node, value, path, depth, ed) {
    var t = typeOf(value);
    var keys = null;
    var n;
    if (t === 'array') {
      n = value.length;
    } else {
      keys = Object.keys(value);
      n = keys.length;
    }
    node.childCount = n;
    if (depth >= this.opts.maxDepth) {
      node.truncated = true;
      this.stats.truncated = true;
      return false;
    }
    var fr = this.free.pop();
    if (!fr) {
      fr = { node: null, value: null, keys: null, n: 0, i: 0, path: '', depth: 0, ed: 0 };
    }
    fr.node = node;
    fr.value = value;
    fr.keys = keys;
    fr.n = n;
    fr.i = 0;
    fr.path = path;
    fr.depth = depth;
    fr.ed = ed;
    this.stack.push(fr);
    return true;
  };

  /* 推进建树：最多推进到 deadline（毫秒时间戳）。返回 true = 建完。
     先序创建 ⇒ 节点 id 仍然是先序编号，树里的二分查找照常可用 */
  Builder.prototype.advance = function (deadline, now, maxNodes) {
    var opts = this.opts;
    var clock = now || defaultNow;
    var timed = deadline !== undefined;
    var budget = maxNodes || 0;
    var made = 0;
    var tick = 0;
    var stack = this.stack;
    var free = this.free;
    var self = this;
    // 帧放在局部变量里，热点循环里的字段也提到局部：
    // 这样每建一个节点只碰一次堆对象，而不是每轮都去栈顶取属性
    var fr = stack.length ? stack[stack.length - 1] : null;
    while (fr) {
      var idx = fr.i;
      var n = fr.n;
      var fKeys = fr.keys;
      var fValue = fr.value;
      var fPath = fr.path;
      var fDepth = fr.depth;
      var fEd = fr.ed;
      var fNode = fr.node;
      var fKids = fNode.children;
      var descend = false;
      while (idx < n) {
        // 每 512 个节点看一次时钟：逐节点读 performance.now() 本身就很贵
        if (timed && (++tick & 511) === 0 && clock() >= deadline) {
          fr.i = idx;
          return false;
        }
        var key, isIndex, childValue, subPath;
        if (fKeys) {
          key = fKeys[idx];
          isIndex = false;
          childValue = fValue[key];
          subPath = childPath(fPath, key, false);
        } else {
          key = idx;
          isIndex = true;
          childValue = fValue[idx];
          subPath = fPath + '[' + idx + ']';
        }

        if (!self.ignoreBudget && self.stats.nodes >= opts.maxNodes) {
          // 预算用尽：不再「丢弃」后面的内容，而是把剩余部分挂成按需展开，
          // 用户手动展开这个节点时再接着建 ⇒ 大文件也能一路看到底
          fNode.truncated = true;
          self.stats.truncated = true;
          fNode._deferred = {
            value: fValue,
            keys: fKeys,
            i: idx,
            n: n,
            path: fPath,
            depth: fDepth,
            ed: fEd,
            builder: self
          };
          self.deferred = true;
          idx = n;
          break;
        }

        var child = self.make(key, isIndex, subPath, childValue, fDepth + 1, fEd, fNode);
        fKids.push(child);
        if (!self.deferred) self.order.push(child);
        idx++;
        made++;

        var cv = childValue;
        var cpath = subPath;
        var ced = fEd;
        var isContainer = false;
        if (child.type === 'embedded') {
          cv = child._emb;
          cpath = child._embPath;
          ced = fEd + 1;
          isContainer = true;
        } else if (child.type === 'object' || child.type === 'array') {
          isContainer = true;
        }
        if (isContainer) {
          // 要下钻：先把当前帧的位置存好，再压新帧
          fr.i = idx;
          self.push(child, cv, cpath, fDepth + 1, ced);
        }
        // 按「建了多少节点」切片：无头环境下 performance.now() 在任务内是冻结的，
        // 靠时间切片会退化成一次跑完，反而制造超长任务。
        // 注意：必须在压帧之后判断，否则容器的子节点会被漏掉
        if (budget && made >= budget) {
          if (!isContainer) fr.i = idx;
          return false;
        }
        if (isContainer) {
          descend = true;
          break;
        }
      }
      if (descend) {
        fr = stack[stack.length - 1];
        continue;
      }
      fr.i = idx;
      stack.pop();
      free.push(fr);
      fr = stack.length ? stack[stack.length - 1] : null;
    }
    this.done = true;
    return true;
  };

  /* 一次性建完 */
  Builder.prototype.run = function () {
    this.advance(undefined, defaultNow);
    return this.rootNode;
  };

  /* 续建「按需展开」挂起的那一段（用户手动展开时调用）。
     一轮可能只建了一部分：没建完的帧链收回 cont.frames，
     下次展开接着建 —— 既不丢内容，也不会一次卡住主线程 */
  Builder.prototype.resume = function (node, deadline, now) {
    var d = node && node._deferred;
    if (!d) return true;
    node._deferred = null;
    var frames;
    if (d.frames && d.frames.length) {
      frames = d.frames;
    } else {
      var fr = this.free.pop();
      if (!fr) fr = { node: null, value: null, keys: null, n: 0, i: 0, path: '', depth: 0, ed: 0 };
      fr.node = node;
      fr.value = d.value;
      fr.keys = d.keys;
      fr.n = d.n;
      fr.i = d.i;
      fr.path = d.path;
      fr.depth = d.depth;
      fr.ed = d.ed;
      frames = [fr];
    }
    this.cont = { owner: node, frames: frames };
    return this.drain(deadline, now);
  };

  /* 把续建帧链挂回栈上继续跑；没跑完就把剩下的帧收回来，等下一轮 */
  Builder.prototype.drain = function (deadline, now) {
    var c = this.cont;
    if (!c) return true;
    // 栈是后进先出：倒序压回去，最上面的还是最深的那一帧
    for (var k = c.frames.length - 1; k >= 0; k--) this.stack.push(c.frames[k]);
    c.frames.length = 0;
    var done = this.advance(deadline, now);
    if (done) {
      this.cont = null;
      this.clearContMarks();
      return true;
    }
    // 没建完：解析栈此时只剩这次续建的帧，全部收回来
    var left = this.takeAll();
    c.frames = left;
    for (var m = 0; m < left.length; m++) {
      var nn = left[m].node;
      // 链上的每个容器都还缺孩子：标一下，用户展开它们时也会继续建
      if (nn && !nn._cont) { nn._cont = this; this.markCont(nn); }
    }
    c.owner._deferred = { builder: this, frames: left };
    return false;
  };

  Builder.prototype.takeAll = function () {
    var out = [];
    while (this.stack.length) out.push(this.stack.pop());
    return out;
  };

  Builder.prototype.markCont = function (node) {
    if (!this.contNodes) this.contNodes = [];
    this.contNodes.push(node);
  };

  Builder.prototype.clearContMarks = function () {
    if (!this.contNodes) return;
    for (var i = 0; i < this.contNodes.length; i++) this.contNodes[i]._cont = null;
    this.contNodes.length = 0;
  };

  Builder.prototype.root = function (value, label) {
    var node = this.make(label || 'root', false, '$', value, 0, 0, null);
    this.rootNode = node;
    this.order.push(node);
    node._order = this.order;
    node._builder = this;
    var t = typeOf(value);
    if (t === 'object' || t === 'array') this.push(node, value, '$', 0, 0);
    return node;
  };

  Builder.prototype.textRoot = function (text, blocks, label) {
    var root = this.base(label || 'text', false, '$', 0, 0, null);
    root.type = 'object';
    root.children = [];
    // 行号：一次扫描建行首表，之后每块二分查找。原来是每块都从头数换行，O(n×块) 直接爆掉
    var starts = lineStarts(text);
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      var line = lineAt(starts, b.start);
      var node = this.base('block ' + (i + 1), false, '$[' + i + ']', 1, 1, root);
      node.type = 'embedded';
      node.raw = b.raw;
      node.chain = [{ kind: 'inline', text: b.raw }];
      node.decodeDepth = 1;
      node.parsedKind = typeOf(b.value);
      node.line = line;
      node.label = 'line ' + line;
      node.inlinePrefix = '';
      node.inlineSuffix = '';
      node.bytes = utf8Length(b.raw);
      node.children = [];
      node._c = true;
      this.stats.embedded++;
      root.children.push(node);
      this.push(node, b.value, '$[' + i + ']#1', 1, 1);
    }
    root.childCount = root.children.length;
    this.rootNode = root;
    return root;
  };

  /* ------------------------------------------------------------------ */
  /* parseSource                                                         */
  /* ------------------------------------------------------------------ */

  function mergeOpts(options) {
    var opts = {};
    var k;
    for (k in DEFAULTS) if (Object.prototype.hasOwnProperty.call(DEFAULTS, k)) opts[k] = DEFAULTS[k];
    if (options) {
      for (k in options) {
        if (Object.prototype.hasOwnProperty.call(options, k) && options[k] !== undefined && options[k] !== null) {
          opts[k] = options[k];
        }
      }
    }
    return opts;
  }

  /* 解析的前半段：识别格式 + 拿到原始值。
     JSON.parse 是原生的（2MB ≈ 20ms），建树才是大头，
     所以把两段拆开：建树可以按时间预算切片，大文件不再一次卡住主线程 */
  function prepareSource(text, options) {
    var opts = mergeOpts(options);
    var k;

    var source = text === null || text === undefined ? '' : String(text);
    var clean = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
    var meta = {
      chars: clean.length,
      bytes: utf8Length(clean),
      lines: clean.length ? countNewlines(clean, clean.length) + 1 : 0,
      format: 'text',
      isJson: false,
      blocks: 0
    };

    // 手动去掉首尾空白：对几十 MB 的文本，trim() 会复制一份整串，这里只看两端
    var b0 = 0;
    var b1 = clean.length;
    while (b0 < b1 && clean.charCodeAt(b0) <= 32) b0++;
    while (b1 > b0 && clean.charCodeAt(b1 - 1) <= 32) b1--;
    var trimmed = b0 === 0 && b1 === clean.length ? clean : clean.slice(b0, b1);
    if (!trimmed) {
      return { kind: 'empty', root: null, meta: meta, stats: null, error: null, opts: opts, builder: null };
    }

    var builder = new Builder(opts);
    var parsed = tryJSON(trimmed);

    if (parsed.ok) {
      meta.format = 'json';
      meta.isJson = true;
      var root = builder.root(parsed.value);
      return {
        kind: 'json',
        root: root,
        value: parsed.value,
        meta: meta,
        stats: builder.stats,
        error: null,
        opts: opts,
        builder: builder
      };
    }

    // JSON Lines：每行一个 JSON。先便宜地判断是否真有多行，再用 indexOf 切行（避免 split(/\r?\n/) 建一堆小串）
    if (trimmed.indexOf('\n') >= 0) {
      var rows = [];
      var allOk = true;
      var from = 0;
      var tlen = trimmed.length;
      while (from <= tlen) {
        var nl = trimmed.indexOf('\n', from);
        var lineEnd = nl < 0 ? tlen : nl;
        var ln = lineEnd > from ? trimmed.slice(from, lineEnd) : '';
        if (ln && ln.charCodeAt(ln.length - 1) === 13) ln = ln.slice(0, -1);
        from = lineEnd + 1;
        if (!ln) continue;
        var r = tryJSON(ln);
        if (!r.ok) {
          allOk = false;
          break;
        }
        rows.push(r.value);
      }
      if (allOk && rows.length > 1) {
        meta.format = 'jsonl';
        meta.isJson = true;
        var jroot = builder.root(rows);
        return {
          kind: 'json',
          root: jroot,
          value: rows,
          meta: meta,
          stats: builder.stats,
          error: null,
          opts: opts,
          builder: builder
        };
      }
    }

    // 退化：在纯文本里找 JSON 片段
    var blocks = extractJsonBlocks(clean, opts.maxJsonBlocks);
    if (blocks.length) {
      meta.format = 'text+json';
      meta.isJson = true;
      meta.blocks = blocks.length;
      var troot = builder.textRoot(clean, blocks);
      return {
        kind: 'text-blocks',
        root: troot,
        meta: meta,
        stats: builder.stats,
        error: null,
        opts: opts,
        blocks: blocks,
        builder: builder
      };
    }

    return { kind: 'text', root: null, meta: meta, stats: null, error: parsed.error, opts: opts, builder: null };
  }

  /* 同步解析：一次性建完整棵树（测试与小文件走这条路） */
  function parseSource(text, options) {
    var p = prepareSource(text, options);
    if (p.builder) p.builder.run();
    return p;
  }

  /* 分片解析：JSON.parse 之后，建树按时间预算切片推进。
     hooks: { sliceMs, now, yield(fn), onRoot(root), onProgress(root, stats), onDone(result) } */
  function parseSourceStream(text, options, hooks) {
    hooks = hooks || {};
    var prepared = prepareSource(text, options);
    if (!prepared.builder || !prepared.root) {
      if (hooks.onDone) hooks.onDone(prepared);
      return prepared;
    }
    var builder = prepared.builder;
    if (hooks.onPrepare) hooks.onPrepare(prepared);
    var sliceMs = hooks.sliceMs || 8;
    var maxNodes = hooks.maxNodes || 12000;
    var now = hooks.now || defaultNow;
    var emit = hooks.yield || function (fn) { setTimeout(fn, 0); };

    if (hooks.onRoot) hooks.onRoot(prepared.root, prepared);

    function step() {
      var done = builder.advance(now() + sliceMs, now, maxNodes);
      if (hooks.onProgress) hooks.onProgress(prepared.root, builder.stats);
      if (done) {
        if (hooks.onDone) hooks.onDone(prepared);
      } else {
        emit(step);
      }
    }
    emit(step);
    return prepared;
  }

  /* ------------------------------------------------------------------ */
  /* 关系图数据                                                           */
  /* ------------------------------------------------------------------ */

  function leafText(node) {
    if (!node) return '';
    switch (node.type) {
      case 'string':
        return '"' + node.value + '"';
      case 'number':
        return String(node.value);
      case 'boolean':
        return String(node.value);
      case 'null':
        return 'null';
      case 'embedded':
        return 'JSON string (' + (node.decodeDepth || 1) + 'x)';
      default:
        return node.type === 'array' ? '[' + node.childCount + ']' : '{' + node.childCount + '}';
    }
  }

  function toGraph(root, options) {
    var max = (options && options.maxNodes) || 600;
    var out = { nodes: [], edges: [], omitted: 0, totalLeaves: 0 };
    if (!root) return out;

    var queue = [{ node: root, parent: -1 }];
    var head = 0;
    var guard = 0;

    while (head < queue.length && guard++ < 400000) {
      var item = queue[head++];
      var n = item.node;
      // 预算用尽：BFS 保证先保留浅层，深层整棵子树折叠掉
      if (item.parent >= 0 && out.nodes.length >= max) {
        out.omitted++;
        var p = out.nodes[item.parent];
        if (p) p.omitted = (p.omitted || 0) + 1;
        continue;
      }
      var gi = out.nodes.length;
      out.nodes.push({
        id: gi,
        path: n.path,
        label: n.keyLabel,
        type: n.type,
        depth: n.depth,
        ed: n.ed || 0,
        childCount: n.childCount,
        decodeDepth: n.decodeDepth || 0,
        value: leafText(n),
        truncated: !!n.truncated,
        parent: item.parent
      });
      if (item.parent >= 0) out.edges.push({ source: item.parent, target: gi, ed: n.ed || 0 });
      if (n.children) {
        for (var i = 0; i < n.children.length; i++) {
          queue.push({ node: n.children[i], parent: gi });
        }
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* 路径解析（$.a.b[0].c#1 语法，和 README 里写的一致）                */
  /* ------------------------------------------------------------------ */

  function parsePath(path) {
    var s = String(path === null || path === undefined ? '' : path);
    var steps = [];
    var i = 0;
    if (s.charAt(0) === '$') i = 1;
    while (i < s.length) {
      var c = s.charAt(i);
      if (c === '.') {
        i++;
        var st = i;
        while (i < s.length && s.charAt(i) !== '.' && s.charAt(i) !== '[' && s.charAt(i) !== '#') i++;
        if (i > st) steps.push({ t: 'k', v: s.slice(st, i) });
        continue;
      }
      if (c === '[') {
        var close = s.indexOf(']', i);
        if (close < 0) return null;
        var inner = s.slice(i + 1, close);
        if (inner.charAt(0) === '"' || inner.charAt(0) === "'") {
          var raw = inner.slice(1, -1);
          var val = raw;
          try {
            val = JSON.parse('"' + raw.replace(/"/g, '\\"') + '"');
          } catch (_) {
            val = raw;
          }
          steps.push({ t: 'k', v: val });
        } else {
          var num = Number(inner);
          if (!isFinite(num)) return null;
          steps.push({ t: 'i', v: num });
        }
        i = close + 1;
        continue;
      }
      if (c === '#') {
        i++;
        var st2 = i;
        while (i < s.length && s.charAt(i) >= '0' && s.charAt(i) <= '9') i++;
        if (i === st2) return null;
        steps.push({ t: '#', v: Number(s.slice(st2, i)) });
        continue;
      }
      var st3 = i;
      while (i < s.length && s.charAt(i) !== '.' && s.charAt(i) !== '[' && s.charAt(i) !== '#') i++;
      if (i > st3) steps.push({ t: 'k', v: s.slice(st3, i) });
      else i++;
    }
    return steps;
  }

  /* 按路径定位节点：找不到返回 null */
  function resolvePath(root, path) {
    if (!root) return null;
    var steps = parsePath(path);
    if (!steps) return null;
    var node = root;
    for (var i = 0; i < steps.length; i++) {
      var s = steps[i];
      if (s.t === '#') {
        // 解码边界标记：必须是内嵌节点，内容就在它的 children 里
        if (node.type !== 'embedded') return null;
        continue;
      }
      // 目标可能在「按需展开」还没建出来的那一段里：建一轮再看，还差就接着建
      var found = null;
      var guard = 0;
      while (!found) {
        if (node._deferred || node._cont) materializeNode(node, 12);
        var kids = node.children;
        if (kids && kids.length) {
          for (var j = 0; j < kids.length; j++) {
            var k = kids[j];
            if (s.t === 'i') {
              if (k.isIndex && Number(k.key) === s.v) { found = k; break; }
            } else if (!k.isIndex && k.key === s.v) { found = k; break; }
          }
        }
        if (found) break;
        if (!node._deferred && !node._cont) break; // 没有待建的了，就是找不到
        if (++guard > 64) break;
      }
      if (!found) return null;
      node = found;
    }
    return node;
  }

  /* 手动展开被预算挂起的那一段：用户明确要看，就不该被上限挡住。
     默认一轮只花 deadlineMs（12ms）；没建完的部分留在 node._deferred 上，
     下一帧继续建 —— 不丢内容，也不会一次卡住主线程。
     full=true 表示调用方需要完整子树（复制子树 / 按路径定位），
     那就一轮一轮往下建完，每轮仍然是短任务 */
  function materializeNode(node, deadlineMs, full) {
    if (!node) return false;
    var slice = deadlineMs || 12;
    var b = null;
    var d = node._deferred;
    if (d) {
      b = d.builder;
    } else if (node._cont) {
      // 续建链中间的容器：链在 builder 上，接着往下建就行
      b = node._cont;
      b.ignoreBudget = true;
      try {
        b.drain(defaultNow() + slice, defaultNow);
      } finally {
        b.ignoreBudget = false;
      }
      return true;
    } else {
      return false;
    }
    b.ignoreBudget = true;
    try {
      var guard = 0;
      do {
        b.resume(node, defaultNow() + slice, defaultNow);
        if (!node._deferred) break;
        if (!full) break;
      } while (++guard < 4096);
    } finally {
      b.ignoreBudget = false;
    }
    if (!node._deferred) node.truncated = false;
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* 搜索索引                                                            */
  /* ------------------------------------------------------------------ */

  /* 节点的可搜索文本：key + 值（超长截断，和原来的行为一致） */
  function nodeHay(n) {
    var text = '';
    var t = n.type;
    if (t === 'string') text = n.value;
    else if (t === 'embedded') text = n.raw || '';
    else if (t === 'number' || t === 'boolean') text = String(n.value);
    else if (t === 'null') text = 'null';
    if (text.length > 600) text = text.slice(0, 600);
    return (n.keyLabel + '\u0000' + text).toLowerCase();
  }

  function newIndex() {
    return { groups: [], offsets: [], lens: [], order: [], groupStart: [], ready: false, nodeCount: 0 };
  }

  /* 把节点还原成 JS 值（用于复制子树） */
  function nodeToValue(node) {
    if (!node) return null;
    if (node._deferred || node._cont) materializeNode(node, 16, true);
    if (node.type === 'embedded') return node.raw;
    if (node.type === 'array') {
      var arr = [];
      for (var i = 0; i < (node.children || []).length; i++) arr.push(nodeToValue(node.children[i]));
      return arr;
    }
    if (node.type === 'object') {
      var obj = {};
      for (var j = 0; j < (node.children || []).length; j++) {
        var c = node.children[j];
        obj[c.keyLabel] = nodeToValue(c);
      }
      return obj;
    }
    return node.value === undefined ? null : node.value;
  }

  /* ------------------------------------------------------------------ */
  /* 搜索索引：把所有节点的可搜索文本拼成几段大字符串                    */
  /* ------------------------------------------------------------------ */

  /* 一次 native indexOf 就能扫完一整段（2MB 文档：逐节点扫 12ms → 2ms） */
  function buildIndex(root, options) {
    var groupSize = (options && options.groupSize) || 20000;
    var index = newIndex();
    var order = index.order;
    var stack = root ? [root] : [];
    var parts = [], cum = [], len = [], acc = 0;

    function flush() {
      if (!parts.length) return;
      index.groups.push(parts.join('\u0000'));
      index.offsets.push(Int32Array.from(cum));
      index.lens.push(Int32Array.from(len));
      index.groupStart.push(order.length - parts.length);
      parts = []; cum = []; len = []; acc = 0;
    }

    while (stack.length) {
      var n = stack.pop();
      var hay = nodeHay(n);
      order.push(n);
      parts.push(hay);
      cum.push(acc);
      len.push(hay.length);
      acc += hay.length + 1;
      var kids = n.children;
      if (kids) for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      if (parts.length >= groupSize) flush();
    }
    flush();
    index.ready = true;
    index.nodeCount = order.length;
    return index;
  }

  /* 分片建索引：后台慢慢建，不占主线程 */
  function buildIndexStream(root, options, hooks) {
    hooks = hooks || {};
    var groupSize = (options && options.groupSize) || 20000;
    var sliceMs = hooks.sliceMs || 8;
    var maxNodes = hooks.maxNodes || 12000;
    var now = hooks.now || defaultNow;
    var emit = hooks.yield || function (fn) { setTimeout(fn, 0); };
    var index = newIndex();
    var order = index.order;
    var stack = root ? [root] : [];
    var parts = [], cum = [], len = [], acc = 0;
    var counter = 0;

    function flush() {
      if (!parts.length) return;
      index.groups.push(parts.join('\u0000'));
      index.offsets.push(Int32Array.from(cum));
      index.lens.push(Int32Array.from(len));
      index.groupStart.push(order.length - parts.length);
      parts = []; cum = []; len = []; acc = 0;
    }

    function step() {
      var deadline = now() + sliceMs;
      var made = 0;
      while (stack.length) {
        if ((++counter & 511) === 0 && now() >= deadline) { emit(step); return; }
        if (maxNodes && made >= maxNodes) { emit(step); return; }
        made++;
        var n = stack.pop();
        var hay = nodeHay(n);
        order.push(n);
        parts.push(hay);
        cum.push(acc);
        len.push(hay.length);
        acc += hay.length + 1;
        var kids = n.children;
        if (kids) for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        if (parts.length >= groupSize) flush();
      }
      flush();
      index.ready = true;
      index.nodeCount = order.length;
      if (hooks.onDone) hooks.onDone(index);
    }
    emit(step);
    return index;
  }

  /* 在索引里查：命中必须完整落在同一个节点内，否则是跨节点的假阳性 */
  function searchIndex(index, query, limit) {
    var out = [];
    if (!index || !index.ready) return out;
    var q = String(query === null || query === undefined ? '' : query).toLowerCase();
    if (!q) return out;
    var max = limit || 800;
    for (var g = 0; g < index.groups.length && out.length < max; g++) {
      var s = index.groups[g];
      var offs = index.offsets[g];
      var lens = index.lens[g];
      var from = 0;
      while (out.length < max) {
        var p = s.indexOf(q, from);
        if (p < 0) break;
        from = p + 1;
        var lo = 0, hi = offs.length - 1, k = 0;
        while (lo <= hi) {
          var mid = (lo + hi) >> 1;
          if (offs[mid] <= p) { k = mid; lo = mid + 1; } else hi = mid - 1;
        }
        if (p + q.length > offs[k] + lens[k]) continue;
        out.push(index.order[index.groupStart[g] + k]);
      }
    }
    return out;
  }

  return {
    DEFAULTS: DEFAULTS,
    parseSource: parseSource,
    parseSourceStream: parseSourceStream,
    prepareSource: prepareSource,
    resolvePath: resolvePath,
    parsePath: parsePath,
    materializeNode: materializeNode,
    buildIndex: buildIndex,
    buildIndexStream: buildIndexStream,
    searchIndex: searchIndex,
    toGraph: toGraph,
    nodeToValue: nodeToValue,
    resolveEmbedded: resolveEmbedded,
    extractJsonBlocks: extractJsonBlocks,
    findInlineBlock: findInlineBlock,
    matchBracket: matchBracket,
    tryJSON: tryJSON,
    typeOf: typeOf,
    utf8Length: utf8Length,
    leafText: leafText
  };
});

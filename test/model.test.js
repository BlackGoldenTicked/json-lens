'use strict';
/* 简易模型测试：node test/model.test.js */
const assert = require('assert');
const M = require('../media/model.js');

let pass = 0;
function ok(name, fn) {
  fn();
  pass++;
  console.log('  ✓ ' + name);
}

console.log('JSON Lens model tests');

ok('普通 JSON 建树 / 路径', () => {
  const r = M.parseSource('{"a":1,"b":[true,null,"x"],"c":{"d":"e"}}');
  assert.strictEqual(r.kind, 'json');
  assert.strictEqual(r.root.type, 'object');
  const b = r.root.children[1];
  assert.strictEqual(b.path, '$.b');
  assert.deepStrictEqual(b.children.map((c) => c.path), ['$.b[0]', '$.b[1]', '$.b[2]']);
  assert.strictEqual(r.root.children[2].children[0].path, '$.c.d');
  assert.strictEqual(r.stats.nodes, 8);
});

ok('字符串内嵌 JSON 一层', () => {
  const r = M.parseSource('{"payload":"{\\"user\\":\\"kim\\",\\"n\\":2}"}');
  const p = r.root.children[0];
  assert.strictEqual(p.type, 'embedded');
  assert.strictEqual(p.decodeDepth, 1);
  assert.strictEqual(p.childCount, 2);
  assert.strictEqual(p.children[0].path, '$.payload#1.user');
  assert.strictEqual(p.children[0].ed, 1);
  assert.strictEqual(r.stats.embedded, 1);
});

ok('双重编码（JSON 字符串里再套 JSON 字符串）', () => {
  const inner = JSON.stringify({ a: 1 });
  const data = { deep: JSON.stringify(inner) };
  const r = M.parseSource(JSON.stringify(data));
  const d = r.root.children[0];
  assert.strictEqual(d.type, 'embedded');
  assert.strictEqual(d.decodeDepth, 2);
  assert.deepStrictEqual(d.chain.map((c) => c.kind), ['string', 'json']);
  assert.strictEqual(d.children[0].path, '$.deep#2.a');
  assert.strictEqual(d.children[0].value, 1);
});

ok('三层递归 + 数组内嵌', () => {
  const l1 = JSON.stringify([{ l2: JSON.stringify({ l3: JSON.stringify({ ok: true }) }) }]);
  const r = M.parseSource(JSON.stringify({ root: l1 }));
  const n1 = r.root.children[0];
  assert.strictEqual(n1.type, 'embedded');
  const arr0 = n1.children[0];
  const l2node = arr0.children[0];
  assert.strictEqual(l2node.type, 'embedded');
  const l3node = l2node.children[0];
  assert.strictEqual(l3node.type, 'embedded');
  assert.strictEqual(l3node.children[0].value, true);
  assert.strictEqual(l3node.children[0].path, '$.root#1[0].l2#1.l3#1.ok');
  assert.strictEqual(r.stats.embedded, 3);
});

ok('maxEmbeddedDepth 生效', () => {
  const r = M.parseSource('{"a":"{\\"b\\":\\"{\\\\\\"c\\\\\\":1}\\"}"}', { maxEmbeddedDepth: 1 });
  const a = r.root.children[0];
  assert.strictEqual(a.type, 'embedded');
  const b = a.children[0];
  assert.strictEqual(b.type, 'string');
});

ok('普通字符串不误判', () => {
  const r = M.parseSource('{"a":"hello","b":"{not json}","c":"123"}');
  assert.deepStrictEqual(
    r.root.children.map((c) => c.type),
    ['string', 'string', 'string']
  );
});

ok('日志文本 → JSON 片段块', () => {
  const text = '2026-01-01 boot ok\nrequest body: {"a":1,"b":{"c":[1,2]}}\nnext line\nresponse: [{"id":9}]\n';
  const r = M.parseSource(text);
  assert.strictEqual(r.kind, 'text-blocks');
  assert.strictEqual(r.meta.format, 'text+json');
  assert.strictEqual(r.root.childCount, 2);
  const b1 = r.root.children[0];
  assert.strictEqual(b1.type, 'embedded');
  assert.strictEqual(b1.line, 2);
  assert.strictEqual(b1.children[1].children[0].children[0].path, '$[0]#1.b.c[0]');
  assert.strictEqual(b1.children[1].children[0].children[0].value, 1);
  assert.strictEqual(r.root.children[1].line, 4);
});

ok('纯文本（无 JSON）', () => {
  const r = M.parseSource('hello\nworld');
  assert.strictEqual(r.kind, 'text');
  assert.strictEqual(r.root, null);
  assert.ok(r.error);
});

ok('JSON Lines', () => {
  const r = M.parseSource('{"a":1}\n{"a":2}\n');
  assert.strictEqual(r.kind, 'json');
  assert.strictEqual(r.meta.format, 'jsonl');
  assert.strictEqual(r.root.childCount, 2);
  assert.strictEqual(r.root.children[1].children[0].value, 2);
});

ok('空文件', () => {
  const r = M.parseSource('   ');
  assert.strictEqual(r.kind, 'empty');
});

ok('字符串中的内联 JSON 前缀/后缀', () => {
  const r = M.parseSource(JSON.stringify({ msg: 'recv -> {"code":200} <- done' }));
  const m = r.root.children[0];
  assert.strictEqual(m.type, 'embedded');
  assert.strictEqual(m.chain[0].kind, 'inline');
  assert.strictEqual(m.inlinePrefix, 'recv -> ');
  assert.strictEqual(m.inlineSuffix, ' <- done');
  assert.strictEqual(m.children[0].value, 200);
});

ok('toGraph 预算与边', () => {
  const data = { list: Array.from({ length: 50 }, (_, i) => ({ i })) };
  const r = M.parseSource(JSON.stringify(data));
  const g = M.toGraph(r.root, { maxNodes: 20 });
  assert.ok(g.nodes.length <= 21, 'nodes=' + g.nodes.length);
  assert.ok(g.omitted > 0);
  assert.strictEqual(g.edges.length, g.nodes.length - 1);
  assert.ok(g.nodes.every((n) => typeof n.path === 'string'));
});

ok('nodeToValue 还原（含 embedded raw）', () => {
  const raw = '{"x":1}';
  const r = M.parseSource(JSON.stringify({ payload: raw }));
  const back = M.nodeToValue(r.root);
  assert.strictEqual(back.payload, raw);
});

ok('大数组性能（10k 项）', () => {
  const data = { rows: Array.from({ length: 10000 }, (_, i) => ({ id: i, name: 'n' + i })) };
  const t0 = Date.now();
  const r = M.parseSource(JSON.stringify(data));
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, 'parse took ' + ms + 'ms');
  console.log('    10k 项解析耗时 ' + ms + 'ms，节点 ' + r.stats.nodes);
});

ok('按路径定位（$.a.b[0].c）', () => {
  const r = M.parseSource('{"a":{"b":[{"c":42}]}}');
  const n = M.resolvePath(r.root, '$.a.b[0].c');
  assert.ok(n, '应能找到节点');
  assert.strictEqual(n.value, 42);
  assert.strictEqual(n.path, '$.a.b[0].c');
  assert.strictEqual(M.resolvePath(r.root, '$.a.b[9]'), null);
  assert.strictEqual(M.resolvePath(r.root, '$.nope'), null);
});

ok('按路径定位（带 #n 解码边界）', () => {
  const inner = JSON.stringify({ items: [{ sku: 'A' }] });
  const r = M.parseSource(JSON.stringify({ payload: inner }));
  const n = M.resolvePath(r.root, '$.payload#1.items[0].sku');
  assert.ok(n, '应能找到内嵌里的节点');
  assert.strictEqual(n.value, 'A');
  assert.strictEqual(n.path, '$.payload#1.items[0].sku');
});

ok('按路径定位（带引号的 key）', () => {
  const r = M.parseSource('{"weird key":{"x y":1}}');
  const n = M.resolvePath(r.root, '$["weird key"]["x y"]');
  assert.ok(n, '应能找到带空格/引号的 key');
  assert.strictEqual(n.value, 1);
});

ok('搜索索引：一次 native 扫描拿到全部命中', () => {
  const data = { rows: Array.from({ length: 500 }, (_, i) => ({ id: 'ORD-' + i, tag: 'x' + i })) };
  const r = M.parseSource(JSON.stringify(data));
  const idx = M.buildIndex(r.root, {});
  assert.ok(idx.ready);
  assert.strictEqual(idx.nodeCount, r.stats.nodes);
  const hits = M.searchIndex(idx, 'ord-199');
  assert.ok(hits.length >= 1, '应有命中');
  assert.ok(hits.some((n) => n.value === 'ORD-199'), '应命中 ORD-199');
  assert.strictEqual(M.searchIndex(idx, 'zzz-不存在-zzz').length, 0);
});

ok('搜索索引：不会跨节点误命中', () => {
  const r = M.parseSource('{"ab":"x","c":"y"}');
  const idx = M.buildIndex(r.root, {});
  // 'x\u0000c' 横跨两个节点（x 是 ab 的值，c 是下一个 key），不应被当成命中
  assert.strictEqual(M.searchIndex(idx, 'x\u0000c').length, 0);
  // 而同一个节点内部的 'ab\u0000x'（key + 分隔符 + 值）是合法命中
  assert.strictEqual(M.searchIndex(idx, 'ab\u0000x').length, 1);
});

ok('节点上限不再「丢弃」内容：超出部分可以按需展开', () => {
  const data = { rows: Array.from({ length: 50 }, (_, i) => ({ i })) };
  const r = M.parseSource(JSON.stringify(data), { maxNodes: 20 });
  assert.ok(r.stats.truncated, '应标记为已截断');
  const rowsNode = r.root.children[0];
  const before = rowsNode.children.length;
  assert.ok(before < 50, '初始只建了一部分');
  M.materializeNode(rowsNode);
  assert.strictEqual(rowsNode.children.length, 50, '按需展开后应该能拿到全部');
  assert.ok(rowsNode.children[49], '截断之后的内容仍然可达');
});

ok('分片建树与一次性建树结果一致', () => {
  const text = JSON.stringify({
    a: [1, 2, { b: 'c' }],
    d: { e: [true, null, 'x'] }
  });
  const one = M.parseSource(text, {});
  const parts = [];
  let done = null;
  M.parseSourceStream(text, {}, {
    maxNodes: 3,
    yield: function (fn) { parts.push(fn); },
    onDone: function (res) { done = res; }
  });
  let guard = 0;
  while (!done && parts.length && guard++ < 1000) {
    const fn = parts.shift();
    fn();
  }
  assert.ok(done, '分片建树应该能跑完');
  assert.strictEqual(done.stats.nodes, one.stats.nodes);
  assert.strictEqual(done.root.children.length, one.root.children.length);
  assert.strictEqual(done.root.children[0].children[2].children[0].path, one.root.children[0].children[2].children[0].path);
});

ok('按需展开分多轮续建也不丢内容', () => {
  const N = 3000;
  const data = { rows: Array.from({ length: N }, (_, i) => ({ i, v: 'x' + i })) };
  const r = M.parseSource(JSON.stringify(data), { maxNodes: 50 });
  const rowsNode = r.root.children[0];
  let guard = 0;
  // 每轮只给极短的时间预算：逼出「建一半被切开」的情况
  while ((rowsNode._deferred || rowsNode._cont) && guard++ < 500) {
    M.materializeNode(rowsNode, 0.001);
  }
  assert.strictEqual(guard < 500, true, '应该能在有限轮内建完');
  assert.strictEqual(rowsNode.children.length, N, '多轮续建后应拿到全部内容');
  assert.strictEqual(rowsNode.children[N - 1].children[1].value, 'x' + (N - 1));
});

ok('按路径定位能进到「按需展开」的内容里', () => {
  const N = 200;
  const data = { rows: Array.from({ length: N }, (_, i) => ({ id: 'id-' + i })) };
  const r = M.parseSource(JSON.stringify(data), { maxNodes: 40 });
  const n = M.resolvePath(r.root, '$.rows[' + (N - 1) + '].id');
  assert.ok(n, '应该能定位到按需展开出来的节点');
  assert.strictEqual(n.value, 'id-' + (N - 1));
});

console.log('\n全部通过：' + pass + ' 项');

'use strict';

/**
 * JSON Lens — 内容阶层结构探测
 * 纯 Node（CommonJS），不依赖 vscode。只采样前 N 字节，线性扫描，不抛异常。
 */

const DEFAULT_MAX_BYTES = 65536;
const MAX_FRAGMENT_ATTEMPTS = 32;
const MAX_JSONL_LINES = 5000;
const MAX_NESTED_DECODE_DEPTH = 3;

function byteLength(str) {
  return Buffer.byteLength(str, 'utf8');
}

function isContainer(value) {
  return value !== null && typeof value === 'object';
}

function tryParseJson(str) {
  try {
    return { ok: true, value: JSON.parse(str) };
  } catch (_) {
    return { ok: false };
  }
}

/* 只取前 maxBytes 字节；返回 { sample, truncated, bytes } */
function samplePrefix(text, maxBytes) {
  const limit = maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;
  if (text.length <= limit) {
    const bytes = byteLength(text);
    if (bytes <= limit) return { sample: text, truncated: false, bytes };
  }
  const slice = text.slice(0, limit);
  let buf = Buffer.from(slice, 'utf8');
  if (buf.length > limit) buf = buf.subarray(0, limit);
  return { sample: buf.toString('utf8'), truncated: true, bytes: buf.length };
}

function firstLineOf(sample) {
  let i = 0;
  const n = sample.length;
  while (i < n) {
    let j = i;
    while (j < n && sample.charCodeAt(j) !== 10 && sample.charCodeAt(j) !== 13) j++;
    const line = sample.slice(i, j).trim();
    if (line) return line.slice(0, 80);
    i = j + 1;
  }
  return '';
}

/* 去掉 jsonc 风格的 // 与 /* */ 注释；字符串字面量内的内容保持不变。线性扫描。 */
function stripJsonComments(input) {
  const n = input.length;
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < n) {
    const c = input.charCodeAt(i);
    if (inStr) {
      if (c === 92) {
        out += input.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === 34) inStr = false;
      out += input[i];
      i++;
      continue;
    }
    if (c === 34) {
      inStr = true;
      out += input[i];
      i++;
      continue;
    }
    if (c === 47) {
      const next = i + 1 < n ? input.charCodeAt(i + 1) : 0;
      if (next === 47) {
        i += 2;
        while (i < n && input.charCodeAt(i) !== 10 && input.charCodeAt(i) !== 13) i++;
        continue;
      }
      if (next === 42) {
        i += 2;
        while (i < n && !(input.charCodeAt(i) === 42 && input.charCodeAt(i + 1) === 47)) i++;
        i = Math.min(n, i + 2);
        out += ' ';
        continue;
      }
    }
    out += input[i];
    i++;
  }
  return out;
}

/* 从 start（必须是 { 或 [）开始做括号/字符串状态机扫描；平衡则返回配对结束下标，否则 -1。 */
function scanBalanced(text, start) {
  const n = text.length;
  const stack = [];
  let inStr = false;
  let escape = false;
  for (let i = start; i < n; i++) {
    const c = text.charCodeAt(i);
    if (inStr) {
      if (escape) {
        escape = false;
        continue;
      }
      if (c === 92) {
        escape = true;
        continue;
      }
      if (c === 34) inStr = false;
      continue;
    }
    if (c === 34) {
      inStr = true;
      continue;
    }
    if (c === 92) {
      // 文本里被转义的引号（\"）：跳过，避免把转义引号当作字符串起始
      if (i + 1 < n && text.charCodeAt(i + 1) === 34) i++;
      continue;
    }
    if (c === 123 || c === 91) {
      stack.push(c === 123 ? 125 : 93);
    } else if (c === 125 || c === 93) {
      if (!stack.length) return -1;
      const expected = stack.pop();
      if (expected !== c) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

function isParseableFragment(slice) {
  const direct = tryParseJson(slice);
  if (direct.ok && isContainer(direct.value)) return true;
  // 双重编码/日志里被转义引号的片段：去掉一层 \" 再试（有次数上限）
  if (slice.indexOf('\\"') !== -1 || slice.indexOf('\\"') !== -1) {
    const unescaped = slice.replace(/\\"/g, '"');
    if (unescaped !== slice) {
      const p = tryParseJson(unescaped);
      if (p.ok && isContainer(p.value)) return true;
    }
  }
  return false;
}

function scanEmbedded(sample, maxAttempts) {
  const n = sample.length;
  let i = 0;
  let fragments = 0;
  let attempts = 0;
  while (i < n) {
    const c = sample.charCodeAt(i);
    if (c !== 123 && c !== 91) {
      i++;
      continue;
    }
    if (attempts >= maxAttempts) break;
    attempts++;
    const end = scanBalanced(sample, i);
    if (end > i) {
      const slice = sample.slice(i, end + 1);
      if (isParseableFragment(slice)) {
        fragments++;
        i = end + 1;
        continue;
      }
    }
    i++;
  }
  return { fragments, attempts };
}

function detectInternal(text, opts, depth) {
  const options = opts || {};
  const maxBytes =
    typeof options.maxBytes === 'number' && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_BYTES;

  const raw = typeof text === 'string' ? text : text == null ? '' : String(text);
  const { sample, truncated, bytes } = samplePrefix(raw, maxBytes);
  const hints = {
    bytes,
    sampled: truncated,
    fragments: 0,
    firstLine: firstLineOf(sample)
  };

  const none = (reason) => ({ kind: 'none', confidence: 0, reason, hints });

  if (!sample || !sample.trim()) return none('内容为空或仅空白');

  if (sample.indexOf('\u0000') !== -1) return none('检测到二进制内容');
  let controlCount = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) controlCount++;
  }
  if (sample.length > 16 && controlCount > sample.length * 0.02) return none('检测到二进制内容');

  // 归一化：去 BOM / 首尾空白
  let body = sample.trim();
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1).trim();
  if (!body) return none('内容为空或仅空白');

  // 1) 整篇 JSON（允许前导注释 / jsonc 注释）
  const first = body.charAt(0);
  let stripped = body;
  if (body.indexOf('/') !== -1) stripped = stripJsonComments(body).trim();
  const strippedFirst = stripped.charAt(0);
  if (strippedFirst === '{' || strippedFirst === '[') {
    const parsed = tryParseJson(stripped);
    if (parsed.ok && isContainer(parsed.value)) {
      const isArr = Array.isArray(parsed.value);
      return {
        kind: 'json',
        confidence: 1,
        reason: isArr ? '整篇是 JSON 数组' : '整篇是 JSON 对象',
        hints
      };
    }
  }

  // 2) 整篇是 JSON 字符串（双重编码）：解开后递归探测
  if (first === '"' && depth < MAX_NESTED_DECODE_DEPTH) {
    const asString = tryParseJson(body);
    if (asString.ok && typeof asString.value === 'string') {
      const inner = detectInternal(asString.value, { maxBytes }, depth + 1);
      if (inner.kind !== 'none') {
        const count = Math.max(1, (inner.hints && inner.hints.fragments) || 1);
        hints.fragments = count;
        return {
          kind: 'embedded',
          confidence: 0.85,
          reason: '文本中检测到 ' + count + ' 处 JSON 片段（双重编码字符串）',
          hints
        };
      }
    }
  }

  // 3) JSONL：每行都是 JSON 值（至少 2 行，允许空行）
  {
    const lines = sample.split(/\r?\n/);
    const effective =
      truncated && lines.length && !/[\r\n]$/.test(sample) ? lines.slice(0, -1) : lines;
    const nonEmpty = [];
    for (let i = 0; i < effective.length; i++) {
      const t = effective[i].trim();
      if (!t) continue;
      if (t.charCodeAt(0) === 0xfeff) continue;
      nonEmpty.push(t);
      if (nonEmpty.length > MAX_JSONL_LINES) break;
    }
    if (nonEmpty.length >= 2) {
      let allOk = true;
      let hasContainer = false;
      for (let i = 0; i < nonEmpty.length; i++) {
        const p = tryParseJson(nonEmpty[i]);
        if (!p.ok) {
          allOk = false;
          break;
        }
        if (isContainer(p.value)) hasContainer = true;
      }
      if (allOk && hasContainer) {
        return { kind: 'jsonl', confidence: 0.95, reason: '逐行 JSON（JSONL）', hints };
      }
    }
  }

  // 4) 内嵌 JSON 片段（日志行夹 JSON / 字符串里套 JSON）
  const scan = scanEmbedded(sample, MAX_FRAGMENT_ATTEMPTS);
  if (scan.fragments > 0) {
    hints.fragments = scan.fragments;
    return {
      kind: 'embedded',
      confidence: 0.75,
      reason: '文本中检测到 ' + scan.fragments + ' 处 JSON 片段',
      hints
    };
  }

  return none('未发现可解析的 JSON');
}

/**
 * 探测文本内容是否为阶层结构。
 * @param {string} text
 * @param {{ maxBytes?: number }} [opts]
 * @returns {{ kind: 'json'|'jsonl'|'embedded'|'none', confidence: number, reason: string, hints: object }}
 */
function detectStructure(text, opts) {
  try {
    return detectInternal(text, opts, 0);
  } catch (_) {
    return {
      kind: 'none',
      confidence: 0,
      reason: '探测过程出现异常',
      hints: { bytes: 0, sampled: false, fragments: 0, firstLine: '' }
    };
  }
}

function looksStructured(text, opts) {
  return detectStructure(text, opts).kind !== 'none';
}

module.exports = {
  detectStructure,
  looksStructured,
  DEFAULT_MAX_BYTES
};

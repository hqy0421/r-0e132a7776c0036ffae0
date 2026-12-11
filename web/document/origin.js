import { excerpt, lineAt, rangeWithin, splitLines } from './text.js';

/**
 * 原文出处与定位工具。
 *
 * 工作台里存在两份文字：
 * - formalText：正式文稿（定稿校样）某小节当前已提交的文字，带 revision；
 * - workingText：编辑框里的工作文字，输入法候选尚未确认时会与正式文字不一致。
 *
 * 复制/收藏必须按「正式文稿对应的原始范围」取字；收藏后即便前文插字导致
 * 偏移失效，也用原句锚点重新定位；锚点命中多处时返回歧义候选，由校对员
 * 显式确认，而不是由程序擅自挑选。
 *
 * 所有偏移均为 UTF-16 码元偏移，与 textarea 的 selectionStart/End 以及
 * String.prototype.slice 保持一致。
 */

export const ORIGIN_STATUS = Object.freeze({
  READY: 'ready',
  EMPTY: 'empty',
  NEW_ONLY: 'new-only',
  EXACT: 'exact',
  MOVED: 'moved',
  RELOCATED: 'relocated',
  CONFIRMED: 'confirmed',
  AMBIGUOUS: 'ambiguous',
  MISSING: 'missing'
});

const SENTENCE_ENDINGS = new Set(['。', '！', '？', '!', '?', '；', ';', '\n', '\r']);
const DP_CELL_LIMIT = 900_000;
const CANDIDATE_LIMIT = 12;

/** 稳定的非加密指纹，用于交接文件里复查出处时核对同一条原文。 */
export function stableFingerprint(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'fnv1a-' + hash.toString(16).padStart(8, '0');
}

/**
 * 把正文切成句子片段，返回带偏移的区间。句末标点与紧随的换行算作同一段
 * 结束符；空白片段忽略。偏移区间拼接起来覆盖整段文字（忽略被跳过的空白
 * 段不影响锚点匹配）。
 */
export function splitSentences(text) {
  const value = String(text ?? '');
  const spans = [];
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (!SENTENCE_ENDINGS.has(value[index])) continue;
    let end = index + 1;
    while (end < value.length && SENTENCE_ENDINGS.has(value[end])) end += 1;
    const raw = value.slice(start, end);
    if (raw.trim().length > 0) {
      spans.push({ index: spans.length, start, end, value: raw, text: raw.trim() });
    }
    start = end;
    index = end - 1;
  }
  if (start < value.length) {
    const raw = value.slice(start);
    if (raw.trim().length > 0) {
      spans.push({ index: spans.length, start, end: value.length, value: raw, text: raw.trim() });
    }
  }
  return spans;
}

/** 字面量出现的所有非重叠区间（用于原句/原词检索）。 */
export function literalRanges(text, query, { limit = CANDIDATE_LIMIT } = {}) {
  const value = String(text ?? '');
  const needle = String(query ?? '');
  if (!needle) return [];
  const hits = [];
  let from = 0;
  while (hits.length < limit) {
    const at = value.indexOf(needle, from);
    if (at === -1) break;
    hits.push({ start: at, end: at + needle.length });
    from = at + needle.length;
  }
  return hits;
}

/**
 * 对两段文字做字符级对齐，返回依次覆盖两段文字的片段：
 * { kind:'equal'|'replace'|'insert'|'delete', oldStart, oldEnd, newStart, newEnd }
 * 其中 old 坐标属于正式/原始文字，new 坐标属于工作文字。
 * 先裁掉公共前后缀，只对中间改动区做 LCS；改动区过大时退化为单个 replace
 * 片段（对选区映射而言仍能把候选区对应回原始改动区间）。
 */
export function diffSegments(before, after) {
  const oldText = String(before ?? '');
  const newText = String(after ?? '');
  const commonLimit = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < commonLimit && oldText[prefix] === newText[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < commonLimit - prefix
    && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) {
    suffix += 1;
  }

  const oldMidStart = prefix;
  const oldMidEnd = oldText.length - suffix;
  const newMidStart = prefix;
  const newMidEnd = newText.length - suffix;
  const oldMid = oldText.slice(oldMidStart, oldMidEnd);
  const newMid = newText.slice(newMidStart, newMidEnd);

  const segments = [];
  if (prefix > 0) {
    segments.push({ kind: 'equal', oldStart: 0, oldEnd: prefix, newStart: 0, newEnd: prefix });
  }
  for (const segment of lcsSegments(oldMid, newMid)) {
    segments.push({
      kind: segment.kind,
      oldStart: segment.oldStart + oldMidStart,
      oldEnd: segment.oldEnd + oldMidStart,
      newStart: segment.newStart + newMidStart,
      newEnd: segment.newEnd + newMidStart
    });
  }
  if (suffix > 0) {
    segments.push({
      kind: 'equal',
      oldStart: oldText.length - suffix,
      oldEnd: oldText.length,
      newStart: newText.length - suffix,
      newEnd: newText.length
    });
  }
  return segments;
}

function lcsSegments(oldMid, newMid) {
  const n = oldMid.length;
  const m = newMid.length;
  if (n === 0 && m === 0) return [];
  if (n * m > DP_CELL_LIMIT) {
    return [{ kind: 'replace', oldStart: 0, oldEnd: n, newStart: 0, newEnd: m }];
  }
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  const cell = (i, j) => table[i * width + j];
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      if (oldMid[i - 1] === newMid[j - 1]) {
        table[i * width + j] = cell(i - 1, j - 1) + 1;
      } else {
        table[i * width + j] = Math.max(cell(i - 1, j), cell(i, j - 1));
      }
    }
  }

  const ops = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (oldMid[i - 1] === newMid[j - 1] && cell(i, j) === cell(i - 1, j - 1) + 1) {
      ops.push('equal');
      i -= 1;
      j -= 1;
    } else if (cell(i - 1, j) >= cell(i, j - 1)) {
      ops.push('delete');
      i -= 1;
    } else {
      ops.push('insert');
      j -= 1;
    }
  }
  while (i > 0) { ops.push('delete'); i -= 1; }
  while (j > 0) { ops.push('insert'); j -= 1; }
  ops.reverse();

  const segments = [];
  let oldCursor = 0;
  let newCursor = 0;
  let k = 0;
  while (k < ops.length) {
    if (ops[k] === 'equal') {
      const oldStart = oldCursor;
      const newStart = newCursor;
      while (k < ops.length && ops[k] === 'equal') {
        oldCursor += 1;
        newCursor += 1;
        k += 1;
      }
      segments.push({ kind: 'equal', oldStart, oldEnd: oldCursor, newStart: newStart, newEnd: newCursor });
    } else {
      const oldStart = oldCursor;
      const newStart = newCursor;
      while (k < ops.length && ops[k] !== 'equal') {
        if (ops[k] === 'delete') oldCursor += 1;
        else newCursor += 1;
        k += 1;
      }
      const kind = oldCursor === oldStart ? 'insert' : newCursor === newStart ? 'delete' : 'replace';
      segments.push({ kind, oldStart, oldEnd: oldCursor, newStart: newStart, newEnd: newCursor });
    }
  }
  return segments;
}

/**
 * 把工作文字上的选区映射回正式/原始文字的区间。
 * 返回 status：
 * - ready：选区内有字符能对应到正式原文，range/text 即原始取字范围；
 * - empty：没有选区（折叠光标）；
 * - new-only：选区全部落在新增片段上，正式文稿没有对应原文。
 */
export function mapSelectionToOrigin(formalText, workingText, selection) {
  const formal = String(formalText ?? '');
  const working = String(workingText ?? formal);
  const requested = selection || { start: 0, end: 0 };
  const range = rangeWithin(working, requested.start, requested.end, requested.direction);
  const segments = diffSegments(formal, working);

  const parts = [];
  let insertedLength = 0;
  for (const segment of segments) {
    const hitStart = Math.max(range.start, segment.newStart);
    const hitEnd = Math.min(range.end, segment.newEnd);
    if (hitEnd <= hitStart) continue;
    if (segment.kind === 'equal') {
      const shift = segment.oldStart - segment.newStart;
      parts.push({ start: hitStart + shift, end: hitEnd + shift, via: 'equal' });
    } else if (segment.kind === 'replace') {
      // 候选替换的是一整段原始选区：选中候选的任意部分都对应回那段原文。
      parts.push({ start: segment.oldStart, end: segment.oldEnd, via: 'replace' });
    } else if (segment.kind === 'insert') {
      insertedLength += hitEnd - hitStart;
    }
  }

  const selectedLength = range.end - range.start;
  if (selectedLength === 0) {
    return {
      status: ORIGIN_STATUS.EMPTY,
      range: null,
      text: '',
      selection: range,
      selectedLength,
      insertedLength: 0,
      parts: [],
      segments
    };
  }
  if (parts.length === 0) {
    return {
      status: ORIGIN_STATUS.NEW_ONLY,
      range: null,
      text: '',
      selection: range,
      selectedLength,
      insertedLength,
      parts: [],
      segments
    };
  }

  const start = Math.min(...parts.map((part) => part.start));
  const end = Math.max(...parts.map((part) => part.end));
  const originRange = rangeWithin(formal, start, end);
  return {
    status: ORIGIN_STATUS.READY,
    range: originRange,
    text: formal.slice(originRange.start, originRange.end),
    selection: range,
    selectedLength,
    insertedLength,
    parts,
    segments
  };
}

function issueMessage(status) {
  if (status === ORIGIN_STATUS.EMPTY) {
    return '请先在正式文稿对应的正文中选择要复制或收藏的文字。';
  }
  if (status === ORIGIN_STATUS.NEW_ONLY) {
    return '所选内容只是新增候选，正式文稿中没有对应原文、也没有可回溯的原始范围，未按原文取字；请先确认候选写入正式文稿，或改选已有原文。';
  }
  return '';
}

/**
 * 复制/收藏前的统一解析入口：在映射结果上补行号、原句锚点和提示语。
 * composition 为输入会话快照（可选），仅用于出处留痕，映射本身以文字对齐
 * 为准，因此单元测试可以直接构造 workingText 而不必模拟输入法。
 */
export function resolveExcerptOrigin({ formalText, workingText, range, composition = null } = {}) {
  const mapped = mapSelectionToOrigin(formalText, workingText, range);
  const result = {
    ...mapped,
    message: issueMessage(mapped.status),
    composition: composition ? {
      id: composition.id ?? null,
      text: composition.text ?? '',
      section: composition.section ?? null,
      revision: composition.revision ?? null,
      range: composition.range ? { ...composition.range } : null
    } : null,
    line: null,
    sentence: '',
    sentenceStart: null,
    sentenceEnd: null
  };
  if (mapped.status === ORIGIN_STATUS.READY && mapped.range) {
    const lines = splitLines(formalText);
    result.line = lineAt(lines, mapped.range.start).index + 1;
    const sentences = splitSentences(formalText);
    const containing = sentences.find((sentence) =>
      sentence.start <= mapped.range.start && sentence.end >= mapped.range.end)
      || sentences.find((sentence) => sentence.start <= mapped.range.start)
      || null;
    result.sentence = containing ? containing.value : mapped.text;
    result.sentenceStart = containing ? containing.start : mapped.range.start;
    result.sentenceEnd = containing ? containing.end : mapped.range.end;
  }
  return result;
}

/** 构造可复查的原修订出处描述（随收藏条目与交接文件保存）。 */
export function createOriginDescriptor({ manuscript = null, section, resolved, basis = 'formal-range' }) {
  if (!section || !resolved || resolved.status !== ORIGIN_STATUS.READY || !resolved.range) {
    throw new Error('无法为没有原始范围的选段建立出处');
  }
  const descriptor = {
    schema: 1,
    document: manuscript?.id ?? null,
    documentTitle: manuscript?.title ?? null,
    section: section.id,
    sectionTitle: section.title,
    revision: section.revision,
    from: resolved.range.start,
    to: resolved.range.end,
    line: resolved.line,
    quotation: resolved.text,
    sentence: resolved.sentence,
    sentenceStart: resolved.sentenceStart,
    sentenceEnd: resolved.sentenceEnd,
    fingerprint: stableFingerprint([
      manuscript?.id ?? '',
      section.id,
      section.revision,
      resolved.range.start,
      resolved.range.end,
      resolved.text
    ].join('|')),
    basis,
    capturedAt: new Date().toISOString()
  };
  return Object.freeze(descriptor);
}

function candidateFromHit(text, origin, hit, via) {
  const lines = splitLines(text);
  const anchorStart = Number.isInteger(origin.sentenceStart) ? origin.sentenceStart : origin.from;
  const shift = hit.start - anchorStart;
  const start = origin.from + shift;
  const end = origin.to + shift;
  const range = rangeWithin(text, start, end);
  return {
    index: 0,
    via,
    start: range.start,
    end: range.end,
    line: lineAt(lines, hit.start).index + 1,
    sentenceStart: hit.start,
    sentenceEnd: hit.end,
    sentence: text.slice(hit.start, hit.end).trim(),
    valid: text.slice(range.start, range.end) === origin.quotation
  };
}

/**
 * 在当前小节文字中重新定位一条已收藏的原文出处。
 *
 * 判定顺序：
 * 1. 旧偏移处仍是原引文 → exact（未受插字影响）；
 * 2. 原句锚点唯一命中，按句内相对偏移还原 → relocated（前文插字的主路径）；
 * 3. 原引文全文唯一命中 → moved（原句锚点缺失或还原失败时的后备）；
 * 4. 原句锚点或原引文多处命中 → ambiguous，返回全部候选请校对员确认；
 * 5. 都找不到 → missing。
 */
export function locateOrigin(text, origin) {
  const current = String(text ?? '');
  const source = origin || {};
  const quotation = typeof source.quotation === 'string'
    ? source.quotation
    : current.slice(source.from ?? 0, source.to ?? 0);
  const from = Number.isInteger(source.from) ? source.from : 0;
  const to = Number.isInteger(source.to) ? source.to : from + quotation.length;

  const direct = rangeWithin(current, from, to);
  if (quotation && current.slice(direct.start, direct.end) === quotation) {
    return { status: ORIGIN_STATUS.EXACT, start: direct.start, end: direct.end, via: 'offset' };
  }

  const anchor = typeof source.sentence === 'string' && source.sentence.trim() ? source.sentence : '';
  const sentenceHits = anchor ? literalRanges(current, anchor) : [];
  if (sentenceHits.length === 1) {
    const candidate = candidateFromHit(current, { ...source, quotation, from, to }, sentenceHits[0], 'sentence');
    if (candidate.valid) {
      return { status: ORIGIN_STATUS.RELOCATED, start: candidate.start, end: candidate.end, via: 'sentence' };
    }
  }

  const quotationHits = literalRanges(current, quotation);
  if (quotationHits.length === 1) {
    return {
      status: ORIGIN_STATUS.MOVED,
      start: quotationHits[0].start,
      end: quotationHits[0].end,
      via: 'quotation'
    };
  }

  if (sentenceHits.length > 1) {
    const candidates = sentenceHits
      .map((hit, index) => ({ ...candidateFromHit(current, { ...source, quotation, from, to }, hit, 'sentence'), index }))
      .slice(0, CANDIDATE_LIMIT);
    return { status: ORIGIN_STATUS.AMBIGUOUS, reason: 'sentence', candidates };
  }

  if (quotationHits.length > 1) {
    const candidates = quotationHits
      .map((hit, index) => {
        const lines = splitLines(current);
        return {
          index,
          via: 'quotation',
          start: hit.start,
          end: hit.end,
          line: lineAt(lines, hit.start).index + 1,
          sentenceStart: hit.start,
          sentenceEnd: hit.end,
          sentence: current.slice(hit.start, hit.end).trim(),
          valid: true
        };
      })
      .slice(0, CANDIDATE_LIMIT);
    return { status: ORIGIN_STATUS.AMBIGUOUS, reason: 'quotation', candidates };
  }

  return { status: ORIGIN_STATUS.MISSING, candidates: [] };
}

/** 给定位结果补上行号、上下文预览和 UI 兼容的 matches 标志。 */
export function decorateLocation(text, located, quotation = '') {
  const current = String(text ?? '');
  const lines = splitLines(current);
  if (located.status === ORIGIN_STATUS.AMBIGUOUS) {
    return {
      ...located,
      matches: false,
      line: null,
      preview: null,
      candidates: located.candidates.map((candidate) => ({
        ...candidate,
        preview: excerpt(current, candidate.start, candidate.end)
      }))
    };
  }
  if (located.status === ORIGIN_STATUS.MISSING || !Number.isInteger(located.start)) {
    const fallback = rangeWithin(current, located.start ?? 0, located.end ?? 0);
    return {
      ...located,
      start: fallback.start,
      end: fallback.end,
      line: lineAt(lines, fallback.start).index + 1,
      preview: excerpt(current, fallback.start, fallback.end),
      matches: false
    };
  }
  const range = rangeWithin(current, located.start, located.end);
  return {
    ...located,
    start: range.start,
    end: range.end,
    line: lineAt(lines, range.start).index + 1,
    preview: excerpt(current, range.start, range.end),
    matches: quotation ? current.slice(range.start, range.end) === quotation : true
  };
}

export function locationLabel(location) {
  if (!location) return '';
  if (location.status === ORIGIN_STATUS.CONFIRMED) return '校对员已确认定位 · 第 ' + location.line + ' 行';
  switch (location.status) {
    case ORIGIN_STATUS.EXACT:
      return '原句相符 · 第 ' + location.line + ' 行';
    case ORIGIN_STATUS.MOVED:
    case ORIGIN_STATUS.RELOCATED:
      return '前文有插字，已按原句重新定位 · 第 ' + location.line + ' 行';
    case ORIGIN_STATUS.AMBIGUOUS:
      return '同句存在 ' + location.candidates.length + ' 处匹配，请校对员确认';
    case ORIGIN_STATUS.MISSING:
      return '原句在当前文稿中已找不到，请复查修订出处';
    default:
      return '';
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadExample } from '../web/samples/manuscripts.js';
import { Manuscript } from '../web/document/manuscript.js';
import { Marginalia } from '../web/document/annotations.js';
import { ProofClips, copyExcerpt } from '../web/review/clips.js';
import {
  ORIGIN_STATUS,
  diffSegments,
  locateOrigin,
  resolveExcerptOrigin,
  splitSentences,
  stableFingerprint
} from '../web/document/origin.js';

const short = loadExample('short');
const foreword = short.sections[0];
const FORMAL = foreword.text;
// 与浏览器复现一致：选中开头「春潮」(0..2) 后，候选「春汛临时选段」替换该范围。
const CANDIDATE = '春汛临时选段';
const WORKING_WITH_CANDIDATE = CANDIDATE + FORMAL.slice(2);

test('句子锚点保留可复查的偏移区间', () => {
  const sentences = splitSentences(FORMAL);
  assert.equal(sentences[0].value, '春潮抵达旧桥。');
  assert.deepEqual([sentences[0].start, sentences[0].end], [0, 7]);
  assert.match(sentences[0].text, /^春潮抵达旧桥。$/);
  assert.ok(sentences.length >= 3);
  assert.equal(stableFingerprint('abc'), stableFingerprint('abc'));
  assert.notEqual(stableFingerprint('abc'), stableFingerprint('abd'));
});

test('复制候选时映射回正式文稿的原始范围「春潮」', () => {
  const outcome = resolveExcerptOrigin({
    formalText: FORMAL,
    workingText: WORKING_WITH_CANDIDATE,
    range: { start: 0, end: CANDIDATE.length }
  });
  assert.equal(outcome.status, ORIGIN_STATUS.READY);
  assert.equal(outcome.text, '春潮');
  assert.deepEqual([outcome.range.start, outcome.range.end], [0, 2]);
  assert.equal(outcome.line, 1);
  assert.equal(outcome.sentence, '春潮抵达旧桥。');
  // 对齐片段确实记录了候选替换原始选区
  const replace = outcome.segments.find((segment) => segment.kind === 'replace');
  assert.ok(replace);
  assert.deepEqual([replace.oldStart, replace.oldEnd], [1, 2]); // 共同首字「春」之外的「潮」
});

test('候选与原文无同字时仍按被替换的整段原文取字', () => {
  const working = '渡口' + FORMAL.slice(2);
  const outcome = resolveExcerptOrigin({
    formalText: FORMAL,
    workingText: working,
    range: { start: 0, end: 2 }
  });
  assert.equal(outcome.status, ORIGIN_STATUS.READY);
  assert.equal(outcome.text, '春潮');
  assert.deepEqual([outcome.range.start, outcome.range.end], [0, 2]);
});

test('只选中新增候选且没有对应原文时给出 new-only', () => {
  const working = '新增候选' + FORMAL; // 光标在 0 处直接插入，未替换任何原文
  const outcome = resolveExcerptOrigin({
    formalText: FORMAL,
    workingText: working,
    range: { start: 0, end: 4 }
  });
  assert.equal(outcome.status, ORIGIN_STATUS.NEW_ONLY);
  assert.equal(outcome.text, '');
  assert.match(outcome.message, /新增候选/);
  assert.match(outcome.message, /没有对应原文/);
});

test('折叠选区判定为 empty，正式文字一致时为恒等映射', () => {
  assert.equal(resolveExcerptOrigin({ formalText: FORMAL, workingText: FORMAL, range: { start: 3, end: 3 } }).status,
    ORIGIN_STATUS.EMPTY);
  const identity = resolveExcerptOrigin({ formalText: FORMAL, workingText: FORMAL, range: { start: 0, end: 2 } });
  assert.equal(identity.text, '春潮');
  assert.deepEqual([identity.range.start, identity.range.end], [0, 2]);
});

test('diffSegments 覆盖并对齐两段文字', () => {
  const segments = diffSegments('春潮抵达', '春汛抵达');
  const touched = segments.filter((s) => s.kind !== 'equal');
  assert.equal(touched.length, 1);
  assert.equal(FORMAL.includes('春潮'), true);
});

test('ProofClips 收藏的是正式节选并携带原修订出处', () => {
  const manuscript = new Manuscript(loadExample('short'));
  const section = manuscript.active;
  const clips = new ProofClips();

  // 旧接口：传入候选中的工作文字与候选选区，仍收藏正式原文
  const legacy = clips.collect(section, WORKING_WITH_CANDIDATE, { start: 0, end: CANDIDATE.length });
  assert.ok(legacy);
  assert.equal(legacy.text, '春潮');
  assert.equal(legacy.surroundings.selected, '春潮');
  assert.equal(legacy.revision, 0);
  assert.equal(legacy.line, 1);
  assert.equal(legacy.origin.quotation, '春潮');
  assert.equal(legacy.origin.document, null); // 旧调用未提供文稿

  // 新接口：带文稿与候选会话，出处完整可复查
  const result = clips.collectOrigin(section, WORKING_WITH_CANDIDATE, { start: 0, end: CANDIDATE.length }, {
    manuscript,
    composition: { id: 7, text: CANDIDATE, section: section.id, revision: 0, range: { start: 0, end: 2 } }
  });
  assert.equal(result.ok, true);
  const clip = result.clip;
  assert.equal(clip.text, '春潮');
  assert.equal(clip.origin.document, 'short');
  assert.equal(clip.origin.documentTitle, '河岸抄录手记');
  assert.equal(clip.origin.section, 'foreword');
  assert.equal(clip.origin.sectionTitle, '夜间校读');
  assert.equal(clip.origin.revision, 0);
  assert.deepEqual([clip.origin.from, clip.origin.to], [0, 2]);
  assert.equal(clip.origin.sentence, '春潮抵达旧桥。');
  assert.match(clip.origin.fingerprint, /^fnv1a-[0-9a-f]{8}$/);
  assert.equal(clip.origin.basis, 'candidate-mapping');

  // 新增候选不可收藏，返回结构化原因
  const blocked = clips.collectOrigin(section, '凭空新增' + section.text, { start: 0, end: 4 }, { manuscript });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, ORIGIN_STATUS.NEW_ONLY);
  assert.match(blocked.message, /没有对应原文/);
  assert.equal(clips.lastIssue.code, ORIGIN_STATUS.NEW_ONLY);
  assert.equal(clips.list().length, 2);
});

test('交接证据包含出处与定位结果，前文插字后仍定位原句', () => {
  const manuscript = new Manuscript(loadExample('short'));
  const clips = new ProofClips();
  const collected = clips.collectOrigin(manuscript.active, manuscript.active.text, { start: 0, end: 2 }, { manuscript });
  const clip = collected.clip;

  // 在前文插入「河口」两字并提交，修订号前进，旧偏移 0..2 已失效
  const change = manuscript.commit('河口' + manuscript.active.text, 'input', { start: 0, end: 0 });
  assert.equal(change.current.revision, 1);
  assert.ok(manuscript.active.text.startsWith('河口春潮'));

  const evidence = clips.evidence(manuscript);
  const row = evidence.find((entry) => entry.id === clip.id);
  assert.equal(row.currentRevision, 1);
  assert.equal(row.currentText, '春潮');
  assert.equal(row.locator.status, ORIGIN_STATUS.RELOCATED);
  assert.deepEqual([row.locator.start, row.locator.end], [2, 4]);
  assert.equal(row.locator.line, 1);
  assert.equal(row.locator.matches, true);
  // 原修订出处保留在修订 0
  assert.equal(row.origin.revision, 0);
  assert.equal(row.origin.quotation, '春潮');
  assert.equal(row.origin.sentence, '春潮抵达旧桥。');

  const located = clips.locate(clip, manuscript.active);
  assert.equal(located.status, ORIGIN_STATUS.RELOCATED);
  assert.equal(located.preview.selected, '春潮');
});

test('同句歧义返回候选并要求校对员确认，确认后留痕', () => {
  const manuscript = new Manuscript({
    id: 'ambiguous-doc',
    title: '歧义样稿',
    sections: [{ id: 'dup', title: '重复句小节', revision: 0, text: '春潮抵达旧桥。春潮抵达旧桥。' }]
  });
  const section = manuscript.active;
  const clips = new ProofClips();
  const clip = clips.collect(section, section.text, { start: 0, end: 2 });
  assert.equal(clip.text, '春潮');

  // 前文插字使旧偏移失效，而原句出现两次
  manuscript.commit('插字' + section.text, 'input', { start: 0, end: 0 });
  const current = manuscript.active;
  assert.equal(current.text, '插字春潮抵达旧桥。春潮抵达旧桥。');

  const ambiguous = clips.locate(clip, current);
  assert.equal(ambiguous.status, ORIGIN_STATUS.AMBIGUOUS);
  assert.equal(ambiguous.candidates.length, 2);
  assert.deepEqual(ambiguous.candidates.map((c) => [c.start, c.end]), [[2, 4], [9, 11]]);
  assert.ok(ambiguous.candidates.every((c) => c.valid));

  // 证据文件把歧义显式带出，不擅自取第一个
  const row = clips.evidence(manuscript)[0];
  assert.equal(row.locator.status, ORIGIN_STATUS.AMBIGUOUS);
  assert.equal(row.proofreaderConfirmation, null);

  // 校对员选择第二处
  const confirmed = clips.confirmLocation(current, clip.id, 1);
  assert.equal(confirmed.status, ORIGIN_STATUS.CONFIRMED);
  assert.deepEqual([confirmed.start, confirmed.end], [9, 11]);
  assert.equal(confirmed.matches, true);
  const after = clips.evidence(manuscript)[0];
  assert.equal(after.locator.status, ORIGIN_STATUS.CONFIRMED);
  assert.equal(after.currentText, '春潮');
  assert.equal(after.proofreaderConfirmation.by, '校对员');
  assert.equal(after.proofreaderConfirmation.index, 1);

  // 直接给区间也可确认
  const clips2 = new ProofClips();
  const clip2 = clips2.collect(manuscript.active, manuscript.active.text, { start: 2, end: 4 });
  const pick = clips2.confirmLocation(manuscript.active, clip2.id, { start: 9, end: 11 });
  assert.equal(pick.status, ORIGIN_STATUS.CONFIRMED);
});

test('原句彻底消失时定位为 missing', () => {
  const origin = {
    quotation: '春潮', from: 0, to: 2,
    sentence: '春潮抵达旧桥。', sentenceStart: 0, sentenceEnd: 8
  };
  const result = locateOrigin('完全改写后的文字，没有任何旧句。', origin);
  assert.equal(result.status, ORIGIN_STATUS.MISSING);
  assert.deepEqual(result.candidates, []);
});

test('眉注在前文插字后同样按原句重定位', () => {
  const manuscript = new Manuscript(loadExample('short'));
  const margins = new Marginalia();
  const note = margins.add(manuscript.active, { start: 0, end: 2 }, '标题字');
  assert.equal(note.quotation, '春潮');
  assert.equal(margins.locate(note, manuscript.active).matches, true);
  manuscript.commit('河口' + manuscript.active.text, 'input', { start: 0, end: 0 });
  const location = margins.locate(note, manuscript.active);
  assert.equal(location.matches, true);
  assert.deepEqual([location.start, location.end], [2, 4]);
  assert.equal(margins.evidence(manuscript)[0].locator.status, ORIGIN_STATUS.RELOCATED);
});

test('copyExcerpt 把解析出的正式原文交给剪贴板', async () => {
  let received = null;
  const ok = await copyExcerpt({ writeText: async (value) => { received = value; } }, '春潮');
  assert.equal(ok, true);
  assert.equal(received, '春潮');
  assert.equal(await copyExcerpt({ writeText: async () => { throw new Error('denied'); } }, ''), false);
});

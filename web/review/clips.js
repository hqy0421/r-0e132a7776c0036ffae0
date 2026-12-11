import { excerpt, lineAt, rangeWithin, splitLines } from '../document/text.js';
import {
  ORIGIN_STATUS,
  createOriginDescriptor,
  decorateLocation,
  locateOrigin,
  resolveExcerptOrigin
} from '../document/origin.js';

export class ProofClips {
  #entries = new Map();
  #confirmations = new Map();
  #serial = 0;
  #lastIssue = null;

  /** 最近一次 collect 未产出条目时的结构化原因，供界面给出明确提示。 */
  get lastIssue() {
    return this.#lastIssue;
  }

  /**
   * 兼容旧调用：按正式文稿原始范围收藏，成功返回冻结条目，失败返回 null。
   * 新代码请使用 collectOrigin 以区分「未选择」与「只有新增候选」。
   */
  collect(section, workingText, selection) {
    const result = this.collectOrigin(section, workingText, selection);
    return result.ok ? result.clip : null;
  }

  collectOrigin(section, workingText, selection, options = {}) {
    this.#lastIssue = null;
    const resolved = resolveExcerptOrigin({
      formalText: section.text,
      workingText: workingText ?? section.text,
      range: selection,
      composition: options.composition ?? null
    });

    if (resolved.status === ORIGIN_STATUS.EMPTY) {
      this.#lastIssue = { code: ORIGIN_STATUS.EMPTY, message: resolved.message };
      return { ok: false, code: ORIGIN_STATUS.EMPTY, message: resolved.message, resolved };
    }
    if (resolved.status === ORIGIN_STATUS.NEW_ONLY) {
      this.#lastIssue = { code: ORIGIN_STATUS.NEW_ONLY, message: resolved.message };
      return { ok: false, code: ORIGIN_STATUS.NEW_ONLY, message: resolved.message, resolved };
    }

    const origin = createOriginDescriptor({
      manuscript: options.manuscript ?? null,
      section,
      resolved,
      basis: options.composition ? 'candidate-mapping' : 'formal-range'
    });
    const range = resolved.range;
    const entry = Object.freeze({
      id: 'clip-' + ++this.#serial,
      section: section.id,
      title: section.title,
      revision: section.revision,
      from: range.start,
      to: range.end,
      line: resolved.line,
      text: resolved.text,
      surroundings: excerpt(section.text, range.start, range.end),
      origin
    });
    this.#entries.set(entry.id, entry);
    return { ok: true, clip: entry, resolved };
  }

  get(id) {
    return this.#entries.get(id) || null;
  }

  remove(id) {
    this.#confirmations.delete(id);
    return this.#entries.delete(id);
  }

  list() {
    return [...this.#entries.values()].reverse();
  }

  /** 已由校对员在同句歧义候选中显式确认的定位。 */
  confirmation(id) {
    return this.#confirmations.get(id) || null;
  }

  /**
   * 在指定小节当前文字中定位节选。返回界面可直接使用的位置描述：
   * exact / moved / relocated / confirmed / ambiguous / missing。
   */
  locate(clip, section) {
    if (!clip || !section || clip.section !== section.id) return null;
    const confirmed = this.#confirmations.get(clip.id);
    if (confirmed) {
      const range = rangeWithin(section.text, confirmed.start, confirmed.end);
      const lines = splitLines(section.text);
      return {
        status: ORIGIN_STATUS.CONFIRMED,
        start: range.start,
        end: range.end,
        line: lineAt(lines, range.start).index + 1,
        preview: excerpt(section.text, range.start, range.end),
        matches: section.text.slice(range.start, range.end) === clip.text,
        confirmed: true,
        confirmation: { ...confirmed }
      };
    }
    const located = locateOrigin(section.text, clip.origin || clip);
    return decorateLocation(section.text, located, clip.text);
  }

  /**
   * 校对员对同句歧义做出确认：choice 为候选序号（locate().candidates 的下标）
   * 或 { start, end }。确认结果保存在节选上，交接文件会记录该出处经人工确认。
   */
  confirmLocation(section, id, choice) {
    const clip = this.#entries.get(id);
    if (!clip || !section || clip.section !== section.id) return null;
    const location = this.locate(clip, section);
    let candidate = null;
    if (typeof choice === 'number') {
      candidate = location?.candidates?.[choice] || null;
    } else if (choice && Number.isInteger(choice.start) && Number.isInteger(choice.end)) {
      candidate = choice;
    }
    if (!candidate) return null;
    const range = rangeWithin(section.text, candidate.start, candidate.end);
    if (section.text.slice(range.start, range.end) !== clip.text) return null;
    const lines = splitLines(section.text);
    const confirmation = Object.freeze({
      by: '校对员',
      index: typeof choice === 'number' ? choice : null,
      start: range.start,
      end: range.end,
      line: lineAt(lines, range.start).index + 1,
      at: new Date().toISOString()
    });
    this.#confirmations.set(id, confirmation);
    return this.locate(clip, section);
  }

  /**
   * 交接证据：每条节选附带原修订出处 origin、当前修订号、可复查的定位结果
   * locator，以及校对员确认记录。
   */
  evidence(manuscript) {
    return this.list().map((clip) => {
      const section = manuscript && manuscript.has(clip.section)
        ? manuscript.find(clip.section)
        : null;
      const location = section
        ? this.locate(clip, section)
        : { status: 'section-missing', matches: false, candidates: [] };
      const uniqueRange = location && Number.isInteger(location.start) && location.status !== ORIGIN_STATUS.AMBIGUOUS
        ? rangeWithin(section ? section.text : '', location.start, location.end)
        : null;
      return {
        ...clip,
        currentRevision: section ? section.revision : null,
        currentText: uniqueRange && section
          ? section.text.slice(uniqueRange.start, uniqueRange.end)
          : clip.text,
        locator: location,
        location,
        proofreaderConfirmation: this.#confirmations.get(clip.id) || null
      };
    });
  }
}

export async function copyExcerpt(clipboard, value) {
  if (!value) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return copyWithLegacyFallback(value);
  }
}

/** 剪贴板 API 不可用或被拒绝时的本机兜底（仍只复制调用方给定的原文）。 */
function copyWithLegacyFallback(value) {
  if (typeof document === 'undefined' || !document.body) return false;
  const previous = document.activeElement;
  try {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (previous && typeof previous.focus === 'function' && previous !== document.body) {
      previous.focus();
    }
    return ok;
  } catch {
    return false;
  }
}

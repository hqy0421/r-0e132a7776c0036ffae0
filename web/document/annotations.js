import { excerpt, lineAt, rangeWithin, splitLines } from './text.js';
import { decorateLocation, locateOrigin, splitSentences } from './origin.js';

function createAnnotation(section, range, note, serial) {
  const lines = splitLines(section.text);
  const offsetLine = lineAt(lines, range.start);
  const sentences = splitSentences(section.text);
  const sentence = sentences.find((item) => item.start <= range.start && range.end <= item.end)
    || sentences.find((item) => item.start <= range.start)
    || null;
  return Object.freeze({
    id: 'margin-' + serial,
    section: section.id,
    title: section.title,
    revision: section.revision,
    from: range.start,
    to: range.end,
    line: offsetLine.index + 1,
    quotation: section.text.slice(range.start, range.end),
    sentence: sentence ? sentence.value : null,
    sentenceStart: sentence ? sentence.start : range.start,
    sentenceEnd: sentence ? sentence.end : range.end,
    note
  });
}

export class Marginalia {
  #entries = new Map();
  #serial = 0;

  add(section, selection, value) {
    const note = String(value).trim();
    const range = rangeWithin(section.text, selection.start, selection.end);
    if (!note || range.start === range.end) return null;
    const entry = createAnnotation(section, range, note.slice(0, 160), ++this.#serial);
    this.#entries.set(entry.id, entry);
    return entry;
  }

  remove(id) {
    return this.#entries.delete(id);
  }

  forSection(id) {
    return [...this.#entries.values()].filter((entry) => entry.section === id);
  }

  locate(entry, section) {
    if (entry.section !== section.id) return null;
    const located = locateOrigin(section.text, entry);
    const location = decorateLocation(section.text, located, entry.quotation);
    if (location.status === 'ambiguous') {
      return {
        ...rangeWithin(section.text, entry.from, entry.to),
        status: 'ambiguous',
        line: entry.line || 1,
        preview: excerpt(section.text, entry.from, entry.to),
        matches: false,
        candidates: location.candidates
      };
    }
    return location;
  }

  evidence(manuscript) {
    return [...this.#entries.values()].map((entry) => {
      const section = manuscript.find(entry.section);
      const location = this.locate(entry, section);
      return {
        ...entry,
        line: location.line || entry.line,
        locator: location
      };
    });
  }
}

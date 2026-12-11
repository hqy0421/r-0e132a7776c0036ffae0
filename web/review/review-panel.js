import { button, node, replaceList } from '../app/dom.js';
import { locationLabel } from '../document/origin.js';

function clipRow(entry, location) {
  const visit = node('button', {
    className: 'row-button',
    attrs: { 'data-open-clip': entry.id, type: 'button' }
  }, [
    node('strong', { text: entry.text }),
    node('small', { text: entry.title + ' · 修订 ' + entry.revision + ' · 第 ' + entry.line + ' 行' })
  ]);
  const remove = button('remove-' + entry.id, '移除');
  remove.dataset.removeClip = entry.id;
  const top = node('div', { className: 'split-row' }, [visit, remove]);
  const children = [top];

  const label = locationLabel(location);
  if (label) {
    const tone = location.status === 'ambiguous' || location.status === 'missing'
      ? 'warning'
      : location.status === 'exact' ? 'locator-ok' : 'locator-moved';
    children.push(node('small', { className: 'locator-state ' + tone, attrs: { 'data-locator': location.status }, text: label }));
  }

  if (location && location.status === 'ambiguous' && Array.isArray(location.candidates)) {
    const choices = node('div', {
      className: 'clip-choices',
      attrs: { role: 'group', 'aria-label': '同句歧义候选，请校对员确认' }
    }, location.candidates.map((candidate) => node('button', {
      className: 'clip-choice',
      attrs: {
        type: 'button',
        'data-confirm-clip': entry.id,
        'data-candidate': String(candidate.index)
      }
    }, [
      node('span', { className: 'clip-choice-line', text: '第 ' + candidate.line + ' 行' }),
      node('small', { className: 'clip-choice-sentence', text: candidate.sentence || entry.text })
    ])));
    children.push(choices);
    children.push(node('small', {
      className: 'warning clip-confirm-hint',
      text: '同句出现多处匹配，程序未自动选择；请校对员点击正确的行确认出处。'
    }));
  }

  return node('li', { className: 'clip-item', attrs: { 'data-clip': entry.id } }, children);
}

function annotationRow(entry, location) {
  const visit = node('button', {
    className: 'row-button',
    attrs: { 'data-open-annotation': entry.id, type: 'button' }
  }, [
    node('strong', { text: entry.note }),
    node('small', { text: '第 ' + (location.line || entry.line) + ' 行 · ' + (location.preview?.selected ?? entry.quotation ?? '') }),
    node('small', {
      className: location.matches ? 'locator-ok' : 'warning',
      text: locationLabel(location) || (location.matches ? '原句相符' : '原句已变')
    })
  ]);
  const remove = button('remove-' + entry.id, '移除');
  remove.dataset.removeAnnotation = entry.id;
  return node('li', { className: 'split-row' }, [visit, remove]);
}

function signRow(entry) {
  return node('li', { className: 'sign-row', attrs: { 'data-section': entry.section } }, [
    node('strong', { text: entry.title }),
    node('span', {
      className: entry.signed ? 'signed' : 'unsigned',
      text: entry.signed ? '已核样 · 修订 ' + entry.approval.revision : '待核样'
    })
  ]);
}

export class ReviewPanel {
  #ui;
  #read;
  #jump;

  constructor(ui, read, jump) {
    this.#ui = ui;
    this.#read = read;
    this.#jump = jump;
    ui.clips.addEventListener('click', (event) => this.actOnClip(event));
    ui.annotations.addEventListener('click', (event) => this.actOnMargin(event));
  }

  #sectionForClip(data, clip) {
    return data.manuscript.has(clip.section) ? data.manuscript.find(clip.section) : null;
  }

  actOnClip(event) {
    const data = this.#read();
    const remove = event.target.closest('[data-remove-clip]');
    if (remove) {
      data.clips.remove(remove.dataset.removeClip);
      this.render();
      return;
    }

    const confirm = event.target.closest('[data-confirm-clip]');
    if (confirm) {
      const clip = data.clips.get(confirm.dataset.confirmClip);
      if (!clip) return;
      const section = this.#sectionForClip(data, clip);
      if (!section) {
        this.feedback('找不到节选所属小节，无法确认位置。');
        return;
      }
      const index = Number(confirm.dataset.candidate);
      const location = data.clips.confirmLocation(section, clip.id, Number.isInteger(index) ? index : 0);
      if (!location) {
        this.feedback('候选位置已失效，请重新选择。');
        return;
      }
      this.render();
      this.#jump(clip.section, { start: location.start, end: location.end });
      this.feedback('校对员已确认「' + clip.text + '」的原句位置：第 ' + location.line + ' 行，出处将随交接文件留存。');
      return;
    }

    const open = event.target.closest('[data-open-clip]');
    const clip = open && data.clips.get(open.dataset.openClip);
    if (!clip) return;
    const section = this.#sectionForClip(data, clip);
    if (!section) {
      this.feedback('节选所属小节已不在当前文稿中。');
      return;
    }
    const location = data.clips.locate(clip, section);
    if (location.status === 'ambiguous') {
      this.render();
      const row = this.#ui.clips.querySelector('[data-clip="' + clip.id + '"]');
      row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      this.feedback('「' + clip.text + '」在当前文稿中有 ' + location.candidates.length
        + ' 处同句匹配，请校对员在下方候选中确认，程序不会自动定位。');
      return;
    }
    if (location.status === 'missing') {
      this.#jump(clip.section, { start: 0, end: 0 });
      this.feedback('「' + clip.text + '」的原句在当前文稿中已找不到，请查看交接文件中的修订出处或用全文检索复查。');
      return;
    }
    this.#jump(clip.section, { start: location.start, end: location.end });
    if (location.status === 'exact') {
      this.feedback('已打开节选位置（原句相符 · 第 ' + location.line + ' 行）');
    } else if (location.status === 'confirmed') {
      this.feedback('已按校对员确认的位置打开（第 ' + location.line + ' 行）');
    } else {
      this.feedback('前文已有插字，已按原句锚点重新定位到第 ' + location.line + ' 行。');
    }
  }

  actOnMargin(event) {
    const data = this.#read();
    const remove = event.target.closest('[data-remove-annotation]');
    if (remove) {
      data.margins.remove(remove.dataset.removeAnnotation);
      this.render();
      return;
    }
    const open = event.target.closest('[data-open-annotation]');
    if (!open) return;
    const section = data.manuscript.active;
    const entry = data.margins.forSection(section.id).find((item) => item.id === open.dataset.openAnnotation);
    if (!entry) return;
    const location = data.margins.locate(entry, section);
    if (location.status === 'ambiguous') {
      this.feedback('眉注「' + entry.note + '」对应原句有多处匹配，请校对员在正式节选候选中确认同句位置。');
      return;
    }
    this.#jump(section.id, { start: location.start, end: location.end });
    this.feedback(location.status === 'exact' ? '已定位眉注' : '前文插字后已按原句重新定位眉注');
  }

  feedback(message) {
    this.#ui.state.textContent = message;
  }

  render() {
    const data = this.#read();
    if (!data.manuscript) return;
    const active = data.manuscript.active;
    replaceList(this.#ui.approvals, data.approvals.list(data.manuscript), signRow, '暂无核样记录。');
    const clipRows = data.clips.list().map((entry) => {
      const section = this.#sectionForClip(data, entry);
      const location = section
        ? data.clips.locate(entry, section)
        : { status: 'missing', matches: false, candidates: [] };
      return { entry, location };
    });
    replaceList(this.#ui.clips, clipRows, ({ entry, location }) => clipRow(entry, location), '暂无节选。');
    replaceList(this.#ui.annotations, data.margins.forSection(active.id),
      (entry) => annotationRow(entry, data.margins.locate(entry, active)), '本节暂无眉注。');
  }
}

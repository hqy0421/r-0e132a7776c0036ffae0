import { loadExample } from '../samples/manuscripts.js';
import { Manuscript } from '../document/manuscript.js';
import { EditHistory } from '../document/history.js';
import { Marginalia } from '../document/annotations.js';
import { ProofApprovals } from '../review/approvals.js';
import { ProofClips, copyExcerpt } from '../review/clips.js';
import { DraftShelf } from '../review/drafts.js';
import { deliveryChecklist, downloadReport, downloadText, revisionSheet } from '../review/delivery.js';
import { resolveExcerptOrigin, ORIGIN_STATUS } from '../document/origin.js';

export class Workspace {
  #ui;
  #editor;
  #shelf;
  #review;
  #journal;
  #onOpen;

  constructor(ui, readEditing, review, journal, onOpen) {
    this.#ui = ui;
    this.#editor = readEditing;
    this.#shelf = new DraftShelf(window.localStorage);
    this.#review = review;
    this.#journal = journal;
    this.#onOpen = onOpen;
    this.data = null;
    this.bind();
  }

  bind() {
    const workspace = this.#ui.workspace.controls;
    workspace.sample.addEventListener('change', () => this.openExample());
    workspace.reset.addEventListener('click', () => this.openExample());
    workspace.save.addEventListener('click', () => this.save());
    workspace.openSaved.addEventListener('click', () => this.reopen());

    const editor = this.#ui.editor.controls;
    editor.copy.addEventListener('click', () => this.copySelection());
    editor.collect.addEventListener('click', () => this.collect());

    const review = this.#ui.review.controls;
    review.mark.addEventListener('click', () => this.approve(false));
    review.markAll.addEventListener('click', () => this.approve(true));
    review.text.addEventListener('click', () => this.exportText());
    review.checklist.addEventListener('click', () => this.exportChecklist());
    review.revisions.addEventListener('click', () => this.exportRevisions());
    review.handoff.addEventListener('click', () => this.exportHandoff());

    const recording = this.#ui.recording.controls;
    recording.export.addEventListener('click', () => this.exportRecording());
    recording.exportGroup.addEventListener('click', () => this.exportGrouped());
    recording.addMarker.addEventListener('click', () => this.addMarker());
    recording.returnTo.addEventListener('click', () => this.returnToCandidate());
  }

  get manuscript() {
    return this.data.manuscript;
  }

  openExample() {
    const example = loadExample(this.#ui.workspace.controls.sample.value);
    this.open(example, null, '已打开合成样稿。');
  }

  open(example, active, message) {
    const manuscript = new Manuscript(example);
    if (active) manuscript.select(active);
    this.data = {
      manuscript,
      history: new EditHistory(),
      approvals: new ProofApprovals(),
      clips: new ProofClips(),
      margins: new Marginalia()
    };
    this.setWorkspaceStatus(message);
    this.#onOpen();
  }

  setWorkspaceStatus(message) {
    this.#ui.workspace.controls.status.textContent = message;
  }

  save() {
    const result = this.#shelf.write(this.manuscript, this.#editor().text);
    this.setWorkspaceStatus(result.ok ? '工作稿已保存在此浏览器。' : result.reason);
    return result.ok;
  }

  reopen() {
    const example = loadExample(this.#ui.workspace.controls.sample.value);
    const result = this.#shelf.read(example);
    if (!result.ok) {
      this.setWorkspaceStatus(result.reason);
      return false;
    }
    this.open(result.manuscript, result.active, '已重开本机工作稿。');
    return true;
  }

  async copySelection() {
    const editor = this.#editor();
    const section = this.manuscript.active;
    const outcome = resolveExcerptOrigin({
      formalText: section.text,
      workingText: editor.text,
      range: editor.range,
      composition: editor.pending
    });

    if (outcome.status === ORIGIN_STATUS.EMPTY) {
      editor.feedback('请先在「' + section.title + '」中选择要复制的正文范围。');
      this.#review.feedback('复制未执行：没有选中的文字。');
      return false;
    }
    if (outcome.status === ORIGIN_STATUS.NEW_ONLY) {
      const message = '复制未执行：所选只是新增候选，正式文稿中没有对应原文。请先确认候选写入正式文稿，或改选已有原文。';
      editor.feedback(message);
      this.#review.feedback(message);
      return false;
    }

    const ok = await copyExcerpt(navigator.clipboard, outcome.text);
    if (!ok) {
      editor.feedback('正式原文已定位，但剪贴板不可用，复制失败。');
      return false;
    }
    const mappedNote = editor.text !== section.text
      ? '已按正式文稿第 ' + outcome.line + ' 行的原始范围取字'
      : '已复制节选';
    editor.feedback(mappedNote + '：「' + outcome.text + '」（' + section.title + ' · 修订 ' + section.revision + '）。');
    return true;
  }

  collect() {
    const editor = this.#editor();
    const section = this.manuscript.active;
    const result = this.data.clips.collectOrigin(section, editor.text, editor.range, {
      manuscript: this.manuscript,
      composition: editor.pending
    });
    if (!result.ok) {
      editor.feedback(result.message);
      this.#review.feedback(result.message);
      return false;
    }
    const clip = result.clip;
    editor.feedback('已收藏正式节选「' + clip.text + '」（' + clip.title + ' · 修订 ' + clip.revision
      + ' · 第 ' + clip.line + ' 行），原修订出处已随交接文件保存，可用于以后核对。');
    this.#review.render();
    this.#review.feedback('已收藏正式节选「' + clip.text + '」，交接时可复查修订出处。');
    return true;
  }

  approve(all) {
    const selected = all ? this.manuscript.sections() : [this.manuscript.active];
    const entries = this.data.approvals.approve(this.manuscript, selected);
    this.#editor().renderRail();
    this.#review.render();
    this.#review.feedback('已确认 ' + entries.map((entry) => entry.title + ' 修订 ' + entry.revision).join('、'));
    return entries.length > 0;
  }

  exportText() {
    downloadText(this.manuscript, this.#editor().text);
    this.#review.feedback('定稿文字下载已发出。');
  }

  exportChecklist() {
    downloadReport(this.manuscript, '核样清单', deliveryChecklist(this.manuscript, this.data.approvals));
    this.#review.feedback('核样清单下载已发出。');
  }

  exportRevisions() {
    downloadReport(this.manuscript, '修改单', revisionSheet(this.manuscript, this.#journal));
    this.#review.feedback('修改单下载已发出。');
  }

  exportHandoff() {
    const manuscript = this.manuscript;
    const clipEvidence = this.data.clips.evidence(manuscript);
    const ambiguousClips = clipEvidence
      .filter((clip) => clip.locator?.status === 'ambiguous')
      .map((clip) => ({ id: clip.id, section: clip.section, text: clip.text, candidates: clip.locator.candidates }));
    const report = {
      schema: 2,
      kind: 'composition-desk-handoff',
      manuscript: { id: manuscript.id, title: manuscript.title },
      exportedAt: new Date().toISOString(),
      clips: clipEvidence,
      marginNotes: this.data.margins.evidence(manuscript),
      revisionSources: revisionSheet(manuscript, this.#journal).entries,
      verification: {
        note: '每条正式节选均附 origin 原修订出处（文稿、小节、修订号、范围、原句锚点与指纹）与 locator 复查结果；status=ambiguous 时须由校对员在工作台确认。',
        ambiguousClips
      }
    };
    downloadReport(manuscript, '节选与眉注', report);
    this.#review.feedback(ambiguousClips.length
      ? '节选与眉注下载已发出；其中 ' + ambiguousClips.length + ' 条存在同句歧义，须请校对员确认后再交接。'
      : '节选与眉注下载已发出，每条节选均附可复查的原修订出处与定位结果。');
  }

  exportRecording() {
    downloadReport(this.manuscript, '录制', this.#journal.recording());
    this.#ui.recording.controls.interaction.textContent = '录制下载已发出。';
  }

  exportGrouped() {
    downloadReport(this.manuscript, '分节采样', this.#journal.sectionHandoff(this.manuscript));
    this.#ui.recording.controls.interaction.textContent = '分节采样下载已发出。';
  }

  addMarker() {
    const ui = this.#ui.recording.controls;
    const message = ui.marker.value.trim();
    if (!message) {
      ui.interaction.textContent = '请填写复盘标记。';
      return false;
    }
    this.#journal.mark(this.manuscript.active, message, this.#editor().range);
    ui.marker.value = '';
    ui.interaction.textContent = '复盘标记已记入录制。';
    return true;
  }

  returnToCandidate() {
    const sample = this.#journal.latestCandidate();
    const ok = this.#editor().restoreLocation(sample);
    this.#ui.recording.controls.interaction.textContent = ok ? '定位命令已执行。' : '没有可定位的候选。';
  }
}

// Work tab controls: start a review now, and add a task for the Claude session or a hub worker.
// Writes go through postJson (X-Hub-Action); the server re-checks Host and Origin.
import { postJson } from './api.js';
import { el } from './dom.js';
import { reviewStartMessage, TASK_CHOICES, taskPayload, taskSaveMessage } from './format.js';

export const FULL_REVIEW_WARNING = 'A full review can use up to 3,000,000 tokens. Start it?';
const TITLE_MAX = 120;
const DETAIL_MAX = 4000;
/** The whole-repo module; tasks in one module run one at a time, so a narrower module lets them run in parallel. */
const PROJECT_MODULE = 'project';

/** Survives the tab's re-renders: the unsent draft, the full-review confirm step, in-flight flags, messages. */
const ui = {
  draft: { title: '', detail: '', choice: 'claude', moduleId: PROJECT_MODULE }, confirmFull: false, starting: null, saving: false,
  reviewMessage: null, taskMessage: null,
};
let hooks = { onChanged: () => {}, modules: [] };
let node = null;

/** Rebuild the controls in place for UI-only changes (confirm step, messages), keeping focus by data-key. */
function redraw() {
  if (!node?.isConnected) return;
  const key = document.activeElement?.getAttribute?.('data-key') ?? null;
  const fresh = build();
  node.replaceWith(fresh);
  node = fresh;
  if (key) fresh.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
}

/** { text, error } → a status line (error → alert role). */
function message(m) {
  if (!m) return null;
  return el('p', { class: m.error ? 'appr__error' : 'work__ok', role: m.error ? 'alert' : 'status' }, m.text);
}

async function startReview(type) {
  if (ui.starting) return;
  ui.starting = type;
  ui.reviewMessage = null;
  ui.confirmFull = false;
  redraw();
  let outcome;
  try {
    const { ok, status, body } = await postJson(`/api/reviews/${type}`);
    outcome = ok
      ? { text: `${type === 'full' ? 'Full' : 'Light'} review started. It shows under Now.`, error: false }
      : { text: reviewStartMessage(status, body?.error, body?.reason), error: true };
  } catch {
    outcome = { text: reviewStartMessage(0), error: true };
  }
  ui.starting = null;
  ui.reviewMessage = outcome;
  redraw();
  if (!outcome.error) hooks.onChanged();
}

function reviewButton(type, label) {
  const busy = ui.starting === type;
  return el('button', {
    type: 'button', class: 'btn btn--primary', 'data-key': `review-${type}`, 'aria-disabled': ui.starting ? 'true' : null,
    on: {
      click: () => {
        if (ui.starting) return;
        if (type === 'full') { ui.confirmFull = true; redraw(); return; }
        startReview(type);
      },
    },
  }, busy ? 'Starting…' : label);
}

function reviewControls() {
  const confirm = ui.confirmFull
    ? el('div', { class: 'appr__confirm', role: 'group', 'aria-label': 'Confirm full review' },
      el('p', { class: 'appr__warning' }, el('span', { class: 'appr__warn-icon', 'aria-hidden': 'true' }, '!'), FULL_REVIEW_WARNING),
      el('div', { class: 'appr__buttons' },
        el('button', { type: 'button', class: 'btn btn--primary', 'data-key': 'review-full-confirm', on: { click: () => startReview('full') } }, 'Start full review'),
        el('button', { type: 'button', class: 'btn btn--plain', 'data-key': 'review-full-cancel', on: { click: () => { ui.confirmFull = false; redraw(); } } }, 'Cancel')))
    : null;
  return el('div', { class: 'work__group' },
    el('h3', { class: 'card__title' }, 'Start a review'),
    el('p', { class: 'card__subtitle' }, 'A light review runs the checks and tests; a full review also has every reviewer judge each module.'),
    el('div', { class: 'appr__buttons' }, reviewButton('light', 'Run light review'), reviewButton('full', 'Run full review')),
    confirm, message(ui.reviewMessage));
}

async function saveTask(form) {
  if (ui.saving) return;
  if (!form.reportValidity()) return;
  ui.saving = true;
  ui.taskMessage = null;
  redraw();
  let outcome;
  try {
    const { ok, status, body } = await postJson('/api/tasks', taskPayload(ui.draft));
    if (ok) {
      const who = body.card.runner === 'hub' ? 'a hub worker' : 'the Claude session';
      outcome = { text: `Added: ${body.card.title}. Waiting for ${who}.`, error: false };
      ui.draft = { title: '', detail: '', choice: ui.draft.choice, moduleId: ui.draft.moduleId };
    } else {
      outcome = { text: taskSaveMessage(status, body?.message), error: true };
    }
  } catch {
    outcome = { text: taskSaveMessage(0), error: true };
  }
  ui.saving = false;
  ui.taskMessage = outcome;
  redraw();
  if (!outcome.error) hooks.onChanged();
}

function runnerOption({ key, label }) {
  return el('label', { class: 'work__radio' },
    el('input', {
      type: 'radio', name: 'runner', value: key, 'data-key': `runner-${key}`, checked: ui.draft.choice === key,
      on: { change: () => { ui.draft.choice = key; } },
    }), label);
}

function taskForm() {
  const title = el('input', {
    id: 'task-title', type: 'text', required: true, maxlength: TITLE_MAX, 'data-key': 'task-title', autocomplete: 'off',
    on: { input: (e) => { ui.draft.title = e.target.value; } },
  });
  title.value = ui.draft.title;
  const detail = el('textarea', {
    id: 'task-detail', rows: 4, maxlength: DETAIL_MAX, 'data-key': 'task-detail',
    on: { input: (e) => { ui.draft.detail = e.target.value; } },
  });
  detail.value = ui.draft.detail;
  if (ui.draft.moduleId !== PROJECT_MODULE && !hooks.modules.some((m) => m.id === ui.draft.moduleId)) {
    ui.draft.moduleId = PROJECT_MODULE;
  }
  const moduleSelect = el('select', {
    id: 'task-module', 'data-key': 'task-module',
    on: { change: (e) => { ui.draft.moduleId = e.target.value; } },
  },
  el('option', { value: PROJECT_MODULE }, 'Whole project'),
  ...hooks.modules.map((m) => el('option', { value: m.id }, m.name)));
  moduleSelect.value = ui.draft.moduleId;
  const form = el('form', { class: 'work__form' },
    el('label', { class: 'work__label', for: 'task-title' }, 'Title'), title,
    el('label', { class: 'work__label', for: 'task-detail' }, 'What should be done'), detail,
    el('label', { class: 'work__label', for: 'task-module' }, 'Module (tasks in different modules can run at the same time)'), moduleSelect,
    el('fieldset', { class: 'work__runners' },
      el('legend', { class: 'work__label' }, 'Who does it'),
      ...TASK_CHOICES.map(runnerOption)),
    el('div', { class: 'appr__buttons' },
      el('button', { type: 'submit', class: 'btn btn--primary', 'data-key': 'task-add', 'aria-disabled': ui.saving ? 'true' : null },
        ui.saving ? 'Adding…' : 'Add task')),
    message(ui.taskMessage));
  form.addEventListener('submit', (e) => { e.preventDefault(); saveTask(form); });
  return el('div', { class: 'work__group' },
    el('h3', { class: 'card__title' }, 'New task'),
    el('p', { class: 'card__subtitle' }, 'Your task is approved as soon as you add it. Claude picks up its tasks at the start of each turn.'),
    form);
}

function build() {
  return el('section', { class: 'card work' }, reviewControls(), taskForm());
}

/** The controls card at the top of the Work tab. `opts.onChanged` reloads the tab's data and the Now strip. */
export function workControls(opts = {}) {
  hooks = { ...hooks, ...opts };
  node = build();
  return node;
}

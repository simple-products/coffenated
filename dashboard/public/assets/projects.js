// Projects tab: add a repository (onboarding), review and approve what the onboarding agent proposed, and the
// registry of projects this hub serves with live queue counts.
import { getJson, postJson } from './api.js';
import { dataTable } from './charts.js';
import { el, emptyState } from './dom.js';
import { fmtAgo } from './format.js';

const STATUS = {
  analysing: 'Analysing', proposed: 'Waiting for your approval', failed: 'Failed', active: 'Active', rejected: 'Rejected',
};
const JOB = { analysing: 'analysing the repository…', approving: 'running the checks and activating…' };

/** Kept across re-renders: the add form's draft, messages, and open proposals. */
const ui = { draft: { url: '', id: '', branch: 'main', priority: 'P2' }, message: null, files: new Map(), busy: false };

let pollTimer = null;
/** The last render's arguments: local changes (files shown, a message) redraw without refetching. */
let last = null;
const redraw = () => { if (last) renderProjects(last.panel, last.data, { onChanged: last.onChanged }); };
/** After a write: show its message now, then refetch. */
const afterWrite = (onChanged) => { redraw(); onChanged(); };

function addForm(onChanged) {
  const input = (key, attrs) => {
    const node = el('input', { type: 'text', value: ui.draft[key], ...attrs });
    node.addEventListener('input', () => { ui.draft[key] = node.value; });
    return node;
  };
  const priority = el('select', { 'aria-label': 'Priority' },
    ...['P0', 'P1', 'P2', 'P3'].map((p) => el('option', { value: p, ...(ui.draft.priority === p ? { selected: '' } : {}) },
      { P0: 'P0 · highest', P1: 'P1 · high', P2: 'P2 · normal', P3: 'P3 · low' }[p])));
  priority.addEventListener('change', () => { ui.draft.priority = priority.value; });
  const submit = el('button', { type: 'submit', class: 'btn btn--primary', ...(ui.busy ? { 'aria-disabled': 'true' } : {}) }, 'Analyse repository');
  const form = el('form', { class: 'work__form' },
    el('label', { class: 'work__label' }, 'Git repository', input('url', { placeholder: 'https://github.com/acme/app.git or git@github.com:acme/app.git', required: '' })),
    el('label', { class: 'work__label' }, 'Project id (optional)', input('id', { placeholder: 'derived from the repository name' })),
    el('label', { class: 'work__label' }, 'Branch', input('branch', {})),
    el('label', { class: 'work__label' }, 'Priority ', priority),
    el('div', {}, submit),
    ui.message ? el('p', { class: ui.message.ok ? 'work__ok' : 'notice' }, ui.message.text) : null,
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (ui.busy) return;
    const body = { url: ui.draft.url.trim(), branch: ui.draft.branch.trim() || 'main', priority: ui.draft.priority };
    if (ui.draft.id.trim()) body.id = ui.draft.id.trim();
    ui.busy = true;
    try {
      const r = await postJson('/api/onboarding', body);
      ui.message = r.ok
        ? { ok: true, text: `Analysing ${r.body.project.id}: the onboarding agent reads the repository and proposes its checks, modules and reviewers. Nothing runs until you approve.` }
        : { ok: false, text: r.body?.message ?? (r.status === 409 ? 'Another onboarding job is running; try again when it ends.' : `Could not add (${r.status}).`) };
      if (r.ok) ui.draft = { url: '', id: '', branch: 'main', priority: ui.draft.priority };
    } catch (err) {
      ui.message = { ok: false, text: err.message };
    } finally {
      ui.busy = false;
      afterWrite(onChanged);
    }
  });
  return el('article', { class: 'card' }, el('h3', { class: 'card__title' }, 'Add a project'),
    el('p', { class: 'card__subtitle' }, 'The hub clones the repository, scans it, and asks the onboarding agent to propose checks, modules, reviewers and domain experts fitted to its stack and domain. You review the proposal before anything runs.'),
    form);
}

async function toggleFiles(id, onChanged) {
  if (ui.files.has(id)) ui.files.delete(id);
  else {
    const data = await getJson(`/api/onboarding/${encodeURIComponent(id)}`);
    ui.files.set(id, data ? data.files : []);
  }
  redraw();
}

async function act(id, action, onChanged) {
  if (ui.busy) return;
  ui.busy = true;
  try {
    const r = await postJson(`/api/onboarding/${encodeURIComponent(id)}/${action}`);
    ui.message = r.ok
      ? { ok: true, text: action === 'approve' ? `Approved ${id}: installing dependencies and running its checks once; checks that cannot run here are dropped.` : `Rejected ${id}.` }
      : { ok: false, text: r.body?.message ?? (r.status === 409 ? 'Another onboarding job is running.' : `Failed (${r.status}).`) };
  } finally {
    ui.busy = false;
    afterWrite(onChanged);
  }
}

function onboardingCard(p, now, onChanged) {
  const button = (label, onClick, primary) => {
    const b = el('button', { type: 'button', class: primary ? 'btn btn--primary' : 'btn btn--plain', ...(ui.busy || p.job ? { 'aria-disabled': 'true' } : {}) }, label);
    b.addEventListener('click', onClick);
    return b;
  };
  const files = ui.files.get(p.id);
  const lines = [
    p.summary ? el('p', {}, p.summary) : null,
    p.domain || p.stack?.length ? el('p', { class: 'muted' }, [p.domain, p.stack?.join(', ')].filter(Boolean).join(' · ')) : null,
    p.error ? el('p', { class: 'notice' }, p.error) : null,
    ...(p.warnings ?? []).map((w) => el('p', { class: 'muted' }, `⚠ ${w}`)),
    p.baseline ? el('p', { class: 'muted' }, `Baseline: ${p.baseline.passing.length} checks passing`
      + (p.baseline.failing.length ? ` · already failing: ${p.baseline.failing.map((f) => f.name).join(', ')}` : '')
      + (p.baseline.dropped.length ? ` · dropped (could not run): ${p.baseline.dropped.map((f) => f.name).join(', ')}` : '')) : null,
  ];
  const actions = el('div', { class: 'tl-switch' },
    p.status !== 'analysing' ? button(files ? 'Hide files' : 'View files', () => toggleFiles(p.id, onChanged)) : null,
    p.status === 'proposed' ? button('Approve and activate', () => act(p.id, 'approve', onChanged), true) : null,
    p.status === 'proposed' || p.status === 'failed' ? button('Reject', () => act(p.id, 'reject', onChanged)) : null,
  );
  return el('article', { class: 'card' },
    el('h3', { class: 'card__title' }, `${p.name} (${p.id}) · ${p.priority}`),
    el('p', { class: 'card__subtitle' }, `${p.job ? `Now ${JOB[p.job]}` : STATUS[p.status] ?? p.status} · ${p.repoUrl} @ ${p.branch} · ${fmtAgo(p.at, now)}`),
    ...lines.filter(Boolean), actions,
    ...(files ?? []).map((f) => el('details', {}, el('summary', {}, f.file), el('pre', { class: 'table-scroll' }, f.text))));
}

const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const pct = (x) => `${Math.round(x * 100)}%`;

/** Kept across re-renders: cap fields being edited, by project. */
const capDrafts = new Map();

async function saveSettings(id, patch, onChanged) {
  if (ui.busy) return;
  ui.busy = true;
  try {
    const r = await postJson(`/api/projects/${encodeURIComponent(id)}/settings`, patch);
    ui.message = r.ok
      ? { ok: true, text: `${id}: priority ${r.body.settings.priority}, daily cap ${r.body.settings.dailyTokenCap === null ? 'none' : fmtTokens(r.body.settings.dailyTokenCap)}. hub serve applies it within a minute.` }
      : { ok: false, text: r.body?.message ?? `Could not save (${r.status}).` };
    if (r.ok) capDrafts.delete(id);
  } finally {
    ui.busy = false;
    afterWrite(onChanged);
  }
}

function usageCard(usage, onChanged) {
  if (!usage) return null;
  const rows = usage.projects.map((p) => {
    const prio = el('select', { 'aria-label': `Priority of ${p.id}` },
      ...['P0', 'P1', 'P2', 'P3'].map((x) => el('option', { value: x, ...(p.priority === x ? { selected: '' } : {}) }, x)));
    prio.addEventListener('change', () => saveSettings(p.id, { priority: prio.value }, onChanged));
    const cap = el('input', { type: 'text', size: '9', 'aria-label': `Daily token cap of ${p.id}`, placeholder: 'none',
      value: capDrafts.get(p.id) ?? (p.dailyTokenCap === null ? '' : String(p.dailyTokenCap)) });
    cap.addEventListener('input', () => capDrafts.set(p.id, cap.value));
    const save = el('button', { type: 'button', class: 'btn btn--plain' }, 'Set');
    save.addEventListener('click', () => {
      const raw = cap.value.trim().replace(/[_,s]/g, '');
      const m = /^(d+(?:.d+)?)([kKmM]?)$/.exec(raw);
      const value = raw === '' || raw === 'none' ? null : m ? Math.round(Number(m[1]) * ({ k: 1e3, K: 1e3, m: 1e6, M: 1e6 }[m[2]] ?? 1)) : NaN;
      if (Number.isNaN(value)) { ui.message = { ok: false, text: 'Cap: a number of tokens such as 2000000, 2M or 500k, or empty for none.' }; redraw(); return; }
      saveSettings(p.id, { dailyTokenCap: value }, onChanged);
    });
    return el('tr', {},
      el('td', {}, `${p.name} (${p.id})${p.enabled ? '' : ' · disabled'}`), el('td', {}, prio),
      el('td', {}, cap, ' ', save, p.capped ? el('span', { class: 'muted' }, ' at cap') : null),
      el('td', {}, fmtTokens(p.spent24h)), el('td', {}, fmtTokens(p.spent7d)),
      el('td', {}, `${pct(p.share7d)} / ${pct(p.fairShare)}`), el('td', {}, `${p.cost7d.toFixed(2)}`),
      el('td', {}, String(p.running)), el('td', {}, String(p.approved)), el('td', {}, String(p.waitingForOwner)));
  });
  const plan = usage.plan.length
    ? `Subscription: ${usage.plan.map((w) => `${w.window.replace('_', ' ')} ${pct(w.utilization)}`).join(' · ')}${usage.pressure ? ' · under pressure: only P0 and P1 projects start new work' : ''}`
    : 'No subscription usage sampled yet.';
  return el('article', { class: 'card' },
    el('h3', { class: 'card__title' }, 'Usage and priority'),
    el('p', { class: 'card__subtitle' }, `${plan}. Free worker slots go to the project with the least recent spend for its priority (P0 8×, P1 4×, P2 2×, P3 1×); a project at its daily cap waits. Cost is API-equivalent, not billed.`),
    el('div', { class: 'table-scroll' }, el('table', { class: 'data-table' },
      el('thead', {}, el('tr', {}, ...['Project', 'Priority', 'Daily cap', '24 h', '7 days', 'Share / fair (7 d)', 'Cost (7 d)', 'Running', 'Approved', 'Waiting for you'].map((h) => el('th', {}, h)))),
      el('tbody', {}, ...rows))));
}

async function conventionsAction(path, onChanged, okText) {
  if (ui.busy) return;
  ui.busy = true;
  try {
    const r = await postJson(path);
    ui.message = r.ok ? { ok: true, text: okText } : { ok: false, text: r.body?.message ?? (r.body?.error === 'busy' ? 'Already learning for a project; try again shortly.' : `Could not do that (${r.status}).`) };
  } finally {
    ui.busy = false;
    afterWrite(onChanged);
  }
}

/** The shown project's conventions: the file every agent reads, feedback not learned yet, and a proposal to decide. */
function conventionsCard(c, now, onChanged) {
  if (!c) return null;
  const learn = el('button', { type: 'button', class: 'btn btn--plain', ...(c.unlearned === 0 || c.learning || c.pending || ui.busy ? { disabled: '' } : {}) },
    c.learning ? 'Learning…' : 'Learn from feedback now');
  learn.addEventListener('click', () => conventionsAction('/api/conventions/learn', onChanged,
    'Learning conventions: the proposal appears here in a few minutes.'));
  const p = c.pending;
  let proposal = null;
  if (p) {
    const accept = el('button', { type: 'button', class: 'btn btn--primary', ...(ui.busy ? { disabled: '' } : {}) }, 'Accept conventions');
    accept.addEventListener('click', () => conventionsAction(`/api/conventions/${p.id}/accept`, onChanged, 'Conventions updated: every agent of this project reads them from its next run.'));
    const reject = el('button', { type: 'button', class: 'btn btn--plain', ...(ui.busy ? { disabled: '' } : {}) }, 'Reject');
    reject.addEventListener('click', () => conventionsAction(`/api/conventions/${p.id}/reject`, onChanged, 'Proposal rejected; the conventions stay as they are.'));
    proposal = el('div', { class: 'onb__proposal' },
      el('h4', {}, `Proposed ${fmtAgo(p.createdAt, now)}`),
      p.changes.length ? el('ul', {}, ...p.changes.map((x) => el('li', {}, x))) : null,
      el('details', {}, el('summary', {}, 'Proposed conventions.md'), el('pre', { class: 'onb__file' }, p.conventions)),
      el('div', { class: 'appr__buttons' }, accept, reject));
  }
  return el('article', { class: 'card' },
    el('h3', { class: 'card__title' }, `Conventions · ${c.projectId}`),
    el('p', { class: 'card__subtitle' }, `Rules every agent of this project follows, learned from your feedback on cards (comments, requested changes, reject reasons). ${c.unlearned} feedback item(s) not learned yet; the hub proposes an update by itself at 3.`),
    proposal,
    el('details', {}, el('summary', {}, 'Current conventions.md'), el('pre', { class: 'onb__file' }, c.conventions.trim() === '' ? '(none yet)' : c.conventions)),
    el('div', { class: 'appr__buttons' }, learn));
}

export function renderProjects(panel, data, { onChanged } = { onChanged: () => undefined }) {
  last = { panel, data, onChanged };
  const now = Date.parse(data.generatedAt) || Date.now();
  const onboarding = data.onboarding ?? [];
  clearTimeout(pollTimer);
  // While an analysis or approval runs, refresh every 5 s so its result shows up.
  if (data.onboardingRunning || onboarding.some((p) => p.status === 'analysing') || data.conventions?.learning) pollTimer = setTimeout(onChanged, 5_000);
  const registry = data.projects.length === 0 ? emptyState('No projects registered.')
    : el('article', { class: 'card' }, el('div', { class: 'table-scroll' }, dataTable('Registered projects',
      ['Project', 'State', 'Waiting for you', 'Approved', 'Running', 'Done (7 days)', 'Failed (7 days)', 'Branches', 'Last activity'],
      data.projects.map((p) => [`${p.name} (${p.id})`, p.enabled ? 'Enabled' : 'Disabled', p.cards.open, p.cards.approved, p.cards.running,
        p.cards.done7d, p.cards.failed7d, `${p.branchPrefix}* from ${p.defaultBranch}`, p.lastActivityAt ? fmtAgo(p.lastActivityAt, now) : '—']))));
  // A fresh install: only the placeholder project, with no repository. The add form comes first, and the usage and
  // conventions of a project that cannot run are left out.
  const fresh = !data.projects.some((p) => p.repoUrl) && onboarding.length === 0;
  const add = data.onboardingAvailable === false ? null : addForm(onChanged);
  panel.replaceChildren(...[
    el('div', { class: 'prod__bar' }, el('div', {}, el('h2', { class: 'section-title' }, 'Projects'),
      el('p', { class: 'card__subtitle' }, 'Every card, review and run belongs to one project. Add a repository to onboard it.'))),
    fresh ? add : null,
    fresh ? null : usageCard(data.usage, onChanged),
    fresh ? null : conventionsCard(data.conventions, now, onChanged),
    fresh ? null : add,
    ...onboarding.filter((p) => p.status !== 'rejected').map((p) => onboardingCard(p, now, onChanged)),
    registry,
  ].filter(Boolean));
}

// A card's Result panel: what the worker says it did, where the work is now, the files it changed with their diffs,
// links to the repo host, and the full step-by-step log (#ops/<runId>). Loaded when first opened; kept across refreshes.
import { getJson } from './api.js';
import { el } from './dom.js';

/** Open panels and loaded results survive the tab's 60 s re-render (keyed by card id; refetched when the status moves). */
const open = new Set();
const cache = new Map();

const STAGES = [
  ['branch', 'On its branch'],
  ['integration', 'In hub/integration (staging)'],
  ['main', 'On main'],
];
const FILE_STATUS = { A: 'added', M: 'changed', D: 'deleted', R: 'renamed' };

function stageLine(stage) {
  if (!stage) return null;
  const at = STAGES.findIndex(([k]) => k === stage);
  return el('ol', { class: 'res__stages', 'aria-label': 'Where the work is' },
    STAGES.map(([k, label], i) => el('li', { class: i < at ? 'is-past' : i === at ? 'is-now' : '' , 'aria-current': i === at ? 'step' : null }, label)));
}

function diffLines(patch) {
  const pre = el('pre', { class: 'pre res__diff' });
  for (const line of patch.split('\n')) {
    const cls = line.startsWith('+') && !line.startsWith('+++') ? 'res__add'
      : line.startsWith('-') && !line.startsWith('---') ? 'res__del'
        : line.startsWith('@@') ? 'res__hunk' : null;
    pre.append(cls ? el('span', { class: cls }, `${line}\n`) : `${line}\n`);
  }
  return pre;
}

function fileItem(f) {
  const counts = f.added === null ? 'binary' : `+${f.added} −${f.removed}`;
  const head = [el('code', {}, f.path), ' ', el('span', { class: 'muted' }, `${FILE_STATUS[f.status] ?? f.status} · ${counts}`)];
  if (!f.patch) return el('li', { class: 'res__file' }, ...head, el('span', { class: 'muted' }, ' (diff too large here; see the repo link)'));
  const d = el('details', { class: 'fold res__file' }, el('summary', {}, ...head));
  let built = false;
  d.addEventListener('toggle', () => {
    if (d.open && !built) { built = true; d.append(diffLines(f.patch)); }
  });
  return el('li', {}, d);
}

function link(href, text) {
  return href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text) : null;
}

function body(r, card) {
  const links = [
    r.runId ? el('a', { href: `#ops/${encodeURIComponent(r.runId)}` }, r.status === 'running' ? 'Watch the live log' : 'Full log (every step the agent took)') : null,
    link(r.links.compare, 'Changes on GitHub'),
    link(r.links.branch, 'Browse the branch'),
    r.stage === 'integration' ? link(r.links.integration, 'Merge staging into main on GitHub') : null,
  ].filter(Boolean);
  return el('div', { class: 'res' },
    r.next !== card.next ? el('p', { class: 'res__next' }, el('strong', {}, 'Now: '), r.next) : null, // git knows more than the card line
    stageLine(r.stage),
    links.length ? el('p', { class: 'res__links' }, links.flatMap((a, i) => (i ? [' · ', a] : [a]))) : null,
    r.summary
      ? el('div', {}, el('h4', { class: 'res__h' }, 'What the agent says it did'), el('pre', { class: 'pre res__summary' }, r.summary))
      : el('p', { class: 'muted' }, r.status === 'running' ? 'The agent has not finished yet.' : 'The agent left no summary.'),
    r.result ? el('p', { class: 'muted' }, 'Hub: ', r.result) : null,
    r.files.length
      ? el('div', {},
        el('h4', { class: 'res__h' }, `Files changed (${r.files.length})`),
        el('ul', { class: 'res__files' }, r.files.map(fileItem)),
        r.commits.length ? el('p', { class: 'muted' }, `Commits: ${r.commits.map((c) => `${c.sha.slice(0, 7)} ${c.subject}`).join(' · ')}`) : null)
      : null,
    r.gitNote ? el('p', { class: 'muted' }, r.gitNote) : null);
}

async function load(card, box) {
  const key = `${card.id}:${card.status}`;
  let r = cache.get(key);
  if (!r) {
    try {
      r = await getJson(`/api/cards/${encodeURIComponent(card.id)}/result`);
      if (!r) throw new Error('not found');
      if (card.status !== 'running') cache.set(key, r); // a running card's summary and diff still change
    } catch {
      box.replaceChildren(box.firstChild, el('p', { class: 'appr__error', role: 'alert' }, "Couldn't load the result. Close and open it to retry."));
      return;
    }
  }
  if (box.isConnected || box.open) box.replaceChildren(box.firstChild, body(r, card));
}

/** The Result fold for a card with a run (running, done or failed); null otherwise. */
export function resultPanel(card) {
  if (!card.hasRun || !['running', 'done', 'failed'].includes(card.status)) return null;
  const label = card.status === 'running' ? 'Progress and live log' : 'See the result';
  const box = el('details', { class: 'fold appr__resultbox', ...(open.has(card.id) ? { open: '' } : {}) }, el('summary', {}, label));
  const fill = () => {
    if (box.children.length === 1) box.append(el('p', { class: 'muted' }, 'Loading…'));
    load(card, box);
  };
  box.addEventListener('toggle', () => {
    if (box.open) { open.add(card.id); fill(); } else open.delete(card.id);
  });
  if (open.has(card.id)) queueMicrotask(fill);
  return box;
}

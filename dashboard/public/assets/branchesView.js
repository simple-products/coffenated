// Branches tab, pure parts: stage groups, the progress dots of one branch, and the filters. No DOM here (tested in Node).

export const STEPS = ['queued', 'running', 'checks', 'integrated', 'main'];
export const STEP_LABELS = {
  queued: 'Queued', running: 'Running', checks: 'Checks', integrated: 'On hub/integration', main: 'On main',
};

/** Pipeline groups, in display order: a row's stage maps onto one ("checks" belongs to Running). */
export const GROUPS = [
  { key: 'queued', label: 'Queued', stages: ['queued'] },
  { key: 'running', label: 'Running', stages: ['running', 'checks'] },
  { key: 'integrated', label: 'Integrated – waiting for main', stages: ['integrated'] },
  { key: 'main', label: 'On main', stages: ['main'] },
  { key: 'failed', label: 'Not merged', stages: ['failed'] },
];

export const FAILURE_LABELS = {
  checks: 'Checks failed', push: 'Push rejected', conflict: 'Merge conflict', timeout: 'Timed out',
  'no-changes': 'No changes', interrupted: 'Interrupted', other: 'Other',
};

export const WINDOWS = [{ hours: 24, label: '24 h' }, { hours: 168, label: '7 days' }, { hours: 0, label: 'All' }];

export const groupOf = (stage) => GROUPS.find((g) => g.stages.includes(stage))?.key ?? 'failed';

/**
 * One state per step for the progress dots: 'done', 'current' (where it is now), 'failed' (the step that failed),
 * or 'todo'. An integrated row has integrated 'done' and main 'todo'; a row on main has every step done.
 */
export function stepStates(row) {
  const target = row.stage === 'failed' ? row.failedAt ?? 'running' : row.stage;
  const at = STEPS.indexOf(target);
  return STEPS.map((step, i) => {
    if (i < at) return 'done';
    if (i > at) return 'todo';
    if (row.stage === 'failed') return 'failed';
    if (step === 'integrated' || step === 'main') return 'done';
    return 'current';
  });
}

/** Filter key: '' (all), a group key ('queued'…'failed'), or 'fail:<kind>'. */
function matchesStage(row, key) {
  if (!key) return true;
  if (key.startsWith('fail:')) return row.failure?.kind === key.slice('fail:'.length);
  return groupOf(row.stage) === key;
}

function matchesSearch(row, q) {
  if (!q) return true;
  const hay = [row.id, row.title, row.branch, row.moduleName, row.failure?.reason, row.result].filter(Boolean).join('\n').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

/** Rows passing the module, stage/failure and search filters (the time window is applied by the server). */
export function filterRows(rows, f) {
  return rows.filter((r) => (!f.module || r.moduleId === f.module) && matchesStage(r, f.stage) && matchesSearch(r, (f.search ?? '').trim()));
}

/** List order: what needs attention first (not merged, running), then waiting, then done. */
export const LIST_ORDER = ['failed', 'running', 'integrated', 'queued', 'main'];

/** Rows by group, in LIST_ORDER, empty groups left out; rows keep the server's newest-first order. */
export function groupRows(rows) {
  return LIST_ORDER.map((k) => GROUPS.find((g) => g.key === k))
    .map((g) => ({ ...g, rows: rows.filter((r) => g.stages.includes(r.stage)) })).filter((g) => g.rows.length > 0);
}

/** "main is 3 commits behind hub/integration", or why nothing can be said. */
export function mainGapText(integration, gitOk) {
  if (!gitOk) return 'Git facts unavailable: stages come from the card results only.';
  const n = integration.aheadOfMain;
  if (n === null || n === undefined) return 'hub/integration not found.';
  if (n === 0) return 'main has everything on hub/integration.';
  return `main is ${n} commit${n === 1 ? '' : 's'} behind hub/integration.`;
}

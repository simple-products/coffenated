// Shell: hash router, tabs, header freshness stamp, 60 s refresh; the Now strip polls every 10 s while active.
import { currentProject, getJson, postJson, setProject } from './api.js';
import { renderApprovals } from './approvals.js';
import { fetchHome, renderHome } from './home.js';
import { registerWorker } from './push.js';
import { fetchBranches, renderBranches, showBranchRow } from './branches.js';
import { fetchDelivery, renderDelivery } from './delivery.js';
import { contentKey, el, emptyState, renderKeepingUi } from './dom.js';
import { fmtAgo, parseRoute } from './format.js';
import { closeDetail, isDetailOpen, openDetail, renderModules } from './modules.js';
import { nowIsActive, renderNow } from './now.js';
import { fetchOps, renderOps } from './ops.js';
import { renderOverview } from './overview.js';
import { fetchProductivity, isAlerting, renderProductivity } from './productivity.js';
import { renderProjects } from './projects.js';
import { renderSupervisor } from './supervisor.js';
import { fetchTimeline, renderTimeline, updateWaitingTile } from './timeline.js';
import { timelineRefresh } from './timelineLayout.js';
import { fetchTeam, renderTeam } from './team.js';
import { cancelThread, showThread } from './thread.js';

const TABS = ['home', 'projects', 'overview', 'approvals', 'modules', 'ops', 'team', 'timeline', 'branches', 'delivery', 'productivity'];
/** The hub level: every project at once. Every other tab is inside one project (modules, agents, scores, work). */
const HUB_TABS = new Set(['home', 'projects']);
const levelOf = (tab) => (HUB_TABS.has(tab) ? 'hub' : 'project');
/** Enabled projects (for the switcher and the project bar) and the one hub.config.json names. */
const known = { projects: [], hubProject: null };
const REFRESH_MS = 60_000;
const NOW_ACTIVE_MS = 10_000;
const state = {
  tab: 'home', view: '', detailId: null, runId: null, seq: 0, rendered: new Set(), keys: {},
  runsOffset: 0, runs: [], lastRunAt: null, nowSeq: 0, nowTimer: null, nowKey: null, timelineHours: 6, timelineLive: false, nowData: null, teamHours: 24,
  branchHours: 168, deliveryPeriod: '7d', productivity: { period: '7d', project: undefined, node: undefined },
};
const LOADERS = {
  home: () => fetchHome(),
  overview: () => getJson('/api/overview'),
  modules: () => getJson('/api/modules'),
  ops: () => fetchOps(state.runsOffset),
  timeline: () => fetchTimeline(state.timelineHours),
  team: () => fetchTeam(state.teamHours),
  branches: () => fetchBranches(state.branchHours),
  delivery: () => fetchDelivery(state.deliveryPeriod),
  approvals: () => getJson('/api/approvals'),
  productivity: () => fetchProductivity(state.productivity),
  projects: async () => {
    const [p, o, u, c] = await Promise.all([getJson('/api/projects'), getJson('/api/onboarding'), getJson('/api/usage'), getJson('/api/conventions')]);
    return { ...p, onboarding: o?.projects ?? [], onboardingRunning: o?.running ?? null, onboardingAvailable: o !== null, usage: u, conventions: c };
  },
};

const $ = (id) => document.getElementById(id);

const parseHash = () => parseRoute(location.hash, TABS);

/** The project a project-level tab shows: the chosen one, else the configured one. */
const shownProject = () => currentProject() ?? known.hubProject ?? known.projects[0]?.id ?? null;

/** Hub level shows Home and Projects; project level shows the project's own tabs under its name and a way back. */
function showLevel(level) {
  for (const t of TABS) $(`tab-${t}`).hidden = levelOf(t) !== level;
  $('crumbs').hidden = level !== 'project';
  $('now').hidden = level !== 'project'; // the Now strip is one project's activity
  document.body.dataset.level = level;
  const id = shownProject();
  const p = known.projects.find((x) => x.id === id);
  $('crumb-name').textContent = p ? (p.name === p.id ? p.id : p.name) : (id ?? '');
  $('project-picker-wrap').hidden = known.projects.length < 2;
}

function selectTab(tab) {
  showLevel(levelOf(tab));
  for (const t of TABS) {
    const active = t === tab;
    const btn = $(`tab-${t}`);
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
    $(`panel-${t}`).hidden = !active;
  }
}

/** Header freshness for a tab's payload: { label, stale, staleText, generatedAt } or null. */
function stampInfo(tab, data) {
  if (tab === 'home') {
    const h = data.home;
    if (!h) return null;
    const n = h.projects.filter((p) => p.enabled && p.hasRepository !== false).length;
    return { label: `${n} project${n === 1 ? '' : 's'} running`, stale: false, staleText: '', generatedAt: h.generatedAt };
  }
  if (tab === 'ops') {
    if (data.offset === 0) state.lastRunAt = data.runs.runs[0]?.startedAt ?? null;
    const at = state.lastRunAt;
    const now = Date.parse(data.ops.generatedAt) || Date.now();
    return {
      label: at ? `Last run ${fmtAgo(at, now)}` : 'No runs yet', stale: data.ops.stale,
      staleText: at ? 'Stale: no run in 26 h' : 'Stale: no runs yet', generatedAt: data.ops.generatedAt,
    };
  }
  if (tab === 'timeline') {
    const { running, stalled } = data.totals;
    return {
      label: `${running} running${stalled ? ` · ${stalled} stalled` : ''}`, stale: false, staleText: '',
      generatedAt: data.generatedAt,
    };
  }
  if (tab === 'team') {
    const working = data.nodes.filter((n) => n.active).length;
    return {
      label: `${working} working now · ${data.totals.messages} messages`, stale: false, staleText: '', generatedAt: data.generatedAt,
    };
  }
  if (tab === 'branches') {
    const live = data.counts.stages.running + data.counts.stages.checks;
    const waiting = data.counts.stages.integrated;
    return {
      label: `${live} running · ${waiting} waiting for main · ${data.counts.stages.failed} not merged`,
      stale: false, staleText: '', generatedAt: data.generatedAt,
    };
  }
  if (tab === 'productivity') {
    return {
      label: `${data.totals.cards} cards finished · average ${data.totals.avgMin} min`, stale: false, staleText: '',
      generatedAt: data.generatedAt,
    };
  }
  if (tab === 'projects') {
    return { label: `${data.projects.length} project${data.projects.length === 1 ? '' : 's'}`, stale: false, staleText: '', generatedAt: data.generatedAt };
  }
  if (tab === 'delivery') {
    return {
      label: `${data.commits.integration.count} commits · ${data.merges.count} merges · ${data.open.count} open merge requests`,
      stale: false, staleText: '', generatedAt: data.generatedAt,
    };
  }
  if (tab === 'approvals') {
    const waiting = data.open.length;
    return {
      label: waiting === 0 ? 'No cards waiting' : `${waiting} card${waiting === 1 ? '' : 's'} waiting for you`,
      stale: false, staleText: '', generatedAt: data.generatedAt,
    };
  }
  const now = Date.parse(data.generatedAt) || Date.now();
  const full = data.lastReviewAt ? `Last full review ${fmtAgo(data.lastReviewAt, now)}` : 'No full review yet';
  const checks = data.lastCheckAt ? ` · Checks updated ${fmtAgo(data.lastCheckAt, now)}` : '';
  return {
    label: `${full}${checks}`, stale: data.stale,
    staleText: data.lastReviewAt ? 'Stale: no full review in 26 h' : 'Stale: never fully reviewed', generatedAt: data.generatedAt,
  };
}

function setStamp(info) {
  $('stamp-review').textContent = info ? info.label : '';
  $('stale-badge').hidden = !info?.stale;
  $('stale-text').textContent = info?.staleText ?? '';
  $('stamp-updated').textContent = info ? `Updated ${fmtAgo(info.generatedAt)}` : '';
}

function showError(panel) {
  setStampError();
  if (state.rendered.has(panel.id)) return; // keep the previous render
  panel.replaceChildren(el('section', { class: 'card' },
    emptyState("Couldn't reach the hub. It retries every minute.")));
}

function setStampError() {
  $('stamp-updated').textContent = 'Update failed, retrying';
}

/** Fetch and draw the Now strip, then schedule the next poll: 10 s while anything runs or waits, else 60 s. */
async function loadNow() {
  const seq = ++state.nowSeq;
  if (state.nowTimer) clearTimeout(state.nowTimer);
  state.nowTimer = null;
  let active = false;
  if (!document.hidden) {
    try {
      const data = await getJson('/api/now');
      if (seq !== state.nowSeq) return;
      state.nowData = data;
      if (state.tab === 'timeline') updateWaitingTile($('panel-timeline') ?? document, data.waiting, Date.parse(data.generatedAt), data.waitingTotal);
      active = nowIsActive(data);
      // While jobs run the timeline's bars grow: redraw it with the strip instead of once a minute, and once more
      // when the last job ends (not on the strip's first load, which arrives just after the tab's own).
      const tl = timelineRefresh(state.timelineLive, data);
      const live = state.tab === 'timeline' || state.tab === 'team';
      if (tl.refresh && state.nowKey !== null && live && state.runId === null) loadTab();
      state.timelineLive = tl.live;
      const key = contentKey(data);
      // Unchanged and idle: keep the DOM. While active, redraw anyway: elapsed times move.
      if (key !== state.nowKey || active) renderKeepingUi($('now'), () => renderNow($('now'), data, onResume));
      state.nowKey = key;
    } catch {
      if (seq !== state.nowSeq) return; // keep the last strip; retry on the next poll
    }
    loadSupervisor();
  }
  state.nowTimer = setTimeout(loadNow, active ? NOW_ACTIVE_MS : REFRESH_MS);
}

/** The supervisor banner, polled with the Now strip; a failed read keeps the last banner. */
async function loadSupervisor() {
  try {
    renderSupervisor($('supervisor'), await getJson('/api/supervisor'));
  } catch {
    // keep the last banner; retry on the next poll
  }
}

/** Resume a halted worker, then redraw the strip. */
async function onResume() {
  try {
    await postJson('/api/worker/resume');
  } finally {
    loadNow();
  }
}

function onTeamHours(hours) {
  state.teamHours = hours;
  loadTab();
}

function onBranchHours(hours) {
  state.branchHours = hours;
  loadTab();
}

function onDeliveryPeriod(period) {
  state.deliveryPeriod = period;
  loadTab();
}

function onProductivityFilter(change) {
  state.productivity = { ...state.productivity, ...change };
  loadTab();
}

function onTimelineHours(hours) {
  state.timelineHours = hours;
  loadTab();
}

/** After a write on the Work tab: refresh the tab and the strip at once. */
function onWorkChanged() {
  loadNow();
  return loadTab();
}

function onRunsPage(offset) {
  state.runsOffset = offset;
  loadTab();
}

function renderTab(tab, panel, data) {
  if (tab === 'home') renderHome(panel, data, { open: openProject, onChanged: loadTab });
  else if (tab === 'overview') renderOverview(panel, data, Date.parse(data.generatedAt) || Date.now());
  else if (tab === 'modules') renderModules(panel, data, (id) => { location.hash = `#modules/${encodeURIComponent(id)}`; });
  else if (tab === 'approvals') renderApprovals(panel, data, { onChanged: onWorkChanged });
  else if (tab === 'productivity') renderProductivity(panel, data, { onChange: onProductivityFilter });
  else if (tab === 'projects') renderProjects(panel, data, { onChanged: loadTab });
  else if (tab === 'team') renderTeam(panel, data, { onHours: onTeamHours });
  else if (tab === 'branches') renderBranches(panel, data, { onHours: onBranchHours });
  else if (tab === 'delivery') renderDelivery(panel, data, { onPeriod: onDeliveryPeriod });
  else if (tab === 'timeline') renderTimeline(panel, data, { onHours: onTimelineHours, waiting: state.nowData?.waiting ?? null, waitingTotal: state.nowData?.waitingTotal });
  else {
    state.runs = data.runs.runs;
    renderOps(panel, data, onRunsPage);
  }
}

async function loadTab() {
  const { tab, view } = state;
  const panel = $(`panel-${tab}`);
  const seq = ++state.seq;
  panel.classList.add('is-refreshing');
  panel.setAttribute('aria-busy', 'true');
  try {
    const data = await LOADERS[tab]();
    if (seq !== state.seq || view !== state.view) return;
    const key = contentKey(data);
    if (state.rendered.has(panel.id) && state.keys[tab] === key) {
      setStamp(stampInfo(tab, data)); // same content: keep the DOM and the user's state untouched
      return;
    }
    renderKeepingUi(panel, () => renderTab(tab, panel, data));
    state.keys[tab] = key;
    state.rendered.add(panel.id);
    $('tooltip').hidden = true; // its target may have been replaced
    setStamp(stampInfo(tab, data));
  } catch (err) {
    if (seq === state.seq) showError(panel);
  } finally {
    panel.classList.remove('is-refreshing');
    panel.removeAttribute('aria-busy');
  }
}

async function syncDetail() {
  if (!state.detailId) {
    closeDetail();
    return;
  }
  try {
    await openDetail(state.detailId, onDetailClosed);
  } catch (err) {
    $('detail-body').replaceChildren(emptyState("Couldn't load this module. It retries every minute."));
  }
}

function onDetailClosed() {
  if (parseHash().detailId) location.hash = '#modules';
}

/** Conversation view of one run: replaces the ops list until the hash leaves #ops/<id>. */
function openRun(runId) {
  const panel = $('panel-ops');
  state.rendered.delete(panel.id); // the list must be re-rendered on the way back
  delete state.keys.ops;
  state.seq += 1; // drop any in-flight list response
  panel.classList.remove('is-refreshing');
  $('tooltip').hidden = true;
  setStamp(null); // freshness belongs to the runs list, not to one conversation
  const summary = state.runs.find((r) => r.id === runId) ?? null;
  showThread(panel, runId, summary);
}

function route() {
  const next = parseHash();
  const runId = next.tab === 'ops' ? next.detailId : null;
  const view = runId === null ? next.tab : `ops/${runId}`;
  const viewChanged = view !== state.view || (!runId && !state.rendered.has(`panel-${next.tab}`));
  if (viewChanged && state.runId !== null) cancelThread();
  state.tab = next.tab;
  state.view = view;
  state.runId = runId;
  state.detailId = next.tab === 'modules' ? next.detailId : null;
  if (next.tab === 'branches' && next.detailId) showBranchRow(next.detailId);
  selectTab(state.tab);
  if (viewChanged) {
    if (runId === null) loadTab();
    else openRun(runId);
  }
  syncDetail();
}

/** A dot on the Productivity tab while the last week is slower than usual. Best effort: failures leave it as is. */
async function loadAlert() {
  try {
    const data = await getJson('/api/productivity?period=7d');
    $('tab-productivity').classList.toggle('tab--alert', isAlerting(data.alert));
    $('tab-productivity').title = isAlerting(data.alert) ? data.alert.text : '';
  } catch { /* the tab still works without the dot */ }
}

function refresh() {
  if (document.hidden) return;
  loadAlert();
  loadProjectPicker();
  if (state.runId === null) loadTab(); // a conversation keeps its loaded pages; reopen it to refresh
  if (state.detailId && isDetailOpen()) syncDetail();
}

function onTabKey(e) {
  const tabs = TABS.filter((t) => levelOf(t) === levelOf(state.tab));
  const i = tabs.indexOf(e.target.id.replace('tab-', ''));
  if (i < 0) return;
  const moves = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 };
  if (!(e.key in moves)) return;
  e.preventDefault();
  const next = tabs[(moves[e.key] + tabs.length) % tabs.length];
  $(`tab-${next}`).focus();
  location.hash = `#${next}`;
}

/**
 * The project switcher in the project bar: shown when more than one project is enabled. Choosing one re-renders
 * the project's tabs for it. A stored choice that is no longer enabled is dropped.
 */
async function loadProjectPicker() {
  let list = [];
  try {
    const r = await getJson('/api/projects');
    list = (r?.projects ?? []).filter((p) => p.enabled);
    known.projects = list;
    known.hubProject = r?.hubProject ?? null;
  } catch {
    return;
  }
  if (currentProject() && !list.some((p) => p.id === currentProject())) {
    setProject(null);
    resetViews();
  }
  showLevel(levelOf(state.tab));
  const select = $('project-picker');
  if (list.length < 2) return;
  const chosen = shownProject();
  select.replaceChildren(...list.map((p) => el('option', { value: p.id, ...(p.id === chosen ? { selected: '' } : {}) }, p.name === p.id ? p.id : `${p.name} (${p.id})`)));
}

function resetViews() {
  state.rendered.clear();
  state.keys = {};
  state.nowKey = null;
}

/** From Home: open one project at a tab (its Overview, Work, …) or the Projects page for it. */
function openProject(id, tab) {
  setProject(id);
  resetViews();
  loadProjectPicker();
  loadNow();
  if (location.hash === `#${tab}`) route();
  else location.hash = `#${tab}`;
}

function onProjectChosen(e) {
  setProject(e.target.value);
  resetViews();
  showLevel(levelOf(state.tab));
  loadTab();
  loadNow();
}

function start() {
  registerWorker();
  $('project-picker').addEventListener('change', onProjectChosen);
  loadProjectPicker();
  $('tablist').addEventListener('keydown', onTabKey);
  window.addEventListener('hashchange', route);
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); loadNow(); } });
  setInterval(refresh, REFRESH_MS);
  loadAlert();
  state.view = '';
  route();
  renderNow($('now'), null);
  loadNow();
}

start();

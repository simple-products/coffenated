// Tiny DOM builders. All text goes in through createTextNode / textContent, never innerHTML.
import { isWebWork, WEB_BADGE } from './format.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function apply(node, attrs) {
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') node.textContent = String(value);
    else if (key === 'on') for (const [ev, fn] of Object.entries(value)) node.addEventListener(ev, fn);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
}

/** el('p', { class: 'x' }, 'text', otherNode) */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  apply(node, attrs);
  append(node, children);
  return node;
}

/** Same as el() but in the SVG namespace. */
export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  apply(node, attrs);
  append(node, children);
  return node;
}

export const EMPTY_REVIEW = "No review yet. The Reporter's first nightly run fills this.";

/** A calm, intentional empty state: icon, one line of text. */
export function emptyState(text, extra) {
  return el('div', { class: 'empty' },
    el('span', { class: 'empty__icon', 'aria-hidden': 'true' }, '○'),
    el('p', { class: 'empty__text' }, text),
    extra ?? null);
}

const BAND_META = {
  good: { icon: '✓', label: 'good' },
  warning: { icon: '!', label: 'warning' },
  critical: { icon: '✕', label: 'critical' },
  none: { icon: '–', label: 'not reviewed' },
};

/** Icon + custom text in a band's color; `label` defaults to the band name. Never color alone. */
export function bandBadge(band, label) {
  const key = band in BAND_META ? band : 'none';
  const meta = BAND_META[key];
  return el('span', { class: `status status--${key}` },
    el('span', { class: 'status__icon', 'aria-hidden': 'true' }, meta.icon),
    el('span', { class: 'status__label' }, label ?? meta.label));
}

const SEVERITY_META = {
  critical: { band: 'critical', icon: '✕', label: 'Critical' },
  high: { band: 'warning', icon: '!', label: 'High' },
  medium: { band: 'muted', icon: '•', label: 'Medium' },
  low: { band: 'muted', icon: '•', label: 'Low' },
  info: { band: 'neutral', icon: 'ℹ', label: 'Release' },
  task: { band: 'neutral', icon: '✎', label: 'Task' },
};

/** Icon + text label for a finding severity. */
export function severityBadge(severity) {
  const meta = SEVERITY_META[severity] ?? SEVERITY_META.low;
  return el('span', { class: `status status--${meta.band}` },
    el('span', { class: 'status__icon', 'aria-hidden': 'true' }, meta.icon),
    el('span', { class: 'status__label' }, meta.label));
}

/** The "web" badge of a researcher card (icon + text, never color alone); null for other work. */
export function webBadge(item) {
  if (!isWebWork(item)) return null;
  return el('span', { class: 'status status--neutral', title: 'Research card: reads the web, writes docs/research/ only' },
    el('span', { class: 'status__icon', 'aria-hidden': 'true' }, '◍'),
    el('span', { class: 'status__label' }, WEB_BADGE));
}

export const DIMENSION_LABELS = {
  overall: 'Overall health',
  domain: 'Domain fit',
  tests: 'Test coverage',
  security: 'Security',
  docs: 'Docs',
};

/** Stable comparison key for a payload: everything except the generatedAt timestamp. */
export function contentKey(data) {
  return JSON.stringify(data, (k, v) => (k === 'generatedAt' ? undefined : v));
}

/**
 * Re-render `panel` via `render()` while keeping what the user did: charts switched to their
 * table view (figure[data-key]), horizontal scroll of [data-scroll-key] regions, and focus on
 * the element with the same data-key.
 */
export function renderKeepingUi(panel, render) {
  const tables = [...panel.querySelectorAll('figure[data-key]')]
    .filter((f) => f.querySelector('.chart__table:not([hidden])')).map((f) => f.dataset.key);
  const scrolls = [...panel.querySelectorAll('[data-scroll-key]')].map((n) => [n.dataset.scrollKey, n.scrollLeft]);
  const active = document.activeElement;
  const focusKey = active && panel.contains(active) ? active.getAttribute('data-key') : null;
  render();
  for (const key of tables) panel.querySelector(`figure[data-key="${CSS.escape(key)}"] .chart__toggle`)?.click();
  for (const [key, left] of scrolls) {
    const node = panel.querySelector(`[data-scroll-key="${CSS.escape(key)}"]`);
    if (node) node.scrollLeft = left;
  }
  if (focusKey) panel.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
}

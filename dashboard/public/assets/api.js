// Same-origin JSON reads and the action POSTs (decisions, start a review, new task). On this machine there is no login;
// through the private https address a paired device signs in with a cookie (a 401 sends it to the pairing page).

const PROJECT_KEY = 'hub.project';
let project = null;
try {
  project = localStorage.getItem(PROJECT_KEY);
} catch {
  // storage blocked: the configured project
}

// A notification links to `/?project=<id>#tab`: take the project, then drop it from the address.
try {
  const fromUrl = new URLSearchParams(location.search).get('project');
  if (fromUrl) {
    project = fromUrl;
    localStorage.setItem(PROJECT_KEY, fromUrl);
  }
  if (location.search) history.replaceState(null, '', location.pathname + location.hash);
} catch {
  // storage blocked: kept for this page only
}

/** The project the dashboard shows (null = the hub's configured project). */
export const currentProject = () => project;

export function setProject(id) {
  project = id || null;
  try {
    if (project) localStorage.setItem(PROJECT_KEY, project);
    else localStorage.removeItem(PROJECT_KEY);
  } catch {
    // kept for this page only
  }
}

/** Hub-wide routes: the project lists, the all-projects home, devices, pairing and push. */
const HUB_WIDE = ['/api/projects', '/api/onboarding', '/api/home', '/api/devices', '/api/push', '/api/pair'];

/** Every API call names the chosen project, except the hub-wide ones. */
function withProject(path) {
  if (!project || !path.startsWith('/api/') || HUB_WIDE.some((p) => path.startsWith(p))) return path;
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}`;
}

/** A device reaching the hub through its https address without (or with a revoked) pairing: go pair. */
function pairIfSignedOut(res) {
  if (res.status === 401 && location.pathname !== '/pair') location.assign('/pair');
}

/** GET a JSON payload; null on 404, throws Error on other failures. */
export async function getJson(path) {
  const res = await fetch(withProject(path), {
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (res.status === 404) return null;
  pairIfSignedOut(res);
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

/**
 * POST an action with the X-Hub-Action header the server requires: bodiless (approve/reject, start a review)
 * or with a JSON `body` (new task). Returns { ok, status, body }; throws Error when the hub is unreachable.
 */
export async function postJson(path, body) {
  const headers = { Accept: 'application/json', 'X-Hub-Action': '1' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(withProject(path), {
    method: 'POST',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    credentials: 'same-origin',
    cache: 'no-store',
    // The page's Referrer-Policy is no-referrer, under which a POST would carry "Origin: null";
    // same-origin keeps the real Origin the server checks (and still sends nothing cross-origin).
    referrerPolicy: 'same-origin',
  });
  pairIfSignedOut(res);
  let reply = null;
  try {
    reply = await res.json();
  } catch {
    // non-JSON error page: the status is enough
  }
  return { ok: res.ok, status: res.status, body: reply };
}

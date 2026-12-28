# The installable app (PWA)

The dashboard is an installable app: on this machine (Chrome/Edge: the install icon in the address bar) and on a
phone over a private network. It opens on **Home**: every project at a glance (cards waiting for you, running, failed
in 24 h, conventions to review, token spend against the project's fair share), then Notifications and Devices.

The app has two levels:
- **The hub:** Home and Projects (onboard by git URL, priority, caps, conventions). Home's **Hub** card says whether
  `hub serve` is running, how many worker slots (this PC plus online nodes) the projects share, and what runs or
  waits now.
- **One project:** open a project from Home. Its Overview (scores), Work, Modules, Agents, Team, Timeline,
  Branches, Delivery and Productivity tabs show only that project. The bar above them has **← All projects**, plus a
  switcher when there are several projects.

## On this machine

Open `http://localhost:<port>/`; nothing else is needed. Localhost counts as secure, so notifications work here too.

## On a phone (private HTTPS, paired)

The hub never listens on the network itself. A private HTTPS proxy forwards to it; with Tailscale:

```sh
tailscale serve --bg 4400        # https://<machine>.<tailnet>.ts.net → http://127.0.0.1:4400
```

Then, in the hub config, name that address and restart `hub serve` (or `hub dashboard`):

```json
"dashboard": { "port": 4400, "remoteOrigin": "https://<machine>.<tailnet>.ts.net" }
```

If port 443 already serves something else on this machine, give the hub its own HTTPS port and include it in the
origin: `tailscale serve --bg --https=4400 http://127.0.0.1:4400` with
`"remoteOrigin": "https://<machine>.<tailnet>.ts.net:4400"`. `tailscale serve --https=4400 off` removes it.

Pair the phone once: on this machine, Home → Devices → **Pair a device** (or `hub devices pair`). Open the link it shows
on the phone (or open the address and type the code), then add the page to the home screen. On iPhone, notifications
need the app opened from the Home Screen (iOS 16.4 or later).

Don't use `tailscale funnel` (public internet). The phone must be on your tailnet.

## How access works

- **This machine** (a loopback Host and no proxy headers): no login, as before.
- **Through the proxy** (the `remoteOrigin` host, or any request carrying `X-Forwarded-*` / `Forwarded`): only the
  pairing page and static files until the device is paired; everything else answers 401 (pages redirect to `/pair`).
  Without `remoteOrigin` set, proxied requests are refused (403).
- **Pairing**: a code made on this machine (8 characters, one use, 10 minutes; 20 wrong tries per 15 minutes stops the
  pairing route) is traded for a random device token in an `HttpOnly; Secure; SameSite=Strict` cookie, valid a year.
  The database keeps only hashes. A paired device can do what the dashboard does, except pair more devices.
- **Writes** need the `X-Hub-Action` header and the exact page origin (`http://localhost:<port>` here,
  `remoteOrigin` on a device).
- **Revoke** a lost phone: Home → Devices → Revoke, or `hub devices revoke <id>`. It is signed out at once and its
  notifications stop.

## Notifications

Home → Notifications → **Turn on** on each device. The hub sends Web Push (VAPID, payload encrypted for the device;
the push service sees only ciphertext) when:

- a card waits for your decision (tap: that project's Work tab),
- a card fails,
- a conventions proposal waits for review,
- the hub pauses on the usage limit, or the supervisor raises an alert.

Each notice is sent once. `hub push test` sends a test to every subscribed browser. Requests go only to the browser
push services (Google, Mozilla, Apple, Microsoft). The VAPID contact is `dashboard.pushSubject` if set, else
`remoteOrigin`.

## Limits

- No offline mode: the app needs the hub reachable (its data is live).
- The VAPID key lives in the hub database: a new database means turning notifications on again.

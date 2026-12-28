/** Ordered migrations; index + 1 is the `PRAGMA user_version` after applying. Append only. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    parent_id TEXT,
    from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL,
    body TEXT NOT NULL,
    seq INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_messages_run ON messages(run_id, seq);
  CREATE TABLE invocations (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    role TEXT NOT NULL,
    request_message_id TEXT NOT NULL REFERENCES messages(id),
    reply_message_id TEXT REFERENCES messages(id),
    system_prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    result_text TEXT,
    stderr TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    num_turns INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    session_id TEXT,
    parse_errors INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX idx_invocations_run ON invocations(run_id);
  CREATE INDEX idx_invocations_reply ON invocations(reply_message_id);
  CREATE TABLE tool_calls (
    id TEXT PRIMARY KEY,
    invocation_id TEXT NOT NULL REFERENCES invocations(id),
    seq INTEGER NOT NULL,
    tool_use_id TEXT NOT NULL,
    name TEXT NOT NULL,
    input_json TEXT NOT NULL,
    output TEXT NOT NULL,
    is_error INTEGER NOT NULL
  );
  CREATE INDEX idx_tool_calls_inv ON tool_calls(invocation_id, seq);
  CREATE TABLE plan_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    invocation_id TEXT NOT NULL,
    window TEXT NOT NULL,
    utilization REAL NOT NULL,
    status TEXT NOT NULL,
    resets_at INTEGER NOT NULL,
    recorded_at TEXT NOT NULL
  );
  CREATE INDEX idx_plan_usage_window ON plan_usage(window, recorded_at, id);
  CREATE TABLE hub_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // v2: CLI system/init event (tools, plugins, permission mode, auth source) per invocation, JSON.
  'ALTER TABLE invocations ADD COLUMN init_info TEXT;',
  // v3: review output written by the Reporter and read by the dashboard.
  `
  CREATE TABLE scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id),
    module_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
    reasons TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_scores_created ON scores(created_at);
  CREATE INDEX idx_scores_module ON scores(module_id);
  CREATE TABLE metrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id),
    key TEXT NOT NULL,
    value REAL NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_metrics_created ON metrics(created_at);
  CREATE TABLE findings (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    module_id TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    agent TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    UNIQUE (module_id, fingerprint)
  );
  CREATE INDEX idx_findings_created ON findings(first_seen_at);
  CREATE INDEX idx_findings_module ON findings(module_id);
  `,
  // v4: approval cards (one live card per module + fingerprint) and a once-only notification ledger.
  `
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('fix', 'tests', 'docs')),
    module_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high')),
    worker_role TEXT NOT NULL CHECK (worker_role IN ('fixer', 'tester', 'documenter')),
    status TEXT NOT NULL CHECK (status IN
      ('queued', 'open', 'approved', 'running', 'done', 'failed', 'rejected', 'obsolete')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_via TEXT CHECK (decided_via IN ('telegram', 'dashboard')),
    run_id TEXT,
    branch TEXT,
    result TEXT
  );
  CREATE UNIQUE INDEX idx_approvals_live ON approvals(module_id, fingerprint) WHERE status != 'obsolete';
  CREATE INDEX idx_approvals_status ON approvals(status, created_at);
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    created_at TEXT NOT NULL,
    sent_at TEXT,
    telegram_message_id INTEGER,
    error TEXT,
    UNIQUE (kind, ref)
  );
  `,
  // v5: release cards. Widens the kind/severity/worker_role CHECKs (SQLite cannot alter them) by rebuilding
  // approvals, and adds nullable release_version / release_target. Nothing references approvals.
  `
  CREATE TABLE approvals_v5 (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('fix', 'tests', 'docs', 'release')),
    module_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'info')),
    worker_role TEXT NOT NULL CHECK (worker_role IN ('fixer', 'tester', 'documenter', 'release-manager')),
    status TEXT NOT NULL CHECK (status IN
      ('queued', 'open', 'approved', 'running', 'done', 'failed', 'rejected', 'obsolete')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_via TEXT CHECK (decided_via IN ('telegram', 'dashboard')),
    run_id TEXT,
    branch TEXT,
    result TEXT,
    release_version TEXT,
    release_target TEXT
  );
  INSERT INTO approvals_v5 (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status,
    created_at, decided_at, decided_via, run_id, branch, result)
  SELECT id, kind, module_id, fingerprint, title, detail, severity, worker_role, status,
    created_at, decided_at, decided_via, run_id, branch, result FROM approvals ORDER BY rowid;
  DROP TABLE approvals;
  ALTER TABLE approvals_v5 RENAME TO approvals;
  CREATE UNIQUE INDEX idx_approvals_live ON approvals(module_id, fingerprint) WHERE status != 'obsolete';
  CREATE INDEX idx_approvals_status ON approvals(status, created_at);
  `,
  // v6: task cards (owner/Claude tasks run by the hub worker or the Claude session). Rebuilds approvals again to
  // widen the kind and decided_via CHECKs, adds source and runner (existing rows backfilled), and task_notes.
  `
  CREATE TABLE approvals_v6 (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('fix', 'tests', 'docs', 'release', 'task')),
    module_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'info')),
    worker_role TEXT NOT NULL CHECK (worker_role IN ('fixer', 'tester', 'documenter', 'release-manager')),
    status TEXT NOT NULL CHECK (status IN
      ('queued', 'open', 'approved', 'running', 'done', 'failed', 'rejected', 'obsolete')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_via TEXT CHECK (decided_via IN ('telegram', 'dashboard', 'cli')),
    run_id TEXT,
    branch TEXT,
    result TEXT,
    release_version TEXT,
    release_target TEXT,
    source TEXT NOT NULL DEFAULT 'finding' CHECK (source IN ('finding', 'release', 'owner', 'claude')),
    runner TEXT NOT NULL DEFAULT 'hub' CHECK (runner IN ('hub', 'claude'))
  );
  INSERT INTO approvals_v6 (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status,
    created_at, decided_at, decided_via, run_id, branch, result, release_version, release_target, source)
  SELECT id, kind, module_id, fingerprint, title, detail, severity, worker_role, status,
    created_at, decided_at, decided_via, run_id, branch, result, release_version, release_target,
    CASE kind WHEN 'release' THEN 'release' ELSE 'finding' END FROM approvals ORDER BY rowid;
  DROP TABLE approvals;
  ALTER TABLE approvals_v6 RENAME TO approvals;
  CREATE UNIQUE INDEX idx_approvals_live ON approvals(module_id, fingerprint) WHERE status != 'obsolete';
  CREATE INDEX idx_approvals_status ON approvals(status, created_at);
  CREATE TABLE task_notes (
    id INTEGER PRIMARY KEY,
    card_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_task_notes_card ON task_notes(card_id, id);
  `,
  // v7: task and card start/finish times for the dashboard timeline (hub cards also have their run row).
  `
  ALTER TABLE approvals ADD COLUMN started_at TEXT;
  ALTER TABLE approvals ADD COLUMN finished_at TEXT;
  UPDATE approvals SET started_at = COALESCE(decided_at, created_at)
    WHERE kind = 'task' AND runner = 'claude' AND status = 'running';
  `,
  // v8: medium/low finding cards, approved automatically (decided_via 'auto') and run overnight. Rebuilds
  // approvals to widen the severity and decided_via CHECKs.
  `
  CREATE TABLE approvals_v8 (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('fix', 'tests', 'docs', 'release', 'task')),
    module_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
    worker_role TEXT NOT NULL CHECK (worker_role IN ('fixer', 'tester', 'documenter', 'release-manager')),
    status TEXT NOT NULL CHECK (status IN
      ('queued', 'open', 'approved', 'running', 'done', 'failed', 'rejected', 'obsolete')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_via TEXT CHECK (decided_via IN ('telegram', 'dashboard', 'cli', 'auto')),
    run_id TEXT,
    branch TEXT,
    result TEXT,
    release_version TEXT,
    release_target TEXT,
    source TEXT NOT NULL DEFAULT 'finding' CHECK (source IN ('finding', 'release', 'owner', 'claude')),
    runner TEXT NOT NULL DEFAULT 'hub' CHECK (runner IN ('hub', 'claude')),
    started_at TEXT,
    finished_at TEXT
  );
  INSERT INTO approvals_v8 SELECT id, kind, module_id, fingerprint, title, detail, severity, worker_role, status,
    created_at, decided_at, decided_via, run_id, branch, result, release_version, release_target, source, runner,
    started_at, finished_at FROM approvals ORDER BY rowid;
  DROP TABLE approvals;
  ALTER TABLE approvals_v8 RENAME TO approvals;
  CREATE UNIQUE INDEX idx_approvals_live ON approvals(module_id, fingerprint) WHERE status != 'obsolete';
  CREATE INDEX idx_approvals_status ON approvals(status, created_at);
  `,
  // v9: the process (pid + start time) that owns each run and invocation, so hub serve can fail a `running` one
  // whose process is gone (a stopped `hub card approve`) without waiting for a restart. Older rows stay NULL.
  `
  ALTER TABLE runs ADD COLUMN owner_pid INTEGER;
  ALTER TABLE runs ADD COLUMN owner_started_at TEXT;
  ALTER TABLE invocations ADD COLUMN owner_pid INTEGER;
  ALTER TABLE invocations ADD COLUMN owner_started_at TEXT;
  `,
  // v10: researcher task cards (web research, writes docs/research/ only). Rebuilds approvals to widen the
  // worker_role CHECK; columns and data are unchanged.
  `
  CREATE TABLE approvals_v10 (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('fix', 'tests', 'docs', 'release', 'task')),
    module_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
    worker_role TEXT NOT NULL CHECK (worker_role IN ('fixer', 'tester', 'documenter', 'release-manager', 'researcher')),
    status TEXT NOT NULL CHECK (status IN
      ('queued', 'open', 'approved', 'running', 'done', 'failed', 'rejected', 'obsolete')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_via TEXT CHECK (decided_via IN ('telegram', 'dashboard', 'cli', 'auto')),
    run_id TEXT,
    branch TEXT,
    result TEXT,
    release_version TEXT,
    release_target TEXT,
    source TEXT NOT NULL DEFAULT 'finding' CHECK (source IN ('finding', 'release', 'owner', 'claude')),
    runner TEXT NOT NULL DEFAULT 'hub' CHECK (runner IN ('hub', 'claude')),
    started_at TEXT,
    finished_at TEXT
  );
  INSERT INTO approvals_v10 SELECT id, kind, module_id, fingerprint, title, detail, severity, worker_role, status,
    created_at, decided_at, decided_via, run_id, branch, result, release_version, release_target, source, runner,
    started_at, finished_at FROM approvals ORDER BY rowid;
  DROP TABLE approvals;
  ALTER TABLE approvals_v10 RENAME TO approvals;
  CREATE UNIQUE INDEX idx_approvals_live ON approvals(module_id, fingerprint) WHERE status != 'obsolete';
  CREATE INDEX idx_approvals_status ON approvals(status, created_at);
  `,
  // v11: card dependencies. JSON array of card ids this card waits for (approve and the worker queue check them);
  // '[]' for every existing card. Plain ADD COLUMN: no CHECK changes, so no rebuild.
  "ALTER TABLE approvals ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]';",
  // v12: projects (seeded with the bundled example project) and the project and node every card, run and review row belongs to. Plain
  // ADD COLUMN with defaults, so the 200 MB database is not rebuilt; existing rows become the seeded project, node local.
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    repo_url TEXT,
    default_branch TEXT NOT NULL DEFAULT 'main',
    branch_prefix TEXT NOT NULL DEFAULT 'hub/',
    enabled INTEGER NOT NULL DEFAULT 1,
    settings_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  INSERT INTO projects (id, name, created_at) VALUES ('example', 'Example', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  ALTER TABLE approvals ADD COLUMN project_id TEXT NOT NULL DEFAULT 'example';
  ALTER TABLE runs ADD COLUMN project_id TEXT NOT NULL DEFAULT 'example';
  ALTER TABLE findings ADD COLUMN project_id TEXT NOT NULL DEFAULT 'example';
  ALTER TABLE scores ADD COLUMN project_id TEXT NOT NULL DEFAULT 'example';
  ALTER TABLE metrics ADD COLUMN project_id TEXT NOT NULL DEFAULT 'example';
  ALTER TABLE approvals ADD COLUMN node_id TEXT NOT NULL DEFAULT 'local';
  ALTER TABLE runs ADD COLUMN node_id TEXT NOT NULL DEFAULT 'local';
  CREATE INDEX idx_approvals_project ON approvals(project_id, status, created_at);
  `,
  // v13: productivity data. Phase timings per card run, structured change size and complexity per card, and a
  // once-a-minute host load sample. NULL phases mean "not recorded", never zero.
  `
  CREATE TABLE phase_timings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT 'example',
    node_id TEXT NOT NULL DEFAULT 'local',
    phase TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ok'
  );
  CREATE INDEX idx_phase_card ON phase_timings(card_id, started_at);
  CREATE INDEX idx_phase_time ON phase_timings(started_at);
  CREATE TABLE card_size (
    card_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL DEFAULT 'example',
    files INTEGER NOT NULL,
    added INTEGER NOT NULL,
    removed INTEGER NOT NULL,
    src_added INTEGER NOT NULL DEFAULT 0,
    src_removed INTEGER NOT NULL DEFAULT 0,
    test_added INTEGER NOT NULL DEFAULT 0,
    test_removed INTEGER NOT NULL DEFAULT 0,
    doc_added INTEGER NOT NULL DEFAULT 0,
    doc_removed INTEGER NOT NULL DEFAULT 0,
    by_language_json TEXT NOT NULL DEFAULT '{}',
    complexity INTEGER,
    complexity_version INTEGER,
    files_touched_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'branch'
  );
  CREATE TABLE host_samples (
    at TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT 'local',
    load1 REAL NOT NULL,
    mem_free_mb INTEGER NOT NULL,
    swap_used_mb INTEGER NOT NULL,
    running INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (node_id, at)
  );
  `,
  // v14: when and by which review run a finding was resolved (NULL while open; NULL for rows resolved before v12).
  // One-off backfill: an open module finding is resolved by the earliest later full run that finished 'ok' (every
  // asked reviewer replied and returned all its modules) in which the finding's agent replied ok without reporting it.
  `
  ALTER TABLE findings ADD COLUMN resolved_at TEXT;
  ALTER TABLE findings ADD COLUMN resolved_run_id TEXT;
  UPDATE findings SET
    status = 'resolved',
    resolved_run_id = (
      SELECT r.id FROM runs r
      WHERE r.type = 'full' AND r.status = 'ok' AND r.started_at > findings.last_seen_at
        AND EXISTS (SELECT 1 FROM invocations i WHERE i.run_id = r.id AND i.role = findings.agent AND i.status = 'ok')
      ORDER BY r.started_at LIMIT 1),
    resolved_at = (
      SELECT COALESCE(r.finished_at, r.started_at) FROM runs r
      WHERE r.type = 'full' AND r.status = 'ok' AND r.started_at > findings.last_seen_at
        AND EXISTS (SELECT 1 FROM invocations i WHERE i.run_id = r.id AND i.role = findings.agent AND i.status = 'ok')
      ORDER BY r.started_at LIMIT 1)
  WHERE status = 'open' AND module_id != 'project' AND EXISTS (
    SELECT 1 FROM runs r
    WHERE r.type = 'full' AND r.status = 'ok' AND r.started_at > findings.last_seen_at
      AND EXISTS (SELECT 1 FROM invocations i WHERE i.run_id = r.id AND i.role = findings.agent AND i.status = 'ok'));
  `,
  // v15: findings and live cards are unique per project, module and fingerprint (two projects may share a module id
  // and a release version). Only the findings table is rebuilt (nothing references it); the live-card index is
  // swapped in place.
  `
  CREATE TABLE findings_v15 (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    module_id TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    agent TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT 'example',
    resolved_at TEXT,
    resolved_run_id TEXT,
    UNIQUE (project_id, module_id, fingerprint)
  );
  INSERT INTO findings_v15 (id, run_id, module_id, severity, title, detail, agent, fingerprint, status, first_seen_at,
    last_seen_at, project_id, resolved_at, resolved_run_id)
  SELECT id, run_id, module_id, severity, title, detail, agent, fingerprint, status, first_seen_at,
    last_seen_at, project_id, resolved_at, resolved_run_id FROM findings;
  DROP TABLE findings;
  ALTER TABLE findings_v15 RENAME TO findings;
  CREATE INDEX idx_findings_created ON findings(first_seen_at);
  CREATE INDEX idx_findings_module ON findings(project_id, module_id);
  CREATE INDEX idx_runs_project ON runs(project_id, started_at);
  DROP INDEX idx_approvals_live;
  CREATE UNIQUE INDEX idx_approvals_live ON approvals(project_id, module_id, fingerprint) WHERE status != 'obsolete';
  `,
  // v16: the owner's feedback on cards (comments, requested changes, reject reasons) and the conventions the hub
  // proposes from it. A feedback row is learned once a proposal has used it.
  `
  CREATE TABLE card_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('comment', 'changes', 'reject')),
    text TEXT NOT NULL,
    via TEXT NOT NULL,
    follow_up_id TEXT,
    proposal_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_feedback_card ON card_feedback(card_id, id);
  CREATE INDEX idx_feedback_project ON card_feedback(project_id, proposal_id, id);
  CREATE TABLE convention_proposals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'rejected')),
    conventions TEXT NOT NULL,
    changes_json TEXT NOT NULL,
    run_id TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE INDEX idx_conventions_project ON convention_proposals(project_id, created_at);
  `,
  // v17: worker nodes (machines with their own Claude login that lease hub cards) and the lease on a card. A card a
  // node holds is running with node_id = the node's name (v12's column, 'local' for this hub) and no local run until
  // the node reports back.
  `
  CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    token_hash TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 1,
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    plan_json TEXT NOT NULL DEFAULT '[]',
    last_seen_at TEXT,
    created_at TEXT NOT NULL
  );
  ALTER TABLE approvals ADD COLUMN lease_expires_at TEXT;
  CREATE INDEX idx_approvals_node ON approvals(node_id, status);
  `,
  // v18: the installable app. Paired devices (a phone reaching the dashboard over a private HTTPS proxy signs in with
  // a device cookie; only its sha256 is kept), one-time pairing codes, Web Push subscriptions (device_id 'local' for a
  // browser on this machine) and the notices already pushed (once per kind and ref).
  `
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_seen_at TEXT
  );
  CREATE TABLE device_pairings (
    code_hash TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_ok_at TEXT,
    failures INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE push_sent (
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (kind, ref)
  );
  `,
];

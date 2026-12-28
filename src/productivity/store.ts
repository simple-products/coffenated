import type { DatabaseSync } from 'node:sqlite';
import type { SizeStats } from './size.js';

export const PHASES = ['queued', 'setup', 'agent', 'checks', 'rerun', 'migration', 'push', 'integration'] as const;
export type Phase = (typeof PHASES)[number];

export interface PhaseInput {
  runId: string;
  cardId: string;
  projectId?: string;
  nodeId?: string;
  phase: Phase;
  attempt?: number;
  startedAt: string;
  endedAt: string;
  status?: 'ok' | 'failed' | 'interrupted';
}

export interface HostSample {
  at: string;
  nodeId?: string;
  load1: number;
  memFreeMb: number;
  swapUsedMb: number;
  running: number;
}

export interface ComplexityInput {
  points: number;
  version: number;
}

/** Recording never throws into a job: a failed write is dropped and the phase simply shows "not recorded". */
export interface ProductivityWrites {
  recordPhase(p: PhaseInput): void;
  saveSize(cardId: string, size: SizeStats, complexity: ComplexityInput | null, source?: 'branch' | 'result-line', projectId?: string): void;
  sampleHost(s: HostSample): void;
  pruneHostSamples(beforeIso: string): void;
}

const quiet = (fn: () => void): void => {
  try {
    fn();
  } catch {
    // dropped on purpose
  }
};

export function createProductivityWrites(db: DatabaseSync, defaultProject = 'example'): ProductivityWrites {
  const insPhase = db.prepare(
    `INSERT INTO phase_timings (run_id, card_id, project_id, node_id, phase, attempt, started_at, ended_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const upSize = db.prepare(
    `INSERT INTO card_size (card_id, project_id, files, added, removed, src_added, src_removed, test_added, test_removed,
       doc_added, doc_removed, by_language_json, complexity, complexity_version, files_touched_json, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(card_id) DO UPDATE SET files = excluded.files, added = excluded.added, removed = excluded.removed,
       src_added = excluded.src_added, src_removed = excluded.src_removed, test_added = excluded.test_added,
       test_removed = excluded.test_removed, doc_added = excluded.doc_added, doc_removed = excluded.doc_removed,
       by_language_json = excluded.by_language_json, complexity = excluded.complexity,
       complexity_version = excluded.complexity_version, files_touched_json = excluded.files_touched_json,
       source = excluded.source`,
  );
  const insHost = db.prepare(
    `INSERT OR REPLACE INTO host_samples (at, node_id, load1, mem_free_mb, swap_used_mb, running) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const delHost = db.prepare('DELETE FROM host_samples WHERE at < ?');
  return {
    recordPhase: (p) => quiet(() => {
      insPhase.run(p.runId, p.cardId, p.projectId ?? defaultProject, p.nodeId ?? 'local', p.phase, p.attempt ?? 1, p.startedAt, p.endedAt, p.status ?? 'ok');
    }),
    saveSize: (cardId, s, c, source = 'branch', projectId = defaultProject) => quiet(() => {
      upSize.run(
        cardId, projectId, s.files, s.added, s.removed, s.srcAdded, s.srcRemoved, s.testAdded, s.testRemoved,
        s.docAdded, s.docRemoved, JSON.stringify(s.byLanguage), c?.points ?? null, c?.version ?? null,
        JSON.stringify(s.filesTouched), source,
      );
    }),
    sampleHost: (h) => quiet(() => {
      insHost.run(h.at, h.nodeId ?? 'local', h.load1, h.memFreeMb, h.swapUsedMb, h.running);
    }),
    pruneHostSamples: (before) => quiet(() => { delHost.run(before); }),
  };
}

import type { DatabaseSync } from "node:sqlite";
import type { LayerStore } from "../../core/store/store.ts";
import type { CapabilityReadiness } from "../readiness.ts";
import { cleanupStatus } from "../migration/cleanup.ts";

type Row = Record<string, unknown>;

export interface RedactedDiagnostics {
  readonly schema: "lulu.w12.diagnostics.v1";
  readonly capabilityStates: readonly { capability: string; state: string; reason: string | null }[];
  readonly counts: {
    readonly inbound: number;
    readonly inboundPending: number;
    readonly inboundUnverified: number;
    readonly evidenceCurrent: number;
    readonly evidenceInvalid: number;
    readonly derivedCurrent: number;
    readonly holdsActive: number;
    readonly attempts: number;
    readonly attemptsUnknown: number;
    readonly pendingTasks: number;
    readonly jobsUnsettled: number;
    readonly migrations: number;
    readonly migrationRuns: number;
  };
  readonly cleanup: {
    readonly state: string;
    readonly runs: number;
    readonly stepsDone: number;
    readonly stepsTotal: number;
    readonly unverifiedCopies: readonly string[];
  };
  readonly migrationPhases: Readonly<Record<string, number>>;
  readonly readOnly: true;
}

function has(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function count(db: DatabaseSync, table: string, where = "1 = 1"): number {
  if (!has(db, table)) return 0;
  return Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as Row).n);
}

/** Redacted diagnostics: only fixed enums, counts and opaque ids. No message,
 * evidence, path, credential, model output or free text can pass through. */
export function redactedDiagnostics(
  store: LayerStore, capabilities: readonly CapabilityReadiness[] = [],
): RedactedDiagnostics {
  const db = store.db;
  const cleanup = has(db, "w12_cleanup_run") ? cleanupStatus(store)
    : { state: "disabled", runs: [], copies: [], unverifiedCopies: [], notes: [] } as const;
  const phases: Record<string, number> = {};
  if (has(db, "w12_migration")) {
    for (const row of db.prepare("SELECT phase, count(*) AS n FROM w12_migration GROUP BY phase").all() as Row[]) {
      const phase = String(row.phase);
      if (/^[a-z_]+$/u.test(phase)) phases[phase] = Number(row.n);
    }
  }
  return {
    schema: "lulu.w12.diagnostics.v1",
    capabilityStates: capabilities.map((item) => ({
      capability: item.capability,
      state: item.state,
      reason: item.reason !== null && /^[a-z0-9_]+$/u.test(item.reason) ? item.reason : null,
    })),
    counts: {
      inbound: count(db, "inbound_event"),
      inboundPending: count(db, "inbound_event", "status != 'applied'"),
      inboundUnverified: count(db, "inbound_event", "status = 'unverified'"),
      evidenceCurrent: count(db, "evidence_use", "state = 'current'"),
      evidenceInvalid: count(db, "evidence_use", "state != 'current'"),
      derivedCurrent: count(db, "derived_object", "state = 'current'"),
      holdsActive: count(db, "hold", "state = 'active'"),
      attempts: count(db, "opening_attempt"),
      attemptsUnknown: count(db, "opening_attempt", "state IN ('claimed','handed_off')"),
      pendingTasks: count(db, "pending_task", "state IN ('pending','running')"),
      jobsUnsettled: count(db, "job", "state IN ('started','unknown')"),
      migrations: count(db, "w12_migration"),
      migrationRuns: count(db, "w12_cleanup_run"),
    },
    cleanup: {
      state: cleanup.state,
      runs: cleanup.runs.length,
      stepsDone: cleanup.runs.reduce((sum, run) => sum + run.stepsDone, 0),
      stepsTotal: cleanup.runs.reduce((sum, run) => sum + run.stepsTotal, 0),
      unverifiedCopies: cleanup.unverifiedCopies,
    },
    migrationPhases: phases,
    readOnly: true,
  };
}

/** Test/diagnostic guard: every string must be a short enum or opaque id. */
export function assertRedacted(value: unknown, forbidden: readonly string[] = []): void {
  const text = JSON.stringify(value);
  for (const marker of forbidden) {
    if (marker && text.includes(marker)) throw Error("Diagnostics leaked a forbidden string");
  }
  const strings: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "string") strings.push(node);
    else if (Array.isArray(node)) for (const item of node) visit(item);
    else if (node && typeof node === "object") for (const item of Object.values(node as Record<string, unknown>)) visit(item);
  };
  visit(value);
  for (const item of strings) {
    if (item.length > 96 || !/^[A-Za-z0-9_.:-]+$/u.test(item)) {
      throw Error("Diagnostics contains a non-redacted string");
    }
  }
}

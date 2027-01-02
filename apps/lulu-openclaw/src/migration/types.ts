import type { LayerStore } from "../../core/store/store.ts";

export type MigrationPhase =
  "prepared" | "copying" | "copied" | "frozen" | "cutover" | "verified" | "failed" | "rolled_back" | "forward_fix";

export type MigrationSourceKind = "preview" | "layer";

export interface QuarantinedItem {
  readonly table: string;
  readonly key: string;
  readonly reason: string;
}

/** Counts per owning work package and table. Records quarantined during copy
 * are not part of the copied count; they are listed in `rejectedItems`. */
export type RecordCounts = Record<string, Record<string, number>>;

export interface MigrationPlan {
  readonly format: "lulu.w12.migration.v1";
  readonly migrationId: string;
  readonly writerId: string;
  readonly converterVersion: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sourceFile: string;
  readonly targetFile: string;
  readonly source: {
    readonly kind: MigrationSourceKind;
    readonly version: number;
    readonly format: string;
    readonly fingerprint: string;
    readonly scopeRef: string | null;
    readonly bindingEpoch: string | null;
    readonly sessionEpoch: string | null;
  };
  readonly targetVersion: string;
  readonly scopeRef: string;
  readonly bindingEpoch: string;
  readonly sessionEpoch: string;
  readonly timeZone: string;
  readonly inputHighWater: number;
  readonly lastInboundSeq: number;
  readonly lastRevocationSeq: number;
  readonly pendingKeys: readonly string[];
  readonly suppressionKeys: readonly string[];
  readonly erasedRanges: readonly string[];
  readonly attemptKeys: readonly string[];
  readonly lastAttemptKeys: readonly string[];
  readonly lastAttemptAt: number | null;
  readonly dayTotals: Readonly<Record<string, number>>;
  readonly unsettledSteps: readonly string[];
  readonly recordCounts: RecordCounts;
  readonly rejectedItems: readonly QuarantinedItem[];
  readonly restoreCheckpoint: {
    readonly at: number;
    readonly ledgerRevision: number;
    readonly revocationSeq: number;
  };
  readonly baseGeneration: number;
  readonly phase: MigrationPhase;
  readonly cutoverRevision: number;
  /** W04 budget_meta revision at the cutover; newer budget activity is new
   * fact that must not be lost by a rollback of the W01 ledger alone. */
  readonly cutoverBudgetRevision?: number;
  readonly cutoverGeneration: number | null;
  readonly recoveryLogPosition: number;
  readonly reasons: readonly string[];
  readonly targetFingerprint: string | null;
}

export interface MigrationReport {
  readonly outcome: "applied" | "duplicate";
  readonly migrationId: string;
  readonly phase: MigrationPhase;
  readonly sourceFingerprint: string;
  readonly sourceVersion: string;
  readonly targetVersion: string;
  readonly scopeRef: string;
  readonly bindingEpoch: string;
  readonly inputHighWater: number;
  readonly lastInboundSeq: number;
  readonly lastRevocationSeq: number;
  readonly pendingKeys: readonly string[];
  readonly suppressionKeys: readonly string[];
  readonly erasedRanges: readonly string[];
  readonly attemptKeys: readonly string[];
  readonly lastAttemptAt: number | null;
  readonly lastAttemptKeys: readonly string[];
  readonly dayTotals: Readonly<Record<string, number>>;
  readonly unsettledSteps: readonly string[];
  readonly recordCounts: RecordCounts;
  readonly rejectedItems: readonly QuarantinedItem[];
  readonly activeWriter: { readonly writerId: string; readonly generation: number };
  readonly cutoverRevision: number;
  readonly cutoverGeneration: number | null;
  readonly recoveryLogPosition: number;
  readonly restoreCheckpoint: {
    readonly at: number;
    readonly ledgerRevision: number;
    readonly revocationSeq: number;
  };
  readonly importedAt: number;
}

export interface MigrationOptions {
  readonly migrationId: string;
  readonly writerId: string;
  readonly sourceFile: string;
  readonly targetFile: string;
  readonly scopeRef: string;
  readonly bindingEpoch: string;
  readonly sessionEpoch?: string;
  readonly timeZone?: string;
  readonly expectedPreviewScope?: string;
  readonly pointerFile?: string;
  readonly planFile?: string;
  readonly lockFile?: string;
  /** Confirm that the previous writer is stopped before freezing it. */
  readonly oldWriterStopped?: boolean;
  readonly now?: () => number;
}

export type MigrationRunResult =
  | {
    readonly outcome: "applied" | "duplicate" | "halted";
    readonly reason: string | null;
    readonly plan: MigrationPlan;
    readonly report?: MigrationReport;
  };

export interface ActiveWriterPointer {
  readonly format: "lulu.w12.writer.v1";
  readonly generation: number;
  readonly writerId: string;
  readonly profile: "source" | "target";
  readonly file: string;
  readonly migrationId: string | null;
  readonly scopeRef: string;
  readonly bindingEpoch: string;
  readonly cutoverRevision: number;
  readonly recoveryLogPosition: number;
  readonly legacyOptionalClosed: boolean;
  readonly updatedAt: number;
}

export interface MigrationStoreOptions {
  readonly store: LayerStore;
  readonly now: () => number;
}

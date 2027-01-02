// W09 reflection book: experience records, attribution, trials, withdrawal
// recompute and strategy suggestions on the W01 single-writer store.
//
// Every write runs inside `LayerStore.transaction`. Reflection has no send,
// reminder, schedule, grant or binding path: suggestions are durable advice
// that W08/W10 re-check before acting.

import {
  ensureBudget, reserve, settle, start,
  type BudgetConfig,
} from "../budget/index.ts";
import type { LayerStore, LayerTx } from "../store/index.ts";
import { ensureReflectionSchema, hasReflectionSchema, REFLECTION_RULE_VERSION } from "./schema.ts";
import { canonicalJson, conditionsEqual, deriveGapShapes, isImmediateTrigger, isStrategyKind, LOW_RISK_TRIAL_INFLUENCES, mapStrategyToComputeStage, mapTrialOutcome, sanitizeInfluence, sha, stageAfterRebuild, stageForIndependentCount, triggerPriority } from "./support.ts";
import {
  DEFAULT_REFLECTION_RULES,
  EXPERIENCE_INFLUENCES,
  type ApplyExperienceInput, type ApplyExperienceResult, type Conditions, type ExperienceApplicability,
  type ExperienceInput, type ExperienceRecordResult, type ExperienceResult, type ExperienceSupportMember,
  type ApplyTrialInput, type ControlValidationInput, type ControlValidationRecord, type ControlValidationResult,
  type GapAttribution, type NegativeResultInput, type OwnerInstructionInput, type OwnerInstructionRecord,
  type ExperienceReconciliation, type ReadExperienceFilter, type ReconciliationResult, type ReflectionActionStep, type ReflectionBookOptions,
  type ReflectionComputeAdvice, type ReflectionComputeInput, type ReflectionComputeOutcome,
  type ExperienceStatus, type ReflectionExperienceView, type ReflectionModelPort, type ReflectionModelRequest, type ReflectionRules,
  type ReflectionStage, type ReflectionStatus, type ReflectionTrialRecord, type ReviewCheckInput,
  type ReviewCheckResult, type StrategyKind, type StrategyProposal, type StrategyProposalInput,
  type StrategyReviewResult, type StrategySuggestionRecord, type SupportRoot, type ToolAttribution,
  type TrajectoryInput, type TrajectoryResult, type TrialCandidate, type TrialCandidateFilter, type TrialInput,
  type TrialRecordResult, type TrialOutcome,
} from "./types.ts";

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}
function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}
function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}
function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
function bool(value: unknown): boolean {
  return Number(value ?? 0) !== 0;
}
function parseJson<T>(value: unknown, fallback: T): T {
  try {
    if (typeof value !== "string" || !value) return fallback;
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
function json(value: unknown): string {
  return JSON.stringify(value);
}

interface StoredExperience {
  experienceId: string;
  revision: number;
  goal: string;
  conditions: Conditions;
  baselineAction: string;
  chosenAction: string;
  actualAction: string;
  result: ExperienceResult;
  supportGroups: ExperienceSupportMember[][];
  applicability: ExperienceApplicability;
  influence: ReflectionExperienceView["influence"];
  toolVersion: string | null;
  stage: ReflectionStage;
  status: ExperienceStatus;
  statusReason: string | null;
  expiresAt: number | null;
  ownerInstruction: OwnerInstructionInput | null;
  requiresControl: boolean;
  origin: string | null;
  createdAt: number;
  updatedAt: number;
}

interface ResolvedGroup {
  readonly usable: boolean;
  readonly reason: string | null;
  readonly members: ExperienceSupportMember[];
}

export interface ReflectionClassifyInput {
  readonly status: "complete" | "counter_evidence" | "no_change" | "incomplete" | "summary";
}
export class ReflectionBook {
  readonly store: LayerStore;
  readonly #now: () => number;
  readonly #compute: ReflectionBookOptions["compute"];
  readonly #model: ReflectionBookOptions["model"];
  readonly #budget: BudgetConfig;
  readonly #rules: ReflectionRules;
  readonly #experienceMode: ReflectionBookOptions["experienceMode"];

  constructor(store: LayerStore, options: ReflectionBookOptions = {}) {
    this.store = store;
    this.#now = options.now ?? (() => Date.now());
    this.#compute = options.compute;
    this.#model = options.model;
    this.#budget = options.budget ?? {};
    this.#rules = { ...DEFAULT_REFLECTION_RULES, ...(options.rules ?? {}) };
    this.#experienceMode = options.experienceMode ?? "enabled";
  }

  get rules(): ReflectionRules {
    return this.#rules;
  }

  get experienceMode(): "enabled" | "disabled" {
    return this.#experienceMode ?? "enabled";
  }

  // ---- schema and row mapping -------------------------------------------------

  #ensure(tx: LayerTx): void {
    ensureReflectionSchema(tx.db, tx.now());
  }

  #bump(tx: LayerTx, at: number): number {
    tx.db.prepare("UPDATE reflection_meta SET revision = revision + 1, updated_at = ? WHERE id = 1").run(at);
    const row = tx.db.prepare("SELECT revision FROM reflection_meta WHERE id = 1").get() as Row | undefined;
    return num(row?.revision);
  }

  #rowData(row: Row): StoredExperience {
    return {
      experienceId: str(row.experience_id),
      revision: num(row.revision),
      goal: str(row.goal),
      conditions: parseJson<Conditions>(row.conditions_json, {}),
      baselineAction: str(row.baseline_action),
      chosenAction: str(row.chosen_action),
      actualAction: str(row.actual_action),
      result: parseJson<ExperienceResult>(row.result_json, { outcome: "unknown", verified: false }),
      supportGroups: parseJson<ExperienceSupportMember[][]>(row.support_groups_json, []),
      applicability: parseJson<ExperienceApplicability>(row.applicability_json, {}),
      influence: sanitizeInfluence(parseJson<unknown[]>(row.influence_json, [])),
      toolVersion: nullableStr(row.tool_version),
      stage: str(row.stage) as ReflectionStage,
      status: str(row.status) as StoredExperience["status"],
      statusReason: nullableStr(row.status_reason),
      expiresAt: nullableNum(row.expires_at),
      ownerInstruction: parseJson<OwnerInstructionInput | null>(row.owner_instruction_json, null),
      requiresControl: bool(row.requires_control),
      origin: nullableStr(row.origin),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    };
  }

  #viewOf(data: StoredExperience): ReflectionExperienceView {
    return {
      experienceId: data.experienceId, revision: data.revision, goal: data.goal, conditions: data.conditions,
      baselineAction: data.baselineAction, chosenAction: data.chosenAction, actualAction: data.actualAction,
      result: data.result, supportGroups: data.supportGroups, applicability: data.applicability,
      influence: data.influence, toolVersion: data.toolVersion, stage: data.stage, status: data.status,
      statusReason: data.statusReason, expiresAt: data.expiresAt, ownerInstruction: data.ownerInstruction,
      requiresControl: data.requiresControl, origin: data.origin,
      createdAt: data.createdAt, updatedAt: data.updatedAt,
    };
  }

  #insertExperience(tx: LayerTx, data: StoredExperience): void {
    tx.db.prepare(`INSERT INTO reflection_experience
      (experience_id, revision, goal, conditions_json, baseline_action, chosen_action, actual_action,
       result_json, support_groups_json, applicability_json, influence_json, tool_version, stage, status,
       status_reason, expires_at, owner_instruction_json, requires_control, origin, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      data.experienceId, data.revision, data.goal, json(data.conditions), data.baselineAction,
      data.chosenAction, data.actualAction, json(data.result), json(data.supportGroups),
      json(data.applicability), json(data.influence), data.toolVersion, data.stage, data.status,
      data.statusReason, data.expiresAt, data.ownerInstruction ? json(data.ownerInstruction) : null,
      data.requiresControl ? 1 : 0, data.origin, data.createdAt, data.updatedAt,
    );
  }

  #latestRow(tx: LayerTx, experienceId: string): Row | undefined {
    return tx.db.prepare("SELECT * FROM reflection_experience WHERE experience_id = ? ORDER BY revision DESC LIMIT 1")
      .get(experienceId) as Row | undefined;
  }

  #latestData(tx: LayerTx, experienceId: string): StoredExperience | null {
    const row = this.#latestRow(tx, experienceId);
    return row ? this.#rowData(row) : null;
  }

  #updateStage(tx: LayerTx, experienceId: string, revision: number, stage: ReflectionStage, status: ReflectionExperienceView["status"], reason: string | null, at: number): void {
    tx.db.prepare(`UPDATE reflection_experience SET stage = ?, status = ?, status_reason = ?, updated_at = ?
      WHERE experience_id = ? AND revision = ?`).run(stage, status, reason, at, experienceId, revision);
  }

  #currentExperienceRow(tx: LayerTx, experienceId: string, now: number, allowProposed = false): Row | null {
    const row = this.#latestRow(tx, experienceId);
    if (!row) return null;
    const data = this.#rowData(row);
    if (data.status !== "active") return null;
    if (data.stage === "suspended" || data.stage === "retired") return null;
    if (!allowProposed && data.stage === "proposed") return null;
    if (data.expiresAt !== null && now >= data.expiresAt) return null;
    if (data.revision > 0) {
      const current = tx.currentDerived(experienceId);
      if (!current || current.revision !== data.revision) return null;
    }
    // A current derived row is necessary but not sufficient: evidence can
    // expire or be marked superseded without invalidating dependents. Never
    // return or apply an experience whose support chain is no longer
    // current/unexpired. W09 reconcile (driven by W12) rebuilds from any
    // independent complete group and otherwise suspends/retires it.
    if (!this.#supportCurrent(tx, data, now)) return null;
    return row;
  }

  #activeData(tx: LayerTx, experienceId: string, now: number): StoredExperience | null {
    const row = this.#currentExperienceRow(tx, experienceId, now, false);
    return row ? this.#rowData(row) : null;
  }

  // ---- support roots and evidence --------------------------------------------

  #rootMeta(tx: LayerTx, evidenceId: string): Row | undefined {
    return tx.db.prepare("SELECT * FROM reflection_root WHERE evidence_id = ?").get(evidenceId) as Row | undefined;
  }

  #storeRootMeta(tx: LayerTx, evidenceRow: Row, input: {
    independent?: boolean; derivedFrom?: string | null; toolVersion?: string | null; conditions?: Conditions | null;
  }, at: number): void {
    const evidenceId = str(evidenceRow.id);
    const existing = this.#rootMeta(tx, evidenceId);
    const derivedFrom = input.derivedFrom !== undefined
      ? input.derivedFrom : (existing ? nullableStr(existing.derived_from) : null);
    const independent = input.independent === undefined
      ? (existing ? bool(existing.independent) && derivedFrom === null : derivedFrom === null)
      : input.independent === true && derivedFrom === null;
    const toolVersion = input.toolVersion !== undefined
      ? input.toolVersion : (existing ? nullableStr(existing.tool_version) : null);
    const conditions = input.conditions !== undefined
      ? input.conditions
      : (existing ? parseJson<Conditions | null>(existing.conditions_json, null) : null);
    tx.db.prepare(`INSERT INTO reflection_root
      (evidence_id, root_type, root_id, independent, derived_from, tool_version, conditions_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(evidence_id) DO UPDATE SET independent = excluded.independent,
        derived_from = excluded.derived_from, tool_version = excluded.tool_version,
        conditions_json = excluded.conditions_json`).run(
      evidenceId, str(evidenceRow.root_type), str(evidenceRow.root_id), independent ? 1 : 0,
      derivedFrom, toolVersion, conditions ? json(conditions) : null, at,
    );
  }

  #resolveGroup(tx: LayerTx, exp: { toolVersion: string | null; conditions: Conditions }, group: readonly SupportRoot[], at: number): ResolvedGroup {
    const members: ExperienceSupportMember[] = [];
    let independent = true;
    let comparable = true;
    for (const ref of group) {
      const id = typeof ref === "string" ? ref : ref.id;
      if (!id) return { usable: false, reason: "root_missing", members: [] };
      const evidenceRow = tx.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(id) as Row | undefined;
      if (!evidenceRow) return { usable: false, reason: "root_missing", members: [] };
      if (str(evidenceRow.state) !== "current") return { usable: false, reason: "root_invalid", members: [] };
      const revision = typeof ref === "string" ? num(evidenceRow.revision) : (ref.revision ?? num(evidenceRow.revision));
      if (revision !== num(evidenceRow.revision)) return { usable: false, reason: "root_revision_mismatch", members: [] };
      const expiresAt = nullableNum(evidenceRow.expires_at);
      if (expiresAt !== null && at >= expiresAt) return { usable: false, reason: "root_expired", members: [] };
      if (typeof ref !== "string") {
        this.#storeRootMeta(tx, evidenceRow, {
          independent: ref.independent,
          derivedFrom: ref.derivedFrom,
          toolVersion: ref.toolVersion,
          conditions: ref.conditions,
        }, at);
      } else if (!this.#rootMeta(tx, id)) {
        this.#storeRootMeta(tx, evidenceRow, {
          independent: true, derivedFrom: null, toolVersion: exp.toolVersion, conditions: exp.conditions,
        }, at);
      }
      const meta = this.#rootMeta(tx, id);
      const rootIndependent = meta ? bool(meta.independent) && !nullableStr(meta.derived_from) : true;
      if (!rootIndependent) independent = false;
      const rootToolVersion = meta ? nullableStr(meta.tool_version) : null;
      if (exp.toolVersion && rootToolVersion && rootToolVersion !== exp.toolVersion) comparable = false;
      const metaConditions = meta ? parseJson<Conditions | null>(meta.conditions_json, null) : null;
      if (exp.conditions && metaConditions && !conditionsEqual(metaConditions, exp.conditions)) comparable = false;
      members.push({ id, revision });
    }
    if (members.length === 0) return { usable: false, reason: "support_group_empty", members: [] };
    if (!independent) return { usable: false, reason: "summary_root", members };
    if (!comparable) return { usable: false, reason: "tool_version_incomparable", members };
    return { usable: true, reason: null, members };
  }

  #evidenceCurrent(tx: LayerTx, evidenceId: string, revision: number | null, at: number): boolean {
    const row = tx.db.prepare("SELECT state, revision, expires_at FROM evidence_use WHERE id = ?")
      .get(evidenceId) as Row | undefined;
    if (!row || str(row.state) !== "current") return false;
    if (revision !== null && num(row.revision) !== revision) return false;
    const expiresAt = nullableNum(row.expires_at);
    return expiresAt === null || at < expiresAt;
  }

  #supportCurrent(tx: LayerTx, exp: {
    toolVersion: string | null; conditions: Conditions;
    supportGroups: readonly (readonly ExperienceSupportMember[])[];
  }, at: number): boolean {
    if (exp.supportGroups.length === 0) return true;
    const info = { toolVersion: exp.toolVersion, conditions: exp.conditions };
    return exp.supportGroups.every((group) => this.#validateStoredGroup(tx, info, group, at).valid);
  }

  #validateStoredGroup(tx: LayerTx, exp: { toolVersion: string | null; conditions: Conditions }, group: readonly ExperienceSupportMember[], at: number): {
    valid: boolean;
    summary: boolean;
    incomparable: boolean;
    members: ExperienceSupportMember[];
  } {
    if (group.length === 0) return { valid: false, summary: false, incomparable: false, members: [] };
    let independent = true;
    let comparable = true;
    const members: ExperienceSupportMember[] = [];
    for (const member of group) {
      if (!this.#evidenceCurrent(tx, member.id, member.revision, at)) {
        return { valid: false, summary: false, incomparable: false, members: [] };
      }
      const meta = this.#rootMeta(tx, member.id);
      if (meta && (!bool(meta.independent) || nullableStr(meta.derived_from))) independent = false;
      const rootToolVersion = meta ? nullableStr(meta.tool_version) : null;
      if (exp.toolVersion && rootToolVersion && rootToolVersion !== exp.toolVersion) comparable = false;
      const metaConditions = meta ? parseJson<Conditions | null>(meta.conditions_json, null) : null;
      if (exp.conditions && metaConditions && !conditionsEqual(metaConditions, exp.conditions)) comparable = false;
      members.push({ id: member.id, revision: member.revision });
    }
    if (!independent) return { valid: false, summary: true, incomparable: false, members };
    if (!comparable) return { valid: false, summary: false, incomparable: true, members };
    return { valid: true, summary: false, incomparable: false, members };
  }

  #deriveEvidenceRoot(tx: LayerTx, exp: StoredExperience, input: TrialInput, at: number): { id: string; revision: number; rootId: string; rootVersion: string } | null {
    const rootId = `${exp.experienceId}:${input.taskId}`;
    const recorded = tx.recordContribution({
      rootType: "reflection_trial", rootId, rootVersion: "1", purpose: "reflection.experience",
      subjectId: exp.experienceId, factId: `trial:${input.taskId}`, signal: input.result.outcome,
      occurredAt: input.occurredAt ?? at,
      ...(exp.expiresAt !== null ? { expiresAt: exp.expiresAt } : {}),
    });
    if (!recorded.evidence || (recorded.outcome !== "applied" && recorded.outcome !== "duplicate")) return null;
    const evidenceRow = tx.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(recorded.evidence.id) as Row | undefined;
    if (evidenceRow) {
      this.#storeRootMeta(tx, evidenceRow, {
        independent: true, derivedFrom: null, toolVersion: input.toolVersion ?? exp.toolVersion, conditions: exp.conditions,
      }, at);
    }
    return { id: recorded.evidence.id, revision: recorded.evidence.revision, rootId, rootVersion: "1" };
  }

  // ---- attribution ------------------------------------------------------------

  #recordTrajectoryTx(tx: LayerTx, input: TrajectoryInput): TrajectoryResult {
    const at = input.occurredAt ?? tx.now();
    const shapes = deriveGapShapes(input.taskId, input.steps, input.gapId);
    const existingRows = tx.db.prepare("SELECT * FROM reflection_attribution WHERE task_id = ? ORDER BY gap_id")
      .all(input.taskId) as Row[];
    const duplicate = existingRows.length > 0;
    const sampleKey = input.sampleKey?.trim() ?? "";
    const sampleIdentity = sampleKey
      ? sha("lulu-reflection-sample-v1", tx.scopeRef, tx.bindingEpoch, "trajectory", sampleKey) : null;
    const sampleOwner = sampleIdentity
      ? tx.db.prepare("SELECT task_id FROM reflection_sample WHERE sample_key = ?").get(sampleIdentity) as Row | undefined
      : undefined;
    const sampleRepeat = !!sampleOwner && str(sampleOwner.task_id) !== input.taskId;
    const provisional = existingRows.some((row) => bool(row.provisional));
    const existingIndependent = existingRows.some((row) => bool(row.independent_sample));
    // A resumed research round carries the same task id. Its first incomplete
    // notification is provisional; the final notification replaces that
    // attribution instead of being rejected as a duplicate.
    const finalize = duplicate && provisional && input.provisional !== true;
    if (finalize) {
      tx.db.prepare("DELETE FROM reflection_attribution WHERE task_id = ?").run(input.taskId);
      tx.db.prepare("DELETE FROM reflection_tool_attribution WHERE task_id = ?").run(input.taskId);
      tx.db.prepare("DELETE FROM reflection_attribution_root WHERE task_id = ?").run(input.taskId);
    }
    const gapResults: GapAttribution[] = [];
    const toolAttributions: ToolAttribution[] = [];
    for (const shape of shapes) {
      const resultId = sha("lulu-reflection-result-v1", tx.scopeRef, tx.bindingEpoch, input.taskId, shape.gapId);
      const versions = [...new Set(shape.members.map((step) => step.toolVersion ?? input.toolVersion ?? "").filter((value) => value !== ""))];
      if (!duplicate || finalize) {
        tx.db.prepare(`INSERT OR IGNORE INTO reflection_attribution
          (result_id, task_id, experience_id, gap_id, status, progress, independent_sample, tool_versions_json,
           conditions_json, member_actions_json, summary_actions_json, provisional, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          resultId, input.taskId, input.experienceId ?? null, shape.gapId, shape.status,
          shape.progress ? 1 : 0, shape.independentSample && !sampleRepeat ? 1 : 0, json(versions),
          json(input.conditions ?? {}),
          json(shape.members.map((step) => ({
            actionId: step.actionId, tool: step.tool, toolVersion: step.toolVersion ?? null,
            role: step.role ?? null, dependsOn: step.dependsOn ?? [], status: step.status,
            changed: step.changed !== false, derived: false,
          }))),
          json({ count: shape.summaryCount }), input.provisional === true ? 1 : 0, at,
        );
      }
      gapResults.push({
        gapId: shape.gapId, resultId, status: shape.status, progress: shape.progress,
        independentSample: shape.independentSample && !sampleRepeat,
        members: shape.members.map((step) => ({
          actionId: step.actionId, tool: step.tool, toolVersion: step.toolVersion ?? null,
          role: step.role ?? null, status: step.status, changed: step.changed !== false, derived: false,
        })),
        summaries: shape.summaryCount,
      });
    }
    for (const step of input.steps) {
      const gapId = step.gapId && step.gapId.trim()
        ? step.gapId
        : (input.gapId && input.gapId.trim() ? input.gapId : `gap:${input.taskId}`);
      const shape = shapes.find((entry) => entry.gapId === gapId);
      if (!shape) continue;
      const resultId = sha("lulu-reflection-result-v1", tx.scopeRef, tx.bindingEpoch, input.taskId, gapId);
      const derived = step.status === "summary" || (step.derivedFrom !== undefined && step.derivedFrom !== "");
      const credit: ToolAttribution["credit"] = derived ? "derived" : (shape.progress ? "shared" : "none");
      toolAttributions.push({
        taskId: input.taskId, actionId: step.actionId, gapId, resultId, tool: step.tool,
        toolVersion: step.toolVersion ?? null, role: step.role ?? null, status: step.status,
        changed: step.changed !== false, derivedFrom: step.derivedFrom ?? null, credit,
      });
      if (!duplicate || finalize) {
        tx.db.prepare(`INSERT OR IGNORE INTO reflection_tool_attribution
          (task_id, action_id, gap_id, result_id, tool, tool_version, role, depends_on_json, status, changed,
           derived_from, credit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          input.taskId, step.actionId, gapId, resultId, step.tool, step.toolVersion ?? null,
          step.role ?? null, json(step.dependsOn ?? []), step.status, step.changed !== false ? 1 : 0,
          step.derivedFrom ?? null, credit, at,
        );
      }
      if ((!duplicate || finalize) && step.evidenceRoot) {
        const rootRow = tx.db.prepare("SELECT revision FROM evidence_use WHERE id = ?").get(step.evidenceRoot) as Row | undefined;
        tx.db.prepare(`INSERT OR IGNORE INTO reflection_attribution_root
          (task_id, action_id, gap_id, evidence_id, evidence_revision, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
          input.taskId, step.actionId, gapId, step.evidenceRoot, rootRow ? num(rootRow.revision) : null, at,
        );
      }
    }
    const progress = shapes.some((shape) => shape.progress);
    if ((!duplicate || finalize) && progress && sampleIdentity && !sampleRepeat) {
      tx.db.prepare("INSERT OR IGNORE INTO reflection_sample(sample_key, sample_type, owner_id, task_id, created_at) VALUES (?, 'trajectory', ?, ?, ?)")
        .run(sampleIdentity, input.experienceId ?? input.gapId ?? "-", input.taskId, at);
    }
    const samplesAdded = duplicate && !finalize ? 0 : (progress && !existingIndependent && !sampleRepeat ? 1 : 0);
    const summaryOnly = input.steps.length > 0 && shapes.length > 0 && shapes.every((shape) => shape.status === "summary");
    return {
      outcome: duplicate && !finalize ? "duplicate" : "applied", taskId: input.taskId, gapResults, toolAttributions,
      samplesAdded, progress, summaryOnly, modelCalls: 0,
    };
  }

  recordTrajectory(input: TrajectoryInput): TrajectoryResult {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      return this.#recordTrajectoryTx(tx, input);
    });
  }

  attribution(taskId: string): { attribution: ReflectionAttributionRow[]; tools: ToolAttribution[] } {
    if (!hasReflectionSchema(this.store.db)) return { attribution: [], tools: [] };
    return this.store.transaction((tx) => {
      const rows = tx.db.prepare("SELECT * FROM reflection_attribution WHERE task_id = ? ORDER BY gap_id").all(taskId) as Row[];
      const tools = tx.db.prepare("SELECT * FROM reflection_tool_attribution WHERE task_id = ? ORDER BY action_id").all(taskId) as Row[];
      const roots = hasReflectionSchema(tx.db)
        ? tx.db.prepare("SELECT * FROM reflection_attribution_root WHERE task_id = ? ORDER BY action_id").all(taskId) as Row[]
        : [];
      const at = tx.now();
      // Whole-item forget must not leave a readable attribution/experience
      // through the old support chain. A row is readable only when its
      // experience is still usable and every referenced evidence root is
      // current (the forgotten evidence is invalid before any cleanup).
      const evidenceCurrent = (id: string): boolean => {
        if (!tx.db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'evidence_use'").get()) return false;
        const evidence = tx.db.prepare("SELECT state FROM evidence_use WHERE id = ?").get(id) as Row | undefined;
        return !!evidence && str(evidence.state) === "current";
      };
      const kept: { row: Row; gapRoots: Row[] }[] = [];
      for (const row of rows) {
        const experienceId = nullableStr(row.experience_id);
        if (experienceId) {
          const experience = this.#currentExperienceRow(tx, experienceId, at, true);
          if (!experience) continue;
        }
        const gapRoots = roots.filter((root) => str(root.gap_id) === str(row.gap_id));
        if (gapRoots.some((root) => !evidenceCurrent(str(root.evidence_id)))) continue;
        kept.push({ row, gapRoots });
      }
      const keptResults = new Set(kept.map((entry) => str(entry.row.result_id)));
      return {
        attribution: kept.map(({ row, gapRoots }) => ({
          resultId: str(row.result_id), taskId: str(row.task_id), experienceId: nullableStr(row.experience_id),
          gapId: str(row.gap_id), status: str(row.status), progress: bool(row.progress),
          independentSample: bool(row.independent_sample), toolVersions: parseJson<string[]>(row.tool_versions_json, []),
          memberActions: parseJson<unknown[]>(row.member_actions_json, []),
          provisional: bool(row.provisional), createdAt: num(row.created_at),
          evidenceRoots: gapRoots.map((root) => ({
            actionId: str(root.action_id), evidenceId: str(root.evidence_id),
            evidenceRevision: nullableNum(root.evidence_revision),
          })),
        })),
        tools: tools.filter((row) => keptResults.has(str(row.result_id))).map((row) => ({
          taskId: str(row.task_id), actionId: str(row.action_id), gapId: str(row.gap_id),
          resultId: str(row.result_id), tool: str(row.tool), toolVersion: nullableStr(row.tool_version),
          role: nullableStr(row.role), status: str(row.status), changed: bool(row.changed),
          derivedFrom: nullableStr(row.derived_from), credit: str(row.credit) as ToolAttribution["credit"],
        })),
      };
    });
  }

  // ---- experience declaration and trials --------------------------------------

  #ensureProposed(tx: LayerTx, input: TrialInput, at: number): StoredExperience | null {
    const existing = this.#latestData(tx, input.experienceId);
    if (existing) return existing;
    if (!input.goal) return null;
    const conditions = input.conditions ?? {};
    const applicability: ExperienceApplicability = { goal: input.goal, conditions, ...(input.toolVersion ? { toolVersion: input.toolVersion } : {}) };
    const data: StoredExperience = {
      experienceId: input.experienceId, revision: 0, goal: input.goal, conditions,
      baselineAction: input.baselineAction ?? "", chosenAction: input.chosenAction ?? input.actualAction,
      actualAction: input.actualAction, result: input.result, supportGroups: [], applicability,
      influence: ["tone", "detail", "order", "verification_effort", "tool_preference", "candidate_ranking"],
      toolVersion: input.toolVersion ?? null, stage: "proposed", status: "active", statusReason: null,
      expiresAt: null, ownerInstruction: null, requiresControl: input.controlId !== undefined,
      origin: null, createdAt: at, updatedAt: at,
    };
    this.#insertExperience(tx, data);
    return data;
  }

  declareExperience(input: ExperienceInput): ExperienceRecordResult {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = tx.now();
      const existing = this.#latestData(tx, input.experienceId);
      if (existing) {
        const current = this.#activeData(tx, input.experienceId, at);
        return {
          outcome: "duplicate", reason: "experience_exists", revision: existing.revision,
          experience: current ? this.#viewOf(current) : null,
        };
      }
      const requestedInfluence = sanitizeInfluence(input.influence ?? input.applicability?.influence);
      const influence = requestedInfluence.length > 0 ? requestedInfluence : [...EXPERIENCE_INFLUENCES];
      const conditions = input.conditions ?? {};
      const applicability: ExperienceApplicability = {
        goal: input.applicability?.goal ?? input.goal,
        conditions: input.applicability?.conditions ?? conditions,
        ...(input.applicability?.domain !== undefined ? { domain: input.applicability.domain } : {}),
        ...(input.applicability?.toolVersion !== undefined
          ? { toolVersion: input.applicability.toolVersion }
          : input.toolVersion !== undefined ? { toolVersion: input.toolVersion } : {}),
        influence: influence.length ? influence : (input.applicability?.influence ? sanitizeInfluence(input.applicability.influence) : undefined),
      };
      const base: StoredExperience = {
        experienceId: input.experienceId, revision: 0, goal: input.goal, conditions,
        baselineAction: input.baselineAction, chosenAction: input.chosenAction, actualAction: input.actualAction,
        result: input.result, supportGroups: [], applicability, influence,
        toolVersion: input.toolVersion ?? null, stage: "proposed", status: "active", statusReason: null,
        expiresAt: input.expiry ?? null, ownerInstruction: input.ownerInstruction ?? null,
        requiresControl: input.requiresControl === true, origin: input.origin?.trim() || null,
        createdAt: input.occurredAt ?? at, updatedAt: at,
      };
      const usableGroups: ExperienceSupportMember[][] = [];
      const seenGroups = new Set<string>();
      const usedRoots = new Set<string>();
      for (const group of input.supportGroups ?? []) {
        const resolved = this.#resolveGroup(tx, { toolVersion: base.toolVersion, conditions }, group, at);
        if (!resolved.usable) continue;
        const signature = resolved.members.map((member) => `${member.id}@${member.revision}`).sort().join("|");
        if (seenGroups.has(signature)) continue;
        if (resolved.members.some((member) => usedRoots.has(member.id))) continue;
        seenGroups.add(signature);
        for (const member of resolved.members) usedRoots.add(member.id);
        usableGroups.push(resolved.members);
      }
      if (usableGroups.length === 0) {
        this.#insertExperience(tx, base);
        if (input.ownerInstruction) this.#saveOwnerInstruction(tx, input.experienceId, input.ownerInstruction, at);
        this.#bump(tx, at);
        return {
          outcome: "applied", reason: input.supportGroups && input.supportGroups.length > 0 ? "support_groups_incomplete" : null,
          revision: 0, experience: this.#viewOf(base),
        };
      }
      for (const member of usableGroups.flat()) {
        const evidenceRow = tx.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(member.id) as Row | undefined;
        if (evidenceRow) {
          const meta = this.#rootMeta(tx, member.id);
          const already = meta !== undefined;
          if (!already) {
            this.#storeRootMeta(tx, evidenceRow, {
              independent: true, derivedFrom: null, toolVersion: base.toolVersion, conditions,
            }, at);
          }
        }
      }
      const add = tx.addDerived({
        type: "reflection_experience", id: input.experienceId, expectedRevision: 0,
        groups: usableGroups.map((group) => group.map((member) => ({
          kind: "evidence" as const, id: member.id, revision: member.revision,
        }))),
        fingerprint: sha("lulu-reflection-experience-v1", input.experienceId, json(usableGroups), input.goal, input.chosenAction),
        payload: { experienceId: input.experienceId, goal: input.goal, conditions, usableGroups },
      });
      if (add.outcome !== "applied" || !add.object) {
        this.#insertExperience(tx, base);
        this.#bump(tx, at);
        return { outcome: add.outcome === "held" ? "held" : "invalid", reason: add.reason ?? "derived_rejected", revision: 0, experience: this.#viewOf(base) };
      }
      const allowedStage = stageForIndependentCount(usableGroups.length, this.#rules.stableThreshold);
      const stageRank: Record<"proposed" | "trial" | "stable", number> = { proposed: 0, trial: 1, stable: 2 };
      const requestedStage = input.stage ?? allowedStage;
      const stage = stageRank[requestedStage] <= stageRank[allowedStage] ? requestedStage : allowedStage;
      const data: StoredExperience = {
        ...base, revision: add.object.revision, supportGroups: usableGroups,
        stage, updatedAt: at,
      };
      this.#insertExperience(tx, data);
      if (input.ownerInstruction) this.#saveOwnerInstruction(tx, input.experienceId, input.ownerInstruction, at);
      this.#bump(tx, at);
      return { outcome: "applied", reason: null, revision: data.revision, experience: this.#viewOf(data) };
    });
  }

  recordTrial(input: TrialInput): TrialRecordResult {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = tx.now();
      let exp = this.#ensureProposed(tx, input, at);
      if (!exp) return { outcome: "invalid", reason: "goal_required", revision: 0, trial: null, experience: null };
      if (exp.revision > 0) {
        const current = tx.currentDerived(input.experienceId);
        if (!current || current.revision !== exp.revision) {
          this.#reconcileExperienceTx(tx, input.experienceId, at);
          exp = this.#latestData(tx, input.experienceId);
          if (!exp) return { outcome: "invalid", reason: "experience_missing", revision: 0, trial: null, experience: null };
        }
      }
      if (exp.status === "retired") {
        return { outcome: "invalid", reason: "experience_retired", revision: exp.revision, trial: null, experience: this.#viewOf(exp) };
      }
      const expConditions = exp.conditions;
      const expToolVersion = exp.toolVersion;
      const baseline = input.baselineAction === undefined ? exp.baselineAction : input.baselineAction;
      const baselinePresent = typeof baseline === "string" && baseline.trim() !== "";
      const chosen = (input.chosenAction ?? exp.chosenAction).trim();
      const actual = typeof input.actualAction === "string" ? input.actualAction.trim() : "";
      const actionChanged = baselinePresent && actual !== "" && actual !== baseline.trim();
      // B suggested and C executed: the suggestion was not followed, so no
      // credit can be assigned to it even when the outcome looks better.
      const executedSuggestion = baselinePresent && chosen !== "" && actual !== "" && actual === chosen;
      const trialConditions = input.conditions ?? expConditions;
      const conditionsComparable = conditionsEqual(trialConditions, expConditions);
      const trialToolVersion = input.toolVersion ?? expToolVersion ?? undefined;
      const toolComparable = !expToolVersion || !trialToolVersion || trialToolVersion === expToolVersion;
      const comparable = conditionsComparable && toolComparable;
      const verified = input.result.verified === true;
      const outcome = input.result.outcome;
      const suggestionRevision = input.suggestionRevision ?? exp.revision;
      const sampleKey = input.sampleKey && input.sampleKey.trim() ? input.sampleKey.trim() : input.taskId;
      const inputFingerprint = sha("lulu-reflection-trial-input-v1", canonicalJson({
        baseline, chosen, actual, conditions: trialConditions, toolVersion: trialToolVersion ?? null,
        result: input.result, trajectory: input.trajectory ?? null, suggestionRevision, sampleKey,
        controlId: input.controlId ?? null, supportRoots: input.supportRoots ?? null,
      }));
      // A repeated delivery of the same version is a duplicate. A later valid
      // revision may replace a non-qualifying/incomplete state, but never a
      // qualifying sample (that would let retries inflate the count).
      const existing = tx.db.prepare("SELECT * FROM reflection_trial WHERE experience_id = ? AND task_id = ?")
        .get(input.experienceId, input.taskId) as Row | undefined;
      let replacedIncomplete = false;
      if (existing) {
        const existingMeta = this.#trialMetaRow(tx, str(existing.trial_id));
        const sameVersion = existingMeta ? str(existingMeta.input_fingerprint) === inputFingerprint : false;
        if (sameVersion || bool(existing.qualifies)) {
          return {
            outcome: "duplicate", reason: "trial_exists", revision: exp.revision,
            trial: this.#trialFromRow(existing), experience: this.#viewOf(exp),
          };
        }
        tx.db.prepare(`INSERT INTO reflection_trial_history
          (experience_id, task_id, prior_json, prior_meta_json, replaced_by_fingerprint, replaced_at)
          VALUES (?, ?, ?, ?, ?, ?)`).run(
          input.experienceId, input.taskId, json(existing),
          existingMeta ? json({ ...existingMeta }) : null, inputFingerprint, at,
        );
        tx.db.prepare("DELETE FROM reflection_trial WHERE trial_id = ?").run(str(existing.trial_id));
        tx.db.prepare("DELETE FROM reflection_trial_meta WHERE trial_id = ?").run(str(existing.trial_id));
        replacedIncomplete = true;
      }
      let trajectoryResult: TrajectoryResult | null = null;
      if (input.trajectory && input.trajectory.length > 0) {
        if (replacedIncomplete) {
          // The later valid revision replaces the whole incomplete attempt,
          // including its attribution rows for this logical task.
          tx.db.prepare("DELETE FROM reflection_attribution WHERE task_id = ?").run(input.taskId);
          tx.db.prepare("DELETE FROM reflection_tool_attribution WHERE task_id = ?").run(input.taskId);
          tx.db.prepare("DELETE FROM reflection_attribution_root WHERE task_id = ?").run(input.taskId);
        }
        trajectoryResult = this.#recordTrajectoryTx(tx, {
          taskId: input.taskId, gapId: undefined, experienceId: input.experienceId,
          steps: input.trajectory, conditions: trialConditions, toolVersion: trialToolVersion,
          occurredAt: input.occurredAt ?? at, sampleKey: input.sampleKey,
        });
      }
      const trajectoryOk = trajectoryResult === null ? true : trajectoryResult.progress;
      const notExpired = exp.expiresAt === null || at < exp.expiresAt;
      let reason = "qualified";
      let qualifies = false;
      let supportEvidence: { id: string; revision: number; rootId: string; rootVersion: string } | null = null;
      let explicitGroup: ExperienceSupportMember[] | null = null;
      let control: ControlValidationRecord | null = null;
      let controlMembers: ExperienceSupportMember[] = [];
      const checkControl = (): string | null => {
        const controlId = input.controlId?.trim()
          || (tx.db.prepare("SELECT control_id FROM reflection_control WHERE experience_id = ? AND task_id = ?")
            .get(input.experienceId, input.taskId) as Row | undefined)?.control_id;
        if (!controlId) return "control_missing";
        const row = tx.db.prepare("SELECT * FROM reflection_control WHERE control_id = ?").get(str(controlId)) as Row | undefined;
        if (!row) return "control_missing";
        control = this.#controlFromRow(row);
        if (control.experienceId !== input.experienceId || control.taskId !== input.taskId) return "control_task_mismatch";
        if (control.suggestionRevision !== suggestionRevision) return "suggestion_version_mismatch";
        if (control.baselineAction !== (baseline ?? "").trim()) return "control_baseline_mismatch";
        if (control.suggestionAction !== chosen) return "suggestion_mismatch";
        if (control.actualAction !== actual) return "control_actual_mismatch";
        if (control.controlAction !== control.baselineAction) return "control_action_mismatch";
        if (control.controlTaskId === input.taskId) return "control_not_independent";
        if (control.treatmentResult.outcome !== "improved" || control.treatmentResult.verified !== true) return "control_treatment_not_improved";
        if (control.controlResult.verified !== true) return "control_result_not_verified";
        if (control.controlResult.outcome === "improved") return "control_improved_no_gain";
        const verifier = control.verifier.trim();
        if (!verifier || ["model", "self", "lulu", "assistant"].includes(verifier)) return "control_verifier_invalid";
        if (!this.#evidenceCurrent(tx, control.evidenceId, control.evidenceRevision, at)) return "control_root_invalid";
        const meta = this.#rootMeta(tx, control.evidenceId);
        if (meta && (!bool(meta.independent) || nullableStr(meta.derived_from))) return "control_root_not_independent";
        // The control run cannot be one of this trial's own observation roots
        // nor a root already consumed by another qualifying control.
        const priorControl = tx.db.prepare(`SELECT c.* FROM reflection_control c JOIN reflection_trial t
          ON t.trial_id = (SELECT trial_id FROM reflection_trial_meta WHERE control_id = c.control_id)
          WHERE c.experience_id = ? AND c.task_id <> ? AND t.qualifies = 1
          AND (c.control_task_id = ? OR c.evidence_id = ?)`).get(
          input.experienceId, input.taskId, control.controlTaskId, control.evidenceId) as Row | undefined;
        if (priorControl) return "control_reused";
        controlMembers = [{ id: control.evidenceId, revision: control.evidenceRevision }];
        return null;
      };
      const explicitRequired = exp.requiresControl === true;
      if (!notExpired) reason = "expired";
      else if (!baselinePresent) reason = "no_baseline";
      else if (!actionChanged) reason = "action_unchanged";
      else if (!executedSuggestion) reason = "suggestion_not_executed";
      else if (explicitRequired && suggestionRevision !== exp.revision) reason = "suggestion_version_mismatch";
      else if (!conditionsComparable) reason = "conditions_different";
      else if (!toolComparable) reason = "tool_version_incomparable";
      else if (!verified) reason = "result_not_verified";
      else if (outcome !== "improved") reason = outcome === "worse" ? "result_worse" : outcome === "same" ? "result_not_improved" : "result_unknown";
      else if (!trajectoryOk) reason = trajectoryResult?.summaryOnly ? "summary_only" : "trajectory_no_progress";
      else if (explicitRequired) {
        const controlProblem = checkControl();
        if (controlProblem) reason = controlProblem;
        else if (!input.supportRoots || input.supportRoots.length === 0) reason = "support_root_required";
        else {
          const resolved = this.#resolveGroup(tx, { toolVersion: expToolVersion, conditions: expConditions }, input.supportRoots, at);
          if (!resolved.usable) reason = resolved.reason ?? "support_root_invalid";
          else explicitGroup = resolved.members;
        }
      } else if (input.supportRoots && input.supportRoots.length > 0) {
        const resolved = this.#resolveGroup(tx, { toolVersion: expToolVersion, conditions: expConditions }, input.supportRoots, at);
        if (!resolved.usable) reason = resolved.reason ?? "support_root_invalid";
        else explicitGroup = resolved.members;
      } else {
        supportEvidence = this.#deriveEvidenceRoot(tx, exp, input, at);
        if (!supportEvidence) reason = "support_root_rejected";
      }
      if (reason === "qualified") {
        if (this.#sampleAlreadyCounted(tx, input.experienceId, sampleKey, at)) reason = "duplicate_sample";
      }
      const combined: ExperienceSupportMember[] | null = reason === "qualified"
        ? (() => {
          const members: ExperienceSupportMember[] = [];
          for (const member of [...(explicitGroup ?? []), ...(supportEvidence ? [{ id: supportEvidence.id, revision: supportEvidence.revision }] : []), ...controlMembers]) {
            if (!members.some((entry) => entry.id === member.id)) members.push(member);
          }
          return members;
        })()
        : null;
      if (reason === "qualified" && combined && combined.length > 0) {
        // Guard against using the same evidence root across independent tasks.
        const priorRoots = new Set<string>();
        const prior = tx.db.prepare("SELECT support_root FROM reflection_trial WHERE experience_id = ? AND qualifies = 1")
          .all(input.experienceId) as Row[];
        for (const row of prior) {
          for (const id of str(row.support_root).split(",")) if (id) priorRoots.add(id);
        }
        if (combined.some((member) => priorRoots.has(member.id))) reason = "duplicate_root";
      }
      if (reason === "qualified" && combined && combined.length > 0) {
        for (const member of combined) {
          const evidenceRow = tx.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(member.id) as Row | undefined;
          if (evidenceRow && !this.#rootMeta(tx, member.id)) {
            this.#storeRootMeta(tx, evidenceRow, {
              independent: true, derivedFrom: null, toolVersion: expToolVersion ?? undefined, conditions: expConditions,
            }, at);
          }
        }
        qualifies = true;
      }
      const group: ExperienceSupportMember[] | null = qualifies ? combined : null;
      const rootKey = group ? group.map((member) => member.id).sort().join(",") : null;
      const trialId = sha("lulu-reflection-trial-v1", tx.scopeRef, tx.bindingEpoch, input.experienceId, input.taskId);
      const nowCols = {
        trialId, experienceId: input.experienceId, taskId: input.taskId, goal: exp.goal,
        conditions: trialConditions, baselineAction: baseline ?? null, chosenAction: chosen,
        actualAction: actual, outcome, verified, result: input.result, applicability: exp.applicability,
        toolVersion: trialToolVersion ?? null, comparable, baselinePresent, actionChanged,
        trajectoryProgress: trajectoryOk, qualifies, reason, supportEvidenceId: group ? group[0]!.id : null,
        supportEvidenceRevision: group ? group[0]!.revision : null,
        supportRoot: rootKey, occurredAt: input.occurredAt ?? at, createdAt: at,
      };
      const insertTrial = (rowQualifies: boolean, rowReason: string, sample: boolean) => {
        tx.db.prepare(`INSERT INTO reflection_trial
          (trial_id, experience_id, task_id, goal, conditions_json, baseline_action, chosen_action, actual_action,
           result_outcome, result_verified, result_json, applicability_json, tool_version, comparable,
           baseline_present, action_changed, trajectory_progress, qualifies, reason, independent_sample,
           support_evidence_id, support_evidence_revision, support_root, occurred_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          nowCols.trialId, nowCols.experienceId, nowCols.taskId, nowCols.goal, json(nowCols.conditions),
          nowCols.baselineAction, nowCols.chosenAction, nowCols.actualAction, nowCols.outcome,
          nowCols.verified ? 1 : 0, json(nowCols.result), json(nowCols.applicability), nowCols.toolVersion,
          nowCols.comparable ? 1 : 0, nowCols.baselinePresent ? 1 : 0, nowCols.actionChanged ? 1 : 0,
          nowCols.trajectoryProgress ? 1 : 0, rowQualifies ? 1 : 0, rowReason, sample ? 1 : 0,
          nowCols.supportEvidenceId, nowCols.supportEvidenceRevision, nowCols.supportRoot,
          nowCols.occurredAt, nowCols.createdAt,
        );
        tx.db.prepare(`INSERT OR REPLACE INTO reflection_trial_meta
          (trial_id, experience_id, task_id, input_fingerprint, suggestion_revision, executed_suggestion,
           control_id, control_validated, sample_key, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          nowCols.trialId, nowCols.experienceId, nowCols.taskId, inputFingerprint, suggestionRevision,
          executedSuggestion ? 1 : 0, control ? control.controlId : null, rowQualifies && control !== null ? 1 : 0,
          sampleKey, at,
        );
      };
      if (!qualifies || !group) {
        insertTrial(false, reason, false);
        if (verified && outcome === "worse" && comparable && actionChanged && baselinePresent) {
          this.#recordNegativeTx(tx, {
            experienceId: input.experienceId, taskId: input.taskId, outcome, verified: true,
            strong: input.strongCounterEvidence === true, reason, occurredAt: input.occurredAt ?? at,
          }, at);
          if (exp.status === "active") {
            this.#updateStage(tx, input.experienceId, exp.revision, "suspended", "suspended", "counter_evidence", at);
            exp = { ...exp, stage: "suspended", status: "suspended", statusReason: "counter_evidence", updatedAt: at };
          }
        }
        this.#bump(tx, at);
        const trialRow = tx.db.prepare("SELECT * FROM reflection_trial WHERE trial_id = ?").get(trialId) as Row;
        return {
          outcome: "applied", reason, revision: exp.revision,
          trial: this.#trialFromRow(trialRow), experience: this.#viewOf(exp),
        };
      }
      let existingCurrent = tx.currentDerived(input.experienceId);
      if (existingCurrent && existingCurrent.revision !== exp.revision) existingCurrent = undefined;
      const baseGroups: ExperienceSupportMember[][] = existingCurrent ? exp.supportGroups : [];
      const expectedRevision = existingCurrent ? existingCurrent.revision : exp.revision;
      const groups: ExperienceSupportMember[][] = [...baseGroups, group];
      const add = tx.addDerived({
        type: "reflection_experience", id: input.experienceId, expectedRevision,
        groups: groups.map((entry) => entry.map((member) => ({
          kind: "evidence" as const, id: member.id, revision: member.revision,
        }))),
        fingerprint: sha("lulu-reflection-experience-v1", input.experienceId, json(groups), exp.goal, exp.chosenAction),
        payload: { experienceId: input.experienceId, goal: exp.goal, conditions: expConditions, groups },
      });
      if (add.outcome !== "applied" || !add.object) {
        insertTrial(false, add.reason ?? "derived_rejected", false);
        this.#bump(tx, at);
        const trialRow = tx.db.prepare("SELECT * FROM reflection_trial WHERE trial_id = ?").get(trialId) as Row;
        return {
          outcome: add.outcome === "held" ? "held" : "stale", reason: add.reason ?? "derived_rejected",
          revision: exp.revision, trial: this.#trialFromRow(trialRow), experience: this.#viewOf(exp),
        };
      }
      // Count distinct logical samples whose support is still current.
      const priorRows = tx.db.prepare(`SELECT t.*, m.sample_key AS meta_sample_key FROM reflection_trial t
        LEFT JOIN reflection_trial_meta m ON m.trial_id = t.trial_id
        WHERE t.experience_id = ? AND t.qualifies = 1 AND t.trial_id <> ?`).all(input.experienceId, trialId) as Row[];
      const priorKeys = new Set<string>();
      for (const row of priorRows) {
        if (!this.#trialSupportCurrent(tx, row, at)) continue;
        priorKeys.add(str(row.meta_sample_key) || str(row.task_id));
      }
      const independentTasks = priorKeys.size + 1;
      const stage = stageForIndependentCount(independentTasks, this.#rules.stableThreshold);
      const data: StoredExperience = {
        ...exp, revision: add.object.revision, baselineAction: baseline ?? exp.baselineAction,
        chosenAction: chosen, actualAction: actual, result: input.result, supportGroups: groups,
        stage: stage === "proposed" ? "trial" : stage, status: "active", statusReason: null,
        createdAt: at, updatedAt: at,
      };
      this.#insertExperience(tx, data);
      insertTrial(true, "qualified", true);
      if (trajectoryResult) {
        tx.db.prepare("UPDATE reflection_attribution SET experience_id = ? WHERE task_id = ?")
          .run(input.experienceId, input.taskId);
      }
      this.#bump(tx, at);
      const trialRow = tx.db.prepare("SELECT * FROM reflection_trial WHERE trial_id = ?").get(trialId) as Row;
      return {
        outcome: "applied", reason: null, revision: data.revision,
        trial: this.#trialFromRow(trialRow), experience: this.#viewOf(data),
      };
    });
  }

  #trialMetaRow(tx: LayerTx, trialId: string): Row | undefined {
    return tx.db.prepare("SELECT * FROM reflection_trial_meta WHERE trial_id = ?").get(trialId) as Row | undefined;
  }

  #sampleAlreadyCounted(tx: LayerTx, experienceId: string, sampleKey: string, at: number): boolean {
    const rows = tx.db.prepare(`SELECT t.*, m.sample_key AS meta_sample_key FROM reflection_trial t
      LEFT JOIN reflection_trial_meta m ON m.trial_id = t.trial_id
      WHERE t.experience_id = ? AND t.qualifies = 1`).all(experienceId) as Row[];
    for (const row of rows) {
      const key = str(row.meta_sample_key) || str(row.task_id);
      if (key !== sampleKey) continue;
      if (this.#trialSupportCurrent(tx, row, at)) return true;
    }
    return false;
  }

  #controlFromRow(row: Row): ControlValidationRecord {
    return {
      controlId: str(row.control_id), experienceId: str(row.experience_id), taskId: str(row.task_id),
      controlTaskId: str(row.control_task_id), suggestionRevision: num(row.suggestion_revision),
      baselineAction: str(row.baseline_action), suggestionAction: str(row.suggestion_action),
      actualAction: str(row.actual_action), controlAction: str(row.control_action),
      treatmentResult: { outcome: str(row.treatment_outcome) as TrialOutcome, verified: bool(row.treatment_verified) },
      controlResult: { outcome: str(row.control_outcome) as TrialOutcome, verified: bool(row.control_verified) },
      evidenceId: str(row.evidence_id), evidenceRevision: num(row.evidence_revision),
      verifier: str(row.verifier), independence: str(row.independence) as ControlValidationRecord["independence"],
      occurredAt: num(row.occurred_at), createdAt: num(row.created_at),
    };
  }

  controlValidations(experienceId?: string): ControlValidationRecord[] {
    if (!hasReflectionSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = experienceId
        ? tx.db.prepare("SELECT * FROM reflection_control WHERE experience_id = ? ORDER BY created_at, control_id").all(experienceId) as Row[]
        : tx.db.prepare("SELECT * FROM reflection_control ORDER BY created_at, control_id").all() as Row[];
      return rows.map((row) => this.#controlFromRow(row));
    });
  }

  /** Record the independent control arm that justifies charging a later trial
   *  to the experience: same baseline/suggestion pair executed on a different
   *  task, both verified, with its own current non-derived W01 evidence root.
   *  The model/self is never an accepted verifier. */
  recordControlValidation(input: ControlValidationInput): ControlValidationResult {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = tx.now();
      const exp = this.#latestData(tx, input.experienceId);
      if (!exp) return { outcome: "invalid", reason: "experience_missing", control: null };
      if (exp.status === "retired" || exp.stage === "retired") {
        return { outcome: "invalid", reason: "experience_retired", control: null };
      }
      if (!Number.isSafeInteger(input.suggestionRevision) || input.suggestionRevision !== exp.revision) {
        return { outcome: "invalid", reason: "suggestion_version_mismatch", control: null };
      }
      const baseline = String(input.baselineAction ?? "").trim();
      const suggestionAction = String(input.suggestionAction ?? "").trim();
      const actualAction = String(input.actualAction ?? "").trim();
      const controlAction = String(input.controlAction ?? "").trim();
      const taskId = String(input.taskId ?? "").trim();
      const controlTaskId = String(input.controlTaskId ?? "").trim();
      const verifier = String(input.verifier ?? "").trim();
      if (!taskId || !controlTaskId) return { outcome: "invalid", reason: "invalid_control_task", control: null };
      if (taskId === controlTaskId) return { outcome: "invalid", reason: "control_not_independent", control: null };
      if (baseline !== exp.baselineAction.trim()) return { outcome: "invalid", reason: "baseline_mismatch", control: null };
      if (!suggestionAction || suggestionAction !== exp.chosenAction.trim()) {
        return { outcome: "invalid", reason: "suggestion_mismatch", control: null };
      }
      if (actualAction !== suggestionAction) return { outcome: "invalid", reason: "suggestion_not_executed", control: null };
      if (controlAction !== baseline) return { outcome: "invalid", reason: "control_action_mismatch", control: null };
      if (input.treatmentResult?.outcome !== "improved" || input.treatmentResult.verified !== true) {
        return { outcome: "invalid", reason: "control_treatment_not_improved", control: null };
      }
      if (input.controlResult?.verified !== true) {
        return { outcome: "invalid", reason: "control_result_not_verified", control: null };
      }
      if (input.controlResult.outcome === "improved") {
        return { outcome: "invalid", reason: "control_improved_no_gain", control: null };
      }
      if (!verifier || ["model", "self", "lulu", "assistant"].includes(verifier)) {
        return { outcome: "invalid", reason: "control_verifier_invalid", control: null };
      }
      const independence = input.independence ?? "separate_task";
      if (independence !== "separate_task" && independence !== "historical_comparable") {
        return { outcome: "invalid", reason: "control_independence_invalid", control: null };
      }
      const ref = typeof input.evidenceRoot === "string" ? { id: input.evidenceRoot } : input.evidenceRoot;
      const evidenceId = String(ref?.id ?? "").trim();
      if (!evidenceId) return { outcome: "invalid", reason: "control_evidence_required", control: null };
      const evidenceRow = tx.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(evidenceId) as Row | undefined;
      if (!evidenceRow) return { outcome: "invalid", reason: "control_root_missing", control: null };
      if (str(evidenceRow.state) !== "current") return { outcome: "invalid", reason: "control_root_invalid", control: null };
      if (ref && "revision" in ref && ref.revision !== undefined && num(evidenceRow.revision) !== ref.revision) {
        return { outcome: "invalid", reason: "control_root_revision_mismatch", control: null };
      }
      const expiresAt = nullableNum(evidenceRow.expires_at);
      if (expiresAt !== null && at >= expiresAt) return { outcome: "invalid", reason: "control_root_expired", control: null };
      if (str(evidenceRow.root_type).startsWith("reflection_")) {
        return { outcome: "invalid", reason: "control_root_not_independent", control: null };
      }
      const meta = this.#rootMeta(tx, evidenceId);
      if (meta && (!bool(meta.independent) || nullableStr(meta.derived_from))) {
        return { outcome: "invalid", reason: "control_root_not_independent", control: null };
      }
      const reused = tx.db.prepare(`SELECT c.* FROM reflection_control c WHERE c.experience_id = ? AND c.task_id <> ?
        AND (c.control_task_id = ? OR c.evidence_id = ?)`).get(input.experienceId, taskId, controlTaskId, evidenceId) as Row | undefined;
      if (reused) return { outcome: "invalid", reason: "control_reused", control: null };
      const existing = tx.db.prepare("SELECT * FROM reflection_control WHERE experience_id = ? AND task_id = ?")
        .get(input.experienceId, taskId) as Row | undefined;
      const treatmentResult = { ...input.treatmentResult, ...(input.treatmentResult.detail !== undefined ? { detail: input.treatmentResult.detail } : {}) };
      const controlResult = { ...input.controlResult, ...(input.controlResult.detail !== undefined ? { detail: input.controlResult.detail } : {}) };
      const same = existing
        && str(existing.control_task_id) === controlTaskId
        && num(existing.suggestion_revision) === input.suggestionRevision
        && str(existing.baseline_action) === baseline
        && str(existing.suggestion_action) === suggestionAction
        && str(existing.actual_action) === actualAction
        && str(existing.control_action) === controlAction
        && str(existing.treatment_outcome) === treatmentResult.outcome
        && bool(existing.treatment_verified) === (treatmentResult.verified === true)
        && str(existing.control_outcome) === controlResult.outcome
        && bool(existing.control_verified) === (controlResult.verified === true)
        && str(existing.independence) === independence
        && str(existing.evidence_id) === evidenceId
        && num(existing.evidence_revision) === num(evidenceRow.revision)
        && str(existing.verifier) === verifier;
      if (existing && !same) return { outcome: "invalid", reason: "control_exists", control: this.#controlFromRow(existing) };
      if (existing) return { outcome: "duplicate", reason: "control_exists", control: this.#controlFromRow(existing) };
      this.#storeRootMeta(tx, evidenceRow, {
        independent: true, derivedFrom: null, toolVersion: exp.toolVersion ?? undefined, conditions: exp.conditions,
      }, at);
      const controlId = input.controlId?.trim()
        || sha("lulu-reflection-control-v1", tx.scopeRef, tx.bindingEpoch, input.experienceId, taskId);
      tx.db.prepare(`INSERT INTO reflection_control
        (control_id, experience_id, task_id, control_task_id, suggestion_revision, baseline_action,
         suggestion_action, actual_action, control_action, treatment_outcome, treatment_verified,
         control_outcome, control_verified, independence, evidence_id, evidence_revision, verifier,
         occurred_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        controlId, input.experienceId, taskId, controlTaskId, input.suggestionRevision, baseline,
        suggestionAction, actualAction, controlAction, treatmentResult.outcome, treatmentResult.verified === true ? 1 : 0,
        controlResult.outcome, controlResult.verified === true ? 1 : 0, independence, evidenceId,
        num(evidenceRow.revision), verifier, input.occurredAt ?? at, at,
      );
      this.#bump(tx, at);
      const row = tx.db.prepare("SELECT * FROM reflection_control WHERE control_id = ?").get(controlId) as Row;
      return { outcome: "applied", reason: null, control: this.#controlFromRow(row) };
    });
  }

  /** Low-risk trial candidates: proposed/trial order or tool preferences that
   *  already carry a verified improvement clue. This is the constrained entry
   *  point for the first source-order trial; normal reads still hide
   *  proposed experiences. */
  trialCandidates(filter: TrialCandidateFilter = {}): TrialCandidate[] {
    const mode = filter.mode ?? this.#experienceMode;
    if (mode === "disabled") return [];
    if (!hasReflectionSchema(this.store.db)) return [];
    const allowedInfluences = filter.influences ?? LOW_RISK_TRIAL_INFLUENCES;
    return this.store.transaction((tx) => {
      const at = filter.now ?? tx.now();
      const ids = (tx.db.prepare("SELECT DISTINCT experience_id FROM reflection_experience ORDER BY experience_id").all() as Row[])
        .map((row) => str(row.experience_id));
      const out: TrialCandidate[] = [];
      for (const id of ids) {
        const row = this.#currentExperienceRow(tx, id, at, true);
        if (!row) continue;
        const data = this.#rowData(row);
        if (data.stage !== "proposed" && data.stage !== "trial") continue;
        if (data.result.outcome !== "improved" || data.result.verified !== true) continue;
        if (!data.influence.some((entry) => allowedInfluences.includes(entry))) continue;
        if (filter.goal !== undefined && data.goal !== filter.goal) continue;
        if (filter.conditions !== undefined && !conditionsEqual(data.conditions, filter.conditions)) continue;
        if (filter.domain !== undefined && (data.applicability.domain ?? null) !== filter.domain) continue;
        if (filter.toolVersion !== undefined && data.toolVersion !== null && data.toolVersion !== filter.toolVersion) continue;
        out.push({
          experienceId: data.experienceId, revision: data.revision, suggestionVersion: data.revision,
          goal: data.goal, conditions: data.conditions, domain: data.applicability.domain ?? null,
          baselineAction: data.baselineAction, chosenAction: data.chosenAction,
          influence: data.influence.filter((entry) => allowedInfluences.includes(entry)),
          stage: data.stage, result: data.result,
        });
      }
      return out;
    });
  }

  /** Apply one low-risk trial candidate for the first trial, including a
   *  proposed experience that normal reads deliberately hide. It never bypasses
   *  goal/condition/domain/tool/owner-instruction/disabled checks. */
  applyTrialCandidate(input: ApplyTrialInput): ApplyExperienceResult {
    const mode = input.mode ?? this.#experienceMode;
    if (mode === "disabled") {
      return { applied: false, reason: "experience_disabled", influence: [], experience: null, ownerInstruction: null };
    }
    if (!hasReflectionSchema(this.store.db)) {
      return { applied: false, reason: "not_applicable", influence: [], experience: null, ownerInstruction: null };
    }
    return this.store.transaction((tx) => {
      const at = input.now ?? tx.now();
      const row = this.#currentExperienceRow(tx, input.experienceId, at, true);
      if (!row) return { applied: false, reason: "not_applicable", influence: [], experience: null, ownerInstruction: null };
      const data = this.#rowData(row);
      const view = this.#viewOf(data);
      if (data.stage !== "proposed" && data.stage !== "trial") {
        return { applied: false, reason: "not_trial_candidate", influence: [], experience: view, ownerInstruction: null };
      }
      if (data.result.outcome !== "improved" || data.result.verified !== true) {
        return { applied: false, reason: "no_verified_benefit_clue", influence: [], experience: view, ownerInstruction: null };
      }
      if (!data.influence.some((entry) => LOW_RISK_TRIAL_INFLUENCES.includes(entry))) {
        return { applied: false, reason: "influence_not_low_risk", influence: [], experience: view, ownerInstruction: null };
      }
      if (input.goal !== undefined && data.goal !== input.goal) {
        return { applied: false, reason: "not_applicable", influence: [], experience: view, ownerInstruction: null };
      }
      if (input.conditions !== undefined && !conditionsEqual(data.conditions, input.conditions)) {
        return { applied: false, reason: "not_applicable", influence: [], experience: view, ownerInstruction: null };
      }
      if (input.domain !== undefined && (data.applicability.domain ?? null) !== input.domain) {
        return { applied: false, reason: "not_applicable", influence: [], experience: view, ownerInstruction: null };
      }
      if (input.toolVersion !== undefined && data.toolVersion !== null && data.toolVersion !== input.toolVersion) {
        return { applied: false, reason: "not_applicable", influence: [], experience: view, ownerInstruction: null };
      }
      const ownerInstruction = data.ownerInstruction ?? this.#activeOwnerInstruction(tx, input.experienceId);
      if (ownerInstruction) {
        return { applied: false, reason: "owner_instruction", influence: [], experience: view, ownerInstruction };
      }
      const allowed = data.influence.filter((entry) => LOW_RISK_TRIAL_INFLUENCES.includes(entry));
      if (input.requestedInfluence !== undefined) {
        if (!allowed.includes(input.requestedInfluence)) {
          return { applied: false, reason: "influence_not_allowed", influence: [], experience: view, ownerInstruction: null };
        }
        return { applied: true, reason: null, influence: [input.requestedInfluence], experience: view, ownerInstruction: null };
      }
      return { applied: true, reason: null, influence: allowed, experience: view, ownerInstruction: null };
    });
  }

  /** Roll a recommendation back to the baseline. Distinct from reconcile: the
   *  derived object is revoked (W01 replay mark) so old evidence can never
   *  resurrect it; a new suggestion needs a new experience identity. */
  rollbackExperience(experienceId: string, reason: string): { outcome: "applied" | "invalid"; reason: string | null; revision: number } {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = tx.now();
      const latest = this.#latestData(tx, experienceId);
      if (!latest) return { outcome: "invalid" as const, reason: "experience_missing", revision: 0 };
      if (latest.status === "retired" || latest.stage === "retired") {
        return { outcome: "invalid" as const, reason: "experience_retired", revision: latest.revision };
      }
      const current = tx.currentDerived(experienceId);
      if (current) {
        const revoked = tx.revoke({ targetType: "derived", targetId: experienceId, reason: `rollback:${reason}` });
        if (revoked.outcome !== "applied") {
          return { outcome: "invalid" as const, reason: revoked.reason ?? "revoke_failed", revision: latest.revision };
        }
      } else {
        // Ensure a later addDerived cannot recreate the retired revision.
        tx.db.prepare("INSERT OR IGNORE INTO replay_mark(key, first_at, seq, reason) VALUES (?, ?, ?, ?)")
          .run(`derived:${experienceId}`, at, this.store.state().revocationSeq, `rollback:${reason}`);
        tx.db.prepare("UPDATE derived_object SET state = 'invalid' WHERE type = 'reflection_experience' AND id = ? AND state = 'current'")
          .run(experienceId);
      }
      this.#updateStage(tx, experienceId, latest.revision, "retired", "retired", `rollback:${reason}`, at);
      this.#logRecompute(tx, experienceId, latest.revision, null, "retired", `rollback:${reason}`, 0, [], at);
      this.#bump(tx, at);
      return { outcome: "applied" as const, reason: null, revision: latest.revision };
    });
  }

  #trialFromRow(row: Row): ReflectionTrialRecord {
    const meta = this.store.db.prepare("SELECT * FROM reflection_trial_meta WHERE trial_id = ?")
      .get(str(row.trial_id)) as Row | undefined;
    return {
      trialId: str(row.trial_id), experienceId: str(row.experience_id), taskId: str(row.task_id),
      baselineAction: nullableStr(row.baseline_action), chosenAction: str(row.chosen_action),
      actualAction: str(row.actual_action), outcome: str(row.result_outcome) as TrialOutcome,
      verified: bool(row.result_verified), comparable: bool(row.comparable),
      baselinePresent: bool(row.baseline_present), actionChanged: bool(row.action_changed),
      trajectoryProgress: bool(row.trajectory_progress), qualifies: bool(row.qualifies),
      reason: str(row.reason), independentSample: bool(row.independent_sample),
      supportEvidenceId: nullableStr(row.support_evidence_id),
      supportEvidenceRevision: nullableNum(row.support_evidence_revision),
      suggestionRevision: meta ? num(meta.suggestion_revision) : 0,
      executedSuggestion: meta ? bool(meta.executed_suggestion) : false,
      controlId: meta ? nullableStr(meta.control_id) : null,
      controlValidated: meta ? bool(meta.control_validated) : false,
      sampleKey: meta ? str(meta.sample_key) || str(row.task_id) : str(row.task_id),
      occurredAt: num(row.occurred_at), createdAt: num(row.created_at),
    };
  }

  trials(experienceId?: string, options: { now?: number; includeInvalidSupport?: boolean } = {}): ReflectionTrialRecord[] {
    if (!hasReflectionSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const at = options.now ?? tx.now();
      const rows = experienceId
        ? tx.db.prepare("SELECT * FROM reflection_trial WHERE experience_id = ? ORDER BY created_at, trial_id").all(experienceId) as Row[]
        : tx.db.prepare("SELECT * FROM reflection_trial ORDER BY created_at, trial_id").all() as Row[];
      // A trial whose support evidence is no longer current/unexpired must not
      // be returned as a valid sample. Non-qualifying trials carry no support
      // and remain visible as audit. `includeInvalidSupport` exists for audits
      // that explicitly want the stale rows.
      const visible = options.includeInvalidSupport === true
        ? rows
        : rows.filter((row) => this.#trialSupportCurrent(tx, row, at));
      return visible.map((row) => this.#trialFromRow(row));
    });
  }

  #trialSupportCurrent(tx: LayerTx, row: Row, at: number): boolean {
    const supportEvidenceId = nullableStr(row.support_evidence_id);
    const rootList = nullableStr(row.support_root);
    if (supportEvidenceId === null && rootList === null) return true;
    const ids = [...new Set([
      ...(rootList ? rootList.split(",").filter((id) => id.length > 0) : []),
      ...(supportEvidenceId ? [supportEvidenceId] : []),
    ])];
    if (ids.length === 0) return true;
    const firstRevision = nullableNum(row.support_evidence_revision);
    for (const id of ids) {
      const revision = id === supportEvidenceId ? firstRevision : null;
      if (!this.#evidenceCurrent(tx, id, revision, at)) return false;
    }
    return true;
  }

  /** Record or update what a W01 evidence root is. Marking a root as a
   *  summary/copy (`independent: false` or `derivedFrom`), or changing its
   *  tool version/conditions, makes existing experience versions incomparable.
   *  The next reconcile suspends or rebuilds from the remaining valid roots. */
  markSupportRoot(evidenceId: string, meta: {
    readonly independent?: boolean;
    readonly derivedFrom?: string | null;
    readonly toolVersion?: string;
    readonly conditions?: Conditions;
  }): { outcome: "applied" | "invalid"; reason: string | null } {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const evidenceRow = tx.db.prepare("SELECT * FROM evidence_use WHERE id = ?").get(evidenceId) as Row | undefined;
      if (!evidenceRow) return { outcome: "invalid" as const, reason: "root_missing" };
      this.#storeRootMeta(tx, evidenceRow, meta, tx.now());
      this.#bump(tx, tx.now());
      return { outcome: "applied" as const, reason: null };
    });
  }

  #recordNegativeTx(tx: LayerTx, input: NegativeResultInput, at: number): void {
    const occurredAt = input.occurredAt ?? at;
    tx.db.prepare(`INSERT OR IGNORE INTO reflection_negative_result
      (experience_id, task_id, outcome, verified, strong, reason, occurred_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.experienceId, input.taskId, input.outcome, input.verified ? 1 : 0, input.strong ? 1 : 0,
      input.reason ?? null, occurredAt, at,
    );
  }

  negativeResults(experienceId?: string): readonly {
    experienceId: string; taskId: string; outcome: TrialOutcome; verified: boolean; strong: boolean;
    reason: string | null; occurredAt: number; createdAt: number;
  }[] {
    if (!hasReflectionSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const rows = experienceId
        ? tx.db.prepare("SELECT * FROM reflection_negative_result WHERE experience_id = ? ORDER BY id").all(experienceId) as Row[]
        : tx.db.prepare("SELECT * FROM reflection_negative_result ORDER BY id").all() as Row[];
      return rows.map((row) => ({
        experienceId: str(row.experience_id), taskId: str(row.task_id),
        outcome: str(row.outcome) as TrialOutcome, verified: bool(row.verified), strong: bool(row.strong),
        reason: nullableStr(row.reason), occurredAt: num(row.occurred_at), createdAt: num(row.created_at),
      }));
    });
  }

  // ---- reads and W10 apply API ------------------------------------------------

  experience(experienceId: string, options: { now?: number; includeProposed?: boolean; mode?: "enabled" | "disabled" } = {}): ReflectionExperienceView | undefined {
    if ((options.mode ?? this.#experienceMode) === "disabled") return undefined;
    if (!hasReflectionSchema(this.store.db)) return undefined;
    return this.store.transaction((tx) => {
      const at = options.now ?? tx.now();
      const row = this.#currentExperienceRow(tx, experienceId, at, options.includeProposed === true);
      return row ? this.#viewOf(this.#rowData(row)) : undefined;
    });
  }

  currentExperiences(filter: ReadExperienceFilter = {}): ReflectionExperienceView[] {
    const mode = filter.mode ?? this.#experienceMode;
    if (mode === "disabled") return [];
    if (!hasReflectionSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const at = filter.now ?? tx.now();
      const ids = (tx.db.prepare("SELECT DISTINCT experience_id FROM reflection_experience ORDER BY experience_id").all() as Row[])
        .map((row) => str(row.experience_id));
      const out: ReflectionExperienceView[] = [];
      for (const id of ids) {
        const row = this.#currentExperienceRow(tx, id, at, false);
        if (!row) continue;
        const data = this.#rowData(row);
        const applicableGoal = data.applicability.goal ?? data.goal;
        const applicableConditions = data.applicability.conditions ?? data.conditions;
        const applicableToolVersion = data.applicability.toolVersion ?? data.toolVersion;
        if (filter.goal !== undefined && applicableGoal !== filter.goal) continue;
        if (filter.conditions !== undefined && !conditionsEqual(applicableConditions, filter.conditions)) continue;
        if (filter.domain !== undefined && (data.applicability.domain ?? null) !== filter.domain) continue;
        if (filter.toolVersion !== undefined && applicableToolVersion !== null && applicableToolVersion !== filter.toolVersion) continue;
        out.push(this.#viewOf(data));
      }
      out.sort((left, right) => right.updatedAt - left.updatedAt || left.experienceId.localeCompare(right.experienceId));
      return out;
    });
  }

  applyExperience(input: ApplyExperienceInput): ApplyExperienceResult {
    const mode = input.mode ?? this.#experienceMode;
    if (mode === "disabled") {
      return { applied: false, reason: "experience_disabled", influence: [], experience: null, ownerInstruction: null };
    }
    if (!hasReflectionSchema(this.store.db)) {
      return { applied: false, reason: "not_applicable", influence: [], experience: null, ownerInstruction: null };
    }
    return this.store.transaction((tx) => {
      const at = input.now ?? tx.now();
      const row = this.#currentExperienceRow(tx, input.experienceId, at, false);
      if (!row) return { applied: false, reason: "not_applicable", influence: [], experience: null, ownerInstruction: null };
      const data = this.#rowData(row);
      const view = this.#viewOf(data);
      const applicableGoal = data.applicability.goal ?? data.goal;
      const applicableConditions = data.applicability.conditions ?? data.conditions;
      const applicableToolVersion = data.applicability.toolVersion ?? data.toolVersion;
      if (input.goal !== undefined && applicableGoal !== input.goal) {
        return { applied: false, reason: "not_applicable", influence: [], experience: view, ownerInstruction: null };
      }
      if (input.conditions !== undefined && !conditionsEqual(applicableConditions, input.conditions)) {
        return { applied: false, reason: "not_applicable", influence: [], experience: view, ownerInstruction: null };
      }
      if (input.domain !== undefined && (data.applicability.domain ?? null) !== input.domain) {
        return { applied: false, reason: "not_applicable", influence: [], experience: view, ownerInstruction: null };
      }
      if (input.toolVersion !== undefined && applicableToolVersion !== null && applicableToolVersion !== input.toolVersion) {
        return { applied: false, reason: "not_applicable", influence: [], experience: view, ownerInstruction: null };
      }
      const ownerInstruction = input.ownerInstruction ?? data.ownerInstruction ?? this.#activeOwnerInstruction(tx, input.experienceId);
      if (ownerInstruction) {
        return { applied: false, reason: "owner_instruction", influence: [], experience: view, ownerInstruction };
      }
      const allowed = data.influence;
      if (input.requestedInfluence !== undefined) {
        if (!allowed.includes(input.requestedInfluence)) {
          return { applied: false, reason: "influence_not_allowed", influence: [], experience: view, ownerInstruction: null };
        }
        return { applied: true, reason: null, influence: [input.requestedInfluence], experience: view, ownerInstruction: null };
      }
      return { applied: true, reason: null, influence: allowed, experience: view, ownerInstruction: null };
    });
  }

  #activeOwnerInstruction(tx: LayerTx, experienceId: string): OwnerInstructionInput | null {
    const row = tx.db.prepare(`SELECT * FROM reflection_owner_instruction WHERE state = 'active'
      AND (experience_id = ? OR experience_id IS NULL) ORDER BY CASE WHEN experience_id = ? THEN 0 ELSE 1 END, created_at DESC, instruction_id
      LIMIT 1`).get(experienceId, experienceId) as Row | undefined;
    if (!row) return null;
    return {
      instructionId: str(row.instruction_id),
      action: str(row.action),
      text: nullableStr(row.text) ?? undefined,
      scope: parseJson<Readonly<Record<string, string | number | boolean>>>(row.scope_json, {}),
    };
  }

  #saveOwnerInstruction(tx: LayerTx, experienceId: string | null, input: OwnerInstructionInput, at: number): void {
    tx.db.prepare(`INSERT INTO reflection_owner_instruction
      (instruction_id, experience_id, scope_json, action, text, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT(instruction_id) DO UPDATE SET action = excluded.action, text = excluded.text,
        scope_json = excluded.scope_json, state = 'active', updated_at = excluded.updated_at`).run(
      input.instructionId, experienceId, json(input.scope ?? {}), input.action, input.text ?? null, at, at,
    );
  }

  recordOwnerInstruction(input: OwnerInstructionInput & { experienceId?: string }): OwnerInstructionRecord {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = tx.now();
      const experienceId = input.experienceId ?? null;
      this.#saveOwnerInstruction(tx, experienceId, { ...input, scope: input.scope ?? {} }, at);
      if (experienceId) {
        tx.db.prepare("UPDATE reflection_owner_instruction SET experience_id = ? WHERE instruction_id = ?")
          .run(experienceId, input.instructionId);
        const latest = this.#latestRow(tx, experienceId);
        if (latest) {
          tx.db.prepare("UPDATE reflection_experience SET owner_instruction_json = ?, updated_at = ? WHERE experience_id = ? AND revision = ?")
            .run(json({ instructionId: input.instructionId, action: input.action, text: input.text, scope: input.scope ?? {} }),
              at, experienceId, num(latest.revision));
        }
      }
      this.#bump(tx, at);
      const row = tx.db.prepare("SELECT * FROM reflection_owner_instruction WHERE instruction_id = ?").get(input.instructionId) as Row;
      return {
        instructionId: str(row.instruction_id), experienceId: nullableStr(row.experience_id),
        scope: parseJson<Readonly<Record<string, string | number | boolean>>>(row.scope_json, {}),
        action: str(row.action), text: nullableStr(row.text) ?? undefined,
        state: str(row.state) as OwnerInstructionRecord["state"],
        createdAt: num(row.created_at), updatedAt: num(row.updated_at),
      };
    });
  }

  // ---- withdrawal and recompute ----------------------------------------------

  #reconcileExperienceTx(tx: LayerTx, experienceId: string, at: number): "rebuilt" | "suspended" | "retired" | "unchanged" {
    const latest = this.#latestData(tx, experienceId);
    if (!latest) return "unchanged";
    if (latest.status === "retired" || latest.stage === "retired") return "unchanged";
    if (latest.status === "active" && latest.expiresAt !== null && at >= latest.expiresAt) {
      this.#updateStage(tx, experienceId, latest.revision, "retired", "retired", "expired", at);
      this.#logRecompute(tx, experienceId, latest.revision, null, "retired", "expired", 0, [], at);
      return "retired";
    }
    const current = tx.currentDerived(experienceId);
    if (latest.revision === 0 && this.#latestRow(tx, experienceId)?.stage === "proposed" && !current) return "unchanged";
    if (latest.status === "suspended" && current && current.revision === latest.revision) return "unchanged";
    const replay = tx.db.prepare("SELECT 1 AS ok FROM replay_mark WHERE key = ?").get(`derived:${experienceId}`);
    if (replay) {
      this.#updateStage(tx, experienceId, latest.revision, "retired", "retired", "derived_revoked", at);
      this.#logRecompute(tx, experienceId, latest.revision, null, "retired", "derived_revoked", 0, [], at);
      return "retired";
    }
    const expInfo = { toolVersion: latest.toolVersion, conditions: latest.conditions };
    const validGroups: ExperienceSupportMember[][] = [];
    const seenGroups = new Set<string>();
    const usedRoots = new Set<string>();
    let sawSummary = false;
    let sawIncomparable = false;
    const dropped: string[] = [];
    for (const group of latest.supportGroups) {
      const validation = this.#validateStoredGroup(tx, expInfo, group, at);
      if (validation.valid) {
        const signature = validation.members.map((member) => `${member.id}@${member.revision}`).sort().join("|");
        if (seenGroups.has(signature) || validation.members.some((member) => usedRoots.has(member.id))) {
          for (const member of group) if (!dropped.includes(member.id)) dropped.push(member.id);
          continue;
        }
        seenGroups.add(signature);
        for (const member of validation.members) usedRoots.add(member.id);
        validGroups.push(validation.members);
      } else {
        if (validation.summary) sawSummary = true;
        if (validation.incomparable) sawIncomparable = true;
        for (const member of group) {
          if (!dropped.includes(member.id)) dropped.push(member.id);
        }
      }
    }
    if (latest.status === "active" && current && current.revision === latest.revision
      && validGroups.length === latest.supportGroups.length) {
      return "unchanged";
    }
    if (latest.status === "suspended" && validGroups.length === 0) return "unchanged";
    if (validGroups.length > 0) {
      const maxRevision = Math.max(latest.revision, current?.revision ?? 0);
      const add = tx.addDerived({
        type: "reflection_experience", id: experienceId, expectedRevision: maxRevision,
        groups: validGroups.map((group) => group.map((member) => ({
          kind: "evidence" as const, id: member.id, revision: member.revision,
        }))),
        fingerprint: sha("lulu-reflection-experience-v1", experienceId, json(validGroups), latest.goal, latest.chosenAction),
        payload: { experienceId, goal: latest.goal, conditions: latest.conditions, groups: validGroups, rebuilt: true },
      });
      if (add.outcome === "applied" && add.object) {
        const counterSuspended = latest.status === "suspended" && latest.statusReason === "counter_evidence";
        const stage = counterSuspended
          ? "suspended"
          : (stageAfterRebuild(latest.stage, validGroups.length, this.#rules.stableThreshold) ?? "suspended");
        const data: StoredExperience = {
          ...latest, revision: add.object.revision, supportGroups: validGroups, stage,
          status: counterSuspended ? "suspended" : "active",
          statusReason: counterSuspended ? (latest.statusReason ?? "counter_evidence") : "rebuilt_from_remaining_roots",
          createdAt: at, updatedAt: at,
        };
        this.#insertExperience(tx, data);
        this.#logRecompute(tx, experienceId, latest.revision, add.object.revision, "rebuilt",
          counterSuspended ? "counter_evidence_retained" : "remaining_independent_groups",
          validGroups.length, dropped, at);
        return "rebuilt";
      }
      return "unchanged";
    }
    let action: "suspended" | "retired";
    let reason: string;
    if (sawSummary) {
      action = "suspended";
      reason = "summary_only";
    } else if (sawIncomparable) {
      action = "suspended";
      reason = "tool_incomparable";
    } else {
      action = "retired";
      reason = "basis_revoked";
    }
    this.#updateStage(tx, experienceId, latest.revision, action, action, reason, at);
    this.#logRecompute(tx, experienceId, latest.revision, null, action, reason, 0, dropped, at);
    return action;
  }

  #logRecompute(tx: LayerTx, experienceId: string, fromRevision: number, toRevision: number | null, action: string, reason: string, validGroups: number, dropped: string[], at: number): void {
    tx.db.prepare(`INSERT INTO reflection_recompute_log
      (experience_id, from_revision, to_revision, action, reason, valid_groups, dropped_roots_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      experienceId, fromRevision, toRevision, action, reason, validGroups, json(dropped), at,
    );
  }

  reconcile(now?: number): ReconciliationResult {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = now ?? tx.now();
      const ids = (tx.db.prepare("SELECT DISTINCT experience_id FROM reflection_experience ORDER BY experience_id").all() as Row[])
        .map((row) => str(row.experience_id));
      let rebuilt = 0;
      let suspended = 0;
      let retired = 0;
      let unchanged = 0;
      for (const id of ids) {
        const action = this.#reconcileExperienceTx(tx, id, at);
        if (action === "rebuilt") rebuilt += 1;
        else if (action === "suspended") suspended += 1;
        else if (action === "retired") retired += 1;
        else unchanged += 1;
      }
      const changed = rebuilt + suspended + retired > 0;
      const revision = changed ? this.#bump(tx, at) : this.#metaRevision(tx);
      return { at, rebuilt, suspended, retired, unchanged, revision };
    });
  }

  #metaRevision(tx: LayerTx): number {
    const row = tx.db.prepare("SELECT revision FROM reflection_meta WHERE id = 1").get() as Row | undefined;
    return num(row?.revision);
  }

  /**
   * Reconcile exactly one experience with the same deterministic rules as
   * `reconcile()` (rebuild only from remaining independent, current and
   * comparable support groups; suspend/retire otherwise; never resurrect an
   * explicitly revoked/forgotten experience). Does not touch other
   * experiences or any W01 pending task. Idempotent and side-effect free
   * outside the store; intended for a task driver that already knows the
   * experience id from a W01 recompute task. `now` defaults to the store's
   * trusted clock via tx.now().
   */
  reconcileExperience(experienceId: string, now?: number | null): ExperienceReconciliation {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = now ?? tx.now();
      const action = this.#reconcileExperienceTx(tx, experienceId, at);
      const changed = action !== "unchanged";
      const revision = changed ? this.#bump(tx, at) : this.#metaRevision(tx);
      return { at, experienceId, action, revision };
    });
  }

  withdrawRoot(rootId: string, reason: string): { revoke: ReturnType<LayerTx["revoke"]>; reconcile: ReconciliationResult } {
    const revoke = this.store.transaction((tx) => {
      this.#ensure(tx);
      return tx.revoke({ targetType: "evidence_root", targetId: rootId, reason });
    });
    return { revoke, reconcile: this.reconcile() };
  }

  forgetExperience(experienceId: string, reason: string): { outcome: "applied" | "invalid"; reason: string | null; revision: number } {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = tx.now();
      const latest = this.#latestData(tx, experienceId);
      if (!latest) return { outcome: "invalid" as const, reason: "experience_missing", revision: 0 };
      const revoked = tx.revoke({ targetType: "derived", targetId: experienceId, reason });
      if (revoked.outcome !== "applied") return { outcome: "invalid" as const, reason: revoked.reason ?? "revoke_failed", revision: latest.revision };
      this.#updateStage(tx, experienceId, latest.revision, "retired", "retired", `forget:${reason}`, at);
      this.#logRecompute(tx, experienceId, latest.revision, null, "retired", `forget:${reason}`, 0, [], at);
      this.#bump(tx, at);
      return { outcome: "applied" as const, reason: null, revision: latest.revision };
    });
  }

  // ---- review cadence and strategy suggestions -------------------------------

  #versionDigest(inputVersions: Readonly<Record<string, string | number>> | undefined): string {
    return sha("lulu-reflection-versions-v1", canonicalJson(inputVersions ?? {}));
  }

  #reviewCheckTx(tx: LayerTx, target: string, targetId: string, trigger: ReviewCheckInput["trigger"], inputVersions: Readonly<Record<string, string | number>> | undefined, ownerRequested: boolean): ReviewCheckResult {
    const digest = this.#versionDigest(inputVersions);
    const priority = triggerPriority(trigger, ownerRequested, this.#rules);
    if (ownerRequested || isImmediateTrigger(trigger)) {
      return { due: true, reason: ownerRequested || trigger === "owner_request" ? "owner_request" : "immediate:" + trigger, priority };
    }
    if (inputVersions === undefined) {
      return { due: true, reason: "no_version_history", priority };
    }
    const last = tx.db.prepare(`SELECT * FROM reflection_review_log WHERE target = ? AND target_id = ?
      AND decision = 'reviewed' ORDER BY created_at DESC, review_id DESC LIMIT 1`).get(target, targetId) as Row | undefined;
    if (last && str(last.input_versions_digest) === digest) {
      return { due: false, reason: "input_unchanged", priority };
    }
    return { due: true, reason: last ? "input_changed" : "first_review", priority };
  }

  reviewCheck(input: ReviewCheckInput): ReviewCheckResult {
    if (!hasReflectionSchema(this.store.db)) {
      const priority = triggerPriority(input.trigger, input.ownerRequested === true, this.#rules);
      return { due: true, reason: "first_review", priority };
    }
    return this.store.transaction((tx) => {
      const targetId = input.targetId ?? "-";
      return this.#reviewCheckTx(tx, input.target, targetId, input.trigger, input.inputVersions, input.ownerRequested === true);
    });
  }

  #suggestionFromRow(row: Row): StrategySuggestionRecord {
    return {
      suggestionId: str(row.suggestion_id), target: str(row.target),
      questionId: nullableStr(row.question_id), experienceId: nullableStr(row.experience_id),
      experienceRevision: nullableNum(row.experience_revision),
      trigger: str(row.trigger) as StrategySuggestionRecord["trigger"],
      inputVersionsDigest: str(row.input_versions_digest), kind: str(row.kind) as StrategyKind,
      reason: nullableStr(row.reason), payload: parseJson<Readonly<Record<string, unknown>> | null>(row.payload_json, null),
      priority: num(row.priority), ownerRequested: bool(row.owner_requested),
      status: "proposed", reviewId: str(row.review_id), createdAt: num(row.created_at),
    };
  }

  proposeStrategy(input: StrategyProposalInput): StrategyReviewResult {
    return this.store.transaction((tx) => {
      this.#ensure(tx);
      const at = input.now ?? tx.now();
      const targetId = input.questionId ?? input.experienceId ?? "-";
      let inputExperienceRevision: number | null = null;
      if (input.experienceId) {
        const expRow = this.#currentExperienceRow(tx, input.experienceId, at, true);
        if (!expRow) {
          const reviewId = sha("lulu-reflection-review-v1", tx.scopeRef, tx.bindingEpoch, input.target, targetId, input.trigger, at);
          tx.db.prepare(`INSERT OR IGNORE INTO reflection_review_log
            (review_id, target, target_id, trigger, input_versions_digest, decision, reason, created_at)
            VALUES (?, ?, ?, ?, ?, 'skipped', 'experience_unavailable', ?)`).run(
            reviewId, input.target, targetId, input.trigger, this.#versionDigest(input.inputVersions), at,
          );
          return { reviewed: false, due: false, reason: "experience_unavailable", reviewId, accepted: [], rejected: [] };
        }
        inputExperienceRevision = num(expRow.revision);
      }
      const check = this.#reviewCheckTx(tx, input.target, targetId, input.trigger, input.inputVersions, input.ownerRequested === true);
      const digest = this.#versionDigest(input.inputVersions);
      const reviewId = sha("lulu-reflection-review-v1", tx.scopeRef, tx.bindingEpoch, input.target, targetId, input.trigger, digest, at);
      if (!check.due) {
        tx.db.prepare(`INSERT OR IGNORE INTO reflection_review_log
          (review_id, target, target_id, trigger, input_versions_digest, decision, reason, created_at)
          VALUES (?, ?, ?, ?, ?, 'skipped', ?, ?)`).run(
          reviewId, input.target, targetId, input.trigger, digest, check.reason, at,
        );
        return { reviewed: false, due: false, reason: check.reason, reviewId, accepted: [], rejected: [] };
      }
      const accepted: StrategySuggestionRecord[] = [];
      const rejected: { kind: string; reason: string }[] = [];
      let index = 0;
      for (const proposal of input.proposals ?? []) {
        index += 1;
        const kind = typeof proposal.kind === "string" ? proposal.kind.trim() : "";
        if (!isStrategyKind(kind)) {
          rejected.push({ kind: kind || "unknown", reason: "not_strategy_suggestion" });
          continue;
        }
        const suggestionId = sha("lulu-reflection-suggestion-v1", tx.scopeRef, tx.bindingEpoch, reviewId, kind, index);
        const questionId = proposal.questionId ?? input.questionId ?? null;
        const experienceId = proposal.experienceId ?? input.experienceId ?? null;
        let experienceRevision: number | null = null;
        if (experienceId) {
          if (experienceId === input.experienceId) {
            experienceRevision = inputExperienceRevision;
          } else {
            const expRow = this.#currentExperienceRow(tx, experienceId, at, true);
            if (!expRow) {
              rejected.push({ kind, reason: "experience_unavailable" });
              continue;
            }
            experienceRevision = num(expRow.revision);
          }
        }
        const payload = proposal.payload ?? null;
        tx.db.prepare(`INSERT OR IGNORE INTO reflection_strategy_suggestion
          (suggestion_id, target, question_id, experience_id, experience_revision, trigger, input_versions_digest,
           kind, reason, payload_json, priority, owner_requested, status, review_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`).run(
          suggestionId, input.target, questionId, experienceId, experienceRevision, input.trigger, digest, kind,
          proposal.reason ?? null, payload ? json(payload) : null, check.priority,
          input.ownerRequested === true || input.trigger === "owner_request" ? 1 : 0, reviewId, at,
        );
        const row = tx.db.prepare("SELECT * FROM reflection_strategy_suggestion WHERE suggestion_id = ?").get(suggestionId) as Row;
        accepted.push(this.#suggestionFromRow(row));
      }
      tx.db.prepare(`INSERT OR IGNORE INTO reflection_review_log
        (review_id, target, target_id, trigger, input_versions_digest, decision, reason, created_at)
        VALUES (?, ?, ?, ?, ?, 'reviewed', ?, ?)`).run(
        reviewId, input.target, targetId, input.trigger, digest, check.reason, at,
      );
      this.#bump(tx, at);
      return { reviewed: true, due: true, reason: check.reason, reviewId, accepted, rejected };
    });
  }

  strategySuggestions(filter: { target?: string; questionId?: string; experienceId?: string; now?: number; includeInactiveExperience?: boolean } = {}): StrategySuggestionRecord[] {
    if (!hasReflectionSchema(this.store.db)) return [];
    return this.store.transaction((tx) => {
      const at = filter.now ?? tx.now();
      const clauses = ["status = 'proposed'"];
      const params: (string | number)[] = [];
      if (filter.target !== undefined) { clauses.push("target = ?"); params.push(filter.target); }
      if (filter.questionId !== undefined) { clauses.push("question_id = ?"); params.push(filter.questionId); }
      if (filter.experienceId !== undefined) { clauses.push("experience_id = ?"); params.push(filter.experienceId); }
      const rows = tx.db.prepare(`SELECT * FROM reflection_strategy_suggestion WHERE ${clauses.join(" AND ")}
        ORDER BY priority DESC, created_at DESC, suggestion_id`).all(...params) as Row[];
      const out: StrategySuggestionRecord[] = [];
      for (const row of rows) {
        const experienceId = nullableStr(row.experience_id);
        if (experienceId && !filter.includeInactiveExperience) {
          const expRow = this.#currentExperienceRow(tx, experienceId, at, true);
          if (!expRow) continue;
          const suggestionRevision = nullableNum(row.experience_revision);
          if (suggestionRevision === null || suggestionRevision !== num(expRow.revision)) continue;
        }
        out.push(this.#suggestionFromRow(row));
      }
      return out;
    });
  }

  /** Ask the configured model for strategy proposals. This is the only path
   *  that spends `research_model`; it settles once and rejects stale answers. */
  async consultStrategyModel(input: StrategyProposalInput, signal?: AbortSignal): Promise<StrategyReviewResult> {
    const model: ReflectionModelPort | undefined = this.#model;
    const checked = this.reviewCheck({
      target: input.target, targetId: input.questionId ?? input.experienceId ?? "-",
      trigger: input.trigger, inputVersions: input.inputVersions, ownerRequested: input.ownerRequested,
    });
    if (!checked.due) return this.proposeStrategy(input);
    if (!model) return this.proposeStrategy({ ...input, proposals: [] });
    const at = input.now ?? this.#now();
    let goal: string | null = null;
    let stage: "proposed" | "trial" | "stable" | "suspended" | "retired" | "research_round" = "research_round";
    if (input.experienceId) {
      const view = this.experience(input.experienceId, { now: at, includeProposed: true });
      if (!view) return this.proposeStrategy({ ...input, proposals: [] });
      goal = view.goal;
      stage = view.stage;
    }
    const request: ReflectionModelRequest = {
      target: input.target, questionId: input.questionId ?? null,
      experienceId: input.experienceId ?? null, trigger: input.trigger, goal, stage,
      inputVersions: input.inputVersions ?? {},
    };
    const targetId = input.questionId ?? input.experienceId ?? "-";
    const step = {
      jobId: `reflection:${input.target}:${targetId}`,
      stepId: `model:${sha("lulu-reflection-model-step-v1", input.target, targetId, input.trigger, this.#versionDigest(input.inputVersions), at)}`,
      meter: "research_model" as const,
    };
    const reserved = this.store.transaction((tx) => {
      this.#ensure(tx);
      ensureBudget(tx, this.#budget);
      return reserve(tx, { ...step, kind: "reflection" }, this.#budget);
    });
    if (reserved.outcome !== "applied") {
      return { reviewed: false, due: true, reason: reserved.reason ?? "budget_denied", reviewId: "", accepted: [], rejected: [] };
    }
    this.store.transaction((tx) => {
      ensureBudget(tx, this.#budget);
      start(tx, step, this.#budget);
    });
    let advice: { readonly proposals?: readonly StrategyProposal[] } | null = null;
    try {
      advice = await model.advise(request, signal ?? new AbortController().signal);
    } catch {
      advice = null;
    }
    const settled = this.store.transaction((tx) => {
      ensureBudget(tx, this.#budget);
      const stillValid = input.experienceId
        ? this.#currentExperienceRow(tx, input.experienceId, tx.now(), true) !== null
        : true;
      const outcome = !stillValid ? "stale" : (advice ? "accepted" : "failed");
      settle(tx, { ...step, outcome, reason: !stillValid ? "stale_target" : (advice ? null : "model_failed") }, this.#budget);
      return stillValid;
    });
    if (!settled) {
      return { reviewed: false, due: true, reason: "stale_target", reviewId: "", accepted: [], rejected: [] };
    }
    return this.proposeStrategy({ ...input, proposals: advice?.proposals ?? [] });
  }

  // ---- W05 compute advice ----------------------------------------------------

  #computeStage(stage: ReflectionStage): ReflectionComputeInput["current_stage"] {
    return mapStrategyToComputeStage(stage);
  }

  async reduceExperience(experienceId: string, signal?: AbortSignal): Promise<ReflectionComputeOutcome> {
    const view = this.experience(experienceId, { includeProposed: true });
    if (!view) return { applied: false, reason: "experience_unavailable", advice: null, suggestedStage: null };
    if (!this.#compute || !this.#compute.available("experience.reduce")) {
      return { applied: false, reason: "compute_unavailable", advice: null, suggestedStage: null };
    }
    const now = this.#now();
    const cutoff = now - this.#rules.trialWindowMs;
    const trials = this.trials(experienceId)
      .filter((trial) => trial.occurredAt >= cutoff)
      .sort((left, right) => right.occurredAt - left.occurredAt
        || right.createdAt - left.createdAt
        || right.trialId.localeCompare(left.trialId));
    const selectedTrials = trials.slice(0, 16);
    const roots = [...new Set([
      ...view.supportGroups.flat().map((member) => member.id),
      ...selectedTrials.map((trial) => trial.supportEvidenceId).filter((id): id is string => id !== null),
    ])];
    // C06 opaque ids: never send raw task/goal text to the worker.
    const safe = (prefix: string, value: string): string => prefix + sha("lulu-reflection-compute-v1", value).slice(0, 16);
    const comparisons = selectedTrials.map((trial) => ({
      task_ref: safe("t_", trial.taskId),
      comparable: trial.comparable,
      baseline_ref: trial.baselinePresent ? safe("b_", trial.baselineAction ?? "none") : null,
      outcome: mapTrialOutcome(trial.outcome),
    }));
    const payload: ReflectionComputeInput = {
      as_of: now, experience_ref: safe("e_", experienceId), version: view.revision,
      current_stage: this.#computeStage(view.stage), scope_ref: safe("s_", this.store.scopeRef),
      comparisons,
      revocations: [],
    };
    let advice: ReflectionComputeAdvice;
    try {
      advice = await this.#compute.submit({
        operation: "experience.reduce",
        jobId: `reflection-reduce:${experienceId}:${view.revision}`,
        generation: view.revision,
        expectedVersions: { experience: view.revision },
        deadline: now + this.#rules.computeTimeoutMs,
        payload,
        signal,
      });
    } catch {
      return { applied: false, reason: "compute_failed", advice: null, suggestedStage: null };
    }
    if (advice.status !== "ok") {
      return { applied: false, reason: advice.reason ?? advice.status, advice, suggestedStage: null };
    }
    const used = advice.usedRoots ?? [];
    const allowed = new Set([...roots, ...comparisons.map((comparison) => comparison.task_ref)]);
    if (used.some((root) => !allowed.has(root))) {
      return {
        applied: false, reason: "used_roots_invalid",
        advice: { ...advice, status: "invalid", reason: "used_roots_invalid" }, suggestedStage: null,
      };
    }
    const output = advice.payload as { suggested_stage?: unknown; reason?: unknown } | undefined;
    const suggestedStage = typeof output?.suggested_stage === "string" ? output.suggested_stage : null;
    // W05 advice is never authoritative: it is returned and recorded for audit,
    // but local lifecycle rules own promotion and retirement.
    return { applied: false, reason: typeof output?.reason === "string" ? output.reason : "advice", advice, suggestedStage };
  }

  async reviewEvidence(input: {
    readonly claimRef: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly allowedRoots: readonly string[];
  }, signal?: AbortSignal): Promise<ReflectionComputeOutcome> {
    if (!this.#compute || !this.#compute.available("evidence.review")) {
      return { applied: false, reason: "compute_unavailable", advice: null, suggestedStage: null };
    }
    const now = this.#now();
    let advice: ReflectionComputeAdvice;
    try {
      advice = await this.#compute.submit({
        operation: "evidence.review",
        jobId: `reflection-evidence:${input.claimRef}`,
        generation: 1,
        expectedVersions: { claim: input.claimRef },
        deadline: now + this.#rules.computeTimeoutMs,
        payload: input.payload,
        signal,
      });
    } catch {
      return { applied: false, reason: "compute_failed", advice: null, suggestedStage: null };
    }
    if (advice.status !== "ok") return { applied: false, reason: advice.reason ?? advice.status, advice, suggestedStage: null };
    const allowed = new Set(input.allowedRoots);
    if ((advice.usedRoots ?? []).some((root) => !allowed.has(root))) {
      return {
        applied: false, reason: "used_roots_invalid",
        advice: { ...advice, status: "invalid", reason: "used_roots_invalid" }, suggestedStage: null,
      };
    }
    const output = advice.payload as { verdict?: unknown } | undefined;
    return { applied: false, reason: "advice_only", advice, suggestedStage: typeof output?.verdict === "string" ? output.verdict : null };
  }

  // ---- status ----------------------------------------------------------------

  status(): ReflectionStatus {
    const db = this.store.db;
    if (!hasReflectionSchema(db)) {
      return {
        ruleVersion: REFLECTION_RULE_VERSION, revision: 0, experiences: 0, active: 0, trials: 0,
        qualifyingTrials: 0, attributionResults: 0, suggestions: 0, retired: 0,
      };
    }
    return this.store.transaction((tx) => {
      const meta = tx.db.prepare("SELECT revision FROM reflection_meta WHERE id = 1").get() as Row | undefined;
      const experiences = num((tx.db.prepare("SELECT count(DISTINCT experience_id) AS n FROM reflection_experience").get() as Row).n);
      const retired = num((tx.db.prepare("SELECT count(*) AS n FROM reflection_experience WHERE stage = 'retired'").get() as Row).n);
      const active = num((tx.db.prepare(`SELECT count(*) AS n FROM reflection_experience e WHERE e.status = 'active'
        AND e.stage IN ('proposed','trial','stable') AND e.revision = (
          SELECT max(revision) FROM reflection_experience WHERE experience_id = e.experience_id)`).get() as Row).n);
      const trials = num((tx.db.prepare("SELECT count(*) AS n FROM reflection_trial").get() as Row).n);
      const qualifyingTrials = num((tx.db.prepare("SELECT count(*) AS n FROM reflection_trial WHERE qualifies = 1").get() as Row).n);
      const attributionResults = num((tx.db.prepare("SELECT count(*) AS n FROM reflection_attribution").get() as Row).n);
      const suggestions = num((tx.db.prepare("SELECT count(*) AS n FROM reflection_strategy_suggestion").get() as Row).n);
      return {
        ruleVersion: REFLECTION_RULE_VERSION, revision: num(meta?.revision), experiences,
        active, trials, qualifyingTrials, attributionResults, suggestions, retired,
      };
    });
  }
}

export interface ReflectionAttributionRow {
  readonly resultId: string;
  readonly taskId: string;
  readonly experienceId: string | null;
  readonly gapId: string;
  readonly status: string;
  readonly progress: boolean;
  readonly independentSample: boolean;
  readonly toolVersions: readonly string[];
  readonly memberActions: readonly unknown[];
  readonly provisional: boolean;
  readonly createdAt: number;
  readonly evidenceRoots?: readonly {
    readonly actionId: string;
    readonly evidenceId: string;
    readonly evidenceRevision: number | null;
  }[];
}

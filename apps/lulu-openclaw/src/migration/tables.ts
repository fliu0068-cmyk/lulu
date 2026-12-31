// Static ownership map for the full layer-10 migration. Insert order follows
// foreign-key references (support groups before members, budget days before
// entries). W12's own metadata tables are never copied from a source.
export const OWNER_TABLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  w01: [
    "session_generation", "inbound_event", "inbound_conflict", "observation", "draft", "hold", "evidence_use",
    "derived_object", "support_group", "support_member", "derived_dependency", "revocation", "replay_mark",
    "pending_task", "job", "opening_attempt", "legacy_import", "legacy_preview_profile",
    "legacy_preview_interest", "legacy_preview_mark", "legacy_preview_attempt", "legacy_preview_last_opening",
    "legacy_preview_classified",
  ],
  w03: [
    "control_meta", "control_grant", "control_restriction", "control_subscription", "control_skip", "control_content",
    "control_target_map", "control_evidence_link", "control_applied_event", "control_log", "control_question",
    "control_replay", "control_pending_result",
    // c-core C03/C04 (commit e81e90a): stable decisions, event-local slots,
    // research registration todo and authoritative per-grant term metadata.
    "control_decision", "control_event_slot", "control_registration", "control_grant_term",
    "grant_term_v2",
  ],
  w04: ["budget_meta", "budget_day", "budget_entry", "budget_carry"],
  w06: [
    "interest_meta", "interest_topic", "interest_relation", "interest_state", "interest_contribution",
    "interest_delegation", "interest_feedback", "lulu_idea",
  ],
  w08: [
    "research_meta", "research_subject", "research_question", "research_source_plan", "research_claim",
    "research_gap", "research_round", "research_document", "research_evidence_link", "research_finding",
    "research_grant", "research_cursor", "research_strategy_review", "research_source_reputation",
    "research_reputation_event", "research_invalidation", "research_evolution",
  ],
  w09: [
    "reflection_meta", "reflection_experience", "reflection_trial", "reflection_attribution",
    "reflection_tool_attribution", "reflection_root", "reflection_negative_result",
    "reflection_strategy_suggestion", "reflection_review_log", "reflection_owner_instruction",
    "reflection_recompute_log",
  ],
  w10: [
    "opening_meta", "opening_candidate", "opening_decision", "opening_proposal", "opening_attempt_link",
    "opening_invitation", "opening_invitation_evidence", "opening_feedback", "opening_activity",
    "opening_cooldown",
  ],
  w11: [
    "publication_meta", "publication_attempt_meta", "publication_attempt_context",
    "publication_provenance", "publication_provenance_quarantine", "publication_segment",
    "publication_receipt", "publication_reference", "publication_correction",
  ],
});

export const OWNER_ORDER: readonly string[] = Object.freeze(Object.keys(OWNER_TABLES));

export function ownerOfTable(table: string): string | undefined {
  for (const [owner, tables] of Object.entries(OWNER_TABLES)) {
    if (tables.includes(table)) return owner;
  }
  return undefined;
}

export function allOwnedTables(): string[] {
  return OWNER_ORDER.flatMap((owner) => [...(OWNER_TABLES[owner] ?? [])]);
}

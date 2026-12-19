import { type AgentConnection, AgentSpawnError, startAgent } from "@agentherd/acp-client";
import { bridgeVersionError } from "@agentherd/protocol";
import type { Following, HerdContext } from "./herd-context.ts";
import { withModel } from "./herd-context.ts";
import { fenceFailedPiInit, pendingTextKey, releaseKey } from "./weixin-text-state.ts";

export type TextResult = "done" | "denied" | "unknown";
export function eligibleTextTask(
  ctx: HerdContext,
  f: Following,
  live = false,
  reservation?: string,
  releaseId?: string,
): boolean {
  if (
    ctx.opts.closeStaleTasks === false ||
    ctx.store.isOneOff(f.task.id) ||
    !ctx.store.matchesPiTransfer(f.task.id, f.piTransfer) ||
    f.ended === live ||
    f.piShutdownUnrecorded ||
    ctx.mcp.hasPendingCall(f.task.id) ||
    ctx.store.getState(releaseKey(f.task.id)) !== releaseId ||
    ctx.store.getState(pendingTextKey(f.task.id)) !== reservation ||
    f.alarm ||
    f.cutOff ||
    f.needsHistory ||
    f.waking ||
    f.background ||
    f.steered?.length ||
    f.failed ||
    (f.task.stage !== "done" && !(live && f.busy && f.task.stage === "working")) ||
    f.profile.id !== "pi" ||
    !f.agentSessionId ||
    !/^pi-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(f.agentSessionId) ||
    !f.task.model ||
    !ctx.opts.agentModels?.list().some((m) => m.ref === f.task.model && m.agents.includes("pi")) ||
    (!live && f.busy) ||
    f.starting ||
    f.reopening ||
    (live ? !f.connection?.releaseText : !!f.connection) ||
    f.queue.length ||
    f.workspace?.kind === "copy" ||
    ctx.store.openItems().some((item) => item.sessionId === f.task.id)
  )
    return false;
  const row = ctx.store.task(f.task.id);
  return (
    !!row &&
    !!row.endedAt !== live &&
    row.endedAt === f.endedAt &&
    !row.failed &&
    row.task.stage === f.task.stage &&
    row.task.updatedAt === f.task.updatedAt &&
    row.task.model === f.task.model &&
    row.cwd === f.cwd &&
    row.profileId === "pi" &&
    row.agentSessionId === f.agentSessionId &&
    ctx.store.ownsTextSession(f.task.id, f.agentSessionId) &&
    ctx.opts.profiles.some((p) => p.id === "pi" && p.command.length && !p.ownModels && !p.mode) &&
    ![...ctx.following.values()].some(
      (other) => other !== f && other.agentSessionId === f.agentSessionId,
    )
  );
}

// A fresh connection is deliberately never published to the normal owner runner,
// the native relay, auto-approval, the MCP gateway, or the report notification path.
export async function isolatedText(
  ctx: HerdContext,
  f: Following,
  text: string,
  valid: () => boolean,
  controller: AbortController,
  transfer: string,
  parent?: AbortSignal,
  handoff?: { releaseId: string; proof: string },
): Promise<TextResult> {
  const { id, model, updatedAt } = f.task;
  const session = f.agentSessionId;
  const cwd = f.cwd;
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(120000),
    ...(parent ? [parent] : []),
  ]);
  let connection: AgentConnection | undefined;
  let reservation: string | undefined;
  let loadTicket: string | undefined;
  let launchAttempted = false;
  let attempted = false,
    reply = "";
  // The grant callback may itself revoke access or change the task.
  const current = () =>
    !signal.aborted &&
    valid() === true &&
    !signal.aborted &&
    f.task.updatedAt === updatedAt &&
    f.agentSessionId === session &&
    f.cwd === cwd &&
    f.task.model === model &&
    eligibleTextTask(
      ctx,
      f,
      false,
      reservation,
      reservation ? undefined : (handoff?.releaseId ?? loadTicket),
    ) &&
    !signal.aborted;
  try {
    const base = ctx.opts.profiles.find((p) => p.id === "pi");
    if (!base || !session || !model || !ctx.opts.agentModels || !current()) return "denied";
    if (!f.endedAt) return "denied";
    const snapshot = { updatedAt, endedAt: f.endedAt, cwd, model, transfer };
    const profile = withModel(base, ctx.opts.agentModels.launchFor("pi", model));
    // The host can disappear while initialize is still waiting. Persist the
    // guard before spawning. A live handoff already has its own ticket.
    if (!handoff) {
      loadTicket = ctx.store.beginTextLoad(id, session, snapshot);
      if (!loadTicket || !current()) return "denied";
    }
    launchAttempted = true;
    connection = await startAgent(profile, {
      cwd,
      signal,
      ...ctx.store.piLaunch(id, transfer),
      env: { AGENTHERD_PI_TEXT_ONLY: "1", AGENTHERD_PI_HANDOFF: handoff?.proof ?? "" },
    });
    if (
      !connection.loadsSessions ||
      !connection.relayText ||
      connection.agentName !== "pi-acp (AgentHerd)" ||
      bridgeVersionError(profile, connection.agentVersion) ||
      !current()
    )
      return "denied";
    connection.on("permission", (r) => {
      r.respond({ kind: "cancelled" });
      controller.abort();
    });
    connection.on("update", (u) => {
      if (u.sessionId !== session || u.type === "tool_call" || u.type === "tool_call_update") {
        controller.abort();
        return;
      }
      if (attempted && u.type === "message") {
        reply += u.text ?? "";
        if (reply.length > 65536) controller.abort();
      }
    });
    await connection.loadSession(session, cwd, []);
    if (!current()) return "denied";
    reservation = ctx.store.reserveTextTurn(
      id,
      session,
      snapshot,
      handoff?.releaseId ?? loadTicket,
    );
    // Reservation can block on SQLite. Recheck expiry and revocation after
    // it commits. Keep the fence if access was withdrawn during the write.
    if (!current()) return "denied";
    attempted = true;
    const result = await connection.relayText(session, text);
    await connection.close();
    if (!connection.piExitVerified) return "unknown";
    connection = undefined;
    if (!current() || result.stopReason !== "end_turn" || !reply.trim()) return "unknown";
    const stamp = new Date(
      Math.max(ctx.clock.now().getTime(), Date.parse(updatedAt) + 1),
    ).toISOString();
    const report = ctx.store.saveTextReply(id, session, snapshot, text, reply, stamp, reservation);
    if (f.piSnapshot) f.piSnapshot.version = stamp;
    f.task.updatedAt = stamp;
    f.task.lastReport = report;
    ctx.board.changed();
    return "done";
  } catch (error) {
    if (!connection && error instanceof AgentSpawnError) launchAttempted = false;
    fenceFailedPiInit(ctx.store, f, error);
    return attempted ? "unknown" : "denied";
  } finally {
    await connection?.close().catch(() => {});
    if (loadTicket && !reservation && session && (!launchAttempted || connection?.piExitVerified))
      ctx.store.confirmPiShutdown(id, session, loadTicket);
  }
}

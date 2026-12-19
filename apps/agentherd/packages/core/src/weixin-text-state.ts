import { PiRetirementError } from "@agentherd/acp-client";
import type { Following } from "./herd-context.ts";
import type { Store } from "./store.ts";

export const remoteTurnKey = (id: string) => "weixin.text." + id;
export const releaseKey = (id: string) => "weixin.release." + id;
export const pendingTextKey = (id: string) => "weixin.text.pending." + id;

// A completed phone turn still requires an explicit desktop return. An
// unverified retirement or prompt blocks new phone grants as well.
export function requiresDesktopOwner(store: Store, id: string) {
  return (
    store.getState(remoteTurnKey(id)) === true ||
    store.getState(releaseKey(id)) !== undefined ||
    store.getState(pendingTextKey(id)) !== undefined
  );
}

/** ACP can fail before returning a connection for the runner to close. */
export function fenceFailedPiInit(store: Store, f: Following, error: unknown): boolean {
  if (!(error instanceof PiRetirementError)) return false;
  try {
    store.beginPiShutdown(f.task.id);
  } catch {
    f.piShutdownUnrecorded = true;
  }
  return true;
}

import { pairDevice } from "../../../../packages/personal-service/src/device-transport.ts";
import type { PersonalIpcEvent } from "../shared/personal.ts";
import {
  actions,
  type OwnerAction,
  type OwnerError,
  type OwnerState,
} from "../shared/personal-owner.ts";
import type { BridgeReply, DeviceCall } from "./bridge.ts";
import { ControlFailure, exchange, invitationOf, statusOf } from "./owner-control.ts";
import { ownerDevice, type Port, type SaveDialog } from "./owner-device.ts";
import { ownerLink } from "./owner-link.ts";
import { type ownerProfile, pairing, type Saved, type Setup } from "./owner-profile.ts";

interface Options {
  profile: ReturnType<typeof ownerProfile>;
  choose: () => Promise<string | undefined>;
  save: SaveDialog;
  state: (state: OwnerState) => void;
  event: (scope: number, event: PersonalIpcEvent) => void;
  open?: typeof ownerLink;
  execute?: typeof exchange;
}

export function ownerSession(options: Options) {
  const { profile, choose, save, open = ownerLink, execute = exchange } = options;
  let state: OwnerState = { revision: 0, scope: 0, configured: false, paired: false };
  let saved: Saved | undefined;
  let link: ReturnType<typeof open> | undefined;
  let device: ReturnType<typeof ownerDevice> | undefined;
  let job: AbortController | undefined;
  let legacy: AbortController | undefined;
  let closed = false;
  function update(patch: Partial<OwnerState>) {
    if (closed) return;
    state = { ...state, ...patch, revision: state.revision + 1 };
    options.state(state);
  }
  function retire() {
    job?.abort();
    job = undefined;
    device?.close();
    device = undefined;
    legacy?.abort();
    legacy = undefined;
    link?.close();
    link = undefined;
    saved = undefined;
    state = { scope: state.scope + 1, revision: state.revision, configured: false, paired: false };
  }
  function persist(value: Saved) {
    try {
      profile.write(value);
    } catch {
      throw new ControlFailure("storage");
    }
    saved = value;
  }
  function adopt(directory: string, previous?: Saved) {
    let next: ReturnType<typeof open>;
    try {
      next = open(directory);
    } catch {
      throw new ControlFailure("folder");
    }
    if (previous && previous.fingerprint !== next.fingerprint) {
      next.close();
      throw new ControlFailure("folder");
    }
    try {
      const auth = previous?.session;
      const port = auth ? next.pinned(auth.origin, auth.cert) : undefined;
      if (previous) saved = previous;
      else persist({ connectionDirectory: directory, fingerprint: next.fingerprint });
      link = next;
      update({ configured: true, revoked: previous?.revoked });
      if (auth && port) attach(auth, port);
    } catch (error) {
      next.close();
      throw error instanceof ControlFailure ? error : new ControlFailure("pair");
    }
  }
  function revoke() {
    const old = saved;
    retire();
    if (old) {
      try {
        const next = {
          connectionDirectory: old.connectionDirectory,
          fingerprint: old.fingerprint,
          revoked: true,
        } as const;
        persist(next);
        adopt(next.connectionDirectory, next);
      } catch (error) {
        update({ revoked: true, error: reason(error) });
        return;
      }
    }
    update({ revoked: true });
  }
  function attach(auth: { origin: string; token: string; deviceId?: string }, port: Port) {
    const scope = state.scope + 1;
    device = ownerDevice(auth, port, save, (event) => {
      if (closed || state.scope !== scope) return;
      if (event === "revoked") revoke();
      else options.event(scope, event);
    });
    update({ scope, paired: true, revoked: false });
  }
  function reason(error: unknown): OwnerError {
    return error instanceof ControlFailure ? error.code : "unavailable";
  }
  async function request(scope: number, call: DeviceCall): Promise<BridgeReply> {
    const active = device;
    const denied = { ok: false, reason: "revoked" } as const;
    if (closed || !active || scope !== state.scope) return denied;
    const result = await active.request(call);
    if (active !== device || closed) return denied;
    if (!result.ok && result.reason === "revoked") revoke();
    return result;
  }
  async function run(action: OwnerAction) {
    const task = new AbortController();
    job = task;
    const { signal } = task;
    update({
      busy: action,
      error: undefined,
      status: undefined,
      checked: undefined,
    });
    const call = async (command: Parameters<typeof exchange>[1]) => {
      signal.throwIfAborted();
      if (!link) throw new ControlFailure("folder");
      const reply = await execute(link.control, command, signal);
      signal.throwIfAborted();
      return reply;
    };
    async function refresh() {
      const status = statusOf(await call({ op: "status" }));
      signal.throwIfAborted();
      update({ status, checked: Date.now() });
      return status;
    }
    try {
      if (action === "choose") {
        const directory = await choose();
        signal.throwIfAborted();
        if (!directory) throw new ControlFailure("cancelled");
        adopt(directory);
      }
      if (
        action === "model" ||
        action === "login" ||
        action === "tokenPlan" ||
        action === "restoreDeepSeek"
      )
        await call({ op: action });
      if (action === "pause") await call({ op: "stop" });
      if (action === "revoke" && saved?.session) {
        await call({ op: "revoke", device: saved.session.deviceId });
        signal.throwIfAborted();
        revoke();
        if (link) await run("refresh");
        return;
      }
      let status = await refresh();
      if (action !== "connect") return;
      if (status.service === "stopped") {
        await call({ op: "start" });
        status = await refresh();
      }
      signal.throwIfAborted();
      if (status.service !== "running") throw new ControlFailure("startup");
      if (device) {
        options.event(state.scope, "reconnect");
        return;
      }
      const { origin, cert, invite } = invitationOf(await call({ op: "invite" }));
      signal.throwIfAborted();
      if (!link || !saved) throw new ControlFailure("folder");
      try {
        const port = link.pinned(origin, cert);
        const { deviceId, token } = await pairDevice(origin, invite, port);
        const session = pairing({ origin, cert, deviceId, token });
        signal.throwIfAborted();
        persist({
          connectionDirectory: saved.connectionDirectory,
          fingerprint: saved.fingerprint,
          session,
        });
        attach(session, port);
      } catch (error) {
        throw error instanceof ControlFailure ? error : new ControlFailure("pair");
      }
    } catch (error) {
      if (job !== task) return;
      if (action === "revoke" && error instanceof ControlFailure && error.code === "device") {
        revoke();
        return;
      }
      update({ status: undefined, checked: undefined, error: reason(error) });
    } finally {
      if (job === task) {
        job = undefined;
        update({ busy: undefined });
      }
    }
  }
  async function act(scope: number, action: OwnerAction) {
    if (closed || state.scope !== scope || !actions.includes(action)) return state;
    if (action === "forget") {
      const keepProfile = state.legacy;
      retire();
      if (keepProfile) {
        update({});
        return state;
      }
      try {
        profile.clear();
        update({});
      } catch {
        update({ error: "storage" });
      }
    } else if (
      action === "cancel" &&
      (state.busy === "login" || state.busy === "model" || state.busy === "tokenPlan")
    ) {
      job?.abort();
    } else if (
      !job &&
      !state.busy &&
      !state.legacy &&
      action !== "cancel" &&
      (action === "choose" ? !state.configured : !!link) &&
      (action !== "tokenPlan" ||
        (state.status?.service === "stopped" && !!state.status.modelRoute)) &&
      (action !== "restoreDeepSeek" ||
        (state.status?.service === "stopped" &&
          state.status.modelRoute === "deepseek-v4.1-flash-1214")) &&
      (action !== "revoke" || !!saved?.session)
    ) {
      await run(action);
    }
    return state;
  }
  async function start(input: Promise<Setup | undefined>) {
    const scope = state.scope;
    update({ busy: "refresh" });
    try {
      const frame = await input;
      if (closed || scope !== state.scope) return;
      if (frame && "origin" in frame) {
        const lifetime = new AbortController();
        legacy = lifetime;
        attach(frame, (request) =>
          fetch(request, { signal: AbortSignal.any([request.signal, lifetime.signal]) }),
        );
        update({ legacy: true, busy: undefined });
        return;
      }
      let previous: Saved | undefined;
      try {
        previous = profile.read();
      } catch {
        throw new ControlFailure("storage");
      }
      if (previous) adopt(previous.connectionDirectory, previous);
      else if (frame) adopt(frame.connectionDirectory);
      if (link) await run("refresh");
      else update({ busy: undefined });
    } catch (error) {
      if (!closed && scope === state.scope)
        update({
          busy: undefined,
          error: error instanceof ControlFailure ? error.code : "invalid",
        });
    }
  }
  return {
    start,
    act,
    request,
    read: () => state,
    invalidate: () => device?.invalidate(),
    close() {
      closed = true;
      retire();
    },
  };
}

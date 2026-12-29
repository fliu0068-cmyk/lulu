import { randomUUID } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { createSecureContext } from "node:tls";
import {
  checkDatabase,
  createPrivate,
  hostFiles,
  loopback,
  readPrivate,
  redeemInvitation,
} from "./host-files.ts";
import {
  addModelUsage,
  claimModelAttempt,
  deepSeekModel,
  modelAttempts,
  modelName,
  pipeKey,
  tokenPlanModel,
  tokenPlanName,
  validTokenPlanKey,
} from "./host-model.ts";
import { personalHttps } from "./https.ts";
import type { Account } from "./inbox.ts";
import { type ManagedAdapters, managedCapabilities } from "./managed-capabilities.ts";
import { hasReminders, retireReminderReports } from "./reminders.ts";
import { type PersonalOptions, PersonalService, type Turn } from "./run.ts";

// The optional transport is owned by its separate entry. No SDK or old account discovery here.
export type HostChannelState = "recovering" | "polling" | "offline";
export interface HostChannel {
  /** Opt in only for the manager's live, read-only profile. */
  managedReadOnly?: boolean;
  /** Trusted adapter injection is available only on a separately selected profile. */
  adapters?: ManagedAdapters;
  /** Recheck the controller's pinned policy immediately before a managed request. */
  modelPolicy?(): "pilot" | "ongoing" | "unavailable";
  /** One start only. The manager has verified a fresh login and discarded its old context. */
  verifiedRenewal?: boolean;
  onState?(state: HostChannelState): void;
  /** Transport health only. The observer never receives a request, key or reply. */
  onModelResponse?(available: boolean): void;
  binding: Omit<Account, "owner">;
  attach(
    service: PersonalService,
    account: Account,
  ): { done: Promise<void>; stop(): Promise<void> };
}

type Files = ReturnType<typeof hostFiles>;
type Failure =
  | "arguments"
  | "configuration"
  | "model"
  | "database"
  | "listen"
  | "recovery"
  | "pairing"
  | "channel"
  | "runtime";
const report = (event: string, fields = {}) =>
  process.stdout.write(`${JSON.stringify({ event, ...fields })}\n`);
function fail(reason: Failure) {
  process.exitCode = 1;
  process.stderr.write(`${JSON.stringify({ event: "failed", reason })}\n`);
}

async function rehearsal({ input, signal }: Turn) {
  if (input.text === "慢速演练") {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 2000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(Error("stopped"));
        },
        { once: true },
      );
    });
  }
  return "【本地演练】消息已收到，未调用模型。";
}

function openService(
  files: Files,
  initialize: boolean,
  model?: PersonalOptions["model"],
  account?: Account,
  channel?: HostChannel,
) {
  const { database, owner } = files;
  const managedReadOnly = channel?.managedReadOnly === true;
  const renewal = channel?.verifiedRenewal === true;
  if (renewal && (!managedReadOnly || !account || initialize)) throw Error("invalid renewal");
  if (files.limits && !initialize && !model) throw Error("missing model");
  if (initialize) {
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      if (lstatSync(database + suffix, { throwIfNoEntry: false })) throw Error("sidecar");
    }
    createPrivate(database, "");
  }
  checkDatabase(database);
  const capabilities =
    !initialize && files.capabilities && account && model && managedReadOnly
      ? managedCapabilities(files.root, account, model, channel?.adapters, files.unchanged)
      : undefined;
  if (!initialize && files.capabilities && !capabilities)
    throw Error("missing managed capability host");
  const service = new PersonalService({
    path: database,
    managedReadOnly: managedReadOnly && !capabilities,
    capabilities,
    checkProfile(db, existing) {
      if (initialize === existing) throw Error("profile");
      if (!initialize) {
        if (files.limits) modelAttempts(db, owner);
        const bindings = db
          .prepare("SELECT owner, sender, bot, generation, blocked FROM personal_bindings LIMIT 2")
          .all();
        const row = bindings[0];
        if (
          account
            ? bindings.length !== 1 ||
              row.owner !== owner ||
              row.sender !== account.sender ||
              row.bot !== account.bot ||
              row.generation !== account.generation ||
              (row.blocked !== 0 && !(renewal && row.blocked === 1))
            : bindings.length !== 0
        )
          throw Error("binding");
        const owners = db.prepare("SELECT owner,generation FROM personal_owners LIMIT 2").all();
        if (
          owners.length !== 1 ||
          owners[0].owner !== owner ||
          (account && owners[0].generation !== account.generation) ||
          db.prepare("SELECT 1 FROM personal_devices WHERE owner!=? LIMIT 1").get(owner)
        )
          throw Error("profile");
      }
    },
    model,
    conversation: files.limits ? undefined : rehearsal,
    interpret: files.limits
      ? undefined
      : async ({ input, reference }) => ({
          pending: "unrelated",
          save:
            input.text === "保存这版" && reference?.role === "assistant"
              ? { message: reference.id, title: "演练记录" }
              : undefined,
        }),
  });
  try {
    service.store.write(() => {
      service.store.ensure(owner);
      if (initialize && account) service.inbox.bind(account);
      if (renewal) {
        // Keep the same generation, cursor and device sessions. A login is not a mandate
        // to send anything queued under the old credentials. Preserve submitted facts.
        const { db } = service.store;
        retireReminderReports(db, owner);
        // A future appointment has no delivery row yet. The prior login may
        // have missed a cancellation. Never revive it under new credentials.
        if (hasReminders(db))
          db.prepare(
            "UPDATE personal_reminders SET reason='retired' WHERE owner=? AND reason IS NULL AND message IS NULL",
          ).run(owner);
        db.prepare("UPDATE personal_bindings SET blocked=0 WHERE owner=?").run(owner);
        db.prepare(
          "UPDATE personal_delivery SET state='cancelled' WHERE owner=? AND state='ready'",
        ).run(owner);
        db.prepare(
          "UPDATE personal_actions SET state='cancelled',stopped=1 WHERE owner=? AND state='ready'",
        ).run(owner);
      }
      if (files.limits && initialize) {
        addModelUsage(service.store.db);
        service.store.db.prepare("INSERT INTO personal_model_usage VALUES(?,0)").run(owner);
      }
      // An unredeemed invitation never survives a restart.
      service.store.db.exec("DELETE FROM personal_pairs");
    });
    return service;
  } catch (error) {
    service.close();
    throw error;
  }
}

function controls(files: Files, service: PersonalService) {
  const { owner, root } = files;
  return {
    usage: () => ({
      attempts: modelAttempts(service.store.db, owner),
      limit: files.limits?.requests,
    }),
    invite(name: string) {
      if (!/^[a-zA-Z0-9_-]{1,48}$/u.test(name)) throw Error("name");
      const target = join(root, `${name}.invite.json`);
      if (lstatSync(target, { throwIfNoEntry: false })) throw Error("exists");
      createPrivate(
        target,
        JSON.stringify({
          origin: files.origin,
          cert: files.leaf,
          invite: service.devices.invite(owner),
        }),
      );
      return target;
    },
    revoke(device: string) {
      return service.devices.revoke(owner, device);
    },
  };
}

// Local operator commands only. A closed stdin leaves the server running under a supervisor.
// Bound the input before decoding a command. Never reflect an invalid command or a secret.
function operator(files: Files, service: PersonalService, stop: () => void) {
  let line = "";
  let overflow = false;
  const control = controls(files, service);
  function dispatch(command: string) {
    if (command === "quit") return stop();
    if (command === "usage" && files.limits) {
      report("usage", control.usage());
      return;
    }
    const invite = /^invite ([a-zA-Z0-9_-]{1,48})$/u.exec(command);
    if (invite) {
      control.invite(invite[1]);
      report("invited");
      return;
    }
    const revoke = /^revoke ([a-f0-9-]{36})$/u.exec(command);
    if (revoke) {
      if (!control.revoke(revoke[1])) throw Error("unknown");
      report("revoked");
      return;
    }
    throw Error("command");
  }
  const read = (chunk: Buffer) => {
    for (const byte of chunk) {
      if (byte === 10) {
        try {
          if (overflow) throw Error("long command");
          const command = line.replace(/\r$/u, "");
          dispatch(command);
          if (command === "quit") return;
        } catch {
          report("rejected");
        }
        line = "";
        overflow = false;
      } else if (line.length >= 128 || byte > 127) overflow = true;
      else line += String.fromCharCode(byte);
    }
  };
  process.stdin.on("data", read);
  process.stdin.on("error", stop);
  return () => {
    process.stdin.off("data", read);
    process.stdin.off("error", stop);
    // A paused pipe can still keep the process alive inside its own data callback.
    process.stdin.destroy();
  };
}

export async function hostCommand(args: readonly string[], channel?: HostChannel) {
  await runHost(args, channel);
}

/** No process I/O or signal hooks. Only the private controller owns this lifetime. */
export async function managedHost(
  command: "init" | "serve",
  profile: string,
  key: string,
  channel: HostChannel,
  route: typeof modelName | typeof tokenPlanName = modelName,
) {
  if (
    !channel.managedReadOnly ||
    (route !== modelName && (route !== tokenPlanName || !validTokenPlanKey(key))) ||
    !/^[!-~]{12,512}$/u.test(key) ||
    (command !== "init" && command !== "serve")
  )
    throw Error("managed configuration");
  return runHost([command, profile], channel, { key, route });
}

async function runHost(
  args: readonly string[],
  channel?: HostChannel,
  selection?: { key: string; route: typeof modelName | typeof tokenPlanName },
) {
  const managed = selection !== undefined;
  let finishClose!: () => void;
  const closed = new Promise<void>((resolve) => {
    finishClose = resolve;
  });
  const emit = managed ? () => {} : report;
  const failure = managed ? () => {} : fail;
  let reason: Failure = "arguments";
  let server: ReturnType<typeof personalHttps> | undefined;
  let service: PersonalService | undefined;
  const sockets = new Set<Duplex>();
  let detach: (() => void) | undefined;
  let listenerControl: ReturnType<HostChannel["attach"]> | undefined;
  let unwatch: (() => void) | undefined;
  let stopping = false;
  let ready = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    detach?.();
    unwatch?.();
    if (!managed) {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    }
    server?.close();
    for (const socket of sockets) socket.destroy();
    service?.quiesce();
    const finish = async () => {
      try {
        // The listener can stop before an in-flight mail request reports acceptance.
        // Keep the writer open through the existing bounded provider deadline.
        if (service?.mail && service.capabilities)
          await service.idle(service.capabilities.account.owner).catch(() => failure("runtime"));
        service?.close();
        if (ready) emit("stopped");
      } finally {
        finishClose();
      }
    };
    if (listenerControl)
      void listenerControl
        .stop()
        .catch(() => {
          if (!managed && process.exitCode !== 1) failure("channel");
        })
        .finally(finish);
    else void finish();
  };
  try {
    const [command, input, destination] = args;
    if (command === "pair" && args.length === 3) {
      reason = "pairing";
      await redeemInvitation(input, destination);
      emit("paired");
      return;
    }
    if (args.length !== 2 || (command !== "init" && command !== "serve")) throw Error("arguments");
    reason = "configuration";
    const files = hostFiles(input);
    createSecureContext(files.tls);
    if (files.capabilities && (!managed || !channel?.managedReadOnly))
      throw Error("private controller required");
    if (channel && !files.limits) throw Error("rehearsal cannot attach a live channel");
    if (channel?.verifiedRenewal && command !== "serve") throw Error("invalid renewal");
    const account = channel ? { ...channel.binding, owner: files.owner } : undefined;
    if (command === "init") {
      reason = "database";
      openService(files, true, undefined, account).close();
      emit("initialized", { mode: files.mode });
      return;
    }
    reason = "model";
    const limits = files.limits;
    const send: typeof fetch = async (input, init) => {
      try {
        const response = await fetch(input, init);
        if (!stopping) channel?.onModelResponse?.(response.ok);
        return response;
      } catch (error) {
        if (!stopping && !(input instanceof Request && input.signal.aborted))
          channel?.onModelResponse?.(false);
        throw error;
      }
    };
    const createModel = selection?.route === tokenPlanName ? tokenPlanModel : deepSeekModel;
    const model = limits
      ? await createModel(
          selection?.key ?? (await pipeKey()),
          limits.output,
          () => {
            if (
              !ready ||
              stopping ||
              !service ||
              (service.capabilities && !service.capabilities.current())
            )
              throw Error("model offline");
            const policy = managed && channel?.modelPolicy ? channel.modelPolicy() : "pilot";
            if (policy !== "pilot" && policy !== "ongoing") throw Error("model unavailable");
            claimModelAttempt(
              service.store,
              files.owner,
              policy === "ongoing" ? policy : limits.requests,
            );
          },
          managed ? send : fetch,
        )
      : undefined;
    // Reserve the requested loopback endpoint before touching recovery state.
    reason = "listen";
    const listener = personalHttps(
      files.origin,
      () => {
        if (!ready || stopping || !service) throw Error("unavailable");
        return service.devices;
      },
      files.tls,
    );
    server = listener;
    listener.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(files.port, loopback, () => {
        listener.off("error", reject);
        resolve();
      });
    });
    listener.on("error", () => {
      failure("runtime");
      stop();
    });
    reason = "database";
    service = openService(files, false, model, account, channel);
    if (!managed) {
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
    }
    reason = "recovery";
    if (limits) {
      // A previous paid request may have reached the provider. Never resubmit on boot.
      const current = service;
      const owner = files.owner;
      current.store.write(() => {
        for (const row of current.inbox.pending(owner))
          if (row.status !== "held") current.inbox.holdInterrupted(owner, row.seq);
      });
    } else await service.resume(files.owner);
    if (stopping) return;
    if (channel && account) {
      reason = "channel";
      const current = service;
      let last: HostChannelState | undefined;
      const notify = (state: HostChannelState) => {
        if (last === state || stopping) return;
        last = state;
        emit("channel", { state });
        try {
          channel.onState?.(state);
        } catch {
          // An observer cannot change the transport barrier or stop device access.
        }
      };
      const observe = () => {
        const row = current.inbox.binding(account.owner);
        notify(!row || row.blocked ? "offline" : row.recovering ? "recovering" : "polling");
      };
      observe();
      unwatch = current.store.subscribe(observe);
      listenerControl = channel.attach(current, account);
      const lost = () => {
        if (stopping) return;
        // A settled listener has released its transport. Do not stop it a second time or
        // let a rejected done promise turn a later, ordinary quit into a host failure.
        listenerControl = undefined;
        unwatch?.();
        try {
          current.inbox.suspend(account);
          notify("offline");
        } catch {
          failure("recovery");
          stop();
        }
      };
      void listenerControl.done.then(lost, lost);
    }
    if (!managed) detach = operator(files, service, stop);
    ready = true;
    emit("ready", { mode: files.mode, origin: files.origin });
    if (managed) {
      const api = controls(files, service);
      return {
        closed,
        stop: () => {
          stop();
          return closed;
        },
        usage: api.usage,
        revoke: api.revoke,
        invite() {
          const file = api.invite(randomUUID());
          try {
            const data: unknown = JSON.parse(readPrivate(file));
            return data;
          } finally {
            unlinkSync(file);
          }
        },
      };
    }
  } catch {
    failure(reason);
    stop();
    if (managed) {
      await closed;
      throw Error(reason);
    }
  }
}

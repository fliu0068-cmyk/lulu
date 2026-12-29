import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { tokenPlanName, checkDatabase, hostFiles, interpretOriginals, managedHost, modelAttempts, validTokenPlanKey } from "../../run.mjs";
import { managedChannel } from "./managed-channel.mjs";
import { scan } from "./scan.mjs";
import { checkPrivate, openVault, rotateBot, validModel } from "./vault.mjs";

const ok = {ok:true};
const failure = (error) => ({ok:false,error});
const deviceId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

// Pin only a file opened by the authenticated host. A replaced or restored
// database needs the ordinary host checks before a pause can recover it.
function databaseIdentity(path) {
  checkDatabase(path);
  const stat = lstatSync(path,{bigint:true});
  if (!stat.isFile() || stat.size < 512n) throw Error("database");
  return [stat.dev,stat.ino,stat.birthtimeNs].join(":");
}

export function controller(root, adapters) {
  for (const file of ["host.json","tls.crt","tls.key"]) checkPrivate(join(root,file));
  const files = hostFiles(root);
  if (!files.limits) throw Error("profile");
  const vault = openVault(root);
  const route = () => vault.state.v === 2 ? tokenPlanName : files.mode;
  const selectedKey = () => vault.state.v === 2 ? vault.state.tokenPlanKey : vault.state.key;
  let host, channel, active, pendingScan, unavailable = false;
  // Until automatic resume succeeds, the profile still needs an explicit
  // pause. Even an expired login cannot turn a failed resume into a stop.
  let phase = vault.state.resume ? "failed" : "stopped", renewal = false, closing = false;
  const needsScan = () => vault.state.expired || (vault.state.pending && !renewal);
  const inactive = () => needsScan() ? "expired" : vault.state.auth ? "offline" : "unbound";
  let weixin = inactive();

  function checkedAttempts(db) {
    const rows = db.prepare("SELECT owner,sender,bot,generation FROM personal_bindings LIMIT 2").all();
    const owners = db.prepare("SELECT owner,generation FROM personal_owners LIMIT 2").all();
    const {auth} = vault.state;
    if (!auth || rows.length !== 1 || rows[0].owner !== files.owner ||
        rows[0].sender !== auth.owner || rows[0].bot !== auth.bot || rows[0].generation !== 1 ||
        owners.length !== 1 || owners[0].owner !== files.owner || owners[0].generation !== 1)
      throw Error("binding");
    return modelAttempts(db,files.owner);
  }
  function storedAttempts() {
    if (vault.state.database === "fresh") return 0;
    if (phase === "starting") return null;
    checkDatabase(files.database);
    const db = new DatabaseSync(files.database,{readOnly:true});
    try { return checkedAttempts(db); } finally { db.close(); }
  }
  function recoverPausedUsage(identity) {
    const current = hostFiles(root);
    const path = files.database;
    if (!current.limits || current.owner !== files.owner || current.database !== path ||
        (identity && databaseIdentity(path) !== identity)) throw Error("profile");
    try {
      storedAttempts();
      return;
    } catch (error) {
      // SQLITE_READONLY_ROLLBACK is the only reason to open a writable handle.
      // A busy writer, bad profile or unreadable counter must stay unavailable.
      if (error?.code !== "ERR_SQLITE_ERROR" || error.errcode !== 776) throw error;
    }
    if (!identity || vault.policy() === "unavailable" || databaseIdentity(path) !== identity ||
        !current.unchanged()) throw Error("profile");
    checkPrivate(path + "-journal");
    const uri = pathToFileURL(path);
    uri.searchParams.set("mode","rw"); // Never create a missing database.
    const db = new DatabaseSync(uri.href,{timeout:0,allowExtension:false});
    try {
      if (databaseIdentity(path) !== identity) throw Error("profile");
      // SQLite owns the rollback. Do not start a host or run service migrations.
      db.exec("PRAGMA trusted_schema=OFF; BEGIN EXCLUSIVE; PRAGMA query_only=ON");
      checkedAttempts(db);
      db.exec("ROLLBACK");
    } finally { db.close(); }
  }
  function status() {
    let attempts = null, limit = null, service = phase;
    let usagePolicy = vault.policy();
    try {
      if (host) {
        const usage = host.usage();
        attempts = usage.attempts;
        limit = usage.limit;
      } else {
        // The operator can change the finite host limit while paused.
        const current = hostFiles(root);
        if (!current.limits || current.owner !== files.owner) throw Error("profile");
        limit = current.limits.requests;
        attempts = storedAttempts();
      }
    } catch {
      service = "failed";
      usagePolicy = "unavailable";
    }
    const {spent} = vault.state;
    const ongoing = usagePolicy === "ongoing";
    if (ongoing) limit = null;
    const remainingSends = ongoing ? null : usagePolicy === "pilot" ? Math.max(0,6 - spent) : 0;
    const model = !selectedKey() ? "missing" : usagePolicy === "unavailable" ? "unavailable" :
      attempts !== null && attempts >= (limit ?? Number.MAX_SAFE_INTEGER) ? "exhausted" :
      unavailable ? "unavailable" : "configured";
    const polling = service === "running" && weixin === "polling";
    const replyWindow = polling ? channel?.replyWindow() : undefined;
    const ready = replyWindow?.state === "open" && !!channel?.canSend();
    return {...ok,service,model,modelRoute:route(),weixin:pendingScan ? "scanning" : weixin,replyWindow,
      canSend:ready && remainingSends > 0,attempts,limit,remainingSends,
      usagePolicy,submissions:vault.failed ? null : spent,ongoingCanSend:ongoing && ready};
  }
  async function login(link) {
    if (phase !== "stopped" || vault.state.resume) return failure("busy");
    const worker = scan(link.emit);
    pendingScan = worker;
    link.receive(worker);
    try {
      const {auth,error} = await worker.done;
      if (error || closing || link.aborted()) return failure(error ?? "cancelled");
      const prior = vault.state.auth;
      if (prior && auth.owner !== prior.owner) return failure("identity");
      const pending = vault.state.database === "ready";
      const changed = prior && auth.bot !== prior.bot;
      if (changed && (!pending || !needsScan())) return failure("identity");
      if (changed || vault.state.rotation) {
        renewal = false;
        weixin = "expired";
        if (vault.state.rotation) rotateBot(root, vault, prior);
        if (changed) rotateBot(root, vault, auth);
      }
      // After a crash during renewal, require another authenticated scan. Never
      // reconstruct a permission to unblock delivery from persisted state.
      vault.update({auth,receipt:null,expired:false,pending});
      renewal = pending;
      weixin = "offline";
      return ok;
    } finally { pendingScan = undefined; }
  }
  async function start() {
    if (host) return failure("busy");
    const {auth,database} = vault.state;
    const key = selectedKey();
    if (!key || !auth) return failure("unconfigured");
    if (needsScan()) return failure("expired");
    const resumePolicy = vault.beginUsage();
    if (!resumePolicy) return failure("unconfigured");
    phase = "starting";
    try {
      // Commit the one-time decision before creating anything. A partial
      // initialization is a recovery problem, never permission to start over.
      if (database === "fresh") {
        if (lstatSync(files.database,{throwIfNoEntry:false})) throw Error("profile");
        vault.update({database:"creating"});
        const initial = managedChannel(vault,false,()=>{});
        await managedHost("init",root,key,initial,route());
        vault.update({database:"ready"});
      } else if (database !== "ready") throw Error("profile");
      const resumeFile = databaseIdentity(files.database);
      const verified = renewal;
      renewal = false;
      channel = managedChannel(vault,verified,state => { weixin = state; });
      // The host reads the current selection on each start, including after a pause.
      channel.adapters = { interpret: interpretOriginals, ...adapters };
      channel.onModelResponse = available => { unavailable = !available; };
      const opened = await managedHost("serve",root,key,channel,route());
      if (!opened) throw Error("startup");
      host = opened;
      if (databaseIdentity(files.database) !== resumeFile) throw Error("profile");
      vault.update({resume:true,resumeFile,resumePolicy,pending:false});
      phase = "running";
      void opened.closed.then(() => {
        if (host === opened) {
          host = channel = undefined;
          phase = "failed";
          weixin = inactive();
        }
      });
      return ok;
    } catch {
      if (host) await host.stop();
      host = channel = undefined;
      phase = "failed";
      weixin = inactive();
      return failure("startup");
    }
  }
  async function stop(pause) {
    const {resume,resumeFile,database} = vault.state;
    let persisted = true;
    if (pause) {
      try { vault.update({resume:false,resumeFile:undefined}); } catch { persisted = false; }
    }
    const previous = host;
    host = channel = undefined;
    phase = "stopped";
    weixin = inactive();
    await previous?.stop();
    vault.endUsage();
    if (persisted && pause && !previous && resume && database === "ready") {
      try { recoverPausedUsage(resumeFile); } catch { persisted = false; }
    }
    if (!persisted) {
      phase = "failed";
      return failure("storage");
    }
    return ok;
  }
  async function execute(request, link) {
    switch (request.op) {
      case "tokenPlan":
        if (phase !== "stopped" || vault.state.resume) return failure("busy");
        if (!validTokenPlanKey(request.key) || request.key === vault.state.key) return failure("invalid");
        vault.update({v:2,tokenPlanKey:request.key});
        unavailable = false;
        return ok;
      case "restoreDeepSeek":
        if (phase !== "stopped" || vault.state.resume) return failure("busy");
        if (vault.state.v !== 2) return failure("invalid");
        vault.update({v:1,tokenPlanKey:undefined});
        unavailable = false;
        return ok;
      case "model":
        if (phase !== "stopped" || vault.state.resume) return failure("busy");
        // Older Mac clients may rotate a DeepSeek credential only.
        if (vault.state.v !== 1 || !validModel(request.key) || request.key.startsWith("sk-sp-")) return failure("invalid");
        vault.update({key:request.key});
        unavailable = false;
        return ok;
      case "login": return login(link);
      case "start": return start();
      case "stop": return stop(true);
      case "invite":
        return host ? {...ok,...host.invite()} : failure("stopped");
      case "revoke":
        if (typeof request.device !== "string" || !deviceId.test(request.device)) return failure("invalid");
        if (!host) return failure("stopped");
        return host.revoke(request.device) ? ok : failure("device");
      default: return failure("invalid");
    }
  }
  async function request(frame, link) {
    if (closing) return failure("busy");
    if (frame.op === "status") return status();
    if (active) return failure("busy");
    active = execute(frame,link);
    try { return await active; } catch { return failure("storage"); }
    finally { active = undefined; }
  }
  return {
    request,
    resume() {
      if (vault.state.resume) return request({op:"start"});
    },
    async close() {
      closing = true;
      pendingScan?.abort();
      await active?.catch(()=>{});
      await stop(false);
    },
  };
}

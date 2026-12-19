// Runs under the bundled Node runtime, with HOME pointing to the trial only.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { trial } from "./profile.mjs";
import { catalog, verifySelection } from "./models.mjs";
import { login } from "../weixin/transport.mjs";

process.umask(0o077);
const prior = process.env.LULU_USE_PRIOR === "1" ? process.env.LULU_PRIOR_DB : undefined;
const profile = trial(homedir(),prior);
const send = (type, data) => process.send?.({type, data});
function guardBinding() {
  if (!process.env.LULU_PRIOR_DB || existsSync(process.env.LULU_PRIOR_DB) !== !!prior) throw Error("prior binding");
}
let listening = false;
process.on("disconnect", () => {
  if (listening) process.kill(process.pid, "SIGTERM");
  else process.exit(0);
});
process.once("message", async ({action, value}) => {
  try {
    if (action === "reuse" && prior) {
      guardBinding();
      send("done",profile.paired());
    } else if (action === "permission") {
      if (value === "computer") {
        const { computerStatus } = await import("../weixin-supervisor/computer-use.mjs");
        send("done", await computerStatus(undefined,true));
      } else {
        const { bridge } = await import("../weixin-supervisor/ui-bridge.mjs");
        send("done", await bridge({probe:"yes"},AbortSignal.timeout(12000),value==="web"));
      }
    } else if (action === "status") {
      send("done", {catalog:catalog(), model:profile.model(), configured: profile.configured(), binding: profile.paired()});
    } else if (action === "model") {
      profile.prepareModel(await verifySelection(value));
      send("done", true);
    } else if (action === "qr") {
      guardBinding();
      if (prior || !profile.configured() || profile.paired()) throw Error();
      const since = Date.now();
      const auth = await login(profile.dir, data => send("qr",data));
      guardBinding();
      send("done", profile.bind(auth, since));
    } else if (action === "activate") {
      if (value) guardBinding();
      send("done", profile.activate(value));
    } else if (action === "listen") {
      guardBinding();
      if (!value || profile.paired() !== value) throw Error();
      process.env.LULU_MODEL_HOME = profile.boundHome(value);
      if(prior) process.env.LULU_CHANNEL_DB=prior;
      process.env.LULU_TRIAL_DESKTOP = "1";

      listening = true;
      await import("../weixin-supervisor/listener.mjs");
      return;
    } else throw Error();
  } catch {
    send("failed");
  }
  process.disconnect();
});

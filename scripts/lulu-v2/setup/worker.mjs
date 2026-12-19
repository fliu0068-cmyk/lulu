// Runs under the bundled Node runtime, with HOME pointing to the trial only.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { trial } from "./profile.mjs";
import { setupModel } from "../model-setup.mjs";
import { login } from "../weixin/transport.mjs";

process.umask(0o077);
const profile = trial(homedir());
const send = (type, data) => process.send?.({type, data});
function guardBinding() {
  if (!process.env.LULU_PRIOR_DB || existsSync(process.env.LULU_PRIOR_DB)) throw Error("prior binding");
}
let listening = false;
process.on("disconnect", () => {
  if (listening) process.kill(process.pid, "SIGTERM");
  else process.exit(0);
});
process.once("message", async ({action, value}) => {
  try {
    if (action === "status") {
      send("done", {configured: profile.configured(), binding: profile.paired()});
    } else if (action === "model") {
      if (typeof value !== "string" || !/^[!-~]{8,512}$/.test(value)) throw Error();
      process.env.DEEPSEEK_API_KEY = value;
      profile.prepareModel(setupModel);
      send("done", true);
    } else if (action === "qr") {
      guardBinding();
      if (!profile.configured() || profile.paired()) throw Error();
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
      process.env.DEEPSEEK_API_KEY = profile.getKey();
      process.env.LULU_TRIAL_DESKTOP = "1";
      process.env.LULU_COMPUTER_DISABLED = "1";
      listening = true;
      await import("../weixin-supervisor/listener.mjs");
      return;
    } else throw Error();
  } catch {
    send("failed");
  }
  process.disconnect();
});

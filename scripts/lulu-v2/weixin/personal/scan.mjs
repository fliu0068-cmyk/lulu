import { spawn } from "node:child_process";
import { join } from "node:path";
import { verifiedLogin } from "./vault.mjs";

// A scan owns a single process and a single connection. Resolve only after
// the worker has closed. A late account frame can never override cancellation.
export function scan(emit) {
  const child = spawn(process.execPath, [join(import.meta.dirname,"login-worker.mjs")], {
    stdio:["pipe","ignore","ignore","ipc"],
  });
  let prompt = false, shown = false, auth, error;
  let challenges = 0;
  function abort(code = "cancelled") {
    error ??= code;
    child.kill("SIGKILL");
  }
  const timer = setTimeout(() => abort("expired"), 165000);
  const done = new Promise((resolve) => {
    child.on("error", () => abort("login"));
    child.stdin.on("error", () => abort("login"));
    child.on("message", frame => {
      if (error) return;
      try {
        if (frame.event === "qr" && !shown && typeof frame.png === "string" &&
            frame.png.length <= 200000 && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u.test(frame.png)) {
          shown = true;
          emit({event:"qr",png:frame.png});
        } else if (frame.event === "verify" && shown && !prompt && ++challenges <= 5) {
          prompt = true;
          emit({event:"verify"});
        } else if (frame.event === "account" && shown && !prompt && !auth) {
          auth = verifiedLogin(frame.auth);
        } else abort("login");
      } catch { abort("login"); }
    });
    child.once("close", code => {
      clearTimeout(timer);
      if (error || code !== 0 || !auth) resolve({error:error ?? (code === 2 ? "expired" : "login")});
      else resolve({auth});
    });
  });
  return {
    done, abort,
    verify(code) {
      if (!prompt || typeof code !== "string" || !/^[0-9]{3,12}$/u.test(code)) return abort("invalid");
      prompt = false;
      child.stdin.write(code + "\n");
    },
  };
}

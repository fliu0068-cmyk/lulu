import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { VoiceEvent } from "../shared/bridge.ts";

// A session id ties partial lines to the click which started the helper.
export class VoiceCapture {
  private cancel?: () => void;
  stop() {
    this.cancel?.();
  }
  start(path: string, id: string, emit: (event: VoiceEvent) => void, selfTest = false) {
    this.stop();
    const child = spawn(path, [selfTest ? "--self-test" : "--listen"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let closed = false;
    const stop = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      this.cancel = undefined;
      child.kill();
    };
    const fail = () => {
      if (closed) return;
      stop();
      emit({ id, kind: "error", text: "语音组件不可用或超时，已停止。" });
    };
    const timer = setTimeout(fail, 65000);
    this.cancel = stop;
    child.once("error", fail);
    child.once("close", fail);
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (closed) return;
      try {
        const { kind, text } = JSON.parse(line);
        if (
          !["listening", "partial", "final", "error"].includes(kind) ||
          typeof text !== "string" ||
          text.length > 1800
        )
          return fail();
        if (kind === "final" || kind === "error") stop();
        emit({ id, kind, text });
      } catch {
        fail();
      }
    });
  }
}

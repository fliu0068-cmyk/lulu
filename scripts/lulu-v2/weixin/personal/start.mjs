// Optional built entry. It cannot discover a QR login, enter another profile or start
// a second poller implicitly. The supervisor provides the identity on a private pipe.
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import { listenPersonal, validateLogin } from "./listener.mjs";

async function loginPipe() {
  const info = fstatSync(4);
  if (!info.isFIFO() && !info.isSocket()) throw Error("missing pipe");
  const input = new Socket({fd:4, readable:true, writable:false});
  input.setTimeout(5000, () => input.destroy(Error("pipe timeout")));
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of input) {
      size += chunk.length;
      if (size > 16384) throw Error("invalid account");
      chunks.push(chunk);
    }
  } finally {
    input.destroy();
  }
  const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Number.isSafeInteger(data.generation) || data.generation < 1)
    throw Error("invalid generation");
  return { auth:validateLogin(data), generation:data.generation };
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    if (process.versions.node.split(".")[0] !== "24" || process.argv.length !== 4 ||
      !["init","serve"].includes(process.argv[2])) throw Error("arguments");
    const { auth, generation } = await loginPipe();
    const { hostCommand } = await import("../../run.mjs");
    const { nativeTransport, sendPersonalText } = await import("../transport.mjs");
    await hostCommand(process.argv.slice(2), {
      binding:{ sender:auth.owner, bot:auth.bot, generation },
      attach(service, account) {
        return listenPersonal(service,account,auth,{
          getUpdates:nativeTransport.getUpdates, sendPersonalText,
        });
      },
    });
  } catch {
    process.stderr.write('{"event":"failed","reason":"channel-configuration"}\n');
    process.exitCode = 1;
  }
}

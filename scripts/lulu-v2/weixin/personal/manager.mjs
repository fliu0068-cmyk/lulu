// The OS account is the trust boundary. No network control endpoint or shell.
import { once } from "node:events";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import { controller } from "./controller.mjs";
import { checkRoot, lockManager } from "./vault.mjs";

// Relative to the verified profile. Absolute profile paths can exceed sun_path.
const path = "./manager.sock";
const reply = frame => JSON.stringify(frame) + "\n";
const failure = error => ({ok:false,error});

function socketInfo(optional) {
  const info = lstatSync(path,{throwIfNoEntry:!optional});
  if (info && (!info.isSocket() || info.uid !== process.getuid() || (info.mode & 0o077)))
    throw Error("socket");
  return info;
}
function parse(line) {
  const frame = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(line));
  const fields = {status:[],model:["key"],tokenPlan:["key"],restoreDeepSeek:[],login:[],verify:["code"],cancel:[],start:[],stop:[],
    invite:[],revoke:["device"]};
  if (!frame || typeof frame.op !== "string" || !Object.hasOwn(fields,frame.op) ||
      Object.keys(frame).length !== 1 + fields[frame.op].length ||
      !fields[frame.op].every(key => Object.hasOwn(frame,key))) throw Error("invalid");
  return frame;
}
function serveLink(socket, owner) {
  let pending = Buffer.alloc(0), scan, op, aborted = false, finished = false, size = 0;
  const finish = frame => {
    if (finished) return;
    finished = true;
    socket.end(reply(frame));
    socket.resume();
  };
  function cancel(code) {
    if (finished) return;
    aborted = true;
    if (scan) scan.abort(code);
    else finish(failure(code));
  }
  function frame(value) {
    if (op) {
      if (!scan) return cancel("invalid");
      if (value.op === "cancel") return cancel("cancelled");
      if (value.op === "verify") return scan.verify(value.code);
      return cancel("invalid");
    }
    if (value.op === "verify" || value.op === "cancel") return cancel("invalid");
    op = value.op;
    if (op === "login") socket.setTimeout(170000);
    void owner.request(value,{
      emit(data) { if (!aborted && !finished) socket.write(reply(data)); },
      receive(worker) { scan = worker; },
      aborted:() => aborted,
    }).then(finish,()=>finish(failure("unavailable")));
  }
  socket.setTimeout(15000);
  socket.on("timeout",()=>{ cancel("expired"); socket.destroy(); });
  socket.on("error",()=>cancel("cancelled"));
  socket.on("close",()=>cancel("cancelled"));
  socket.on("end",()=>{
    if (!op || pending.length) cancel("invalid");
    else if (op === "login") cancel("cancelled");
  });
  socket.on("data", chunk => {
    if (finished || aborted) return;
    size += chunk.length;
    if (size > 4096) return cancel("invalid");
    pending = Buffer.concat([pending,chunk]);
    try {
      for (let end; !finished && !aborted && (end=pending.indexOf(10)) >= 0;) {
        const data = parse(pending.subarray(0,end));
        pending = pending.subarray(end + 1);
        if (!op && data.op !== "login" && pending.length) return cancel("invalid");
        frame(data);
      }
    } catch { cancel("invalid"); }
  });
}

async function daemon(root) {
  // The bundled provider SDK uses the process fetch. Each charged send may make
  // only one HTTP submission. Apply this policy only in the managed daemon.
  const request = globalThis.fetch;
  globalThis.fetch = (input, init) => request(input, { ...init, redirect: "error" });
  const lock = lockManager(root);
  const links = new Set();
  const owner = controller(root);
  const server = createServer({allowHalfOpen:true}, socket => {
    links.add(socket);
    socket.once("close",()=>links.delete(socket));
    serveLink(socket,owner);
  });
  server.maxConnections = 16;
  if (socketInfo(true)) unlinkSync(path);
  server.listen(path);
  await once(server,"listening");
  chmodSync(path,0o600);
  socketInfo(false);
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    const closed = once(server,"close");
    server.close();
    for (const socket of links) socket.destroy();
    await owner.close();
    await closed;
    lock.close();
  }
  const shutdown = () => void stop().catch(()=>process.exit(1));
  process.once("SIGTERM",shutdown);
  process.once("SIGINT",shutdown);
  server.on("error",shutdown);
  await owner.resume();
}

function proxy() {
  socketInfo(false);
  const client = connect(path);
  let received = false;
  function close() {
    process.stdin.destroy();
    client.destroy();
  }
  process.stdin.on("error",close);
  process.stdout.on("error",close);
  client.on("error",()=>{
    if (!received) process.stdout.write(reply(failure("unavailable")));
    close();
  });
  client.on("data",()=>{ received = true; });
  client.once("end",close);
  client.once("close",close);
  process.stdin.pipe(client);
  client.pipe(process.stdout,{end:false});
}

if (import.meta.main) {
  process.umask(0o077);
  const mode = process.argv[2];
  try {
    if (process.versions.node.split(".")[0] !== "24" || process.argv.length !== 4 ||
        !["daemon","control"].includes(mode)) throw Error("arguments");
    const root = checkRoot(process.argv[3]);
    process.chdir(root);
    if (mode === "daemon") await daemon(root);
    else proxy();
  } catch {
    if (mode === "control") process.stdout.write(reply(failure("unavailable")));
    else process.exitCode = 1;
  }
}

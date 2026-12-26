import { on } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { loadPipeline } from "./vector-pipeline.ts";

const port = parentPort;
if (!port) throw Error("Expected a local vector worker");
const { dir, cache } = workerData as { dir: string; cache: string };
const extract = await loadPipeline(dir, cache);
// Drain native work before closing the port. Terminating an active ONNX call
// can itself abort during environment cleanup.
const requests = on(port, "message");
port.postMessage({ id: 0 });
for await (const [request] of requests) {
  if (request === null) break;
  const { id, texts } = request as { id: number; texts: string[] };
  try {
    port.postMessage({ id, vectors: await extract(texts) });
  } catch {
    // Never include input text or a native exception in the response.
    port.postMessage({ id });
  }
}
port.close();

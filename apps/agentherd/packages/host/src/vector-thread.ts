import { Worker } from "node:worker_threads";

type Vectors = Float32Array[] | undefined;

// On macOS a forced process exit after ONNX initialization can abort in
// native finalizers. Let Node clean up the worker environment before Host exit.
export class VectorThread {
  private readonly worker: Worker;
  private readonly pending = new Map<number, (value: Vectors) => void>();
  private next = 1;
  private closed = false;
  readonly ready: Promise<void>;
  private readonly exited: Promise<void>;

  constructor(dir: string, cache: string) {
    const worker = new Worker(new URL("./vector-worker.ts", import.meta.url), {
      workerData: { dir, cache },
      execArgv: [],
      env: {},
    });
    this.worker = worker;
    this.exited = new Promise((done) => worker.once("exit", () => done()));
    this.ready = new Promise((resolve, reject) => {
      worker.on("message", ({ id, vectors }: { id: number; vectors?: Float32Array[] }) => {
        if (this.closed) return;
        if (id === 0) resolve();
        else {
          this.pending.get(id)?.(vectors);
          this.pending.delete(id);
        }
        if (!this.pending.size) worker.unref();
      });
      const finish = () => {
        this.closed = true;
        reject(Error("Local vector worker stopped"));
        for (const done of this.pending.values()) done(undefined);
        this.pending.clear();
      };
      worker.once("error", finish);
      worker.once("exit", finish);
    });
  }

  embed(texts: string[]): Promise<Vectors> {
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const id = this.next++;
      this.pending.set(id, resolve);
      this.worker.ref();
      this.worker.postMessage({ id, texts });
    });
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.worker.ref();
      this.worker.postMessage(null);
    }
    return this.exited;
  }
}

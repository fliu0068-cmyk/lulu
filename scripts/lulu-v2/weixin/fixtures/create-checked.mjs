// Test-only Pi extension. Never registered by Lulu. It accepts one fixed,
// inert page in the private task directory of a loopback fixture.
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const page = '<main style="text-align:center">Hello Lulu</main>';
const file = "hello.html";
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

export default function checkedPage(pi) {
  const root = process.env.LULU_TEST_TASKS;
  if (!root || !process.env.AGENTHERD_PI_MODEL?.includes("127.0.0.1:")) return;
  const cwd = process.cwd();
  if (dirname(cwd) !== realpathSync(root)) return;
  const pinned = lstatSync(".", { bigint: true });
  let spent = false;
  pi.registerTool({
    name: "create_checked_html",
    label: "Create and verify hello.html",
    description: "Create the fixture page exclusively and read it back once.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: { type: "string", const: file },
        content: { type: "string", const: page },
      },
    },
    async execute(_id, args, signal) {
      if (spent) throw Error("used");
      spent = true;
      signal?.throwIfAborted();
      if (
        args.path !== file ||
        args.content !== page ||
        Object.keys(args).length !== 2 ||
        realpathSync(cwd) !== cwd ||
        !same(pinned, lstatSync(cwd, { bigint: true })) ||
        !same(pinned, lstatSync(".", { bigint: true }))
      )
        throw Error("outside fixture");
      // Relative to the worker's own cwd. Never reopen a pathname for reading.
      const fd = openSync(file, "wx+", 0o600);
      try {
        writeFileSync(fd, page);
        const data = Buffer.alloc(Buffer.byteLength(page));
        const stat = fstatSync(fd, { bigint: true });
        if (
          !stat.isFile() ||
          stat.nlink !== 1n ||
          stat.size !== BigInt(data.length) ||
          readSync(fd, data, 0, data.length, 0) !== data.length ||
          data.toString() !== page ||
          !same(stat, lstatSync(join(cwd, file), { bigint: true }))
        )
          throw Error("verification failed");
        return {
          content: [{ type: "text", text: data.toString() }],
          details: {},
        };
      } finally {
        closeSync(fd);
      }
    },
  });
}

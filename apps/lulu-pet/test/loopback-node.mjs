import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantFolder, openPdfNode } from "../pdf.mjs";
import { isPaired, openProfile } from "../profile.mjs";

// For the separate opt-in Gateway integration check. This fixture can
// neither select a user directory nor run against a remote Gateway.
async function run() {
  if (!process.env.LULU_PET_HOME || !process.env.LULU_GATEWAY_URL) throw Error("Explicit profile required.");
  const profile = openProfile();
  const url = new URL(profile.url);
  if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1" || !url.port ||
      profile.sessionKey !== "agent:main:main" || !isPaired(profile, "node")) {
    throw Error("Use a paired, isolated loopback profile.");
  }
  const folder = await mkdtemp(join(tmpdir(), "lulu-pet-fixture-"));
  let node;
  let timer;
  try {
    await writeFile(join(folder, "北极星研究.pdf"), "synthetic fixture");
    await writeFile(join(folder, "北极星笔记.txt"), "excluded");
    const done = Promise.withResolvers();
    process.once("SIGINT", () => done.resolve());
    process.once("SIGTERM", () => done.resolve());
    timer = setTimeout(() => done.resolve(), 180_000);
    node = openPdfNode(profile, await grantFolder(folder), async (query, signal) => {
      const accept = !signal.aborted && query === "北极星";
      console.log(accept ? "Fixture approves one synthetic lookup." : "Fixture declines lookup.");
      return accept;
    }, status => {
      console.log("Fixture node " + status);
      if (status === "unpaired" || status === "unavailable") done.resolve();
    });
    node.start();
    await done.promise;
  } finally {
    clearTimeout(timer);
    try { await node?.revoke(); } finally { await rm(folder, { recursive: true, force: true }); }
  }
}

run().catch(() => {
  console.error("Use a separate paired loopback profile for this synthetic check.");
  process.exitCode = 1;
});

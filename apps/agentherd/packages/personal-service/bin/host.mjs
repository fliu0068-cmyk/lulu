// Run only from the built directory. Never log raw provider or filesystem errors.
if (import.meta.main) {
  process.umask(0o077);
  try {
    if (process.versions.node.split(".")[0] !== "24") throw Error("runtime");
    const { hostCommand } = await import("./run.mjs");
    await hostCommand(process.argv.slice(2));
  } catch {
    process.stderr.write('{"event":"failed","reason":"runtime-or-dependencies"}\n');
    process.exitCode = 1;
  }
}

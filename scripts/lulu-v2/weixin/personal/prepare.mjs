// Prepare new files for an operator to inspect. Never activate or alter a profile.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkDatabase, checkProfileRequest, hostFiles, preparedSelection, privateDirectory, readPrivate } from "../run.mjs";

function prepare(root, request, target) {
  if (![root, request, target].every(isAbsolute)) throw Error("absolute paths required");
  const files = hostFiles(root);
  if (!files.limits) throw Error("managed profile required");
  const host = JSON.parse(readPrivate(join(files.root, "host.json")));
  checkDatabase(files.database);
  const db = new DatabaseSync(files.database, {readOnly: true});
  let binding;
  try {
    const rows = db.prepare(
      "SELECT owner, bot, sender, generation, blocked FROM personal_bindings LIMIT 2",
    ).all();
    if (rows.length !== 1 || rows[0].owner !== files.owner || rows[0].blocked ||
        db.prepare("SELECT 1 FROM personal_owners WHERE owner != ? LIMIT 1").get(files.owner))
      throw Error("a single active owner is required");
    binding = rows[0];
  } finally {
    db.close();
  }
  const selection = preparedSelection(binding, JSON.parse(readPrivate(request)));
  privateDirectory(dirname(target));
  if (!files.unchanged()) throw Error("profile changed");
  mkdirSync(target, {mode: 0o700});
  const write = (name, data) => writeFileSync(join(target, name), JSON.stringify(data),
    {flag: "wx", mode: 0o600});
  write("capabilities.json", selection);
  write("host.json", {...host, capabilities: 1});
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    if (process.versions.node.split(".")[0] !== "24") throw Error("runtime");
    if (process.argv[2] === "--check") {
      const file = process.argv[3];
      if (process.argv.length !== 4 || !isAbsolute(file)) throw Error("usage");
      const enable = checkProfileRequest(JSON.parse(readPrivate(file)));
      process.stdout.write(JSON.stringify({ valid: true, enable, prepared: false, activated: false }) + "\n");
    } else {
      if (process.argv.length !== 5) throw Error("usage");
      prepare(...process.argv.slice(2));
      process.stdout.write('{"prepared":true,"version":2,"activated":false}\n');
    }
  } catch {
    process.stderr.write('{"prepared":false,"activated":false}\n');
    process.exitCode = 1;
  }
}

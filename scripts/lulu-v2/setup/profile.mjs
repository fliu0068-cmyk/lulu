import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, lstatSync, copyFileSync, chmodSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { current } from "./models.mjs";
import { previewName, desktopLink } from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";

import { openState } from "../weixin/bridge.mjs";

function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) throw Error("unsafe");
}

export function trial(root, priorDb) {
  privateDir(root);
  const dir = join(root, "Library", "Application Support", "MiniHarness-Lulu-Weixin");
  const seed = join(root, "model-template");
  const getKey = () => current(seed)?.key;
  function stage(dest, prepare) {
    const temp = mkdtempSync(join(root, ".setup-"));
    try {
      prepare(temp);
      if (existsSync(dest)) throw Error("existing");
      renameSync(temp, dest);
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  }
  function ensureHome(home) {
    if (!existsSync(home)) stage(home, temp => {
      for (const file of ["config.json", "secrets.json"]) {
        copyFileSync(join(seed, file), join(temp, file));
        chmodSync(join(temp, file), 0o600);
      }
    });
    privateDir(home);
    if (!existsSync(join(home,"config.json")) || !existsSync(join(home,"secrets.json"))) throw Error("partial");
    return home;
  }
  // Read the legacy binding only after the owner explicitly chooses reuse.
  // The listener itself takes the original exclusive lock and keeps the same cursor.
  function binding(work) {
    if (priorDb) {
      const info=lstatSync(priorDb);
      if(!info.isFile() || info.uid!==process.getuid() || (info.mode & 0o077)) throw Error("unsafe");
      const db=new DatabaseSync(priorDb,{readOnly:true});
      try {
        const row=db.prepare("SELECT auth,since FROM binding WHERE id=1").get();
        if(!row) throw Error("unbound");
        const account={...JSON.parse(row.auth),since:row.since};
        return work({get:()=>account});
      } finally {db.close();}
    }
    const db = openState(dir);
    try { return work(db); } finally { db.close(); }
  }
  function target(account) {
    return join(root, previewName(account));
  }
  return {
    dir, getKey, model:()=>current(seed)?.model,
    configured: () => !!getKey(),
    prepareModel(prepare) {
      stage(seed, (temp) => {
        prepare(temp);
        if (!current(temp)?.key || !existsSync(join(temp,"config.json"))) throw Error("model");
      });
    },
    // Do not create a database, touch links or grab a lock during the welcome screen.
    paired() {
      if (!priorDb && !existsSync(join(dir, "channel.sqlite"))) return null;
      return binding(db => {
        const account = db.get();
        return account ? desktopLink(target(account), account) : null;
      });
    },
    bind(auth, since) {
      return binding(db => {
        if (db.get() || !auth?.owner || !auth.bot || !auth.token) throw Error("existing");
        db.bind(auth, since);
        return desktopLink(target(auth), { ...auth, since });
      });
    },
    boundHome(expected) {
      return binding(db=>{
        const saved=db.get();
        if (!saved || desktopLink(target(saved),saved)!==expected) throw Error("binding");
        return target(saved);
      });
    },
    activate(expected) {
      if (!getKey()) throw Error("model");
      if (!expected) return ensureHome(join(root,"desktop"));
      return binding(db => {
        const saved = db.get();
        if (!saved || desktopLink(target(saved), saved) !== expected) throw Error("changed");
        const home = target(saved);
        ensureHome(home);
        privateDir(dir);
        const marker = join(dir, "desktop.link");
        writeFileSync(marker, expected, { mode: 0o600 });
        if (readFileSync(marker, "utf8") !== expected) throw Error("link");
        return home;
      });
    },
  };
}

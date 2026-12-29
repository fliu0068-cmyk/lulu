import { rehearseArchive } from "../test/migration/rehearsal.ts";

if (process.argv.length !== 2) throw Error("Synthetic recovery takes no inputs");
console.log(JSON.stringify(await rehearseArchive(), null, 2));

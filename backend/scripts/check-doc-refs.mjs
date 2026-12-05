#!/usr/bin/env node
// Every backticked reference to a .ts, .js or .sql file and every relative markdown
// link in a tracked .md must resolve to a real tracked file. CHANGELOG.md records
// the past, so it is skipped. Exits 1 on a dead reference, and on finding no .md at all.
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
// Read the checkout from its root: `git ls-files` from a package folder lists only that package, which
// would leave this printing OK having read nothing.
process.chdir(execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim());
const md = execSync("git ls-files '*.md'", { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean)
  .filter(f => f !== "CHANGELOG.md");
if (!md.length) { console.error(`doc refs: no tracked .md found from ${process.cwd()}, so nothing was checked.`); process.exit(1); }
const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
const refRe = /`([\w./-]+\.(?:ts|js|sql))`/g;
const tracked = new Set(execSync("git ls-files", { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean).map(f => f.split("/").pop()));
let dead = 0;
for (const f of md) {
  const txt = readFileSync(f, "utf8");
  for (const m of txt.matchAll(linkRe)) {
    const l = m[1].split("#")[0].trim();
    if (!l || /^(https?:|mailto:|#)/.test(l)) continue;
    if (!existsSync(join(dirname(f), l))) { console.error(`DEAD LINK: ${f} -> ${l}`); dead++; }
  }
  for (const m of txt.matchAll(refRe)) {
    if (!tracked.has(m[1].split("/").pop())) { console.error(`DEAD FILE REF: ${f} -> \`${m[1]}\``); dead++; }
  }
}
if (dead) { console.error(`\n${dead} dead doc reference(s).`); process.exit(1); }
console.log(`doc refs OK: ${md.length} tracked .md read, no dead links or file references`);

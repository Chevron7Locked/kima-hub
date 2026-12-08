#!/usr/bin/env node
// Exits 1, saying the fix, when the generated Prisma client was made from a different schema than the checkout's.
// Layout and comments are ignored; only a real schema difference counts. Arguments, all optional: the backend folder,
// the `node_modules` the client is read from, and the schema file compared (the pre-commit hook borrows the first two
// from the real checkout and passes the staged schema).
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const backend = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
const modules = resolve(process.argv[3] ?? join(backend, "node_modules"));
const generated = join(modules, ".prisma", "client", "schema.prisma");
const schema = resolve(process.argv[4] ?? join(backend, "prisma", "schema.prisma"));

// `// ...` and `/// ...` comments outside a string go, then every run of whitespace becomes one space.
function normalized(text) {
    const unquoted = text.replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*/g, (m) => (m.startsWith("//") ? "" : m));
    return unquoted.replace(/\s+/g, " ").trim();
}

function fail(reason, fix) {
    console.error(`check-prisma-client: ${reason}\n${fix}`);
    process.exit(1);
}

if (!existsSync(generated)) {
    fail(
        `no generated client under ${modules}.`,
        "Run `npx prisma generate` in backend/, or in a worktree scripts/own-prisma-client.sh.",
    );
}
if (normalized(readFileSync(generated, "utf8")) !== normalized(readFileSync(schema, "utf8"))) {
    const shared = !realpathSync(dirname(generated)).startsWith(realpathSync(backend) + sep);
    fail(
        `the generated client was made from a different schema than ${schema}.`,
        shared
            ? "the client here lives outside this folder (a linked node_modules). In a worktree, do not run prisma\n" +
                  "generate: it rewrites the other checkout's client. Run `backend/scripts/own-prisma-client.sh`.\n" +
                  "In the main checkout, run `npx prisma generate` in backend/."
            : "Run `npx prisma generate` in backend/.",
    );
}

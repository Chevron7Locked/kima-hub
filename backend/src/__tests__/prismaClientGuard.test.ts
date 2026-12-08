/**
 * `scripts/check-prisma-client.mjs` (run by `npm run typecheck`, the pre-commit hook and the Jest queue script)
 * passes when the generated client was made from this checkout's schema, and refuses, saying how to fix it, when not.
 */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SCRIPT = path.resolve(__dirname, "../../scripts/check-prisma-client.mjs");
const SCHEMA = 'model User {\n  id String @id // the key\n  name String\n}\n';
const dirs: string[] = [];

/** A backend folder whose schema is `schema` and whose generated client was made from `generated`. */
function backend(schema: string, generated: string | null, shared = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prisma-guard-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, "prisma"));
    fs.writeFileSync(path.join(dir, "prisma", "schema.prisma"), schema);
    const other = shared ? fs.mkdtempSync(path.join(os.tmpdir(), "prisma-guard-other-")) : dir;
    if (shared) dirs.push(other);
    const modules = shared ? path.join(other, "node_modules") : path.join(dir, "node_modules");
    fs.mkdirSync(path.join(modules, ".prisma", "client"), { recursive: true });
    if (generated !== null) fs.writeFileSync(path.join(modules, ".prisma", "client", "schema.prisma"), generated);
    if (shared) fs.symlinkSync(modules, path.join(dir, "node_modules"));
    return dir;
}
const check = (dir: string, ...rest: string[]) => spawnSync(process.execPath, [SCRIPT, dir, ...rest], { encoding: "utf8" });

afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

it("passes when the client came from the same schema, however it was spaced or commented", () => {
    const reformatted = 'model User {\n  id   String @id\n  /// a note\n  name String\n}\n';
    const run = check(backend(SCHEMA, reformatted));
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
});

it("refuses a client made from a different schema and says to run prisma generate", () => {
    const run = check(backend(SCHEMA + "model Song {\n  id String @id\n}\n", SCHEMA));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("npx prisma generate");
    expect(run.stderr).not.toContain("own-prisma-client");
});

it("refuses a client shared with another checkout and points at own-prisma-client.sh, not at generate", () => {
    const run = check(backend(SCHEMA + "model Song {\n  id String @id\n}\n", SCHEMA, true));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("scripts/own-prisma-client.sh");
    expect(run.stderr).toContain("In a worktree, do not run prisma");
});

it("passes a shared client that matches, so a worktree without a schema change keeps the cheap link", () => {
    expect(check(backend(SCHEMA, SCHEMA, true)).status).toBe(0);
});

it("reads the client from a node_modules folder it is given, and calls it shared when it is outside the backend", () => {
    const borrowed = backend(SCHEMA, SCHEMA);
    const mine = backend(SCHEMA + "model Song {\n  id String @id\n}\n", SCHEMA);
    fs.rmSync(path.join(mine, "node_modules"), { recursive: true });
    const run = check(mine, path.join(borrowed, "node_modules"));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("scripts/own-prisma-client.sh");
});

it("compares the schema file it is given, so the pre-commit hook can judge the staged schema", () => {
    const onDisk = SCHEMA + "model Song {\n  id String @id\n}\n";
    const staged = path.join(backend(SCHEMA, null), "prisma", "schema.prisma");
    const dir = backend(onDisk, SCHEMA);
    expect(check(dir).status).toBe(1);
    expect(check(dir, path.join(dir, "node_modules"), staged).status).toBe(0);
});

it("refuses when no client has been generated", () => {
    const run = check(backend(SCHEMA, null));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no generated client");
});

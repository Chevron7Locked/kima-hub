/**
 * `scripts/check-import-cycles.mjs` (the pre-commit hook's cycle check) finds no import cycle under `src`, and finds
 * a lazy back-import when one is there. Its header states the rule.
 */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SCRIPT = path.resolve(__dirname, "../../scripts/check-import-cycles.mjs");
const check = (dir?: string) => spawnSync(process.execPath, [SCRIPT, ...(dir ? [dir] : [])], { encoding: "utf8" });

it("finds no import cycle under src, lazy imports included", () => {
    const run = check();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
});

it("sees a cycle through a lazy import, and not through a type-only one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-cycles-"));
    fs.writeFileSync(path.join(dir, "a.ts"), 'import { b } from "./b";\nexport const a = b;\n');
    fs.writeFileSync(path.join(dir, "b.ts"), 'export const b = 1;\nexport const later = () => import("./a");\n');
    fs.writeFileSync(path.join(dir, "c.ts"), 'import type { D } from "./d";\nexport type C = D;\n');
    fs.writeFileSync(path.join(dir, "d.ts"), 'import { c } from "./e";\nexport type D = number;\nexport const d = c;\n');
    fs.writeFileSync(path.join(dir, "e.ts"), 'import type { C } from "./c";\nexport const c: C = 1;\n');

    const run = check(dir);

    fs.rmSync(dir, { recursive: true, force: true });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("a.ts -> b.ts");
    expect(run.stderr).toContain("b.ts -> a.ts");
    expect(run.stderr).not.toContain("c.ts");
});

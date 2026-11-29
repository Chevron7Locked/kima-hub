#!/usr/bin/env node
// No module under `src` (or the folder given as the first argument) reaches itself through its imports. A cycle
// loads only while one side imports lazily (`await import(...)`) or reads the other only after load, so a lazy import
// counts as an edge here: a static import added later on the wrong side would break load order with nothing to say
// why. Type-only imports are erased and do not count. Tests and `__tests__` folders are skipped. A module that needs
// to tell one that imports it takes a callback instead (`services/downloads/owners.ts`, `lidarrService.onOutage`).
// Prints each cycle and exits 1 when there is one. Run by the pre-commit hook and `importCycles.test.ts`.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SRC = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..", "src"));

function sourceFiles(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== "__tests__" && entry.name !== "node_modules") sourceFiles(full, out);
        } else if (entry.name.endsWith(".ts") && !/\.(test|d)\.ts$/.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

function resolveImport(from, specifier) {
    if (!specifier.startsWith(".")) return null;
    const base = resolve(dirname(from), specifier);
    for (const candidate of [`${base}.ts`, join(base, "index.ts"), base]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
}

function isTypeOnly(node) {
    const clause = node.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    const named = clause.namedBindings;
    return !clause.name && !!named && ts.isNamedImports(named) && named.elements.length > 0
        && named.elements.every((e) => e.isTypeOnly);
}

// Each module's runtime imports: static, re-exports, `import()` and `require()` of a relative path.
function importsOf(file) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const found = new Set();
    const add = (specifier) => {
        const target = resolveImport(file, specifier);
        if (target) found.add(target);
    };
    const visit = (node) => {
        if (ts.isImportDeclaration(node) && !isTypeOnly(node)) {
            add(node.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
            add(node.moduleSpecifier.text);
        } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
            const lazy = node.expression.kind === ts.SyntaxKind.ImportKeyword;
            const required = ts.isIdentifier(node.expression) && node.expression.text === "require";
            if (lazy || required) add(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return [...found];
}

// Groups of two or more modules that each reach the others (Tarjan's strongly connected components).
function cycles(graph) {
    let next = 0;
    const index = new Map();
    const low = new Map();
    const stack = [];
    const onStack = new Set();
    const groups = [];
    const visit = (v) => {
        index.set(v, next);
        low.set(v, next);
        next++;
        stack.push(v);
        onStack.add(v);
        for (const w of graph.get(v) ?? []) {
            if (!index.has(w)) {
                visit(w);
                low.set(v, Math.min(low.get(v), low.get(w)));
            } else if (onStack.has(w)) {
                low.set(v, Math.min(low.get(v), index.get(w)));
            }
        }
        if (low.get(v) !== index.get(v)) return;
        const group = [];
        let w;
        do {
            w = stack.pop();
            onStack.delete(w);
            group.push(w);
        } while (w !== v);
        if (group.length > 1 || graph.get(v).includes(v)) groups.push(group);
    };
    for (const v of graph.keys()) if (!index.has(v)) visit(v);
    return groups;
}

const graph = new Map(sourceFiles(SRC).map((file) => [file, importsOf(file)]));
for (const [file, targets] of graph) graph.set(file, targets.filter((t) => graph.has(t)));
const found = cycles(graph);
for (const group of found) {
    console.error("import cycle:");
    for (const file of group.map((f) => relative(SRC, f)).sort()) {
        const inGroup = graph.get(join(SRC, file)).filter((t) => group.includes(t)).map((t) => relative(SRC, t));
        console.error(`    ${file} -> ${inGroup.join(", ")}`);
    }
}
if (found.length > 0) {
    console.error("Break each cycle with a callback the importing module registers (see this script's header).");
    process.exit(1);
}

#!/usr/bin/env node
/**
 * The comment-height cap from the 1.13.1 sweep, as a check: a comment block of more than 4 lines is the
 * file's module header, and there is one per file. Width is ESLint's `max-len` (comments: 120); this is height.
 * A header keeps its length only while every line states the interface or a rule in force, which stays a
 * reviewer's call. Usage: node scripts/check-comment-height.mjs [dir ...] -- dirs are read from the checkout
 * root, or `backend` and `frontend` when none are given. Scans the tree, so it needs no git and works in a
 * staged copy.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LIMIT = 4;
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SKIP = new Set(["node_modules", "dist", "build", "coverage", ".next", ".turbo", "playwright-report"]);
const CODE = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

const files = [];
const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory() && !SKIP.has(entry.name)) walk(path);
        else if (entry.isFile() && CODE.has(entry.name.slice(entry.name.lastIndexOf(".")))) files.push(path);
    }
};
const dirs = process.argv.slice(2);
if (!dirs.length) dirs.push("backend", "frontend");
for (const arg of dirs) {
    const dir = resolve(root, arg);
    if (!existsSync(dir)) { console.error(`comment height: no folder at ${dir}`); process.exit(1); }
    walk(dir);
}

/** Comment blocks in one file: where each starts, how many lines it takes, and the first line's text. */
const blocks = (text) => {
    const lines = text.split("\n");
    const found = [];
    let run = null; // the `//` lines or `/* */` lines currently open: { start, count, first }
    const close = () => {
        if (run) found.push(run);
        run = null;
    };
    lines.forEach((raw, i) => {
        const t = raw.trim();
        if (run?.block) {
            run.count++;
            if (t.includes("*/")) close();
            return;
        }
        if (t.startsWith("/*")) {
            const oneLine = t.indexOf("*/") > 1;
            run = { start: i + 1, count: 1, first: t, block: !oneLine };
            if (oneLine) close();
            return;
        }
        if (t.startsWith("//")) {
            if (run) run.count++;
            else run = { start: i + 1, count: 1, first: t, block: false };
            return;
        }
        close();
    });
    close();
    // The module header is the file's first comment, with nothing above it but a shebang, a directive,
    // blanks and imports -- wherever the file puts it.
    const aboveIsImports = (start) => lines.slice(0, start - 1).join("\n").split(";").every((part) => {
        const t = part.trim();
        return !t || /^#!|^["'](use client|use strict)["']|^import\b|^export\b.*\bfrom\b/.test(t);
    });
    // Height counts the lines carrying text, so a JSDoc block's `/**` and `*/` are not lines of a comment.
    const height = (start, count) => lines.slice(start - 1, start - 1 + count)
        .map((l) => l.trim().replace(/^\/\*+/, "").replace(/\*+\/$/, "").replace(/^\*+/, "").trim())
        .filter(Boolean).length;
    const seen = found[0];
    return found.map((b) => ({ ...b, height: height(b.start, b.count), header: b === seen && aboveIsImports(b.start) }));
};

let long = 0;
const shown = (f) => {
    const r = relative(root, f);
    return r.startsWith("..") ? f : r;
};
for (const file of files.sort()) {
    const text = readFileSync(file, "utf8");
    for (const b of blocks(text)) {
        if (b.header || b.height <= LIMIT) continue;
        console.error(`TALL COMMENT: ${shown(file)}:${b.start} is ${b.height} lines (cap ${LIMIT}): ${b.first.slice(0, 72)}`);
        long++;
    }
}
if (files.length === 0) {
    console.error("comment height: found no source files to read, so nothing was checked.");
    process.exit(1);
}
if (long) {
    console.error(`\n${long} comment(s) over ${LIMIT} lines. Only a module header runs longer, and only while every line states the interface or a rule in force.`);
    process.exit(1);
}
console.log(`comment height OK: ${files.length} files, no comment over ${LIMIT} lines outside a module header`);

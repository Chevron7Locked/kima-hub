// @vitest-environment node
/**
 * CSS lowercases what the page draws, but not a placeholder, an accessible name (a modal's title names its dialog),
 * a tooltip (the `title` of a plain element), an image description, a confirm dialog's button text, or a notice
 * (the tray keeps it on the server and the app shows it too). Those are lowercase in source: this reads every source
 * file and lists the ones that are not. All-capital machine strings keep their case.
 */
import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "../..");
const SKIP = new Set(["node_modules", ".next", "__tests__", "tests", "public", "assets"]);

const ATTRS = new Set(["placeholder", "aria-label", "alt", "hint", "prompt", "cancelText", "confirmText"]);
const BY_TAG: Record<string, Set<string>> = {
    ConfirmDialog: new Set(["title", "message", "prompt"]),
    AuthField: new Set(["label"]),
    Modal: new Set(["title"]),
};
const NOTIFY = new Set(["error", "info"]);

function sources(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) sources(full, out);
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
    }
    return out;
}

/** The fixed text pieces of an expression that is, or chooses between, string literals. */
function pieces(node: ts.Node, out: string[]) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) {
        out.push(node.head.text);
        node.templateSpans.forEach((span) => out.push(span.literal.text));
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        pieces(node.left, out);
        pieces(node.right, out);
    } else if (ts.isConditionalExpression(node)) {
        pieces(node.whenTrue, out);
        pieces(node.whenFalse, out);
    } else if (ts.isParenthesizedExpression(node)) pieces(node.expression, out);
    else if (
        ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(
            node.operatorToken.kind,
        )
    ) {
        pieces(node.left, out);
        pieces(node.right, out);
    }
}

function capitalised(file: string): string[] {
    const source = fs.readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const found: string[] = [];
    const usesConfirmDialog = source.includes("<ConfirmDialog");
    const check = (node: ts.Node, expression: ts.Node) => {
        const texts: string[] = [];
        pieces(expression, texts);
        for (const text of texts) {
            if (/[A-Z]/.test(text) && !/^[A-Z0-9]+$/.test(text)) {
                const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
                found.push(`${path.relative(ROOT, file)}:${line + 1} ${JSON.stringify(text)}`);
            }
        }
    };
    const visit = (node: ts.Node) => {
        if (ts.isJsxAttribute(node) && node.initializer) {
            const name = node.name.getText();
            const tag = (node.parent.parent as ts.JsxOpeningLikeElement).tagName.getText();
            const tooltip = name === "title" && /^[a-z]/.test(tag);
            if (ATTRS.has(name) || tooltip || BY_TAG[tag]?.has(name)) {
                const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
                if (value) check(node, value);
            }
        }
        if (ts.isPropertyAssignment(node) && ["confirmText", "cancelText"].includes(node.name.getText())) check(node, node.initializer);
        // A file that draws a confirm dialog often keeps its texts in a table; the `message` of an entry reaches it.
        if (usesConfirmDialog && ts.isPropertyAssignment(node) && node.name.getText() === "message") check(node, node.initializer);
        if (usesConfirmDialog && ts.isVariableDeclaration(node) && /MESSAGE$/.test(node.name.getText()) && node.initializer) {
            check(node, node.initializer);
        }
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.expression.getText() === "notify" &&
            NOTIFY.has(node.expression.name.text)
        ) {
            for (const arg of node.arguments) {
                check(arg, arg);
                if (ts.isObjectLiteralExpression(arg)) {
                    for (const prop of arg.properties) {
                        if (ts.isPropertyAssignment(prop) && prop.name.getText() === "message") check(prop, prop.initializer);
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
}

describe("source strings CSS cannot lowercase", () => {
    it("have no capitals in placeholders, accessible names, image descriptions, dialog texts or notices", () => {
        const found = sources(ROOT).flatMap(capitalised);
        expect(found).toEqual([]);
    });
});

import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

/**
 * The backend's lint: the typescript-eslint recommended rules over every file in `src/` (the scheduler and every
 * enrichment job under `src/workers/` included), and three rulings of ours: comment lines are 120 characters at most,
 * Subsonic parameters are read in one place, and every other route reads its request through a zod schema.
 *
 * Subsonic: a client may repeat any parameter, so `req.query.id` is a string or an array, and a cast hides which.
 * `one` and `many` in `src/utils/subsonicParams.ts` are the only readers; this refuses any `.query` read in the
 * Subsonic routes, their auth middleware and their reply helper.
 *
 * Routes: `req.body` and `req.query` appear only as the argument of `.parse` or `.safeParse`, so a field of the wrong
 * type answers 400 from the schema instead of 500 from the code that trusted it. Tests and the Subsonic routes excepted.
 *
 * A name starting with `_` marks an argument, variable or caught error that is deliberately unused.
 */

const READ_THROUGH_THE_READER =
    "Read a Subsonic parameter with `one(req, name)` or `many(req, name)` from utils/subsonicParams.ts. " +
    "`req.query.x as string` hides a repeated parameter, which arrives as an array.";

const READ_THROUGH_A_SCHEMA =
    "Read `req.body` and `req.query` only as the argument of a zod schema's `.parse(...)` or `.safeParse(...)`, " +
    "as `POST /playlists/:id/items` in routes/playlists.ts does. A client can send any JSON type in a body field, " +
    "and an array or object in a query value.";

// The request is `req`, `_req`, `request` or `res.req`, cast or not; a fetch reply's `.body` is not a request read.
const onRequest =
    ":matches([object.name=/^_?req(uest)?$/], [object.property.name='req'], [object.expression.name=/^_?req(uest)?$/])";
// `JSON.parse(req.body)` trusts the body as much as a bare read does.
const schemaParse = "CallExpression[callee.property.name=/^(parse|safeParse)$/]:not([callee.object.name='JSON'])";
const notParsed = `:not(${schemaParse} > MemberExpression.arguments)`;

const subsonicFiles = [
    "src/routes/subsonic/**/*.ts",
    "src/middleware/subsonicAuth.ts",
    "src/utils/subsonicResponse.ts",
];

export default defineConfig([
    globalIgnores(["dist/**", "node_modules/**", "prisma/**", "scripts/**"]),
    ...tseslint.configs.recommended.map((config) => ({ ...config, files: ["src/**/*.ts"] })),
    {
        files: ["src/**/*.ts"],
        rules: {
            "@typescript-eslint/no-unused-vars": [
                "error",
                {
                    argsIgnorePattern: "^_",
                    varsIgnorePattern: "^_",
                    caughtErrorsIgnorePattern: "^_",
                    destructuredArrayIgnorePattern: "^_",
                },
            ],
            // Comments only: code width is the formatter's.
            "max-len": ["error", { code: 100000, comments: 120, ignoreUrls: true }],
            // Not yet enforced outside the workers folder: about 540 `any` in the rest of src (see the workers block below).
            "@typescript-eslint/no-explicit-any": "off",
        },
    },
    {
        // The scheduler and every enrichment job: no `any`. A real exception carries its own disable and a reason.
        files: ["src/workers/**/*.ts"],
        ignores: ["**/__tests__/**"],
        rules: { "@typescript-eslint/no-explicit-any": "error" },
    },
    {
        // Tests build mocks: `any` is how a partial stand-in is typed, and `jest.mock` factories are hoisted above
        // imports, so they can only reach a helper with `require`.
        files: ["src/**/__tests__/**/*.ts"],
        rules: {
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-require-imports": "off",
        },
    },
    {
        files: subsonicFiles,
        ignores: ["**/__tests__/**"],
        languageOptions: { parser: tseslint.parser },
        rules: {
            "no-restricted-syntax": [
                "error",
                // Any `.query` read, so a cast, a non-null, an alias (`const r = req`) or `res.req.query` is caught too.
                {
                    selector: "MemberExpression[computed=false][property.name='query']",
                    message: READ_THROUGH_THE_READER,
                },
                {
                    selector: "MemberExpression[computed=true][property.value='query']",
                    message: READ_THROUGH_THE_READER,
                },
                // `({ query }) =>` and `const { query } = req`.
                {
                    selector: "ObjectPattern > Property[key.name='query']",
                    message: READ_THROUGH_THE_READER,
                },
            ],
        },
    },
    {
        files: ["src/routes/**/*.ts"],
        ignores: ["**/__tests__/**", ...subsonicFiles],
        languageOptions: { parser: tseslint.parser },
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector: `MemberExpression[computed=false][property.name=/^(body|query)$/]${onRequest}${notParsed}`,
                    message: READ_THROUGH_A_SCHEMA,
                },
                {
                    selector: `MemberExpression[computed=true][property.value=/^(body|query)$/]${onRequest}`,
                    message: READ_THROUGH_A_SCHEMA,
                },
                // `({ body }) =>` and `const { query } = req`, but not `const { query } = parsed.data`.
                {
                    selector: ":function > ObjectPattern.params > Property[key.name=/^(body|query)$/]",
                    message: READ_THROUGH_A_SCHEMA,
                },
                {
                    selector: `VariableDeclarator[init.name=/^_?req(uest)?$/] > ObjectPattern > Property[key.name=/^(body|query)$/]`,
                    message: READ_THROUGH_A_SCHEMA,
                },
            ],
        },
    },
]);

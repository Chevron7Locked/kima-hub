/** The pool size falls back to its default when the setting is not a positive whole number. */
const load = (size: string | undefined) => {
    const before = process.env.DATABASE_POOL_SIZE;
    if (size === undefined) delete process.env.DATABASE_POOL_SIZE;
    else process.env.DATABASE_POOL_SIZE = size;
    let limit = 0;
    jest.isolateModules(() => {
        limit = require("../db").connectionLimit;
    });
    if (before === undefined) delete process.env.DATABASE_POOL_SIZE;
    else process.env.DATABASE_POOL_SIZE = before;
    return limit;
};

it.each([
    ["unset", undefined, 20],
    ["not a number", "many", 20],
    ["zero", "0", 20],
    ["negative", "-4", 20],
    ["a real size", "7", 7],
])("a pool size that is %s gives the right limit", (_name, size, expected) => {
    expect(load(size)).toBe(expected);
});

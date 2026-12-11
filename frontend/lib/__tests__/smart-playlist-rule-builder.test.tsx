/**
 * The rule builder: each row offers only the operators its field's type allows, conditions and groups are added and
 * removed in place without dialogs, and the AND/OR choice is the group's own match.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getAlbums = vi.fn(async (_opts?: { offset?: number }) => ({ albums: [{ id: "al1", title: "Kid A" }], total: 1, offset: 0, limit: 500 }));

vi.mock("@/lib/api", () => ({
    api: {
        getArtists: vi.fn(async () => ({ artists: [{ id: "a1", name: "Radiohead" }], total: 1, offset: 0, limit: 50 })),
        getAlbums: (opts?: { offset?: number }) => getAlbums(opts),
        getLibraryGenres: vi.fn(async () => ({ genres: [{ genre: "rock", count: 4 }] })),
        getCoverArtUrl: (id: string) => `/cover/${id}`,
    },
}));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));

import { RuleBuilder } from "@/features/smart-playlists/components/RuleBuilder";
import { emptyGroup, newCondition, serializeRules } from "@/features/smart-playlists/rules";
import type { RuleCondition, RuleGroup } from "@/features/smart-playlists/types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const groups: RuleGroup[] = [];
function Harness({ initial }: { initial: RuleGroup }) {
    const [group, setGroup] = useState(initial);
    return (
        <RuleBuilder
            group={group}
            onChange={(next) => {
                groups.push(next);
                setGroup(next);
            }}
        />
    );
}

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

const show = (initial: RuleGroup) =>
    act(() =>
        root.render(
            <QueryClientProvider client={client}>
                <Harness initial={initial} />
            </QueryClientProvider>,
        ),
    );

const rows = () => [...container.querySelectorAll("li")];
const fieldSelects = () => [...container.querySelectorAll<HTMLSelectElement>('select[aria-label="field"]')];
const opSelects = () => [...container.querySelectorAll<HTMLSelectElement>('select[aria-label="operator"]')];
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const matchButtons = (scope: ParentNode = container) =>
    [...scope.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="match"] button')];

function choose(select: HTMLSelectElement, value: string) {
    const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    act(() => {
        setValue.call(select, value);
        select.dispatchEvent(new Event("change", { bubbles: true }));
    });
}

/** Types into a text or number input the way the user's keystrokes reach it. */
function type(input: HTMLInputElement, value: string) {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

beforeEach(() => {
    groups.length = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient();
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe("RuleBuilder", () => {
    it("shows one row per rule and only the operators the field allows", () => {
        show(emptyGroup("all", [newCondition("title")]));
        expect(rows()).toHaveLength(1);
        const options = () => opSelects()[0].querySelectorAll("option");

        choose(fieldSelects()[0], "title");
        expect([...options()].map((o) => o.textContent)).toContain("contains");
        expect([...options()].map((o) => o.textContent)).not.toContain("greater than");

        choose(fieldSelects()[0], "year");
        expect([...options()].map((o) => o.textContent)).toEqual(
            expect.arrayContaining(["greater than", "less than", "between"]),
        );
        expect([...options()].map((o) => o.textContent)).not.toContain("contains");
    });

    it("keeps a still-valid operator when the field changes and picks a valid one when it is not", () => {
        show(emptyGroup("all", [newCondition("title")]));
        choose(opSelects()[0], "isNot");
        choose(fieldSelects()[0], "genre");
        expect(opSelects()[0].value).toBe("isNot");

        choose(opSelects()[0], "contains");
        choose(fieldSelects()[0], "artistId");
        expect(opSelects()[0].value).toBe("is");
    });

    it("hides the value of an operator that takes none", () => {
        show(emptyGroup("all", [newCondition("title")]));
        expect(container.querySelector('input[aria-label="title"]')).not.toBeNull();
        choose(opSelects()[0], "isEmpty");
        expect(container.querySelector('input[aria-label="title"]')).toBeNull();
    });

    it("adds and removes conditions in place, without a dialog", () => {
        show(emptyGroup("all", [newCondition("title")]));
        act(() => button("add condition").click());
        expect(rows()).toHaveLength(2);
        expect(groups[groups.length - 1].children).toHaveLength(2);

        act(() => container.querySelectorAll<HTMLButtonElement>('button[aria-label="remove condition"]')[1].click());
        expect(rows()).toHaveLength(1);
        expect(groups[groups.length - 1].children).toHaveLength(1);
    });

    it("carries the AND/OR choice as the group's match", () => {
        show(emptyGroup("all", [newCondition("title")]));
        const [all, any] = matchButtons();
        expect(all.getAttribute("aria-pressed")).toBe("true");
        act(() => any.click());
        expect(groups[groups.length - 1]).toMatchObject({ kind: "group", match: "any" });
        expect(matchButtons()[1].getAttribute("aria-pressed")).toBe("true");
    });

    it("nests a group with its own match and its own removal", () => {
        show(emptyGroup("all", [newCondition("title")]));
        act(() => button("add group").click());

        const nested = matchButtons().length;
        expect(nested).toBe(4); // two matches (all, any) per group: the root's and the nested one's
        const added = groups[groups.length - 1];
        expect(added.children[1]).toMatchObject({ kind: "group", match: "all" });

        const anyInNested = matchButtons(container.querySelectorAll("li")[1])[1];
        act(() => anyInNested.click());
        const withNestedAny = groups[groups.length - 1];
        expect(withNestedAny.children[1]).toMatchObject({ kind: "group", match: "any" });

        act(() => button("remove group").click());
        expect(groups[groups.length - 1].children).toHaveLength(1);
        expect(groups[groups.length - 1].children[0].kind).toBe("rule");
    });

    it("sends trees the API shape carries: version 1 around the group", () => {
        show(emptyGroup("all", [newCondition("title")]));
        act(() => button("add condition").click());
        const tree = serializeRules(groups[groups.length - 1]);
        expect(tree.version).toBe(1);
        expect(tree.root.children).toHaveLength(2);
    });

    it("keeps a cleared number empty instead of storing a number that is not there", () => {
        show(emptyGroup("all", [{ kind: "rule", field: "year", op: "greater", value: 2000 }]));
        const year = container.querySelector<HTMLInputElement>('input[aria-label="year"]')!;
        type(year, "");
        expect((groups[groups.length - 1].children[0] as RuleCondition).value).toBe("");
        expect(year.value).toBe("");
    });

    it("keeps a cleared between end empty, not a number that is not there", () => {
        show(emptyGroup("all", [{ kind: "rule", field: "year", op: "between", value: [2000, 2001] }]));
        const to = container.querySelector<HTMLInputElement>('input[aria-label="year to"]')!;
        type(to, "");
        expect((groups[groups.length - 1].children[0] as RuleCondition).value).toEqual([2000, ""]);
        expect(to.value).toBe("");
    });

    it("reaches albums past the first page, so any album can be picked", async () => {
        const albums = Array.from({ length: 501 }, (_, i) => ({ id: `al${i}`, title: `Album ${i}` }));
        const offsets: number[] = [];
        getAlbums.mockImplementation(async (opts?: { offset?: number }) => {
            const offset = opts?.offset ?? 0;
            offsets.push(offset);
            return { albums: albums.slice(offset, offset + 500), total: albums.length, offset, limit: 500 };
        });
        show(emptyGroup("all", [{ kind: "rule", field: "albumId", op: "is", value: "al500" }]));
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });

        const input = container.querySelector<HTMLInputElement>('input[aria-label="album"]')!;
        act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
        const options = container.querySelectorAll('[role="option"]');
        expect(options).toHaveLength(501);
        expect(container.querySelector('[role="listbox"]')?.textContent).toContain("Album 500");
        expect(offsets).toContain(500);
    });
});

/**
 * The smart playlist form: the live result of the rules as they are edited (rows when songs match, its own words
 * when none do and when the check itself failed), saving as an explicit act that sends the documented body, and the
 * protection around edits that are not saved: cancel, a link out and a reload all ask first.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const preview = vi.fn();
const create = vi.fn();
const push = vi.fn();
const playTracks = vi.fn();

vi.mock("@/lib/api", () => ({
    api: {
        previewSmartPlaylist: (...a: unknown[]) => preview(...a),
        createSmartPlaylist: (...a: unknown[]) => create(...a),
        updateSmartPlaylist: vi.fn(),
        getArtists: vi.fn(async () => ({ artists: [{ id: "a1", name: "Radiohead" }], total: 1, offset: 0, limit: 50 })),
        getAlbums: vi.fn(async () => ({ albums: [], total: 0, offset: 0, limit: 500 })),
        getLibraryGenres: vi.fn(async () => ({ genres: [] })),
        getCoverArtUrl: (id: string) => `/cover/${id}`,
    },
}));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), info: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
vi.mock("@/lib/audio-context", () => ({
    useAudioControls: () => ({ playTracks, addToQueue: vi.fn(), pause: vi.fn(), resumeWithGesture: vi.fn() }),
    useAudioPlayback: () => ({ isPlaying: false }),
    useCurrentMedia: () => ({ currentTrack: null }),
    useQueueState: () => ({ currentQueueKey: null, currentQueueSource: null }),
}));

import { SmartPlaylistForm } from "@/features/smart-playlists/components/SmartPlaylistForm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const TRACK = {
    id: "t1",
    title: "Weird Fishes",
    displayTitle: null,
    duration: 318,
    album: { id: "al1", title: "In Rainbows", coverArt: "c1", artist: { id: "a1", name: "Radiohead" } },
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const onSaved = vi.fn();
const onCancel = vi.fn();

async function render() {
    await act(async () => {
        root.render(
            <QueryClientProvider client={client}>
                <a href="/elsewhere">elsewhere</a>
                <SmartPlaylistForm initial={null} onSaved={onSaved} onCancel={onCancel} />
            </QueryClientProvider>,
        );
    });
}

const q = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const byText = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;
const type = (input: HTMLElement, value: string) => {
    const field = input as HTMLInputElement | HTMLTextAreaElement;
    const setValue = Object.getOwnPropertyDescriptor(
        input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
        "value",
    )!.set!;
    act(() => {
        setValue.call(field, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
};
const click = (element: HTMLElement) =>
    act(async () => {
        element.click();
        // A leave continues from the popstate of its step back, which lands on a later task.
        await new Promise((resolve) => setTimeout(resolve, 25));
    });
/** Lets the preview's debounce and the query behind it run to their end, one turn at a time. */
const settle = async () => {
    for (let turn = 0; turn < 4; turn += 1) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 200));
        });
    }
};

beforeEach(() => {
    vi.clearAllMocks();
    preview.mockResolvedValue({ tracks: [TRACK], total: 1 });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe("SmartPlaylistForm", () => {
    it("shows the matching songs of the rules as they stand, and sends them wrapped with the version", async () => {
        await render();
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        await settle();
        expect(preview).toHaveBeenCalledWith({
            rules: expect.objectContaining({ version: 1, root: expect.objectContaining({ kind: "group" }) }),
            sortField: "dateAdded",
            sortDir: "desc",
            limit: 100,
        });
        expect(container.textContent).toContain("Weird Fishes");
        expect(container.textContent).toContain("1 song match");
    });

    it("waits for the rules to stop changing before asking again", async () => {
        await render();
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        expect(preview).not.toHaveBeenCalled();
        await settle();
        expect(preview).toHaveBeenCalledTimes(1);

        type(q<HTMLInputElement>('input[aria-label="title"]')!, "a moon shaped pool");
        expect(preview).toHaveBeenCalledTimes(1);
        await settle();
        expect(preview).toHaveBeenCalledTimes(2);
    });

    it("says nothing matches when the result is empty, never shows rows for it", async () => {
        preview.mockResolvedValue({ tracks: [], total: 0 });
        await render();
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        await settle();
        expect(container.textContent).toContain("no songs match these rules yet");
    });

    it("reports a failed check as its own error, not as no matches", async () => {
        preview.mockRejectedValue(new Error("400 invalid request"));
        await render();
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        await settle();
        expect(container.textContent).toContain("check these rules");
        expect(container.textContent).not.toContain("no songs match these rules yet");
    });

    it("saves only what the form holds, as one explicit act", async () => {
        create.mockResolvedValue({ id: "sp1", name: "late night" });
        await render();

        const save = () => q<HTMLButtonElement>('button[aria-label="create smart playlist"]')!;
        expect(save().disabled).toBe(true); // no name yet, and the starter rule has no value either
        type(q<HTMLInputElement>("#smart-playlist-name")!, "late night");
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        expect(save().disabled).toBe(false);

        await click(save());
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(create).toHaveBeenCalledWith({
            name: "late night",
            description: null,
            rules: { version: 1, root: expect.objectContaining({ kind: "group", match: "all" }) },
            sortField: "dateAdded",
            sortDir: "desc",
            limit: 100,
        });
        expect(onSaved).toHaveBeenCalled();
    });

    it("takes a limit above 500 and saves it as it stands", async () => {
        create.mockResolvedValue({ id: "sp1", name: "late night" });
        await render();
        type(q<HTMLInputElement>("#smart-playlist-name")!, "late night");
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        type(q<HTMLInputElement>("#smart-playlist-limit")!, "1200");

        await click(q<HTMLButtonElement>('button[aria-label="create smart playlist"]')!);
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(create).toHaveBeenCalledWith(expect.objectContaining({ limit: 1200 }));
    });

    it("saves an empty limit as no limit", async () => {
        create.mockResolvedValue({ id: "sp1", name: "late night" });
        await render();
        type(q<HTMLInputElement>("#smart-playlist-name")!, "late night");
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        type(q<HTMLInputElement>("#smart-playlist-limit")!, "40");
        type(q<HTMLInputElement>("#smart-playlist-limit")!, "");

        await click(q<HTMLButtonElement>('button[aria-label="create smart playlist"]')!);
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(create).toHaveBeenCalledWith(expect.objectContaining({ limit: null }));
    });

    it("holds a limit that is not whole, below 1, or past the storable range from being saved", async () => {
        await render();
        type(q<HTMLInputElement>("#smart-playlist-name")!, "late night");
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        const save = () => q<HTMLButtonElement>('button[aria-label="create smart playlist"]')!;

        type(q<HTMLInputElement>("#smart-playlist-limit")!, "0");
        expect(save().disabled).toBe(true);
        type(q<HTMLInputElement>("#smart-playlist-limit")!, "2.5");
        expect(save().disabled).toBe(true);
        // Past the stored column's integer range: a whole number of at least 1, but unsaveable.
        type(q<HTMLInputElement>("#smart-playlist-limit")!, "2147483648");
        expect(save().disabled).toBe(true);
    });

    it("plays a pressed preview row from the whole draft result, not just the window shown", async () => {
        const songs = Array.from({ length: 120 }, (_, i) => ({ ...TRACK, id: `t${i}`, title: `Song ${i}` }));
        preview.mockImplementation(async (body: { offset?: number; pageSize?: number }) => {
            const offset = body.offset ?? 0;
            const size = body.pageSize ?? 50;
            return { tracks: songs.slice(offset, offset + size), total: songs.length, offset, limit: size };
        });
        await render();
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        await settle();

        // The window shows 50 of the 120 matches; pressing a row queues every one of them.
        expect(container.textContent).toContain("showing 50 of 120");
        await click(q<HTMLButtonElement>('button[aria-label="play"]')!);
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });

        expect(playTracks).toHaveBeenCalledTimes(1);
        expect(playTracks.mock.calls[0][0]).toHaveLength(120);
        expect(playTracks.mock.calls[0][1]).toBe(0);
    });

    it("gathers the draft the rows were fetched with, never one still being typed", async () => {
        const songs = Array.from({ length: 120 }, (_, i) => ({ ...TRACK, id: `t${i}`, title: `Song ${i}` }));
        preview.mockImplementation(async (body: { offset?: number; pageSize?: number }) => {
            const offset = body.offset ?? 0;
            const size = body.pageSize ?? 50;
            return { tracks: songs.slice(offset, offset + size), total: songs.length, offset, limit: size };
        });
        await render();
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        await settle();

        // An edit the debounce has not settled yet: the rows on screen still show the previous result.
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen x");
        await click(q<HTMLButtonElement>('button[aria-label="play"]')!);
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });

        const gather = preview.mock.calls
            .map((call) => call[0] as { pageSize?: number; rules: { root: { children: Array<{ value?: unknown }> } } })
            .find((body) => body.pageSize === 500)!;
        expect(gather.rules.root.children[0].value).toBe("seventeen");
        expect(playTracks).toHaveBeenCalledTimes(1);
    });

    it("keeps a rule without its value from being saved", async () => {
        await render();
        type(q<HTMLInputElement>("#smart-playlist-name")!, "late night");
        // The starter rule's value is still blank, so the save stays closed.
        expect(q<HTMLButtonElement>('button[aria-label="create smart playlist"]')!.disabled).toBe(true);
    });

    it("asks before dropping unsaved edits on cancel, and keeps them on keep editing", async () => {
        await render();
        type(q<HTMLInputElement>("#smart-playlist-name")!, "late night");
        expect(container.textContent).toContain("unsaved changes");

        await click(q<HTMLButtonElement>('button[aria-label="cancel editing"]')!);
        expect(byText("discard")).toBeTruthy(); // the question is open
        await click(byText("keep editing"));
        expect(onCancel).not.toHaveBeenCalled();

        await click(q<HTMLButtonElement>('button[aria-label="cancel editing"]')!);
        await click(byText("discard"));
        expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("lets a cancel through at once when nothing is unsaved", async () => {
        await render();
        await click(q<HTMLButtonElement>('button[aria-label="cancel editing"]')!);
        expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("holds a link out until the edits are discarded, then follows it", async () => {
        await render();
        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");

        const link = q<HTMLAnchorElement>("a[href='/elsewhere']")!;
        await click(link);
        expect(push).not.toHaveBeenCalled();
        expect(byText("discard")).toBeTruthy();

        await click(byText("discard"));
        expect(push).toHaveBeenCalledWith("/elsewhere");
    });

    it("warns the browser about a reload while edits are unsaved", async () => {
        await render();
        const clean = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(clean);
        expect(clean.defaultPrevented).toBe(false);

        type(q<HTMLInputElement>('input[aria-label="title"]')!, "seventeen");
        const dirty = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(dirty);
        expect(dirty.defaultPrevented).toBe(true);
    });
});

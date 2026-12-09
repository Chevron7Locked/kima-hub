/**
 * The lock screen's position follows the song: it is pushed when the time moves (at most every 5 seconds), at once on
 * pause, on a seek and on a new song, and the lock-screen skip buttons seek from the position read at the press.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";

type Snap = { status: string };
type Handler = (data?: unknown) => void;

const seek = vi.fn();
const live = {
    time: 0,
    track: { id: "a", title: "a", duration: 200 } as { id: string; title: string; duration: number } | null,
    book: null as unknown,
    podcast: null as unknown,
    type: "track" as string | null,
};
const engine = { position: 0, duration: 200 };
const subscribers = new Set<(snap: Snap) => void>();
const engineHandlers = new Map<string, Set<Handler>>();
const controller = {
    subscribe: (fn: (snap: Snap) => void) => {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
    },
    on: (event: string, handler: Handler) => {
        if (!engineHandlers.has(event)) engineHandlers.set(event, new Set());
        engineHandlers.get(event)!.add(handler);
    },
    off: (event: string, handler: Handler) => engineHandlers.get(event)?.delete(handler),
    getDuration: () => engine.duration,
    getCurrentTime: () => engine.position,
    play: vi.fn(),
};

vi.mock("@/lib/audio-controller-context", () => ({ useAudioController: () => controller }));
vi.mock("@/lib/audio-state-context", () => ({
    useCurrentMedia: () => ({
        currentTrack: live.track,
        currentAudiobook: live.book,
        currentPodcast: live.podcast,
        playbackType: live.type,
    }),
}));
vi.mock("@/lib/audio-playback-context", () => ({ useCurrentTime: () => live.time }));
vi.mock("@/lib/audio-controls-context", () => ({
    useAudioControls: () => ({ next: vi.fn(), previous: vi.fn(), seek, pause: vi.fn() }),
}));
vi.mock("@/lib/api", () => ({ api: { getCoverArtUrl: (url: string, size?: number) => `${url}?s=${size}` } }));

import { useMediaSession } from "@/hooks/useMediaSession";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const setPositionState = vi.fn();
const actions = new Map<string, (details: unknown) => void>();
let clock = 1_000_000;

function Session() {
    useMediaSession();
    return null;
}

let root: Root;
let host: HTMLDivElement;
const render = () => act(async () => root.render(<Session />));
const advance = (ms: number) => { clock += ms; };

beforeEach(async () => {
    setPositionState.mockClear();
    seek.mockClear();
    subscribers.clear();
    engineHandlers.clear();
    actions.clear();
    live.time = 0;
    live.track = { id: "a", title: "a", duration: 200 };
    live.book = null;
    live.podcast = null;
    live.type = "track";
    engine.position = 0;
    engine.duration = 200;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    Object.defineProperty(navigator, "mediaSession", {
        configurable: true,
        value: {
            metadata: null,
            playbackState: "none",
            setPositionState,
            setActionHandler: (action: string, handler: ((details: unknown) => void) | null) => {
                if (handler) actions.set(action, handler);
                else actions.delete(action);
            },
        },
    });
    vi.stubGlobal("MediaMetadata", class { constructor(public init: unknown) {} });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await render();
    setPositionState.mockClear();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    act(() => root.unmount());
    host.remove();
});

describe("the lock-screen position", () => {
    it("follows the time, pushed at most every 5 seconds", async () => {
        advance(10_000);
        live.time = 30;
        await render();
        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 200, playbackRate: 1, position: 30 });

        setPositionState.mockClear();
        advance(1000);
        live.time = 31;
        await render();
        expect(setPositionState).not.toHaveBeenCalled();

        advance(5000);
        live.time = 36;
        await render();
        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 200, playbackRate: 1, position: 36 });
    });

    it("is pushed at once on pause, even just after a push", async () => {
        advance(10_000);
        live.time = 30;
        await render();
        setPositionState.mockClear();

        advance(500);
        engine.position = 30.5;
        await act(async () => subscribers.forEach((fn) => fn({ status: "paused" })));

        expect(setPositionState).toHaveBeenCalledWith({ duration: 200, playbackRate: 1, position: 30.5 });
    });

    it("is pushed at once on a seek", async () => {
        advance(10_000);
        live.time = 30;
        await render();
        setPositionState.mockClear();

        engine.position = 120;
        await act(async () => engineHandlers.get("seeked")?.forEach((handler) => handler()));

        expect(setPositionState).toHaveBeenCalledWith({ duration: 200, playbackRate: 1, position: 120 });
    });

    it("is pushed at once for a new song, with its duration, even just after a push", async () => {
        advance(10_000);
        live.time = 150;
        await render();
        setPositionState.mockClear();

        advance(500);
        live.track = { id: "b", title: "b", duration: 90 };
        live.time = 0;
        engine.duration = 0;
        await render();

        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 90, playbackRate: 1, position: 0 });
    });

    it("the lock-screen skip buttons seek from the time read at the press", async () => {
        live.time = 50;
        await render();
        actions.get("seekforward")?.({});
        live.time = 80;
        await render();
        actions.get("seekbackward")?.({ seekOffset: 15 });

        expect(seek.mock.calls).toEqual([[60], [65]]);
    });
});

describe("one position for every push", () => {
    it("a multi-file audiobook reads as book time and book length after a seek and on a tick", async () => {
        live.track = null;
        live.type = "audiobook";
        live.book = {
            id: "b", title: "b", author: "x", coverUrl: null, duration: 3000, trackOffset: 1000,
            tracks: [{ index: 0, startOffset: 0, duration: 1000 }, { index: 1, startOffset: 1000, duration: 2000 }],
        };
        engine.duration = 2000;
        advance(10_000);
        await render();
        setPositionState.mockClear();

        engine.position = 50;
        await act(async () => engineHandlers.get("seeked")?.forEach((handler) => handler()));
        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 3000, playbackRate: 1, position: 1050 });

        advance(6000);
        live.time = 1056;
        await render();
        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 3000, playbackRate: 1, position: 1056 });

        engine.position = 57;
        await act(async () => subscribers.forEach((fn) => fn({ status: "paused" })));
        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 3000, playbackRate: 1, position: 1057 });
    });

    it("a podcast reads the engine's length on a pause and on a tick, as the progress bar does", async () => {
        live.track = null;
        live.type = "podcast";
        live.podcast = { id: "p:e", title: "e", podcastTitle: "s", coverUrl: null, duration: 2000 };
        engine.duration = 1800;
        advance(10_000);
        live.time = 100;
        await render();
        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 1800, playbackRate: 1, position: 100 });

        engine.position = 101;
        await act(async () => subscribers.forEach((fn) => fn({ status: "paused" })));
        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 1800, playbackRate: 1, position: 101 });
    });
});

describe("a restored time", () => {
    it("is pushed at once when a saved audiobook position lands, even just after a push", async () => {
        live.track = null;
        live.type = "audiobook";
        live.book = { id: "b", title: "b", author: "x", coverUrl: null, duration: 3000 };
        engine.duration = 0;
        advance(10_000);
        await render();
        setPositionState.mockClear();

        advance(500);
        live.time = 1200;
        await render();

        expect(setPositionState).toHaveBeenLastCalledWith({ duration: 3000, playbackRate: 1, position: 1200 });
    });
});

describe("the lock-screen metadata", () => {
    const meta = () => (navigator.mediaSession.metadata as unknown as { init: Record<string, unknown> }).init;
    const sizes = () => (meta().artwork as { sizes: string; src: string }[]).map((a) => a.sizes);

    it("names a song, its artist and album, with a cover at every size", async () => {
        live.track = {
            id: "a",
            title: "file",
            displayTitle: "shown",
            artist: { name: "" },
            album: { title: "", coverArt: "art" },
            duration: 200,
        } as never;
        await render();

        expect(meta()).toMatchObject({ title: "shown", artist: "unknown artist", album: "unknown album" });
        expect(sizes()).toEqual(["96x96", "128x128", "192x192", "256x256", "384x384", "512x512"]);
        expect((meta().artwork as { src: string }[])[0].src).toContain("art?s=512");
    });

    it("names an audiobook and a podcast episode", async () => {
        live.track = null;
        live.type = "audiobook";
        live.book = { id: "b", title: "Book", author: "Author", narrator: "Reader", coverUrl: null, duration: 9 };
        await render();
        expect(meta()).toMatchObject({ title: "Book", artist: "Author", album: "narrated by Reader" });

        live.book = null;
        live.type = "podcast";
        live.podcast = { id: "p:e", title: "Episode", podcastTitle: "Show", coverUrl: null, duration: 5 };
        await render();
        expect(meta()).toMatchObject({ title: "Episode", artist: "Show", album: "podcast" });
    });

    it("is cleared when nothing is loaded", async () => {
        live.track = null;
        live.type = null;
        await render();
        expect(navigator.mediaSession.metadata).toBeNull();
    });
});

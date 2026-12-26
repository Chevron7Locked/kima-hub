/**
 * The player's wiring to the progress saves (the rules themselves are tested in progress-saves.test.ts): what it
 * sends for an audiobook and a podcast, and the progress events it announces. Real audio providers; the engine plays
 * nothing and the server's answer is the test's to give.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act, useEffect } from "react";

const server = vi.hoisted(() => ({
    /** Each entry answers one save, in order; once used up, saves succeed. */
    outcomes: [] as Array<"fail" | "ok" | "gone" | "refused" | "timeout" | "limited" | "expired">,
    saves: [] as Array<{ time: number; finished: boolean }>,
    /** The item each save in `saves` was for. */
    targets: [] as string[],
    /** Holds every save until it is let go (null: answered at once). */
    gate: null as Promise<void> | null,
}));

vi.mock("@/lib/api", async (importOriginal) => {
    const named: Record<string, unknown> = {
        getQueueLimit: async () => ({ maxQueueLength: 1000 }),
        getPlaybackState: async () => null,
        savePlaybackState: async () => ({}),
        clearPlaybackState: async () => ({}),
        getAudiobookStreamUrl: (id: string, index: number) => `/audiobooks/${id}/stream/${index}`,
        getAuthHeader: () => ({}),
        ensureFreshToken: async () => "refreshed",
        updateAudiobookProgress: async (id: string, time: number, _duration: number, finished: boolean) => {
            server.saves.push({ time, finished });
            server.targets.push(id);
            if (server.gate) await server.gate;
            const outcome = server.outcomes.shift();
            if (outcome === "fail") throw Object.assign(new Error("server error"), { status: 500 });
            if (outcome === "gone") throw Object.assign(new Error("not found"), { status: 404 });
            if (outcome === "refused") throw Object.assign(new Error("bad request"), { status: 400 });
            if (outcome === "timeout") throw Object.assign(new Error("timeout"), { status: 408 });
            if (outcome === "limited") throw Object.assign(new Error("slow down"), { status: 429 });
            if (outcome === "expired") throw Object.assign(new Error("session expired"), { status: 401 });
            return { success: true };
        },
        getPodcastEpisodeStreamUrl: (podcastId: string, episodeId: string) => `/podcasts/${podcastId}/${episodeId}`,
        getNextPodcastEpisode: async () => ({ episode: null, podcast: null }),
        updatePodcastEpisodeProgress: async (
            podcastId: string,
            episodeId: string,
            time: number,
            _duration: number | undefined,
            finished: boolean
        ) => {
            server.saves.push({ time, finished });
            server.targets.push(`${podcastId}:${episodeId}`);
            if (server.gate) await server.gate;
            const outcome = server.outcomes.shift();
            if (outcome === "fail") throw Object.assign(new Error("server error"), { status: 500 });
            if (outcome === "gone") throw Object.assign(new Error("not found"), { status: 404 });
            if (outcome === "refused") throw Object.assign(new Error("bad request"), { status: 400 });
            if (outcome === "timeout") throw Object.assign(new Error("timeout"), { status: 408 });
            if (outcome === "limited") throw Object.assign(new Error("slow down"), { status: 429 });
            if (outcome === "expired") throw Object.assign(new Error("session expired"), { status: 401 });
            return { progress: { isFinished: finished } };
        },
    };
    const api = new Proxy(named, { get: (target, key: string) => target[key] ?? (async () => null) });
    return { ...(await importOriginal<typeof import("@/lib/api")>()), api, getApiBaseUrl: () => "" };
});
vi.mock("@/hooks/usePlayReporting", () => ({ usePlayReporting: () => undefined }));
vi.mock("@/hooks/useLiveReporting", () => ({ upNext: () => [], useLiveReporting: () => undefined }));
vi.mock("@/lib/features-context", () => ({ useFeatures: () => ({ liveReporting: false }) }));

import { AudioControllerContext } from "@/lib/audio-controller-context";
import type { AudioController } from "@/lib/audio-controller";
import { AudioStateProvider, useCurrentMedia } from "@/lib/audio-state-context";
import { AudioPlaybackProvider } from "@/lib/audio-playback-context";
import { AudioControlsProvider, useAudioControls } from "@/lib/audio-controls-context";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const engine = {
    time: 0,
    ended: false,
    pendingSeek: null as number | null,
    /** Every status subscriber, in registration order: the engine notifies them all, in that order. */
    subscribers: [] as Array<(snap: { status: string }) => void>,
    load: vi.fn(),
    handlers: new Map<string, (data?: unknown) => void>(),
};

/** An engine that plays nothing: its position and whether it has ended are the test's to set. */
function fakeController(): AudioController {
    return {
        on: (event: string, handler: (data?: unknown) => void) => {
            if (!engine.handlers.has(event)) engine.handlers.set(event, handler);
        },
        off: () => undefined,
        subscribe: (handler: (snap: { status: string }) => void) => {
            engine.subscribers.push(handler);
            return () => {
                const at = engine.subscribers.indexOf(handler);
                if (at >= 0) engine.subscribers.splice(at, 1);
            };
        },
        load: engine.load,
        play: vi.fn(),
        pause: vi.fn(),
        seek: vi.fn(),
        setVolume: vi.fn(),
        setMuted: vi.fn(),
        notifyForeground: vi.fn(),
        clearExpectedNext: vi.fn(),
        getState: () => ({ currentSrc: null, volume: 1, isMuted: false }),
        isPlaying: () => false,
        hasEnded: () => engine.ended,
        get isTransitioning() {
            return engine.pendingSeek !== null;
        },
        getCurrentTime: () => engine.time,
        getDuration: () => 600,
        getSnapshot: () => ({ currentTime: engine.time, pendingSeek: engine.pendingSeek }),
    } as unknown as AudioController;
}

const probe = {} as { controls: ReturnType<typeof useAudioControls>; media: ReturnType<typeof useCurrentMedia> };
function Probe() {
    const controls = useAudioControls();
    const media = useCurrentMedia();
    useEffect(() => {
        probe.controls = controls;
        probe.media = media;
    });
    return null;
}

let container: HTMLDivElement;
let root: Root;
const settle = () =>
    act(async () => {
        await new Promise((r) => setTimeout(r, 0));
    });
/** The page going to the background: a normal save of the position. */
const background = async () => {
    await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });
    await settle();
};
const itemEnds = async () => {
    engine.ended = true;
    await act(async () => engine.handlers.get("ended")!());
    await settle();
};
/** The engine gave up on the stream: a terminal error, no retry left. */
const playbackFails = async () => {
    await act(async () => engine.handlers.get("error")?.({ code: 2 }));
    await settle();
};
/** The engine's status changed: every status subscriber is notified with the new status, in order. */
const statusChanges = async (status: string) => {
    await act(async () => {
        for (const subscriber of [...engine.subscribers]) subscriber({ status });
    });
    await settle();
};

beforeEach(async () => {
    server.outcomes = [];
    server.saves = [];
    server.targets = [];
    server.gate = null;
    engine.time = 0;
    engine.ended = false;
    engine.pendingSeek = null;
    engine.subscribers = [];
    engine.load.mockClear();
    engine.handlers.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
        root.render(
            <AudioControllerContext.Provider value={fakeController()}>
                <AudioStateProvider>
                    <AudioPlaybackProvider>
                        <AudioControlsProvider>
                            <Probe />
                        </AudioControlsProvider>
                    </AudioPlaybackProvider>
                </AudioStateProvider>
            </AudioControllerContext.Provider>
        );
    });
    await settle();
    const book = { id: "book", title: "Book", duration: 600, trackCount: 1 };
    await act(async () => probe.controls.playAudiobookAt(book as never, 0));
    await settle();
});

afterEach(() => {
    server.outcomes = [];
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const announced: Array<{ type: string; detail: Record<string, unknown> }> = [];
const listeners = (["podcast-progress-updated", "audiobook-progress-updated"] as const).map((type) => {
    const handler = (e: Event) => announced.push({ type, detail: (e as CustomEvent).detail });
    return { type, handler };
});
beforeEach(() => {
    announced.length = 0;
    for (const l of listeners) window.addEventListener(l.type, l.handler);
});
afterEach(() => {
    for (const l of listeners) window.removeEventListener(l.type, l.handler);
});

describe("saving audiobook progress", () => {
    it("sends the position again after its save failed, and once after it worked", async () => {
        engine.time = 100;
        server.outcomes = ["fail"];
        await background();
        await background();
        await background();
        expect(server.saves).toEqual([
            { time: 100, finished: false },
            { time: 100, finished: false },
        ]);
        expect(announced.filter((a) => a.type === "audiobook-progress-updated")).toHaveLength(1);
        expect(announced.find((a) => a.type === "audiobook-progress-updated")?.detail).toMatchObject({ audiobookId: "book" });
    });

    it("stops playing the book when its save is answered not found", async () => {
        engine.time = 100;
        server.outcomes = ["gone"];
        await background();
        expect(probe.media.currentAudiobook).toBeNull();
    });

    it("sends a finished save as finished when the book ends", async () => {
        engine.time = 600;
        await itemEnds();
        expect(server.saves).toEqual([{ time: 600, finished: true }]);
    });

    it("does not overwrite the saved place with zero when playback fails before it starts", async () => {
        engine.time = 0;
        await playbackFails();
        expect(server.saves).toEqual([]);
    });

    it("keeps the position a terminal error found after playback started", async () => {
        engine.time = 100;
        await playbackFails();
        expect(server.saves).toEqual([{ time: 100, finished: false }]);
    });

    it("a status save while a resume position is still pending does not overwrite the place with zero", async () => {
        engine.time = 0;
        engine.pendingSeek = 16635;
        await statusChanges("error");
        expect(server.saves).toEqual([]);
    });

    it("does not overwrite the saved place with zero when the terminal error reaches the status subscribers", async () => {
        engine.time = 0;
        // The engine's real order: the external "error" handler runs first (its own save skips zero),
        // then the status subscribers are notified of the terminal status. A zero-position element
        // must not send a save from either.
        await playbackFails();
        await statusChanges("error");
        expect(server.saves).toEqual([]);
    });

    it("keeps the position a terminal status error found after playback started", async () => {
        engine.time = 100;
        await statusChanges("error");
        expect(server.saves).toEqual([{ time: 100, finished: false }]);
    });

    it("after a 401 on the stream, reloads at the pending resume position", async () => {
        engine.time = 0;
        engine.pendingSeek = 16635;
        vi.stubGlobal("fetch", vi.fn(async () => ({ status: 401 })));

        await act(async () => engine.handlers.get("error")?.({ code: 4 }));
        await settle();
        await settle();

        expect(engine.load).toHaveBeenLastCalledWith("/audiobooks/book/stream/1", expect.objectContaining({
            autoplay: true,
            seekTo: 16635,
        }));
    });
});

describe("saving podcast progress", () => {
    const episode = { id: "show:episode", title: "Episode", podcastTitle: "Show", coverUrl: "", duration: 600 };

    beforeEach(async () => {
        await act(async () => probe.controls.playPodcast(episode as never));
        await settle();
        server.saves = [];
    });

    /** The progress each announcement carried. */
    const announcedProgress = () =>
        announced
            .filter((a) => a.type === "podcast-progress-updated")
            .map((a) => a.detail.progress as { currentTime: number; progress: number; isFinished: boolean });

    it("announces a finished episode as finished", async () => {
        engine.time = 600;
        await itemEnds();
        expect(announcedProgress()).toMatchObject([{ currentTime: 600, progress: 100, isFinished: true }]);
    });

    it("sends a failed finished save again once the next episode is playing, and announces it once", async () => {
        engine.time = 600;
        server.outcomes = ["fail"];
        await itemEnds();
        expect(announcedProgress()).toHaveLength(0);
        const next = { id: "show:next", title: "Next", podcastTitle: "Show", coverUrl: "", duration: 600 };
        await act(async () => probe.controls.playPodcast(next as never));
        await settle();
        engine.ended = false;
        engine.time = 50;
        await background();
        expect(server.targets).toEqual(["show:episode", "show:episode", "show:next"]);
        expect(announcedProgress().filter((p) => p.isFinished)).toMatchObject([
            { currentTime: 600, progress: 100, isFinished: true },
        ]);
    });
});

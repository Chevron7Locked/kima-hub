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
    track: { id: "a", title: "a", duration: 200 } as { id: string; title: string; duration: number },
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
        currentAudiobook: null,
        currentPodcast: null,
        playbackType: "track",
    }),
}));
vi.mock("@/lib/audio-playback-context", () => ({ useCurrentTime: () => live.time }));
vi.mock("@/lib/audio-controls-context", () => ({
    useAudioControls: () => ({ next: vi.fn(), previous: vi.fn(), seek, pause: vi.fn() }),
}));
vi.mock("@/lib/api", () => ({ api: { getCoverArtUrl: (url: string) => url } }));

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

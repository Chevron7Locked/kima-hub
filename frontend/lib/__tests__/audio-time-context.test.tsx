/**
 * The playing position ticks about 4 times a second, so it is read through its own hook: only what shows the time
 * re-renders on a tick. Everything that asks "is it playing" (or uses the controls) stays still, and the handlers that
 * need the time on demand read it without subscribing. The hooks run inside the real audio providers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act, useEffect } from "react";

vi.mock("@/lib/api", () => {
    const named: Record<string, unknown> = {
        getQueueLimit: async () => ({ maxQueueLength: 1000 }),
        getPlaybackState: async () => null,
        savePlaybackState: async () => ({}),
        clearPlaybackState: async () => ({}),
        getStreamUrl: (id: string) => `/stream/${id}`,
        getAuthHeader: () => ({}),
        ensureFreshToken: async () => undefined,
        prewarmTrack: async () => undefined,
    };
    const api = new Proxy(named, { get: (target, key: string) => target[key] ?? (async () => null) });
    return { api, getApiBaseUrl: () => "" };
});
vi.mock("@/hooks/usePlayReporting", () => ({ usePlayReporting: () => undefined }));
vi.mock("@/hooks/useLiveReporting", () => ({ upNext: () => [], useLiveReporting: () => undefined }));
vi.mock("@/lib/features-context", () => ({ useFeatures: () => ({ liveReporting: false }) }));

import { AudioControllerContext } from "@/lib/audio-controller-context";
import type { AudioController } from "@/lib/audio-controller";
import type { EngineSnapshot } from "@/lib/audio-engine-policy";
import { AudioStateProvider, type Track } from "@/lib/audio-state-context";
import { AudioPlaybackProvider, useAudioPlayback, useCurrentTime } from "@/lib/audio-playback-context";
import { AudioControlsProvider, useAudioControls } from "@/lib/audio-controls-context";
import { useAudio } from "@/lib/audio-hooks";
import { usePlayerControls, usePlayerState } from "@/hooks/usePlayerControls";
import { usePlayRow } from "@/hooks/usePlayRow";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Handler = (data: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
const subscribers = new Set<(snap: EngineSnapshot) => void>();
const seek = vi.fn();

function fakeController(): AudioController {
    const engine = {
        on: (event: string, handler: Handler) => {
            if (!handlers.has(event)) handlers.set(event, new Set());
            handlers.get(event)!.add(handler);
        },
        off: (event: string, handler: Handler) => handlers.get(event)?.delete(handler),
        subscribe: (fn: (snap: EngineSnapshot) => void) => {
            subscribers.add(fn);
            return () => subscribers.delete(fn);
        },
        load: vi.fn(),
        play: vi.fn(),
        pause: vi.fn(),
        seek,
        setVolume: vi.fn(),
        setMuted: vi.fn(),
        notifyForeground: vi.fn(),
        clearExpectedNext: vi.fn(),
        getState: () => ({ currentSrc: null, volume: 1, isMuted: false }),
        isPlaying: () => false,
        hasEnded: () => false,
        isTransitioning: () => false,
        getCurrentTime: () => 0,
        getDuration: () => 0,
    };
    return engine as unknown as AudioController;
}

// A seek or a new song holds engine ticks off for 300 ms; the clock moves past that before each tick.
let clock = 1_000_000;
const tick = (time: number) => {
    clock += 1000;
    handlers.get("timeupdate")?.forEach((handler) => handler({ time }));
};
const snapshot = (status: string) => subscribers.forEach((fn) => fn({ status } as EngineSnapshot));
const track = (id: string): Track =>
    ({ id, title: id, duration: 200, artist: { name: "Artist" }, album: { title: "Album" } }) as unknown as Track;

const renders = { time: 0, playing: 0, controls: 0, audio: 0, playerState: 0, playerControls: 0, playRow: 0 };
const seen = {
    time: -1,
    playback: {} as ReturnType<typeof useAudioPlayback>,
    controls: {} as ReturnType<typeof useAudioControls>,
    audio: {} as ReturnType<typeof useAudio>,
};

function TimeReader() {
    const value = useCurrentTime();
    useEffect(() => {
        seen.time = value;
        renders.time++;
    });
    return null;
}
function PlayingReader() {
    const value = useAudioPlayback();
    useEffect(() => {
        seen.playback = value;
        renders.playing++;
    });
    return null;
}
function ControlsReader() {
    const value = useAudioControls();
    useEffect(() => {
        seen.controls = value;
        renders.controls++;
    });
    return null;
}
function PlayerStateReader() {
    usePlayerState();
    useEffect(() => {
        renders.playerState++;
    });
    return null;
}
function PlayerControlsReader() {
    usePlayerControls();
    useEffect(() => {
        renders.playerControls++;
    });
    return null;
}
function PlayRowReader() {
    usePlayRow();
    useEffect(() => {
        renders.playRow++;
    });
    return null;
}
function AudioReader() {
    const value = useAudio();
    useEffect(() => {
        seen.audio = value;
        renders.audio++;
    });
    return null;
}

const SKIP_DEBOUNCE_MS = 200;
let container: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(async () => {
    localStorage.clear();
    handlers.clear();
    subscribers.clear();
    seek.mockClear();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
        root.render(
            <AudioControllerContext.Provider value={fakeController()}>
                <AudioStateProvider>
                    <AudioPlaybackProvider>
                        <AudioControlsProvider>
                            <TimeReader />
                            <PlayingReader />
                            <ControlsReader />
                            <AudioReader />
                            <PlayerStateReader />
                            <PlayerControlsReader />
                            <PlayRowReader />
                        </AudioControlsProvider>
                    </AudioPlaybackProvider>
                </AudioStateProvider>
            </AudioControllerContext.Provider>,
        );
    });
    await settle();
    for (const key of Object.keys(renders)) renders[key as keyof typeof renders] = 0;
});

afterEach(() => {
    vi.restoreAllMocks();
    act(() => root.unmount());
    container.remove();
});

describe("the playing position", () => {
    it("a time tick re-renders the time readers only, not the isPlaying, controls or useAudio readers", async () => {
        await act(async () => snapshot("playing"));
        await settle();
        const before = { ...renders };

        await act(async () => tick(1.25));
        await act(async () => tick(1.5));
        await settle();

        expect(seen.time).toBe(1.5);
        expect(renders.time - before.time).toBeGreaterThan(0);
        expect(renders.playing).toBe(before.playing);
        expect(renders.controls).toBe(before.controls);
        expect(renders.audio).toBe(before.audio);
        expect(renders.playerState).toBe(before.playerState);
        expect(renders.playRow).toBe(before.playRow);
    });

    it("a player that draws the clock still updates on a tick", async () => {
        const before = renders.playerControls;

        await act(async () => tick(2));
        await settle();

        expect(renders.playerControls).toBeGreaterThan(before);
    });

    it("isPlaying changes still reach the isPlaying and useAudio readers", async () => {
        await act(async () => snapshot("playing"));
        await settle();

        expect(seen.playback.isPlaying).toBe(true);
        expect(seen.audio.isPlaying).toBe(true);

        await act(async () => snapshot("paused"));
        await settle();

        expect(seen.playback.isPlaying).toBe(false);
        expect(seen.audio.isPlaying).toBe(false);
    });

    it("a handler reads the latest time on demand, and previous restarts a song played past 3 seconds", async () => {
        await act(async () => seen.controls.playTracks([track("a"), track("b")], 1));
        await settle();

        await act(async () => tick(10));
        await settle();
        expect(seen.playback.getCurrentTime()).toBe(10);

        await act(async () => seen.controls.previous());
        expect(seek).toHaveBeenCalledWith(0);
    });

    it("a seek moves the time readers to the target at once, and the engine's late tick does not pull it back", async () => {
        await act(async () => seen.controls.playTracks([track("a")], 0));
        await settle();
        await act(async () => tick(5));

        await act(async () => seen.controls.seek(120));
        await settle();
        expect(seen.time).toBe(120);

        clock += 100;
        await act(async () => handlers.get("timeupdate")?.forEach((handler) => handler({ time: 5.2 })));
        await settle();
        expect(seen.time).toBe(120);
    });

    it("quick skips add up from the time read when the first was pressed, and seek once", async () => {
        await act(async () => seen.controls.playTracks([track("a")], 0));
        await settle();
        await act(async () => tick(10));
        await settle();

        await act(async () => {
            seen.controls.skipForward(30);
            seen.controls.skipForward(30);
        });
        expect(seen.time).toBe(70);

        await act(async () => { await new Promise((r) => setTimeout(r, SKIP_DEBOUNCE_MS + 60)); });
        expect(seek).toHaveBeenCalledTimes(1);
        expect(seek).toHaveBeenCalledWith(70);
    });

    describe("a skip still waiting to seek", () => {
        const afterDebounce = () => act(async () => { await new Promise((r) => setTimeout(r, SKIP_DEBOUNCE_MS + 60)); });
        const startSkipOnFirstOfTwo = async () => {
            await act(async () => seen.controls.playTracks([track("a"), track("b")], 0));
            await settle();
            await act(async () => tick(10));
            await settle();
            await act(async () => seen.controls.skipForward(30));
            seek.mockClear();
        };

        it("is dropped when next moves to another song", async () => {
            await startSkipOnFirstOfTwo();
            await act(async () => seen.controls.next());
            await afterDebounce();
            expect(seek).not.toHaveBeenCalled();
        });

        it("is dropped when previous restarts the song", async () => {
            await startSkipOnFirstOfTwo();
            await act(async () => seen.controls.previous());
            await afterDebounce();
            expect(seek).not.toHaveBeenCalledWith(40);
            expect(seek).toHaveBeenCalledTimes(1);
        });

        it("is dropped when another song is played", async () => {
            await startSkipOnFirstOfTwo();
            await act(async () => seen.controls.playTrack(track("c")));
            await afterDebounce();
            expect(seek).not.toHaveBeenCalled();
        });

        it("is dropped when a new queue replaces the song", async () => {
            await startSkipOnFirstOfTwo();
            await act(async () => seen.controls.playTracks([track("d")], 0));
            await afterDebounce();
            expect(seek).not.toHaveBeenCalled();
        });

        it("is kept when next or previous has nothing to do, so the shown time and the engine agree", async () => {
            await act(async () => seen.controls.skipForward(30));
            await act(async () => { seen.controls.next(); seen.controls.previous(); });
            await afterDebounce();
            expect(seek).toHaveBeenCalledTimes(1);
            expect(seek).toHaveBeenCalledWith(30);
        });

        it("a skip pressed after the change starts from the new song's time", async () => {
            await startSkipOnFirstOfTwo();
            await act(async () => seen.controls.next());
            await act(async () => tick(5));
            await act(async () => seen.controls.skipForward(10));
            await afterDebounce();
            expect(seek).toHaveBeenCalledTimes(1);
            expect(seek).toHaveBeenCalledWith(15);
        });
    });
});

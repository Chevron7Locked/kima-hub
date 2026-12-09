/**
 * The arrow keys seek 10 seconds from the position at the moment of the press, read on demand from the playback
 * context, not from a value the hook re-renders for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";

const seek = vi.fn();
const live = { time: 0 };
const media: {
    currentTrack: { duration: number } | null;
    currentAudiobook: { duration: number } | null;
    currentPodcast: { duration: number } | null;
    playbackType: string;
} = { currentTrack: { duration: 200 }, currentAudiobook: null, currentPodcast: null, playbackType: "track" };

vi.mock("@/lib/tv-utils", () => ({ useIsTV: () => false }));
vi.mock("@/lib/audio-context", () => ({
    useAudio: () => ({
        isPlaying: false,
        resumeWithGesture: vi.fn(),
        pause: vi.fn(),
        next: vi.fn(),
        previous: vi.fn(),
        seek,
        setVolume: vi.fn(),
        volume: 1,
        toggleMute: vi.fn(),
        toggleShuffle: vi.fn(),
        ...media,
    }),
    useAudioPlayback: () => ({ getCurrentTime: () => live.time }),
}));

import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Shortcuts() {
    useKeyboardShortcuts();
    return null;
}

let root: Root;
let host: HTMLDivElement;
const press = (key: string) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key })); });

beforeEach(async () => {
    seek.mockClear();
    live.time = 0;
    Object.assign(media, { currentTrack: { duration: 200 }, currentPodcast: null, playbackType: "track" });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<Shortcuts />));
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

describe("keyboard seek", () => {
    it("the right arrow seeks 10 seconds past the position read at the press", async () => {
        live.time = 42;
        await press("ArrowRight");
        live.time = 60;
        await press("ArrowRight");
        expect(seek.mock.calls).toEqual([[52], [70]]);
    });

    it("the left arrow seeks 10 seconds back from the position read at the press", async () => {
        live.time = 42;
        await press("ArrowLeft");
        expect(seek).toHaveBeenCalledWith(32);
    });

    it("stays inside the song: not past its end, not before its start", async () => {
        live.time = 195;
        await press("ArrowRight");
        live.time = 4;
        await press("ArrowLeft");
        expect(seek.mock.calls).toEqual([[200], [0]]);
    });

    it("seeks a podcast by its own duration", async () => {
        Object.assign(media, { currentTrack: null, currentPodcast: { duration: 100 }, playbackType: "podcast" });
        await act(async () => root.render(<Shortcuts />));
        live.time = 95;
        await press("ArrowRight");
        expect(seek).toHaveBeenCalledWith(100);
    });
});

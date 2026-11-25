/**
 * The full-screen player's icon-only buttons each have an accessible name of their own, in lowercase: a title alone is
 * a tooltip, and a screen reader may skip it.
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

const controls = vi.hoisted(() => ({ playbackType: "track" as "track" | "podcast", repeatMode: "off" as "off" | "one" | "all" }));

vi.mock("@/hooks/usePlayerControls", () => ({
    usePlayerControls: () => ({
        currentTrack: { id: "t1" },
        currentAudiobook: null,
        currentPodcast: null,
        playbackType: controls.playbackType,
        isShuffle: false,
        repeatMode: controls.repeatMode,
        activeOperation: { type: "idle" },
        isPlaying: false,
        isBuffering: false,
        audioError: null,
        duration: 100,
        displayTime: 0,
        progress: 0,
        pause: vi.fn(),
        resumeWithGesture: vi.fn(),
        next: vi.fn(),
        previous: vi.fn(),
        closeOverlay: vi.fn(),
        seek: vi.fn(),
        skipForward: vi.fn(),
        skipBackward: vi.fn(),
        toggleShuffle: vi.fn(),
        toggleRepeat: vi.fn(),
    }),
}));
vi.mock("@/hooks/useMediaInfo", () => ({
    useMediaInfo: () => ({ title: "Song", subtitle: "Artist", coverUrl: null, artistLink: null, mediaLink: null, hasMedia: true }),
}));
vi.mock("@/hooks/useMediaQuery", () => ({ useIsMobile: () => true, useIsTablet: () => false }));
vi.mock("@/hooks/useLyricsToggle", () => ({ useLyricsToggle: () => ({ handleLyricsToggle: vi.fn(), isLyricsActive: false }) }));
vi.mock("@/features/stats/PlayCountLine", () => ({ PlayCountLine: () => null }));
vi.mock("@/components/player/SeekSlider", () => ({ SeekSlider: () => null }));
vi.mock("@/components/player/SleepTimer", () => ({ SleepTimer: () => null }));
vi.mock("@/components/player/VibeToggleButton", () => ({ VibeToggleButton: () => null }));
vi.mock("@/components/lyrics/LyricsView", () => ({ LyricsView: () => null }));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));

import { OverlayPlayer } from "@/components/player/OverlayPlayer";

const dom = mountHost();

const show = () => act(() => dom.root.render(<OverlayPlayer />));
const buttons = () => [...dom.host.querySelectorAll<HTMLButtonElement>("button")];
const nameOf = (button: HTMLButtonElement) => (button.getAttribute("aria-label") ?? button.textContent ?? "").trim();
const named = (name: string) => buttons().find((b) => b.getAttribute("aria-label") === name);

describe("overlay player accessible names", () => {
    it("name the music controls", () => {
        controls.playbackType = "track";
        show();
        expect(named("previous")).toBeDefined();
        expect(named("next track")).toBeDefined();
        expect(named("shuffle")).toBeDefined();
        expect(named("repeat off")).toBeDefined();
        expect(named("toggle lyrics")).toBeDefined();
    });

    it("name the thirty-second skips and the switched-off previous button for a podcast", () => {
        controls.playbackType = "podcast";
        show();
        expect(named("rewind 30 seconds")).toBeDefined();
        expect(named("forward 30 seconds")).toBeDefined();
        const previous = named("previous")!;
        expect(previous.disabled).toBe(true);
        expect(named("next episode")).toBeDefined();
    });

    it("give the repeat button the name of its current mode", () => {
        controls.playbackType = "track";
        controls.repeatMode = "all";
        show();
        expect(named("repeat all")).toBeDefined();
        controls.repeatMode = "one";
        show();
        expect(named("repeat one")).toBeDefined();
        controls.repeatMode = "off";
    });

    it("leave no button without a name, or with a capital in it", () => {
        for (const playbackType of ["track", "podcast"] as const) {
            controls.playbackType = playbackType;
            show();
            const names = buttons().map(nameOf);
            expect(names.every((name) => name !== "")).toBe(true);
            expect(names.filter((name) => name !== name.toLowerCase())).toEqual([]);
        }
    });
});

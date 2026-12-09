/** The vibe panel's now-playing tab says what the shared now-playing mapper says: the same title, artist and cover. */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const media = { currentTrack: null as unknown, currentAudiobook: null, currentPodcast: null, playbackType: "track" };
const getCoverArtUrl = vi.fn((id: string, size?: number) => `/cover/${id}/${size}`);

vi.mock("next/link", () => ({
    default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock("@/lib/audio-state-context", () => ({
    useCurrentMedia: () => media,
    useQueueState: () => ({ queue: [], currentIndex: 0 }),
}));
vi.mock("@/lib/audio-playback-context", () => ({ useAudioPlayback: () => ({ isPlaying: false }) }));
vi.mock("@/lib/audio-controls-context", () => ({ useAudioControls: () => ({}) }));
vi.mock("@/hooks/useMediaInfo", () => ({ useMediaInfo: () => ({}) }));
vi.mock("@/lib/api", () => ({
    api: { getCoverArtUrl: (id: string, size?: number) => getCoverArtUrl(id, size), getArtist: vi.fn() },
}));
vi.mock("@/components/ui/CachedImage", () => ({
    CachedImage: ({ src }: { src: string }) => <span data-testid="cover" data-src={src} />,
}));
vi.mock("@/components/ui/MediaActionBar", () => ({ PlayDisc: () => null }));

import { NowPlayingTab } from "@/features/vibe/tabs/NowPlayingTab";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

describe("the vibe now-playing tab", () => {
    it("names a song with no artist the way every other surface does, with a 200px cover", async () => {
        media.currentTrack = { id: "t", title: "Song", artist: { id: "a", name: "" }, album: { title: "Rec", coverArt: "art" }, duration: 100 };
        host = document.createElement("div");
        document.body.appendChild(host);
        root = createRoot(host);
        await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><NowPlayingTab /></QueryClientProvider>));
        const lines = [...host.querySelectorAll("p")].map((p) => p.textContent);
        expect(lines.slice(0, 3)).toEqual(["Song", "unknown artist", "Rec"]);
        expect(host.querySelector('[data-testid="cover"]')?.getAttribute("data-src")).toBe("/cover/art/200");
    });
});

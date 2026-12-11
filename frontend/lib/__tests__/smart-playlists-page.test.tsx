/**
 * The smart playlists page: with none saved it is an empty state whose one action starts the first one, and with
 * saved ones it lists them, each card marked as smart so a rule-driven list is told from a playlist.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getSmartPlaylists = vi.fn();
const push = vi.fn();

vi.mock("@/lib/api", () => ({
    api: {
        getSmartPlaylists: (...a: unknown[]) => getSmartPlaylists(...a),
        getSmartPlaylistItems: vi.fn(async () => ({ tracks: [], total: 0, offset: 0, limit: 500 })),
        getCoverArtUrl: (id: string) => `/cover/${id}`,
    },
}));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), info: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
vi.mock("@/lib/audio-context", () => ({
    useAudioControls: () => ({ playTracks: vi.fn(), addToQueue: vi.fn(), pause: vi.fn(), resumeWithGesture: vi.fn() }),
    useAudioPlayback: () => ({ isPlaying: false }),
    useCurrentMedia: () => ({ currentTrack: null }),
    useQueueState: () => ({ currentQueueKey: null, currentQueueSource: null }),
}));

import SmartPlaylistsPage from "@/app/smart-playlists/page";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const PLAYLIST = {
    id: "sp1",
    name: "late night",
    description: null,
    rules: { version: 1, root: { kind: "group", match: "all", children: [] } },
    sortField: "dateAdded",
    sortDir: "desc",
    limit: 100,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

async function render() {
    await act(async () => {
        root.render(
            <QueryClientProvider client={client}>
                <SmartPlaylistsPage />
            </QueryClientProvider>,
        );
    });
    // One turn for the list query's answer to land.
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
    });
}

const byText = (text: string) =>
    [...document.querySelectorAll<HTMLElement>("button, a")].find((el) => el.textContent?.trim() === text)!;

beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe("SmartPlaylistsPage", () => {
    it("offers the way in to the first smart playlist when there are none", async () => {
        getSmartPlaylists.mockResolvedValue([]);
        await render();
        expect(container.textContent).toContain("no smart playlists yet");

        const action = byText("make your first smart playlist");
        expect(action).toBeTruthy();
        await act(async () => action.click());
        expect(push).toHaveBeenCalledWith("/smart-playlists/new");
    });

    it("lists the saved ones, each marked as smart", async () => {
        getSmartPlaylists.mockResolvedValue([PLAYLIST, { ...PLAYLIST, id: "sp2", name: "morning" }]);
        await render();
        expect(container.textContent).toContain("late night");
        expect(container.textContent).toContain("morning");
        expect(container.querySelectorAll("a[href='/smart-playlists/sp1']").length).toBeGreaterThan(0);
        expect(container.textContent).toContain("smart");
    });
});

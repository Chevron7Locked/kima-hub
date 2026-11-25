// The audiobooks, podcasts and playlist pages each have a refresh or retry control that works for a while. While it
// works the control shows the shared spinner, stays disabled and keeps its label; when it settles it is plain again.
// The real pages are rendered; the server, the player and the router are stand-ins. The spinner is told apart by the
// gradient the shared component draws.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("next/link", () => ({
    default: ({ children, href, ...rest }: { children?: React.ReactNode; href: string; [k: string]: unknown }) =>
        React.createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
    useParams: () => ({ id: "p-1" }),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
    usePathname: () => "/",
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true, user: { id: "u-1" } }) }));
vi.mock("@/lib/audio-context", () => ({
    useCurrentMedia: () => ({ currentTrack: null, currentAudiobook: null }),
    useQueueState: () => ({ currentQueueKey: null }),
    useAudioPlayback: () => ({ isPlaying: false }),
    useAudioControls: () => ({ playTracks: vi.fn(), addToQueue: vi.fn(), pause: vi.fn(), resumeWithGesture: vi.fn() }),
}));
vi.mock("@/hooks/usePreview", () => ({ usePreview: () => ({ toggle: vi.fn(), previewId: null }) }));
vi.mock("@/features/podcast/components/PodcastSearch", () => ({ PodcastSearch: () => null }));
vi.mock("@/features/podcast/components/PodcastShelf", () => ({ PodcastShelf: () => null }));
vi.mock("@/features/podcast/components/ListeningShelf", () => ({ ListeningShelf: () => null }));
vi.mock("@/features/podcast/components/NewEpisodes", () => ({ NewEpisodes: () => null }));
vi.mock("@/features/podcast/components/CategoryShelf", () => ({ CategoryShelf: () => null }));

// One held reply per call, released by the test, so a page can be looked at mid-work.
const held: Array<() => void> = [];
const hold = <T,>(value: T) => new Promise<T>((resolve) => held.push(() => resolve(value)));
const release = async () => {
    await act(async () => {
        held.splice(0).forEach((go) => go());
    });
};

const book = { id: "b1", title: "Dune", author: "Frank Herbert", coverUrl: null, genres: [], progress: null };
vi.mock("@/hooks/useQueries", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/hooks/useQueries")>();
    return {
        ...actual,
        useAudiobooksQuery: () => ({ data: [book], isLoading: false, error: null, refetch: vi.fn() }),
        usePodcastsQuery: () => ({
            data: [{ id: "s1", title: "A Show", author: "Someone", coverUrl: null, episodeCount: 3 }],
            isLoading: false,
        }),
        usePodcastListeningQuery: () => ({ data: { inProgress: [], newEpisodes: [] } }),
        usePodcastsForYouQuery: () => ({ data: [] }),
        usePodcastCategoriesQuery: () => ({ data: [] }),
        usePodcastChartQuery: () => ({ data: [] }),
    };
});

vi.mock("@/lib/api", () => ({
    api: {
        post: () => hold({ success: true, result: { synced: 1, failed: 0, skipped: 0, errors: [] } }),
        refreshAllPodcasts: () => hold({}),
        createNotification: async () => ({}),
        retryAllPendingTracks: () => hold({ success: true, queued: 0, message: "" }),
        getPlaylist: async () => ({
            id: "p-1",
            name: "Mine",
            isOwner: true,
            isPublic: false,
            isHidden: false,
            items: [],
            pendingCount: 2,
            pendingTracks: [
                { id: "x1", type: "pending", sort: 1, pending: { id: "x1", artist: "A", title: "T1", album: "Al", previewUrl: null } },
                { id: "x2", type: "pending", sort: 2, pending: { id: "x2", artist: "A", title: "T2", album: "Al", previewUrl: null } },
            ],
        }),
        getPublicConfig: async () => ({ publicUrl: "", canAcquire: true }),
    },
    getApiBaseUrl: () => "",
}));

import AudiobooksPage from "@/app/audiobooks/page";
import PodcastsPage from "@/app/podcasts/page";
import PlaylistPage from "@/app/playlist/[id]/page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
    held.length = 0;
});
afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
});

async function open(page: React.ReactNode) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root!.render(<QueryClientProvider client={client}>{page}</QueryClientProvider>));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
}

const sharedSpinner = (scope: ParentNode) => scope.querySelector('svg linearGradient[id^="spinnerGrad"]');
const buttonNamed = (name: RegExp) =>
    Array.from(container.querySelectorAll("button")).find((b) => name.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))!;

describe("the audiobooks page's sync button", () => {
    it("shows the shared spinner and 'syncing...' while it syncs, then is plain again", async () => {
        await open(<AudiobooksPage />);
        const button = buttonNamed(/^sync$/i);
        expect(button.disabled).toBe(false);
        expect(sharedSpinner(button)).toBeNull();

        await act(async () => button.click());
        expect(button.disabled).toBe(true);
        expect(button.textContent).toMatch(/syncing/i);
        expect(sharedSpinner(button)).not.toBeNull();

        await release();
        expect(button.disabled).toBe(false);
        expect(button.textContent).toMatch(/sync/i);
        expect(sharedSpinner(button)).toBeNull();
    });
});

describe("the podcasts page's check-for-new-episodes button", () => {
    it("shows the shared spinner and 'checking' while it checks, then is plain again", async () => {
        await open(<PodcastsPage />);
        const button = buttonNamed(/check every show for new episodes/);
        expect(button.disabled).toBe(false);
        expect(sharedSpinner(button)).toBeNull();

        await act(async () => button.click());
        expect(button.disabled).toBe(true);
        expect(button.getAttribute("aria-label")).toBe("checking every show for new episodes");
        expect(sharedSpinner(button)).not.toBeNull();

        await release();
        expect(button.disabled).toBe(false);
        expect(sharedSpinner(button)).toBeNull();
    });
});

describe("the playlist page's retry all button", () => {
    it("shows the shared spinner while it retries, then is plain again", async () => {
        await open(<PlaylistPage />);
        const button = buttonNamed(/retry all/i);
        expect(button.disabled).toBe(false);
        expect(sharedSpinner(button)).toBeNull();

        await act(async () => button.click());
        expect(button.disabled).toBe(true);
        expect(button.textContent).toContain("Retry All");
        expect(sharedSpinner(button)).not.toBeNull();

        await release();
        expect(button.disabled).toBe(false);
        expect(sharedSpinner(button)).toBeNull();
    });
});

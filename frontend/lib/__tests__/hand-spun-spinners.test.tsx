// A control that is working shows the shared spinner in place of its icon: the sync buttons (top bar, phone menu, TV
// header), the failed-download retry, and the refresh-mixes buttons on the home page and the sidebar. When idle it
// shows its own icon and nothing spins. The shared spinner is told apart by the gradient it draws.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const state = {
    syncing: false,
    activeDownloads: false,
    refreshingMixes: false,
    retryPending: null as Promise<unknown> | null,
};

vi.mock("next/navigation", () => ({
    usePathname: () => "/",
    useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {} }),
    useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
    default: ({ href, children, prefetch: _p, ...rest }: { href: string; children: React.ReactNode; prefetch?: boolean }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));
vi.mock("@/hooks/useLibrarySync", () => ({
    useLibrarySync: () => ({ sync: async () => true, syncing: state.syncing }),
}));
vi.mock("@/lib/download-context", () => ({
    useDownloadContext: () => ({
        pendingDownloads: [],
        downloadStatus: { hasActiveDownloads: state.activeDownloads, activeDownloads: [] },
    }),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ logout: async () => {}, isAuthenticated: false, user: { username: "kev", role: "user" } }) }));
vi.mock("@/hooks/useMediaQuery", () => ({ useIsMobile: () => false, useIsTablet: () => false }));
vi.mock("@/components/whats-new/useVersionChip", () => ({ useVersionChip: () => ({ openCount: 0, update: null, label: "what is new", title: "what is new" }) }));
vi.mock("@/components/whats-new/WhatsNewGate", () => ({ openWhatsNewOrChangelog: () => {} }));
vi.mock("@/components/layout/ActivityPanel", () => ({ ActivityPanelToggle: () => null }));
vi.mock("@/components/layout/SearchField", () => ({ SearchField: () => null }));
vi.mock("@/lib/audio-context", () => ({
    useAudio: () => ({
        currentTrack: null,
        currentAudiobook: null,
        currentPodcast: null,
        playbackType: null,
        isPlaying: false,
        duration: 0,
        isShuffle: false,
        repeatMode: "off",
        pause: () => {},
        resumeWithGesture: () => {},
        next: () => {},
        previous: () => {},
        toggleShuffle: () => {},
        toggleRepeat: () => {},
        seek: () => {},
    }),
    useCurrentTime: () => 0,
}));
vi.mock("@/hooks/useTVNavigation", () => ({
    useTVNavigation: () => ({ containerRef: { current: null }, focusFirstCard: () => {}, handleKeyDown: () => {} }),
}));
vi.mock("@/hooks/useNotifications", () => ({
    useDownloadHistory: () => ({
        isLoading: false,
        history: [
            {
                id: "d1",
                subject: "Thriller",
                type: "album",
                targetMbid: "x",
                status: "failed",
                error: "no source",
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
            },
        ],
    }),
}));
vi.mock("@/lib/api", () => ({
    api: {
        retryFailedDownload: () => state.retryPending ?? Promise.resolve({ success: true }),
        clearDownloadFromHistory: async () => {},
        clearAllDownloadHistory: async () => {},
        getCoverArtUrl: () => "",
        getSmartPlaylists: async () => [],
        request: async () => ({}),
    },
}));
vi.mock("@/hooks/useQueries", () => ({
    usePublicConfig: () => ({ canAcquire: true }),
    queryKeys: { smartPlaylists: () => ["smart-playlists"] },
    useMixesQuery: () => ({ data: [], isLoading: false, isError: true, refetch: () => {} }),
    useRefreshMixesMutation: () => ({ mutate: () => {}, isPending: state.refreshingMixes }),
}));
vi.mock("@/lib/playlist-create", () => ({ usePlaylistCreate: () => ({ create: async () => {} }) }));
vi.mock("@/lib/features-context", () => ({ useFeatures: () => ({ audiobookshelfEnabled: false }) }));
vi.mock("@/features/home/hooks/useHomeData", () => ({
    useHomeData: () => ({
        recentlyListened: [],
        recentlyAdded: [],
        recommended: [],
        mixes: [],
        popularArtists: [],
        popularPodcasts: [],
        recentAudiobooks: [],
        featuredPlaylists: [],
        sectionLoading: { mixes: true },
        isRefreshingMixes: state.refreshingMixes,
        isBrowseLoading: false,
        handleRefreshMixes: () => {},
    }),
}));
vi.mock("@/features/home/components/HomeHero", () => ({ HomeHero: () => null }));
vi.mock("@/features/home/components/ContinueListening", () => ({ ContinueListening: () => null }));
vi.mock("@/features/home/components/ArtistsGrid", () => ({ ArtistsGrid: () => null, PopularArtistsGrid: () => null }));
vi.mock("@/features/home/components/MixesGrid", () => ({ MixesGrid: () => null }));
vi.mock("@/features/home/components/AudiobooksGrid", () => ({ AudiobooksGrid: () => null }));
vi.mock("@/features/home/components/FeaturedPlaylistsGrid", () => ({
    FeaturedPlaylistsGrid: () => null,
    FeaturedPlaylistsSkeleton: () => null,
}));
vi.mock("@/features/home/components/LibraryRadioStations", () => ({ LibraryRadioStations: () => null }));
vi.mock("@/features/podcast/components/PodcastShelf", () => ({ PodcastShelf: () => null, PodcastShelfPlaceholder: () => null }));
vi.mock("@/components/MoodMixer", () => ({ MoodMixer: () => null }));

import { TopBar } from "@/components/layout/TopBar";
import { MobileSidebar } from "@/components/layout/MobileSidebar";
import { TVLayout } from "@/components/layout/TVLayout";
import { HistoryTab } from "@/components/activity/HistoryTab";
import { Sidebar } from "@/components/layout/Sidebar";
import HomePage from "@/app/page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
    state.syncing = false;
    state.activeDownloads = false;
    state.refreshingMixes = false;
    state.retryPending = null;
});
afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
});

function draw(node: React.ReactNode) {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() => root!.render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>));
}

const sharedSpinner = (scope: ParentNode) => scope.querySelector('svg linearGradient[id^="spinnerGrad"]');
const handSpunIcons = (scope: ParentNode) =>
    Array.from(scope.querySelectorAll("svg.animate-spin")).filter((svg) => !svg.querySelector("linearGradient"));
const control = (find: (el: HTMLButtonElement) => boolean) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(find)!;

describe("the top bar's sync library button", () => {
    const syncButton = () => control((b) => b.title.includes("library"));

    it("shows its icon and nothing spins when idle", () => {
        draw(<TopBar />);
        expect(sharedSpinner(syncButton())).toBeNull();
        expect(handSpunIcons(syncButton())).toHaveLength(0);
    });

    it("shows the shared spinner during a scan", () => {
        state.syncing = true;
        draw(<TopBar />);
        expect(sharedSpinner(syncButton())).not.toBeNull();
        expect(handSpunIcons(syncButton())).toHaveLength(0);
    });

    it("shows the shared spinner while downloads run", () => {
        state.activeDownloads = true;
        draw(<TopBar />);
        expect(sharedSpinner(container)).not.toBeNull();
        expect(handSpunIcons(container)).toHaveLength(0);
    });
});

describe("the phone menu's sync library row", () => {
    const row = () => control((b) => /sync/.test(b.textContent ?? ""));

    it("shows its icon and nothing spins when idle", () => {
        draw(<MobileSidebar isOpen onClose={() => {}} />);
        expect(row().textContent).toContain("sync library");
        expect(sharedSpinner(row())).toBeNull();
        expect(handSpunIcons(row())).toHaveLength(0);
    });

    it("shows the shared spinner and keeps its label while syncing", () => {
        state.syncing = true;
        draw(<MobileSidebar isOpen onClose={() => {}} />);
        expect(row().disabled).toBe(true);
        expect(sharedSpinner(row())).not.toBeNull();
        expect(handSpunIcons(row())).toHaveLength(0);
    });
});

describe("the TV header's sync button", () => {
    const button = () => control((b) => b.title === "sync library");

    it("shows its icon and nothing spins when idle", () => {
        draw(
            <TVLayout>
                <div />
            </TVLayout>,
        );
        expect(sharedSpinner(button())).toBeNull();
        expect(handSpunIcons(button())).toHaveLength(0);
    });

    it("shows the shared spinner while syncing", () => {
        state.syncing = true;
        draw(
            <TVLayout>
                <div />
            </TVLayout>,
        );
        expect(button().disabled).toBe(true);
        expect(sharedSpinner(button())).not.toBeNull();
        expect(handSpunIcons(button())).toHaveLength(0);
    });
});

describe("the failed-download retry button in history", () => {
    const retry = () => control((b) => b.getAttribute("aria-label") === "retry Thriller");

    it("shows its icon and nothing spins when idle", () => {
        draw(<HistoryTab />);
        expect(sharedSpinner(retry())).toBeNull();
        expect(handSpunIcons(retry())).toHaveLength(0);
    });

    it("shows the shared spinner while the retry runs", async () => {
        state.retryPending = new Promise(() => {});
        draw(<HistoryTab />);
        await act(async () => retry().click());
        expect(retry().disabled).toBe(true);
        expect(sharedSpinner(retry())).not.toBeNull();
        expect(handSpunIcons(retry())).toHaveLength(0);
    });
});

describe("the home page's refresh mixes button", () => {
    const refresh = () => control((b) => /refresh(ing)? mixes/.test(b.getAttribute("aria-label") ?? ""));

    it("shows its icon and nothing spins when idle", () => {
        draw(<HomePage />);
        expect(sharedSpinner(refresh())).toBeNull();
        expect(handSpunIcons(refresh())).toHaveLength(0);
    });

    it("shows the shared spinner and is disabled while it refreshes", () => {
        state.refreshingMixes = true;
        draw(<HomePage />);
        expect(refresh().disabled).toBe(true);
        expect(sharedSpinner(refresh())).not.toBeNull();
        expect(handSpunIcons(refresh())).toHaveLength(0);
    });
});

describe("the sidebar's refresh today's mixes button", () => {
    const refresh = () => control((b) => b.getAttribute("aria-label") === "refresh today's mixes");

    it("shows its icon and nothing spins when idle", () => {
        draw(<Sidebar />);
        expect(sharedSpinner(refresh())).toBeNull();
        expect(handSpunIcons(refresh())).toHaveLength(0);
    });

    it("shows the shared spinner and is disabled while it refreshes", () => {
        state.refreshingMixes = true;
        draw(<Sidebar />);
        expect(refresh().disabled).toBe(true);
        expect(sharedSpinner(refresh())).not.toBeNull();
        expect(handSpunIcons(refresh())).toHaveLength(0);
    });
});

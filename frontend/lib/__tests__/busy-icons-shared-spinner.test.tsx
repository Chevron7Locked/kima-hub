// A control or panel that is busy shows the shared spinner, hidden from screen readers, and nothing else spins.
// The shared spinner is told apart by the gradient it draws; a hand-spun icon is an animate-spin svg without one.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { Play } from "lucide-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const vibe = { loading: false };
const lyrics = { isLoading: true };
const downloads = { isLoading: true };

const never = () => new Promise<never>(() => {});
const api = vi.hoisted(() => ({
    getMoodBucketPresets: vi.fn(),
    getMoodBucketMix: vi.fn(),
    saveMoodBucketMix: vi.fn(),
    clearDiscoverPlaylist: vi.fn(),
    updateDiscoverConfig: vi.fn(),
    deleteDownload: vi.fn(),
    getMoodMixReleaseState: vi.fn(),
    saveMoodMixAsPlaylist: vi.fn(),
    decideMoodMixes: vi.fn(),
    wipeAndRerunEnrichment: vi.fn(),
    getAnalysisTogether: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
}));

vi.mock("next/link", () => ({
    default: ({ href, children, prefetch: _p, ...rest }: { href: string; children: React.ReactNode; prefetch?: boolean }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
vi.mock("@/lib/audio-state-context", () => ({ useActiveOperation: () => ({ type: "idle" }) }));
vi.mock("@/lib/features-context", () => ({ useFeatures: () => ({ vibeEmbeddings: true, loading: false }) }));
vi.mock("@/lib/api", () => ({ api, answeredByKima: () => false }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true }) }));
vi.mock("@/lib/audio-controls-context", () => ({ useAudioControls: () => ({ playTracks: () => {} }) }));
vi.mock("@/hooks/useLyricsSync", () => ({
    useLyricsSync: () => ({
        lines: [],
        activeIndex: -1,
        isLoading: lyrics.isLoading,
        hasLyrics: false,
        isSynced: false,
        plainLyrics: null,
        source: null,
    }),
}));
vi.mock("@/hooks/useNotifications", () => ({
    useActiveDownloads: () => ({
        isLoading: downloads.isLoading,
        refetch: () => {},
        downloads: [{ id: "d1", subject: "Thriller", type: "album", status: "downloading", createdAt: "2026-01-01T00:00:00Z" }],
    }),
}));
vi.mock("@/hooks/useVibeToggle", () => ({
    useVibeToggle: () => ({ handleVibeToggle: () => {}, isVibeLoading: vibe.loading }),
}));

import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { InlineStatus } from "@/components/ui/InlineStatus";
import { ChoiceButton } from "@/components/whats-new/ChoiceButton";
import { TileCard } from "@/components/cards/TileCard";
import { MediaCard } from "@/components/cards/MediaCard";
import { PlayPauseButton } from "@/components/player/PlayPauseButton";
import { VibeToggleButton } from "@/components/player/VibeToggleButton";
import { MoodMixer } from "@/components/MoodMixer";
import { DiscoverSettingsTab } from "@/components/activity/DiscoverSettingsTab";
import { ImportsTab } from "@/components/activity/ImportsTab";
import { ActiveDownloadsTab } from "@/components/activity/ActiveDownloadsTab";
import { LyricsView } from "@/components/lyrics/LyricsView";
import { MoodMixChoice } from "@/components/whats-new/MoodMixChoice";
import { WhatsNewWindow } from "@/components/whats-new/WhatsNewWindow";
import { WipeAction } from "@/components/whats-new/WipeAction";
import type { Release } from "@/components/whats-new/types";

let root: Root | null = null;
let container: HTMLDivElement;

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
    vibe.loading = false;
    lyrics.isLoading = true;
    downloads.isLoading = true;
    Object.values(api).forEach((fn) => fn.mockReset());
});

function draw(node: React.ReactNode) {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() => root!.render(node));
}

const shared = () =>
    Array.from(document.body.querySelectorAll("svg")).filter((svg) => svg.querySelector('linearGradient[id^="spinnerGrad"]'));
const handSpun = () =>
    Array.from(document.body.querySelectorAll("svg.animate-spin")).filter((svg) => !svg.querySelector("linearGradient"));

function expectSharedSpinnerOnly() {
    expect(shared()).toHaveLength(1);
    expect(shared()[0].getAttribute("aria-hidden")).toBe("true");
    expect(handSpun()).toHaveLength(0);
}
function expectNothingSpins() {
    expect(shared()).toHaveLength(0);
    expect(handSpun()).toHaveLength(0);
}

const noop = () => {};

describe("the confirm dialog's confirm button", () => {
    const dialog = (busy: boolean) => (
        <ConfirmDialog isOpen onClose={noop} onConfirm={noop} title="t" message="m" confirmText="go" busy={busy} />
    );
    it("shows the shared spinner while the action runs", () => {
        draw(dialog(true));
        expectSharedSpinnerOnly();
    });
    it("shows no spinner when idle", () => {
        draw(dialog(false));
        expectNothingSpins();
    });
});

describe("the inline status", () => {
    it("shows the shared spinner while loading", () => {
        draw(<InlineStatus status="loading" message="saving" />);
        expectSharedSpinnerOnly();
    });
    it("shows no spinner once saved", () => {
        draw(<InlineStatus status="success" message="saved" />);
        expectNothingSpins();
    });
});

describe("a what's new choice button", () => {
    it("shows the shared spinner while the answer is sent", () => {
        draw(<ChoiceButton label="yes" selected={false} onClick={noop} busy />);
        expectSharedSpinnerOnly();
    });
    it("shows no spinner when idle", () => {
        draw(<ChoiceButton label="yes" selected onClick={noop} />);
        expectNothingSpins();
    });
});

describe("a tile card", () => {
    const tile = (busy: boolean) => <TileCard title="rock" hoverBorder="" onClick={noop} busy={busy} />;
    it("shows the shared spinner while busy", () => {
        draw(tile(true));
        expectSharedSpinnerOnly();
    });
    it("shows no spinner when idle", () => {
        draw(tile(false));
        expectNothingSpins();
    });
});

describe("a media card's action", () => {
    const card = (busy: boolean) => (
        <MediaCard title="mix" fallbackIcon={Play} type="album" action={{ icon: Play, label: "Play", onClick: noop, busy }} />
    );
    it("shows the shared spinner while busy, in the same button", () => {
        draw(card(true));
        expectSharedSpinnerOnly();
        expect(shared()[0].closest("button")?.disabled).toBe(true);
    });
    it("shows its icon and no spinner when idle", () => {
        draw(card(false));
        expectNothingSpins();
        expect(container.querySelector("button svg")).not.toBeNull();
    });
});

describe("the players' play button", () => {
    it("shows the shared spinner while buffering", () => {
        draw(<PlayPauseButton isPlaying={false} isBuffering onPlay={noop} onPause={noop} />);
        expectSharedSpinnerOnly();
    });
    it("shows no spinner when playing", () => {
        draw(<PlayPauseButton isPlaying onPlay={noop} onPause={noop} />);
        expectNothingSpins();
    });
});

describe("the vibe toggle", () => {
    const toggle = () => (
        <VibeToggleButton unavailable={false} className="" iconClassName="w-5 h-5" idleClassName="" activeClassName="" />
    );
    it("shows the shared spinner, sized by the caller, while the vibe loads", () => {
        vibe.loading = true;
        draw(toggle());
        expectSharedSpinnerOnly();
        expect(shared()[0].getAttribute("class")).toContain("w-5 h-5");
    });
    it("shows its icon and no spinner when idle", () => {
        draw(toggle());
        expectNothingSpins();
        expect(container.querySelector("button svg")).not.toBeNull();
    });
});

const withQueries = (node: React.ReactNode) => <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>;
async function drawAndSettle(node: React.ReactNode) {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root!.render(withQueries(node)));
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
}
const click = (find: (b: HTMLButtonElement) => boolean) =>
    act(async () => Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(find)!.click());
const withText = (text: RegExp) => (b: HTMLButtonElement) => text.test(b.textContent ?? "");
const labelled = (label: string) => (b: HTMLButtonElement) => b.getAttribute("aria-label") === label;

describe("the mood mixer", () => {
    it("shows the shared spinner while the moods load", async () => {
        api.getMoodBucketPresets.mockReturnValue(never());
        await drawAndSettle(<MoodMixer isOpen onClose={noop} />);
        expectSharedSpinnerOnly();
    });
    it("shows the shared spinner on the mood being generated", async () => {
        api.getMoodBucketPresets.mockResolvedValue([{ id: "happy", name: "happy", color: "", icon: "", trackCount: 20 }]);
        api.getMoodBucketMix.mockReturnValue(never());
        await drawAndSettle(<MoodMixer isOpen onClose={noop} />);
        expectNothingSpins();
        await click(withText(/upbeat/i));
        expectSharedSpinnerOnly();
        expect(shared()[0].closest("button")?.textContent).toMatch(/upbeat/i);
    });
});

describe("the discover settings clear button", () => {
    it("shows the shared spinner on the button while the playlist clears", async () => {
        api.clearDiscoverPlaylist.mockReturnValue(never());
        await drawAndSettle(<DiscoverSettingsTab config={null} onUpdateConfig={noop} onBack={noop} />);
        expectNothingSpins();
        await click(withText(/clear playlist/i));
        await click((b) => b.textContent?.trim() === "clear");
        const processing = Array.from(document.body.querySelectorAll("button")).find(withText(/processing/i))!;
        expect(processing.querySelector('svg linearGradient[id^="spinnerGrad"]')).not.toBeNull();
        expect(handSpun()).toHaveLength(0);
    });
});

describe("the imports tab's cancelling import", () => {
    it("shows the shared spinner while the imports load", async () => {
        api.get.mockReturnValue(never());
        await drawAndSettle(<ImportsTab />);
        expectSharedSpinnerOnly();
    });
    it("shows the shared spinner in the row's icon while the cancel runs", async () => {
        api.get.mockResolvedValue([
            {
                id: "j1",
                playlistName: "road trip",
                status: "downloading",
                progress: 40,
                albumsTotal: 4,
                albumsCompleted: 1,
                tracksMatched: 12,
                tracksTotal: 20,
                tracksDownloadable: 20,
                createdPlaylistId: null,
                error: null,
                createdAt: new Date().toISOString(),
            },
        ]);
        api.post.mockReturnValue(never());
        await drawAndSettle(<ImportsTab />);
        expectNothingSpins();
        await click(labelled("cancel importing road trip"));
        expectSharedSpinnerOnly();
    });
});

describe("the active downloads tab's cancelling download", () => {
    it("shows the shared spinner while the downloads load", async () => {
        await drawAndSettle(<ActiveDownloadsTab />);
        expectSharedSpinnerOnly();
    });
    it("shows the shared spinner on the cancel button while the cancel runs", async () => {
        downloads.isLoading = false;
        api.deleteDownload.mockReturnValue(never());
        await drawAndSettle(<ActiveDownloadsTab />);
        expectNothingSpins();
        await click(labelled("cancel Thriller"));
        expectSharedSpinnerOnly();
        expect(shared()[0].closest("button")?.getAttribute("aria-label")).toBe("cancel Thriller");
    });
});

describe("the lyrics view", () => {
    it("shows the shared spinner while the lyrics load", async () => {
        await drawAndSettle(<LyricsView variant="panel" />);
        expectSharedSpinnerOnly();
    });
    it("shows no spinner once they have loaded", async () => {
        lyrics.isLoading = false;
        await drawAndSettle(<LyricsView variant="panel" />);
        expectNothingSpins();
    });
});

describe("the what's new mood mix item", () => {
    const state = {
        mix: { id: "m1", name: "happy mix", mood: "happy", trackCount: 5, retired: false },
        decision: null,
        playlist: null,
    };
    it("shows the shared spinner, labelled loading, while the mix loads", async () => {
        api.getMoodMixReleaseState.mockReturnValue(never());
        await drawAndSettle(<MoodMixChoice />);
        expectSharedSpinnerOnly();
        expect(container.querySelector('[role="status"][aria-label="loading"]')).not.toBeNull();
    });
    it("shows the shared spinner in the save button while it saves", async () => {
        api.getMoodMixReleaseState.mockResolvedValue(state);
        api.saveMoodMixAsPlaylist.mockReturnValue(never());
        await drawAndSettle(<MoodMixChoice />);
        expectNothingSpins();
        await click(withText(/save as playlist/i));
        expectSharedSpinnerOnly();
        expect(shared()[0].closest("button")?.textContent).toContain("Saving");
    });
    it("shows the shared spinner on a choice while it is sent", async () => {
        api.getMoodMixReleaseState.mockResolvedValue(state);
        api.decideMoodMixes.mockReturnValue(never());
        await drawAndSettle(<MoodMixChoice />);
        await click(withText(/keep/i));
        expectSharedSpinnerOnly();
        expect(shared()[0].closest("button")?.textContent).toMatch(/keep/i);
    });
});

describe("the what's new window's close button", () => {
    const release: Release = { version: "1.13.1", title: "Kima 1.13.1", summary: "s", date: "2026-11-22", items: [] };
    it("shows the shared spinner while the close is saved", async () => {
        await drawAndSettle(<WhatsNewWindow releases={[release]} onClose={noop} onDismiss={never} />);
        expectNothingSpins();
        await click(labelled("close"));
        expectSharedSpinnerOnly();
        expect(shared()[0].closest("button")?.disabled).toBe(true);
    });
});

describe("the what's new wipe item", () => {
    const item = {
        kind: "action" as const,
        key: "engine.wipe",
        title: "Run the new engine",
        summary: "s",
        body: "b",
        cta: "Wipe",
        run: "wipeEnrichment" as const,
    };
    it("shows the shared spinner on the button while the wipe starts", async () => {
        let finish: (v: unknown) => void = noop;
        api.wipeAndRerunEnrichment.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        api.getAnalysisTogether.mockResolvedValue({ together: false });
        await drawAndSettle(<WipeAction item={item} done={false} onDone={noop} />);
        expectNothingSpins();
        try {
            await click((b) => b.getAttribute("data-testid") === "wipe-run");
            await click((b) => b.textContent?.trim() === "Wipe" && b.closest('[role="dialog"]') !== null);
            expectSharedSpinnerOnly();
        } finally {
            await act(async () => finish({}));
        }
    });
    it("shows the shared spinner beside the running message once started", async () => {
        api.getAnalysisTogether.mockResolvedValue({ together: false });
        await drawAndSettle(<WipeAction item={item} done onDone={noop} />);
        expectSharedSpinnerOnly();
        expect(container.querySelector('[data-testid="wipe-started"] svg')).not.toBeNull();
    });
});

// "Retry all" on the unavailable albums reloads the week as soon as the server has answered, before any download
// finishes, whether or not it queued something. The real page; its data hook, children and the server are stand-ins.
import { beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const reloadData = vi.fn();
const retryUnavailableAlbums = vi.fn();
vi.mock("@/lib/api", () => ({
    api: { retryUnavailableAlbums: () => retryUnavailableAlbums(), getTrackPreviewStreamUrl: () => "/stream" },
}));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/audio-context", () => ({ useCurrentMedia: () => ({ currentTrack: null }) }));
vi.mock("@/lib/activity-panel-settings-context", () => ({
    useActivityPanelSettings: () => ({ setSettingsContent: vi.fn(), settingsOwner: null }),
}));
vi.mock("@/hooks/useQueries", () => ({ usePublicConfig: () => ({ canAcquire: true }) }));
vi.mock("@/hooks/usePreview", () => ({ usePreview: () => ({ previewId: null, toggle: vi.fn() }) }));
vi.mock("@/hooks/useActivityPanel", () => ({ openActivityPanel: vi.fn(), leaveActivityPanelSettings: vi.fn() }));
vi.mock("@/features/discover/hooks/useDiscoverData", () => ({
    useDiscoverData: () => ({
        playlist: { tracks: [{ id: "t1" }], unavailable: [{ id: "u1" }], totalCount: 1 },
        config: null,
        setConfig: vi.fn(),
        loading: false,
        loadError: false,
        reloadData,
        batchStatus: null,
        refreshBatchStatus: vi.fn(),
        setPendingGeneration: vi.fn(),
        updateTrackLiked: vi.fn(),
        isGenerating: false,
    }),
}));
vi.mock("@/features/discover/hooks/useDiscoverActions", () => ({
    useDiscoverActions: () => ({
        handleGenerate: vi.fn(), handleLike: vi.fn(), handlePlayPlaylist: vi.fn(), handlePlayTrack: vi.fn(),
    }),
}));
vi.mock("@/features/discover/hooks/useCancelDiscoverGeneration", () => ({ useCancelDiscoverGeneration: () => vi.fn() }));
vi.mock("@/features/discover/components/DiscoverHero", () => ({ DiscoverHero: () => null }));
vi.mock("@/features/discover/components/DiscoverActionBar", () => ({ DiscoverActionBar: () => null }));
vi.mock("@/features/discover/components/TrackList", () => ({ TrackList: () => null }));
vi.mock("@/features/discover/components/HowItWorks", () => ({ HowItWorks: () => null }));
vi.mock("@/components/activity/DiscoverSettingsTab", () => ({ DiscoverSettingsTab: () => null }));
vi.mock("@/features/discover/components/UnavailableAlbums", () => ({
    UnavailableAlbums: ({ onRetryAll }: { onRetryAll?: () => void }) => (
        <button onClick={() => onRetryAll?.()}>retry all</button>
    ),
}));

import DiscoverWeeklyPage from "@/app/discover/page";

const dom = mountHost();
const retryAll = () =>
    act(async () => {
        dom.host.querySelector("button")!.click();
        await Promise.resolve();
    });

beforeEach(async () => {
    reloadData.mockReset();
    retryUnavailableAlbums.mockReset();
    await act(async () => dom.root.render(<DiscoverWeeklyPage />));
});

it("reloads the week as soon as the retry is answered and it queued albums", async () => {
    retryUnavailableAlbums.mockResolvedValue({ success: true, queued: 2, message: "queued" });
    await retryAll();
    expect(reloadData).toHaveBeenCalledTimes(1);
});

it("reloads the week when the retry queued nothing, since it may have cleared rows", async () => {
    retryUnavailableAlbums.mockResolvedValue({ success: true, queued: 0, message: "all in library" });
    await retryAll();
    expect(reloadData).toHaveBeenCalledTimes(1);
});

it("does not reload when the retry is refused", async () => {
    retryUnavailableAlbums.mockRejectedValue(Object.assign(new Error("busy"), { status: 409 }));
    await retryAll();
    expect(reloadData).not.toHaveBeenCalled();
});

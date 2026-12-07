// A failed song's retry button is the playlist's shared row icon button: it hovers to white like its neighbours, turns
// brand amber while the retry is in progress, and its press never reaches the row.
// The real page; the server, the player and the router are stand-ins.
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "./helpers/dom";

vi.mock("next/link", () => ({
    default: ({ children, href, ...rest }: { children?: React.ReactNode; href: string; [k: string]: unknown }) =>
        React.createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
    useParams: () => ({ id: "p-1" }),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
    usePathname: () => "/playlist/p-1",
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true, user: { id: "u-1" } }) }));
vi.mock("@/lib/audio-context", () => ({
    useCurrentMedia: () => ({ currentTrack: null }),
    useQueueState: () => ({ currentQueueKey: null }),
    useAudioPlayback: () => ({ isPlaying: false }),
    useAudioControls: () => ({ playTracks: vi.fn(), addToQueue: vi.fn(), pause: vi.fn(), resumeWithGesture: vi.fn() }),
}));
let previewId: string | null = null;
vi.mock("@/hooks/usePreview", () => ({ usePreview: () => ({ toggle: vi.fn(), previewId }) }));
vi.mock("@tanstack/react-virtual", () => ({
    useVirtualizer: ({ count }: { count: number }) => ({
        getTotalSize: () => count * 64,
        getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 64 })),
        measureElement: () => undefined,
        options: { scrollMargin: 0 },
        scrollToIndex: () => undefined,
        scrollToOffset: () => undefined,
        measure: () => undefined,
    }),
}));

const pendingRow = {
    id: "pt-1",
    type: "pending",
    sort: 0,
    pending: { id: "pt-1", artist: "Artist", title: "Song", album: "Album", previewUrl: null },
};
let finishRetry: () => void = () => undefined;
const retryPendingTrack = vi.fn(() => new Promise<void>((resolve) => (finishRetry = resolve)));
vi.mock("@/lib/api", () => ({
    api: {
        getPlaylist: async () => ({
            id: "p-1",
            name: "Mine",
            isOwner: true,
            isPublic: false,
            isHidden: false,
            items: [],
            pendingTracks: [pendingRow.pending],
            mergedItems: [pendingRow],
        }),
        getPublicConfig: async () => ({ publicUrl: "", canAcquire: true }),
        retryPendingTrack: (...args: unknown[]) => retryPendingTrack(...(args as [])),
    },
    getApiBaseUrl: () => "",
}));

import PlaylistPage from "@/app/playlist/[id]/page";

const dom = mountHost();

async function renderPage() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
        dom.root.render(
            <QueryClientProvider client={client}>
                <PlaylistPage />
            </QueryClientProvider>,
        ),
    );
    await act(async () => new Promise((r) => setTimeout(r, 0)));
}

const retryButton = () => dom.host.querySelector<HTMLButtonElement>('button[aria-label="retry download"]')!;
const removeButton = () => dom.host.querySelector<HTMLButtonElement>('button[aria-label="remove from playlist"]')!;

describe("a failed song's retry button", () => {
    it("has the shared row button's look, hovering to white", async () => {
        await renderPage();
        const idle = retryButton();
        expect(idle.className).toBe(removeButton().className.replace("hover:text-danger-light", "hover:text-white"));
        expect(idle.className).not.toContain("text-brand");
    });

    it("keeps its press off the row", async () => {
        await renderPage();
        // React stops the press at its root, so a listener above the root hears only a press that got past the button.
        const rowClick = vi.fn();
        document.addEventListener("click", rowClick);
        await act(async () => retryButton().click());
        document.removeEventListener("click", rowClick);

        expect(retryPendingTrack).toHaveBeenCalledWith("p-1", "pt-1");
        expect(rowClick).not.toHaveBeenCalled();
        await act(async () => finishRetry());
    });

    it("is brand amber and disabled only while the retry is in progress", async () => {
        await renderPage();
        await act(async () => retryButton().click());

        expect(retryButton().disabled).toBe(true);
        expect(retryButton().className).toContain("text-brand");
        expect(retryButton().className).not.toContain("text-[var(--text-muted)]");

        await act(async () => finishRetry());
        expect(retryButton().disabled).toBe(false);
        expect(retryButton().className).not.toContain("text-brand");
    });
});

describe("a failed song's preview button", () => {
    const previewButton = () => dom.host.querySelector<HTMLButtonElement>('button[aria-label$="preview of Song"]')!;

    beforeEach(() => {
        previewId = null;
    });
    afterEach(() => {
        previewId = null;
    });

    it("is named by what a press does, from the shared wording", async () => {
        await renderPage();
        expect(previewButton().getAttribute("aria-label")).toBe("play preview of Song");

        previewId = "pt-1";
        await renderPage();
        expect(previewButton().getAttribute("aria-label")).toBe("pause preview of Song");
    });
});

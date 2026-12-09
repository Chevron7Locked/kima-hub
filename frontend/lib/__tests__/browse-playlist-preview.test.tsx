// A browse playlist's songs are all previews: the number button and a click on the row toggle one, and the second
// click of a double click only ever starts it. The real page; the server and the hook are stand-ins.
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "@/lib/__tests__/helpers/dom";

vi.mock("next/link", () => ({
    default: ({ children, href }: { children?: React.ReactNode; href: string }) =>
        React.createElement("a", { href }, children),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/navigation", () => ({
    useParams: () => ({ id: "pl-1" }),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/audio-state-context", () => ({ useVolumeState: () => ({ isMuted: false }) }));
vi.mock("@/lib/audio-controls-context", () => ({ useAudioControls: () => ({ toggleMute: vi.fn() }) }));
const toggle = vi.fn();
let previewId: string | null = null;
vi.mock("@/hooks/usePreview", () => ({ usePreview: () => ({ toggle, previewId }) }));
const song = { artist: "Artist", artistId: "a", album: "Album", albumId: "al", durationMs: 1000, coverUrl: null };
vi.mock("@/lib/api", async (real) => ({
    ...(await real<object>()),
    api: {
        get: vi.fn(async () => ({
            id: "pl-1", title: "Top", description: null, creator: "deezer", imageUrl: null, trackCount: 1,
            isPublic: true, source: "deezer", url: "https://www.deezer.com/playlist/1",
            tracks: [{ ...song, deezerId: "d-1", title: "Song", previewUrl: "p" }],
        })),
        getTrackPreviewStreamUrl: () => "/stream",
    },
}));

import PlaylistPage from "@/app/browse/playlists/[id]/page";

const dom = mountHost();
const row = () => dom.host.querySelector<HTMLElement>('[data-track-index="0"]')!;
const numberButton = () => row().querySelector<HTMLButtonElement>("button")!;

let client: QueryClient;
async function renderPage() {
    await act(async () => dom.root.render(<QueryClientProvider client={client}><PlaylistPage /></QueryClientProvider>));
    await vi.waitFor(() => expect(row()).not.toBeNull());
}
// A double click or tap is two clicks, the second with detail 2.
const click = (detail: number) =>
    act(async () => { row().dispatchEvent(new MouseEvent("click", { bubbles: true, detail })); });

beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    toggle.mockClear();
    previewId = null;
});

describe("a browse playlist's preview row", () => {
    it("starts the preview on a double click", async () => {
        await renderPage();
        await click(1);
        previewId = "d-1";
        await renderPage();
        await click(2);
        expect(toggle).toHaveBeenCalledTimes(1);
        expect(toggle.mock.calls[0][0]).toBe("d-1");
    });

    it("a double click on a previewing row stops it with the first click and starts it again with the second", async () => {
        previewId = "d-1";
        await renderPage();
        await click(1);
        expect(toggle).toHaveBeenCalledTimes(1);
        // The first click ended it; the second, with the preview gone, starts it again.
        previewId = null;
        await renderPage();
        await click(2);
        expect(toggle).toHaveBeenCalledTimes(2);
    });

    it("never stops a preview on the second click of a double click", async () => {
        previewId = "d-1";
        await renderPage();
        await click(2);
        expect(toggle).not.toHaveBeenCalled();
    });

    it("never stops a preview on a click soon after the last, though the click count reads 1", async () => {
        await renderPage();
        await click(1);
        previewId = "d-1";
        await renderPage();
        await click(1);
        expect(toggle).toHaveBeenCalledTimes(1);
    });

    it("a single click on the row and the number button each toggle", async () => {
        await renderPage();
        await click(1);
        await act(async () => numberButton().click());
        expect(toggle).toHaveBeenCalledTimes(2);
    });

    it("names the number button by what a press does, loading included", async () => {
        await renderPage();
        expect(numberButton().getAttribute("aria-label")).toBe("play preview of Song");
        previewId = "d-1";
        await renderPage();
        expect(numberButton().getAttribute("aria-label")).toBe("pause preview of Song");
    });
});

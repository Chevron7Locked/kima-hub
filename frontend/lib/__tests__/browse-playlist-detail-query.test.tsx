// A browse playlist's page: a failed read says it could not load and offers try again, a 404 says private or gone, and
// a playlist already on screen stays when its background read fails. The real page; the server is a stand-in.
import { beforeEach, expect, it, vi } from "vitest";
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
vi.mock("@/hooks/usePreview", () => ({ usePreview: () => ({ toggle: vi.fn(), previewId: null }) }));
const get = vi.fn();
vi.mock("@/lib/api", async (real) => ({
    ...(await real<object>()),
    api: { get: (...args: unknown[]) => get(...args), getTrackPreviewStreamUrl: () => "/stream" },
}));

import PlaylistPage from "@/app/browse/playlists/[id]/page";

const dom = mountHost();
const text = () => dom.host.textContent ?? "";
const playlist = {
    id: "pl-1", title: "Top hits", description: null, creator: "deezer", imageUrl: null, trackCount: 0,
    isPublic: true, source: "deezer", url: "https://www.deezer.com/playlist/1", tracks: [],
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
let client: QueryClient;
const open = async () => {
    await act(async () => dom.root.render(<QueryClientProvider client={client}><PlaylistPage /></QueryClientProvider>));
    await settle();
};

beforeEach(() => {
    get.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

it("says it could not load, and reads again from try again, when the server fails", async () => {
    get.mockRejectedValueOnce(Object.assign(new Error("down"), { status: 503 })).mockResolvedValueOnce(playlist);
    await open();
    expect(text()).toContain("Couldn't load playlist");
    const tryAgain = Array.from(dom.host.querySelectorAll("button")).find((b) => /try again/i.test(b.textContent ?? ""));
    await act(async () => tryAgain!.click());
    await settle();
    expect(text()).toContain("Top hits");
});

it("says private or gone only for a 404", async () => {
    get.mockRejectedValueOnce(Object.assign(new Error("nope"), { status: 404 }));
    await open();
    expect(text()).toContain("Playlist not found");
});

it("keeps a playlist on screen when its background read fails", async () => {
    get.mockResolvedValueOnce(playlist);
    await open();
    get.mockRejectedValueOnce(Object.assign(new Error("down"), { status: 503 }));
    await act(async () => { await client.refetchQueries({ queryKey: ["browse", "playlist", "pl-1"] }); });
    await settle();
    expect(text()).toContain("Top hits");
    expect(text()).not.toContain("Playlist not found");
});

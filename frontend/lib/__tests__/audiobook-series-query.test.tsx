// The series page reads its books through the query cache: nothing is asked before sign-in, and a failure reaches
// the tray.
import { beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "@/lib/__tests__/helpers/dom";

vi.mock("next/link", () => ({
    default: ({ children, href }: { children?: React.ReactNode; href: string }) =>
        React.createElement("a", { href }, children),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/navigation", () => ({ useParams: () => ({ name: "the%20saga" }) }));
let signedIn = true;
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: signedIn }) }));
vi.mock("@/lib/audio-context", () => ({
    useCurrentMedia: () => ({ currentAudiobook: null, playbackType: null }),
    useAudioPlayback: () => ({ isPlaying: false }),
    useAudioControls: () => ({ playAudiobook: vi.fn(), pause: vi.fn(), resumeWithGesture: vi.fn() }),
}));
const notifyError = vi.fn();
vi.mock("@/lib/notify", () => ({ notify: { error: (...a: unknown[]) => notifyError(...a) } }));
const getAudiobookSeries = vi.fn();
vi.mock("@/lib/api", async (real) => ({
    ...(await real<object>()),
    api: { getAudiobookSeries: (name: string) => getAudiobookSeries(name), getCoverArtUrl: (u: string) => u },
}));

import SeriesDetailPage from "@/app/audiobooks/series/[name]/page";

const dom = mountHost();
const text = () => dom.host.textContent ?? "";
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
const book = (id: string, title: string) => ({
    id, title, author: "an author", narrator: null, description: null, coverUrl: null, duration: 3600, genres: [],
    series: "the saga", seriesSequence: 1, progress: null,
});
let client: QueryClient;
const open = async () => {
    await act(async () => dom.root.render(<QueryClientProvider client={client}><SeriesDetailPage /></QueryClientProvider>));
    await settle();
};

beforeEach(() => {
    signedIn = true;
    getAudiobookSeries.mockReset();
    notifyError.mockClear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

it("lists the series' books, asked for by its decoded name", async () => {
    getAudiobookSeries.mockResolvedValue([book("b1", "first book")]);
    await open();
    expect(getAudiobookSeries).toHaveBeenCalledWith("the saga");
    expect(text()).toContain("first book");
});

it("asks nothing before sign-in, and keeps the loading screen up meanwhile", async () => {
    signedIn = false;
    await open();
    expect(getAudiobookSeries).not.toHaveBeenCalled();
    expect(text()).not.toContain("No books found");
});

it("tells the tray when the series cannot be loaded", async () => {
    getAudiobookSeries.mockRejectedValue(new Error("down"));
    await open();
    expect(notifyError).toHaveBeenCalledWith("failed to load series");
    expect(text()).toContain("No books found");
});

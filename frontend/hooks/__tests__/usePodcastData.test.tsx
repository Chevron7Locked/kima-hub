// A show's preview and its "more like this" shelf are queries per show: one failing shows its own error, a move to
// another show carries nothing over, and a preview of a followed show goes to the followed one.
import { describe, it, expect, vi, beforeEach } from "vitest";
import React, { act, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const m = vi.hoisted(() => ({
    id: "111",
    previewPodcast: vi.fn(),
    getPodcast: vi.fn(),
    getSimilarPodcasts: vi.fn(),
    getPreviewSimilarPodcasts: vi.fn(),
}));
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: m.id }), useRouter: () => router }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true }) }));
vi.mock("@/lib/api", () => ({
    api: {
        previewPodcast: m.previewPodcast,
        getPodcast: m.getPodcast,
        getSimilarPodcasts: m.getSimilarPodcasts,
        getPreviewSimilarPodcasts: m.getPreviewSimilarPodcasts,
        getCoverArtUrl: (u: string) => u,
    },
}));

import { usePodcastData } from "@/features/podcast/hooks/usePodcastData";
import { usePodcastQuery, queryKeys } from "@/hooks/useQueries";

const dom = mountHost();
type Seen = ReturnType<typeof usePodcastData>;
let seen: Seen;

function Probe() {
    const data = usePodcastData();
    useEffect(() => {
        seen = data;
    });
    return null;
}

async function render(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
    await act(async () =>
        dom.root.render(
            <QueryClientProvider client={client}>
                <Probe />
            </QueryClientProvider>,
        ),
    );
    await act(async () => new Promise((r) => setTimeout(r, 20)));
}

const show = (itunesId: string, extra = {}) => ({ title: `show ${itunesId}`, author: "a", coverUrl: "", itunesId, isSubscribed: false, ...extra });
const similar = (title: string) => [{ id: title, itunesId: title, title, author: "a", description: "", coverUrl: null, genres: [] }];

beforeEach(() => {
    localStorage.clear();
    m.id = "111";
    router.replace.mockReset();
    Object.values(m).forEach((fn) => typeof fn === "function" && "mockReset" in fn && fn.mockReset());
});

describe("a show not followed yet", () => {
    it("is read once as a preview, and its similar shows come from its Apple id", async () => {
        m.previewPodcast.mockResolvedValue(show("111"));
        m.getPreviewSimilarPodcasts.mockResolvedValue(similar("like-111"));
        await render();
        expect(m.previewPodcast).toHaveBeenCalledTimes(1);
        expect(m.previewPodcast).toHaveBeenCalledWith("111");
        expect(m.getPreviewSimilarPodcasts).toHaveBeenCalledWith("111");
        expect(seen.previewData?.title).toBe("show 111");
        expect(seen.similarPodcasts.map((p) => p.title)).toEqual(["like-111"]);
        expect(seen.isLoading).toBe(false);
    });

    it("shows the preview's own error", async () => {
        m.previewPodcast.mockRejectedValue(new Error("the feed would not answer"));
        await render();
        expect(seen.previewError).toBe("the feed would not answer");
    });

    it("stands without its shelf when only the shelf fails", async () => {
        m.previewPodcast.mockResolvedValue(show("111"));
        m.getPreviewSimilarPodcasts.mockRejectedValue(new Error("Apple is down"));
        await render();
        expect(seen.previewError).toBeNull();
        expect(seen.previewData?.title).toBe("show 111");
        expect(seen.similarPodcasts).toEqual([]);
    });

    it("goes to the followed show when the preview says it is followed", async () => {
        m.previewPodcast.mockResolvedValue(show("111", { isSubscribed: true, subscribedPodcastId: "cuid-1" }));
        m.getPreviewSimilarPodcasts.mockResolvedValue([]);
        await render();
        expect(router.replace).toHaveBeenCalledWith("/podcasts/cuid-1");
    });

    it("waits for a fresh read before following a cached preview that said the show was followed", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        m.previewPodcast.mockResolvedValue(show("111", { isSubscribed: true, subscribedPodcastId: "cuid-1" }));
        m.getPreviewSimilarPodcasts.mockResolvedValue([]);
        await render(client);
        expect(router.replace).toHaveBeenCalledTimes(1);

        // The show was removed since: the next visit must not go to its old id.
        router.replace.mockReset();
        m.previewPodcast.mockImplementation(() => new Promise((r) => setTimeout(() => r(show("111")), 50)));
        await act(async () => dom.root.unmount());
        dom.root = (await import("react-dom/client")).createRoot(dom.host);
        await render(client);
        expect(router.replace).not.toHaveBeenCalled();
        await act(async () => new Promise((r) => setTimeout(r, 80)));
        expect(router.replace).not.toHaveBeenCalled();
        expect(seen.previewData?.isSubscribed).toBe(false);
    });

    it("does not follow a cached preview when the fresh read of it fails", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        m.previewPodcast.mockResolvedValue(show("111", { isSubscribed: true, subscribedPodcastId: "cuid-1" }));
        m.getPreviewSimilarPodcasts.mockResolvedValue([]);
        await render(client);
        router.replace.mockReset();
        m.previewPodcast.mockRejectedValue(new Error("the feed would not answer"));
        await act(async () => dom.root.unmount());
        dom.root = (await import("react-dom/client")).createRoot(dom.host);
        await render(client);
        expect(router.replace).not.toHaveBeenCalled();
    });

    it("keeps the page when a later read of the preview fails", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        m.previewPodcast.mockResolvedValue(show("111"));
        m.getPreviewSimilarPodcasts.mockResolvedValue([]);
        await render(client);
        m.previewPodcast.mockRejectedValue(new Error("the feed would not answer"));
        await act(async () => {
            await client.refetchQueries({ queryKey: ["podcast-preview", "111"] });
        });
        await act(async () => new Promise((r) => setTimeout(r, 20)));
        expect(seen.previewData?.title).toBe("show 111");
        expect(seen.previewError).toBeNull();
    });

    it("carries nothing over when the page moves to another show", async () => {
        m.previewPodcast.mockImplementation(async (id: string) => show(id));
        m.getPreviewSimilarPodcasts.mockImplementation(async (id: string) => similar(`like-${id}`));
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        await render(client);
        expect(seen.similarPodcasts.map((p) => p.title)).toEqual(["like-111"]);

        m.id = "222";
        m.getPreviewSimilarPodcasts.mockImplementation(() => new Promise(() => {}));
        await act(async () =>
            dom.root.render(
                <QueryClientProvider client={client}>
                    <Probe />
                </QueryClientProvider>,
            ),
        );
        expect(seen.similarPodcasts).toEqual([]);
        expect(seen.previewData).toBeNull();
    });
});

describe("a followed show", () => {
    it("asks for its similar shows by its own id and is never read as a preview", async () => {
        m.id = "cuid-9";
        m.getPodcast.mockResolvedValue({ id: "cuid-9", title: "followed", episodes: [], episodeTotal: 0 });
        m.getSimilarPodcasts.mockResolvedValue(similar("like-9"));
        await render();
        expect(m.previewPodcast).not.toHaveBeenCalled();
        expect(m.getSimilarPodcasts).toHaveBeenCalledWith("cuid-9");
        expect(seen.similarPodcasts.map((p) => p.title)).toEqual(["like-9"]);
    });
});

describe("telling a show that is not followed from a failed read", () => {
    const failed = (status: number, message: string) => Object.assign(new Error(message), { status });
    function FollowedProbe() {
        usePodcastQuery("cuid-9");
        return null;
    }
    // The page's own read of the followed show, as the cache holds it.
    const read = async () => {
        const client = new QueryClient();
        await act(async () =>
            dom.root.render(
                <QueryClientProvider client={client}>
                    <FollowedProbe />
                </QueryClientProvider>,
            ),
        );
        await act(async () => new Promise((r) => setTimeout(r, 20)));
        return client.getQueryState(queryKeys.podcastEpisodes("cuid-9", "newest"));
    };

    it.each(["Podcast not found or not subscribed", "something else entirely"])(
        "goes by the 404 the route answers, whatever its message says (%s)",
        async (message) => {
            m.getPodcast.mockRejectedValue(failed(404, message));
            expect((await read())?.status).toBe("success");
        },
    );

    it.each([
        [500, "Episode not found in the database"],
        [502, "Podcast not subscribed upstream"],
    ])("is an error, not a preview, when a %i says '%s'", async (status, message) => {
        m.getPodcast.mockRejectedValue(failed(status, message));
        expect((await read())?.status).toBe("error");
    });
});

describe("the saved sort order", () => {
    it("is read back when it is one of the two orders", async () => {
        m.id = "cuid-9";
        localStorage.setItem("kima_podcast_sort_order_cuid-9", "oldest");
        m.getPodcast.mockResolvedValue({ id: "cuid-9", title: "followed", episodes: [], episodeTotal: 0 });
        m.getSimilarPodcasts.mockResolvedValue([]);
        await render();
        expect(seen.sortOrder).toBe("oldest");
    });

    it("falls back to newest for anything else stored", async () => {
        m.id = "cuid-9";
        localStorage.setItem("kima_podcast_sort_order_cuid-9", "sideways");
        m.getPodcast.mockResolvedValue({ id: "cuid-9", title: "followed", episodes: [], episodeTotal: 0 });
        m.getSimilarPodcasts.mockResolvedValue([]);
        await render();
        expect(seen.sortOrder).toBe("newest");
        expect(m.getPodcast).toHaveBeenCalledWith("cuid-9", expect.objectContaining({ order: "newest" }));
    });
});

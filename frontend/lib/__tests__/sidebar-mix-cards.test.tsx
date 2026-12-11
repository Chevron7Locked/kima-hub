/**
 * The sidebar's daily mixes are the same cards as the home page's mixes row: the mix's cover (one cover or a mosaic of
 * its albums), its name and its song count. A click opens the mix, and the mix that is open is marked as the current
 * page.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "./helpers/dom";

let pathname = "/mix/m2";
vi.mock("next/navigation", () => ({
    usePathname: () => pathname,
    useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/lib/api", () => ({
    api: {
        getPlaylists: async () => [],
        getSmartPlaylists: async () => [],
        getCoverArtUrl: (id: string, size?: number) => `/cover/${id}?size=${size}`,
    },
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true }) }));
vi.mock("@/lib/features-context", () => ({ useFeatures: () => ({ audiobookshelfEnabled: false }) }));
vi.mock("@/hooks/useMediaQuery", () => ({ useIsMobile: () => false, useIsTablet: () => false }));
vi.mock("@/lib/playlist-create", () => ({ usePlaylistCreate: () => ({ create: vi.fn() }) }));
vi.mock("@/hooks/useQueries", () => ({
    queryKeys: { smartPlaylists: () => ["smart-playlists"] },
    useMixesQuery: () => ({
        data: [
            { id: "m1", name: "Daily Mix 1", description: "rock and roll", coverUrls: ["a", "b", "c", "d"], trackCount: 25 },
            { id: "m2", name: "Daily Mix 2", description: "calm", coverUrls: ["e"], trackCount: 1 },
            { id: "m3", name: "Daily Mix 3", description: "none yet", coverUrls: [], trackCount: 12 },
        ],
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
    }),
    useRefreshMixesMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));

import { Sidebar } from "@/components/layout/Sidebar";

const dom = mountHost();

beforeEach(() => {
    pathname = "/mix/m2";
});

async function render() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
        dom.root.render(
            <QueryClientProvider client={client}>
                <Sidebar />
            </QueryClientProvider>,
        ),
    );
    // The playlists load first; the mixes show once they are in.
    await vi.waitFor(async () => {
        await act(async () => {});
        expect(dom.host.querySelector('a[href$="/mix/m1"]')).not.toBeNull();
    });
}

const mixLink = (id: string) => dom.host.querySelector<HTMLAnchorElement>(`a[href$="/mix/${id}"]`)!;
const srcs = (a: HTMLElement) => Array.from(a.querySelectorAll("img")).map((img) => img.getAttribute("src"));

describe("the sidebar's mix cards", () => {
    it("opens each mix from its card", async () => {
        await render();
        for (const id of ["m1", "m2", "m3"]) expect(mixLink(id)).not.toBeNull();
    });

    it("shows each mix's name and song count under its cover, as the home mixes row does", async () => {
        await render();
        expect(mixLink("m1").textContent).toContain("Daily Mix 1");
        expect(mixLink("m1").textContent).toContain("25 tracks");
        expect(mixLink("m2").textContent).toContain("1 track");
        expect(mixLink("m2").textContent).not.toContain("1 tracks");
        expect(mixLink("m1").querySelector("h3")?.textContent).toBe("Daily Mix 1");
    });

    it("draws a mosaic of the mix's albums, one cover as one, and the music icon for none", async () => {
        await render();
        expect(srcs(mixLink("m1")).length).toBe(4);
        expect(srcs(mixLink("m2")).length).toBe(1);
        expect(srcs(mixLink("m3")).length).toBe(0);
        expect(mixLink("m3").querySelector("svg")).not.toBeNull();
    });

    it("marks the open mix as the current page and no other", async () => {
        await render();
        expect(mixLink("m2").getAttribute("aria-current")).toBe("page");
        expect(mixLink("m1").getAttribute("aria-current")).toBeNull();
        expect(mixLink("m3").getAttribute("aria-current")).toBeNull();
    });

    it("marks none as current while another page is open", async () => {
        pathname = "/collection";
        await render();
        for (const id of ["m1", "m2", "m3"]) expect(mixLink(id).getAttribute("aria-current")).toBeNull();
    });
});

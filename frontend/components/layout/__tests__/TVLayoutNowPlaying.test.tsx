/**
 * The TV bar's now-playing text comes from the shared now-playing mapper: a song with no artist name reads
 * "unknown artist", a book keeps its author, and the cover is asked for at 96px.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const live = { track: null as unknown, book: null as unknown, type: null as string | null };
const getCoverArtUrl = vi.fn((id: string, size?: number) => `/cover/${id}/${size}`);

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("next/link", () => ({
    default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock("@/lib/tv-utils", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/tv-utils")>()), useIsTV: () => true }));
vi.mock("@/lib/audio-context", () => ({
    useAudio: () => ({
        currentTrack: live.track, currentAudiobook: live.book, currentPodcast: null, playbackType: live.type,
        isPlaying: false, pause: vi.fn(), resumeWithGesture: vi.fn(), duration: 100, next: vi.fn(), previous: vi.fn(),
        isShuffle: false, toggleShuffle: vi.fn(), repeatMode: "off", toggleRepeat: vi.fn(), seek: vi.fn(),
    }),
    useCurrentTime: () => 0,
}));
vi.mock("@/lib/api", () => ({ api: { getCoverArtUrl: (id: string, size?: number) => getCoverArtUrl(id, size), scanLibrary: vi.fn() } }));
vi.mock("@/components/ui/CachedImage", () => ({
    CachedImage: ({ src }: { src: string }) => <span data-testid="cover" data-src={src} />,
}));

import { TVLayout } from "@/components/layout/TVLayout";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;

async function show() {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
        root.render(
            <QueryClientProvider client={new QueryClient()}>
                <TVLayout>{null}</TVLayout>
            </QueryClientProvider>,
        ),
    );
}

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

describe("the TV now-playing bar", () => {
    it("reads unknown artist for a song with no artist name, with a 96px cover", async () => {
        live.type = "track";
        live.track = { id: "t", title: "Song", artist: { name: "" }, album: { title: "A", coverArt: "art" }, duration: 100 };
        await show();
        expect(host.querySelector(".tv-np-title")?.textContent).toBe("Song");
        expect(host.querySelector(".tv-np-artist")?.textContent).toBe("unknown artist");
        expect(host.querySelector('[data-testid="cover"]')?.getAttribute("data-src")).toBe("/cover/art/96");
    });

    it("shows a book's author as it is", async () => {
        live.type = "audiobook";
        live.book = { id: "b", title: "Book", author: "Author", coverUrl: null, duration: 100 };
        await show();
        expect(host.querySelector(".tv-np-artist")?.textContent).toBe("Author");
    });
});

/**
 * A stranger opening a share link sees a large heading with the shared item's name, then the item as the app's media
 * card: its cover, its title and who or what it is by. The card is only to look at: it carries no link into the
 * library and no play or library action (those need a session), and it shows nothing but the public share's fields.
 * The page's own player stays.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("next/navigation", () => ({ useParams: () => ({ token: "tok" }) }));

import SharePageClient from "@/app/share/[token]/SharePageClient";

const dom = mountHost();

const album = {
    entityType: "album",
    createdAt: "2026-11-01T00:00:00Z",
    entity: {
        id: "a1",
        title: "Thriller",
        coverUrl: "cov1",
        artist: { name: "Michael Jackson" },
        tracks: [
            { id: "t1", title: "Wanna Be Startin' Somethin'", duration: 360, trackNo: 1 },
            { id: "t2", title: "Baby Be Mine", duration: 260, trackNo: 2 },
        ],
    },
};

const playlist = {
    entityType: "playlist",
    createdAt: "2026-11-01T00:00:00Z",
    entity: {
        id: "p1",
        name: "Road trip",
        user: { username: "kevin" },
        items: [{ track: { id: "t1", title: "Song", duration: 100, album: { title: "A", coverUrl: "cov2", artist: { name: "Someone" } } } }],
    },
};

const noCover = {
    entityType: "track",
    createdAt: "2026-11-01T00:00:00Z",
    entity: { id: "t9", title: "Lone song", duration: 90, album: { title: "A", artist: { name: "Solo Artist" } } },
};

async function open(share: unknown) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => share }));
    await act(async () => dom.root.render(<SharePageClient />));
    await vi.waitFor(() => expect(dom.host.querySelector("h3")).not.toBeNull());
}

/** The card: the nearest ancestor of its title that holds the cover (or its icon) too. */
function card() {
    const title = dom.host.querySelector("h3")!;
    let node: HTMLElement | null = title.parentElement;
    while (node && node !== dom.host && !node.querySelector("img, svg")) node = node.parentElement;
    return node!;
}

beforeEach(() => {
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe("the share page's card", () => {
    it("shows the shared album's title, its artist and its cover from the share's own cover route", async () => {
        await open(album);
        const c = card();
        expect(c.textContent).toContain("Thriller");
        expect(c.textContent).toContain("Michael Jackson");
        const img = c.querySelector("img")!;
        expect(new URL(img.getAttribute("src")!, "http://x").pathname).toBe("/api/share/tok/cover-art/cov1");
        // The cover is named like the card's title, as on every other card.
        expect(img.getAttribute("alt")).toBe("Thriller");
    });

    it("shows a playlist's name with its song count", async () => {
        await open(playlist);
        expect(card().textContent).toContain("Road trip");
        expect(card().textContent).toContain("1 track");
        expect(dom.host.textContent).not.toContain("kevin");
    });

    it("heads the page with the item's name, large and centred, above the card", async () => {
        await open(album);
        const headings = dom.host.querySelectorAll("h1");
        expect(headings).toHaveLength(1);
        const heading = headings[0];
        expect(heading.textContent).toBe("Thriller");
        expect(heading.className).toContain("text-center");
        expect(heading.compareDocumentPosition(card()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(card().contains(heading)).toBe(false);
    });

    it("leaves the card's own title as a plain card title, not a second page heading", async () => {
        await open(playlist);
        expect(dom.host.querySelector("h1")?.textContent).toBe("Road trip");
        expect(dom.host.querySelector("h3")?.textContent).toBe("Road trip");
    });

    it("shows a song with no cover on the music icon", async () => {
        await open(noCover);
        expect(card().textContent).toContain("Lone song");
        expect(card().textContent).toContain("Solo Artist");
        expect(card().querySelector("img")).toBeNull();
        expect(card().querySelector("svg")).not.toBeNull();
    });

    it("offers no link into the library and no action in the card", async () => {
        await open(album);
        const c = card();
        expect(c.closest("a")).toBeNull();
        expect(c.querySelector("a")).toBeNull();
        expect(c.querySelector("button")).toBeNull();
    });

    it("is not a stop for the keyboard, as it does nothing", async () => {
        await open(album);
        const c = card();
        expect(c.closest('[tabindex="0"]')).toBeNull();
        expect(c.querySelector('[tabindex="0"]')).toBeNull();
    });

    it("keeps the page's own player: a song in the list plays from the share's stream", async () => {
        await open(album);
        const row = Array.from(dom.host.querySelectorAll("button")).find((b) => b.textContent?.includes("Baby Be Mine"))!;
        await act(async () => row.click());
        const audio = dom.host.querySelector("audio")!;
        expect(new URL(audio.getAttribute("src") ?? audio.src, "http://x").pathname).toBe("/api/share/tok/stream/t2");
    });
});

/**
 * The Popular list on an artist page previews songs the library does not have. On a touch screen, with no hover,
 * a preview playing must still show: the row pulses as it does for a library song, its number-tap says it stops the
 * preview, and the number turns into a play icon only on screens that can hover (never stuck on a tap).
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("@/lib/api", () => ({ api: { getCoverArtUrl: (id: string) => `/cover/${id}` } }));
vi.mock("@/hooks/useDoubleTap", () => ({ useDoubleTapList: () => () => {} }));
vi.mock("@/lib/audio-playback-context", () => ({ useAudioPlayback: () => ({ isPlaying: false }) }));
vi.mock("@/lib/audio-controls-context", () => ({ useAudioControls: () => ({ pause: () => {}, resumeWithGesture: async () => {} }) }));

import { PopularTracks } from "@/features/artist/components/PopularTracks";

const dom = mountHost();
const artist = { id: "ar1", name: "Some Artist" } as never;
const unowned = { id: "t1", title: "Hidden Song", duration: 200, album: { title: "Unknown Album" } } as never;
const owned = { id: "t2", title: "Owned Song", duration: 200, album: { id: "al1", title: "Real Album", coverArt: "c" } } as never;

function render(previewTrack: string | null, onPreview: () => void = () => {}) {
    act(() =>
        dom.root.render(
            <PopularTracks
                tracks={[unowned, owned]}
                artist={artist}
                currentTrackId={undefined}
                onPlayTrack={() => {}}
                previewTrack={previewTrack}
                onPreview={onPreview}
            />,
        ),
    );
}
const rows = () => [...dom.host.querySelectorAll("[data-track-row]")];

describe("Popular previews on a touch screen (#228)", () => {
    it("shows a preview playing: the row pulses and its number-tap stops it", () => {
        render("t1");
        const row = rows()[0];
        expect(row.querySelector(".animate-pulse")).not.toBeNull();
        expect(row.querySelector('button[aria-label^="pause"]')).not.toBeNull();
        // The other row is not marked.
        expect(rows()[1].querySelector(".animate-pulse")).toBeNull();
    });

    it("shows nothing playing when no preview is under way", () => {
        render(null);
        expect(rows()[0].querySelector(".animate-pulse")).toBeNull();
    });

    it("names the one button of a preview-only song as the album list names its previews, by what a press does", () => {
        const buttons = () => [...rows()[0].querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
        render(null);
        expect(buttons()).toEqual(["play preview of Hidden Song"]);
        render("t1");
        expect(buttons()).toEqual(["pause preview of Hidden Song"]);
        expect([...rows()[1].querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["play Owned Song"]);
    });

    it("a double click on a song with only a preview starts it, and never stops one under way", async () => {
        const onPreview = vi.fn();
        const doubleClick = () =>
            act(async () => void rows()[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
        render(null, onPreview);
        await doubleClick();
        expect(onPreview).toHaveBeenCalledTimes(1);
        onPreview.mockClear();
        render("t1", onPreview);
        await doubleClick();
        expect(onPreview).not.toHaveBeenCalled();
    });

    it("swaps the number for a play icon only where the screen can hover", () => {
        render(null);
        const play = rows()[0].querySelector("button[aria-label^='play']")!;
        const [number, icon] = [play.querySelector("span")!, play.querySelector("svg")!];
        expect(number.className).toContain("can-hover:group-hover:hidden");
        expect(number.className).not.toMatch(/(^|\s)group-hover:hidden/);
        expect(icon.getAttribute("class")).toContain("can-hover:group-hover:block");
    });
});

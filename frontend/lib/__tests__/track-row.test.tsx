/**
 * The shared song row. A row that cannot play says why and refuses the press; a list can word the play button for
 * what it plays (a preview is not a song); the second line can hold links.
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));
vi.mock("next/link", () => ({
    default: ({ children, href }: { children?: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

import Link from "next/link";
import { TrackRow } from "@/components/ui/TrackRow";

const dom = mountHost();

const row = (props: Partial<React.ComponentProps<typeof TrackRow>> = {}) => {
    const onPlay = vi.fn();
    act(() =>
        dom.root.render(
            <TrackRow
                index={0}
                current={false}
                playing={false}
                onPlay={onPlay}
                title="A song"
                subtitle="An artist"
                coverUrl={null}
                columns="grid-cols-[40px_1fr_auto]"
                rowProps={{ "data-track-index": 0 }}
                {...props}
            />,
        ),
    );
    return {
        onPlay,
        play: dom.host.querySelector<HTMLButtonElement>("button")!,
        el: dom.host.querySelector<HTMLElement>("[data-track-index]")!,
    };
};

const preview = { play: "play a preview of A song", pause: "stop the preview of A song" };

describe("the shared song row", () => {
    it("plays from its button, labelled with the song", async () => {
        const { onPlay, play } = row();
        expect(play.getAttribute("aria-label")).toBe("play A song");
        await act(async () => play.click());
        expect(onPlay).toHaveBeenCalledTimes(1);
    });

    it("words the play button for what the list plays", () => {
        expect(row({ playLabels: preview }).play.getAttribute("aria-label")).toBe(preview.play);
        expect(row({ current: true, playing: true, playLabels: preview }).play.getAttribute("aria-label")).toBe(
            preview.pause,
        );
    });

    it("marks a row that cannot play with its reason, and refuses the press", async () => {
        const { onPlay, play, el } = row({ unplayable: "no preview available" });
        expect(el.getAttribute("title")).toBe("no preview available");
        expect(play.disabled).toBe(true);
        await act(async () => play.click());
        expect(onPlay).not.toHaveBeenCalled();
    });

    it("numbers the row with the song's own number when the list gives one", () => {
        row({ index: 4 });
        expect(dom.host.querySelector("button")!.textContent).toBe("5");
        row({ index: 4, trackNumber: 12 });
        expect(dom.host.querySelector("button")!.textContent).toBe("12");
    });

    it("leaves out the cover when the list gives none, and keeps a placeholder when the cover is missing", () => {
        row({ coverUrl: undefined });
        expect(dom.host.querySelector(".art")).toBeNull();
        row({ coverUrl: null });
        expect(dom.host.querySelector(".art")).not.toBeNull();
    });

    it("keeps a link in the second line clickable", () => {
        row({ subtitle: <Link href="/artist/1">An artist</Link> });
        expect(dom.host.querySelector("a")?.getAttribute("href")).toBe("/artist/1");
    });

    it("is one tab stop: the play button, never the row, whatever the caller's row props say", () => {
        const { el, play } = row({ rowProps: { "data-track-index": 0, tabIndex: 0 } });

        expect(el.tabIndex).toBeLessThan(0);
        expect(play.tabIndex).toBeGreaterThanOrEqual(0);
    });

    it("plays on Enter when the row itself is focused, not for an Enter that belongs to a button inside it", async () => {
        const { onPlay, el, play } = row();
        const enter = () => new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });

        await act(async () => el.dispatchEvent(enter()));
        expect(onPlay).toHaveBeenCalledTimes(1);

        await act(async () => play.dispatchEvent(enter()));
        expect(onPlay).toHaveBeenCalledTimes(1);
    });

    it("does not play on the Enter that confirms a text composition", async () => {
        const { onPlay, el } = row();
        await act(async () =>
            el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })),
        );
        expect(onPlay).not.toHaveBeenCalled();
    });

    it("does not play on Enter when the row cannot play", async () => {
        const { onPlay, el } = row({ unplayable: "no preview available" });
        await act(async () => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
        expect(onPlay).not.toHaveBeenCalled();
    });

    it("is a card the TV remote can focus, whatever the caller's row props say", () => {
        const { el } = row({ index: 3, rowProps: { "data-track-index": 3 } });

        expect(el.hasAttribute("data-tv-card")).toBe(true);
        expect(el.getAttribute("data-tv-card-index")).toBe("3");
    });
});

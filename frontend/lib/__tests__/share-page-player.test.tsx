/**
 * The share page's player is usable without a mouse or a screen: the icon-only buttons have lowercase names, the
 * progress bar is a slider the arrow keys move.
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("next/navigation", () => ({ useParams: () => ({ token: "tok" }) }));
vi.mock("@/components/ui/CachedImage", () => ({ CachedImage: () => null }));

import SharePageClient from "@/app/share/[token]/SharePageClient";

const dom = mountHost();

const track = (id: string, title: string) => ({ id, title, duration: 200 });
const album = {
    entityType: "album",
    entity: { id: "a1", title: "Kind of Blue", artist: { name: "Miles" }, tracks: [track("t1", "So What"), track("t2", "Blue")] },
    createdAt: "2026-01-01",
};
const single = {
    entityType: "track",
    entity: { id: "t1", title: "So What", duration: 200, album: { title: "Kind of Blue", artist: { name: "Miles" } } },
    createdAt: "2026-01-01",
};

async function show(share: object) {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => share })));
    await act(async () => dom.root.render(<SharePageClient />));
    await act(async () => {});
}
const named = (name: string) => dom.host.querySelector<HTMLElement>(`button[aria-label="${name}"]`);

describe("share page player", () => {
    it("names the previous, next and mute buttons", async () => {
        await show(album);
        expect(named("previous")).not.toBeNull();
        expect(named("next")).not.toBeNull();
        expect(named("mute")).not.toBeNull();
        act(() => named("mute")!.click());
        expect(named("unmute")).not.toBeNull();
        expect(named("mute")).toBeNull();
    });

    it("keeps the mute label with the speaker icon, and the sound with both", async () => {
        await show(album);
        const audio = dom.host.querySelector("audio")!;
        const volume = dom.host.querySelector<HTMLInputElement>('input[type="range"][aria-label="volume"]')!;
        expect(volume).not.toBeNull();

        act(() => named("mute")!.click());
        expect(audio.muted).toBe(true);
        act(() => named("unmute")!.click());
        expect(audio.muted).toBe(false);

        const drag = (value: string) => act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(volume, value);
            volume.dispatchEvent(new Event("input", { bubbles: true }));
        });
        drag("0");
        expect(named("unmute")).not.toBeNull();
        drag("0.5");
        expect(named("mute")).not.toBeNull();
        expect(audio.muted).toBe(false);
        expect(audio.volume).toBe(0.5);

        drag("0");
        act(() => named("unmute")!.click());
        expect(named("mute")).not.toBeNull();
        expect(Number(volume.value)).toBeGreaterThan(0);
    });

    it("has no previous or next button for a single song", async () => {
        await show(single);
        expect(named("previous")).toBeNull();
        expect(named("next")).toBeNull();
    });

    it("seeks with the arrow keys on a progress slider", async () => {
        await show(album);
        const audio = dom.host.querySelector("audio")!;
        let time = 40;
        Object.defineProperty(audio, "duration", { configurable: true, get: () => 200 });
        Object.defineProperty(audio, "currentTime", { configurable: true, get: () => time, set: (v: number) => { time = v; } });
        act(() => { audio.dispatchEvent(new Event("timeupdate")); });

        const slider = dom.host.querySelector<HTMLElement>('[role="slider"][aria-label="seek"]')!;
        expect(slider.tabIndex).toBe(0);
        expect(slider.getAttribute("aria-valuenow")).toBe("40");
        expect(slider.getAttribute("aria-valuemax")).toBe("200");

        const press = (key: string) => act(() => {
            slider.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        });
        press("ArrowRight");
        expect(time).toBe(45);
        press("ArrowLeft");
        press("ArrowLeft");
        expect(time).toBe(35);
    });
});

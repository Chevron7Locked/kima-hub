/**
 * The thin bar that shows a share of a whole: the vibe panel's mood scores (the strongest mood fills the bar, the
 * others in proportion) and the settings progress rows (a share, never past full).
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

vi.mock("@/lib/api", () => ({ api: { getCoverArtUrl: (u: string) => u } }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));

import { FractionBar } from "@/components/ui/FractionBar";
import { TrackPanel } from "@/features/vibe/TrackPanel";
import type { MapTrack } from "@/features/vibe/types";

const dom = mountHost();
const fills = () => [...dom.host.querySelectorAll<HTMLElement>("[style*='width']")].map((el) => el.style.width);

describe("fraction bar", () => {
    it("fills the share it is given and never past full or below empty", async () => {
        await act(async () =>
            dom.root.render(
                <>
                    <FractionBar value={0.4} />
                    <FractionBar value={1.7} />
                    <FractionBar value={-0.2} />
                </>,
            ),
        );

        expect(fills()).toEqual(["40%", "100%", "0%"]);
    });
});

describe("vibe panel mood scores", () => {
    it("lists the moods strongest first, the strongest filling its bar and the rest in proportion", async () => {
        const track = {
            id: "t1", x: 0, y: 0, z: 0, colour: 0.5, title: "song", artist: "band", artistId: "", albumId: "", coverUrl: null,
            dominantMood: "happy", moods: { happy: 0.8, sad: 0.4, aggressive: 0 }, energy: null, valence: null,
        } as MapTrack;
        await act(async () =>
            dom.root.render(<TrackPanel track={track} songPathActive={false} onClose={vi.fn()} onPlay={vi.fn()} onVibe={vi.fn()} onSimilar={vi.fn()} onSongPath={vi.fn()} />),
        );

        expect(fills()).toEqual(["100%", "50%"]);
    });
});

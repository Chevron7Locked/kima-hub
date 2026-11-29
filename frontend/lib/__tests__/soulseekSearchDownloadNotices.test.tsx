/**
 * A manual Soulseek download from search results opens Activity when it starts. When it downloads nothing (the song
 * is already in the library, or another person's download is fetching it), the person is told in the tray instead,
 * keyed to that file, and Activity stays shut.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "./helpers/dom";

const { downloadFromSoulseek, notifyInfo, openActivityPanel } = vi.hoisted(() => ({
    downloadFromSoulseek: vi.fn(),
    notifyInfo: vi.fn(),
    openActivityPanel: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ api: { downloadFromSoulseek, getSlskdStatus: vi.fn().mockResolvedValue({ enabled: false }) } }));
vi.mock("@/lib/notify", () => ({ notify: { info: notifyInfo, error: vi.fn() } }));
vi.mock("@/hooks/useActivityPanel", () => ({ openActivityPanel }));

import { useSoulseekSearch } from "@/features/search/hooks/useSoulseekSearch";
import type { SoulseekResult } from "@/features/search/types";

const dom = mountHost();
const song = {
    username: "peer", path: "share\\Low\\Things\\03 Sunflower.flac", filename: "03 Sunflower.flac", size: 10,
    parsedArtist: "Low", parsedAlbum: "Things", parsedTitle: "Sunflower",
} as unknown as SoulseekResult;
const hookRef: { current?: ReturnType<typeof useSoulseekSearch> } = {};

function Probe() {
    const search = useSoulseekSearch({ query: "" });
    useEffect(() => {
        hookRef.current = search;
    });
    return null;
}

async function downloadSong() {
    await act(async () => {
        dom.root.render(
            <QueryClientProvider client={new QueryClient()}>
                <Probe />
            </QueryClientProvider>,
        );
    });
    await act(async () => {
        await hookRef.current!.handleDownload(song);
    });
}

afterEach(() => vi.clearAllMocks());

describe("search results: a manual Soulseek download", () => {
    it("opens Activity when the download starts", async () => {
        downloadFromSoulseek.mockResolvedValue({ success: true, jobId: "j1", message: "Download started" });

        await downloadSong();

        expect(openActivityPanel).toHaveBeenCalledWith("downloads");
        expect(notifyInfo).not.toHaveBeenCalled();
    });

    it("says in the tray that another user's download is fetching it, leaving Activity shut", async () => {
        downloadFromSoulseek.mockResolvedValue({ success: true, alreadyQueued: true, message: "Already queued by another user" });

        await downloadSong();

        expect(notifyInfo).toHaveBeenCalledWith("already queued by another user", {
            message: "03 Sunflower.flac", groupKey: `already-queued:peer:${song.path}`,
        });
        expect(openActivityPanel).not.toHaveBeenCalled();
    });

    it("says in the tray that the song is already in the library, leaving Activity shut", async () => {
        downloadFromSoulseek.mockResolvedValue({ success: true, alreadyInLibrary: true, message: "Already in the library" });

        await downloadSong();

        expect(notifyInfo).toHaveBeenCalledWith("already in your library", {
            message: "03 Sunflower.flac", groupKey: `already-in-library:peer:${song.path}`,
        });
        expect(openActivityPanel).not.toHaveBeenCalled();
    });
});

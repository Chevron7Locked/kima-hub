/**
 * An active download's row says where it stands: a manual Soulseek download waiting its turn (pending) reads queued,
 * and one whose transfer has started (processing) reads downloading. Only a started one draws the moving bar.
 */
import { describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "./helpers/dom";

vi.mock("@/lib/api", () => ({ api: { request: vi.fn(), getCoverArtUrl: vi.fn() } }));

import { DownloadRow } from "@/components/activity/DownloadRow";

const dom = mountHost();

async function rowText(status: string) {
    const item = { id: "j1", subject: "Low - Sunflower", type: "soulseek-search", status, createdAt: new Date().toISOString() };
    await act(async () => {
        dom.root.render(
            <QueryClientProvider client={new QueryClient()}>
                <ul>
                    <DownloadRow item={item} tone="active" actions={null} />
                </ul>
            </QueryClientProvider>,
        );
    });
    return dom.host.textContent ?? "";
}

describe("an active download's row", () => {
    it("reads queued while a manual Soulseek download waits its turn", async () => {
        expect(await rowText("pending")).toContain("Queued");
    });

    it("reads downloading once its transfer has started", async () => {
        const text = await rowText("processing");
        expect(text).toContain("Downloading");
        expect(text).not.toContain("Queued");
    });

    it("draws no moving bar while queued, and draws it once downloading", async () => {
        await rowText("pending");
        expect(dom.host.querySelector(".animate-sweep")).toBeNull();
        await rowText("processing");
        expect(dom.host.querySelector(".animate-sweep")).not.toBeNull();
    });
});

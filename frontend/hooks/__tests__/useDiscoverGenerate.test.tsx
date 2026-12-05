/**
 * Pressing generate shows the week as generating until the server has taken the request and its status has been read
 * again; from then on the status read says whether it is still generating, so a generation that fails before it makes
 * a week does not stay generating on the page. A generate the server took shows as under way even when that read fails.
 */
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const generateDiscoverWeekly = vi.fn();
vi.mock("@/lib/api", () => ({ api: { generateDiscoverWeekly: () => generateDiscoverWeekly() } }));
vi.mock("@/lib/audio-context", () => ({ useAudio: () => ({ playTracks: vi.fn() }) }));
vi.mock("@/lib/notify", () => ({ notify: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));

import { useDiscoverActions } from "@/features/discover/hooks/useDiscoverActions";
import { DISCOVER_STATUS_KEY } from "@/lib/discover-status";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let client: QueryClient;
const pending: boolean[] = [];
const setPendingGeneration = (value: boolean) => pending.push(value);
let refreshBatchStatus: () => Promise<unknown>;
let actions: ReturnType<typeof useDiscoverActions> | null = null;

function Probe() {
    const hook = useDiscoverActions(null, undefined, false, refreshBatchStatus, setPendingGeneration);
    useEffect(() => {
        actions = hook;
    });
    return null;
}

beforeEach(() => {
    pending.length = 0;
    generateDiscoverWeekly.mockReset().mockResolvedValue({ success: true });
    root = createRoot(document.createElement("div"));
    client = new QueryClient();
});
const render = () =>
    act(async () =>
        root.render(
            <QueryClientProvider client={client}>
                <Probe />
            </QueryClientProvider>,
        ),
    );

afterEach(() => {
    act(() => root.unmount());
    actions = null;
});

it("stops pending once the generate is answered and the status read again", async () => {
    const read: boolean[] = [];
    refreshBatchStatus = vi.fn(async () => {
        read.push(true);
        expect(pending).toEqual([true]);
    });
    await render();

    await act(async () => {
        await actions!.handleGenerate();
    });

    expect(read).toEqual([true]);
    expect(pending).toEqual([true, false]);
});

it("shows a generate the server took as under way when the status read after it fails", async () => {
    client.setQueryData(DISCOVER_STATUS_KEY, { active: false, status: null, lastBatchId: "week-a", generating: false });
    // A failed read leaves the cache as it was.
    refreshBatchStatus = vi.fn(async () => undefined);
    await render();

    await act(async () => {
        await actions!.handleGenerate();
    });

    expect(client.getQueryData(DISCOVER_STATUS_KEY)).toMatchObject({ active: false, generating: true });
});

it("shows a generation under way when the server answers that one already is", async () => {
    generateDiscoverWeekly.mockRejectedValue(Object.assign(new Error("conflict"), { status: 409 }));
    refreshBatchStatus = vi.fn(async () => undefined);
    await render();

    await act(async () => {
        await actions!.handleGenerate();
    });

    expect(client.getQueryData(DISCOVER_STATUS_KEY)).toMatchObject({ active: false, generating: true });
});

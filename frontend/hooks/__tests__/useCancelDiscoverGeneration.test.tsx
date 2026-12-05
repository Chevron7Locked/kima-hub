/**
 * The Discover cancel keeps the week showing as generating until the server answers 200. A refused cancel (409 while
 * a generate holds the lock, 503 when the lock cannot be taken) leaves it generating and says so on the control.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const cancelDiscoverBatch = vi.fn();
vi.mock("@/lib/api", () => ({
    api: { cancelDiscoverBatch: (...args: unknown[]) => cancelDiscoverBatch(...args) },
}));

import { useCancelDiscoverGeneration } from "@/features/discover/hooks/useCancelDiscoverGeneration";
import { showDiscoverStatus } from "@/lib/discover-status";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ACTIVE = { active: true, status: "downloading", batchId: "week-1" };

let client: QueryClient;
let root: Root;
let container: HTMLDivElement;
const setPendingGeneration = vi.fn();
const probe = {} as ReturnType<typeof useCancelDiscoverGeneration>;

let generating = true;

function Probe() {
    const hook = useCancelDiscoverGeneration(generating, setPendingGeneration);
    useEffect(() => {
        Object.assign(probe, hook);
    });
    return null;
}

async function render() {
    await act(async () => {
        root.render(
            <QueryClientProvider client={client}>
                <Probe />
            </QueryClientProvider>
        );
    });
}

const batchStatus = () => client.getQueryData(["discover-batch-status"]);
const refused = (status: number) => Object.assign(new Error("refused"), { status });

beforeEach(() => {
    container = document.createElement("div");
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["discover-batch-status"], ACTIVE);
    cancelDiscoverBatch.mockReset();
    setPendingGeneration.mockReset();
    generating = true;
});

afterEach(() => {
    act(() => root.unmount());
});

describe("useCancelDiscoverGeneration", () => {
    it("keeps generating while the cancel is out, then clears it on a 200", async () => {
        let answer!: (v: unknown) => void;
        cancelDiscoverBatch.mockReturnValue(new Promise((r) => (answer = r)));
        await render();

        let done!: Promise<void>;
        await act(async () => {
            done = probe.cancel();
        });
        expect(probe.state).toBe("cancelling");
        expect(setPendingGeneration).not.toHaveBeenCalled();
        expect(batchStatus()).toEqual(ACTIVE);

        await act(async () => {
            answer({ success: true, message: "Batch cancelled" });
            await done;
        });

        expect(setPendingGeneration).toHaveBeenCalledWith(false);
        expect(batchStatus()).toMatchObject({ active: false, status: null });
        expect(probe.state).toBe("idle");
    });

    it("keeps the cancelled week ended when its late progress arrives", async () => {
        cancelDiscoverBatch.mockResolvedValue({ success: true, message: "Batch cancelled" });
        await render();
        await act(async () => {
            await probe.cancel();
        });

        // What the stream does with a progress event for that week sent before the cancel ended it.
        const late = { active: true, status: "downloading" as const, batchId: "week-1", progress: 50 };
        showDiscoverStatus(client, late);

        expect(batchStatus()).toMatchObject({ active: false });
    });

    it.each([409, 503])("stays generating and asks for another try on a %i", async (status) => {
        cancelDiscoverBatch.mockRejectedValue(refused(status));
        await render();

        await act(async () => {
            await probe.cancel();
        });

        expect(setPendingGeneration).not.toHaveBeenCalled();
        expect(batchStatus()).toEqual(ACTIVE);
        expect(probe.state).toBe("failed");
    });

    it("goes through on a second press after a refusal", async () => {
        cancelDiscoverBatch.mockRejectedValueOnce(refused(409)).mockResolvedValueOnce({ success: true });
        await render();

        await act(async () => {
            await probe.cancel();
        });
        await act(async () => {
            await probe.cancel();
        });

        expect(setPendingGeneration).toHaveBeenCalledWith(false);
        expect(probe.state).toBe("idle");
    });

    it("drops a refusal once the week stops generating, so the next week's control starts clean", async () => {
        cancelDiscoverBatch.mockRejectedValue(refused(503));
        await render();
        await act(async () => {
            await probe.cancel();
        });
        expect(probe.state).toBe("failed");

        generating = false;
        await render();
        generating = true;
        await render();

        expect(probe.state).toBe("idle");
    });
});

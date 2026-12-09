/**
 * Live Discover events feed the `discover-batch-status` cache. Once a week's `discover:complete` has arrived, a late
 * `discover:progress` for that same week leaves it ended; progress for any other week still shows at once. The status
 * a (re)connect fetches is held to the same rule, and one that fails leaves the shown status to be asked for again.
 * Real QueryClient; the browser's EventSource is a stand-in that delivers messages.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true }) }));
const getDiscoverBatchStatus = vi.fn();
vi.mock("@/lib/api", () => ({
    api: { getSSETicket: async () => "ticket-1", getDiscoverBatchStatus: () => getDiscoverBatchStatus() },
    getApiBaseUrl: () => "",
}));

import { useEventSource } from "@/hooks/useEventSource";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/** Stands in for the browser's EventSource: the test hands it messages. */
class FakeEventSource {
    static last: FakeEventSource | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onopen: (() => void) | null = null;
    constructor(readonly url: string) {
        FakeEventSource.last = this;
    }
    close() {}
}

let client: QueryClient;
let root: Root;

function Listener() {
    useEventSource();
    return null;
}

async function render() {
    await act(async () => {
        root.render(
            <QueryClientProvider client={client}>
                <Listener />
            </QueryClientProvider>,
        );
    });
    // The hook asks for a ticket before it opens the stream.
    await act(async () => {});
}

const deliver = (event: Record<string, unknown>) =>
    act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify(event) }));

const progressEvent = (batchId: string) => ({
    type: "discover:progress",
    batchId,
    status: "scanning",
    progress: 100,
    completed: 3,
    failed: 1,
    total: 4,
});

beforeEach(() => {
    getDiscoverBatchStatus.mockReset();
    vi.stubGlobal("EventSource", FakeEventSource);
    FakeEventSource.last = null;
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    root = createRoot(document.createElement("div"));
});

afterEach(() => {
    act(() => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
});

describe("live Discover week events", () => {
    it("progress for a week that has already ended leaves it ended", async () => {
        await render();

        await deliver({ type: "discover:complete", batchId: "week-a" });
        await deliver(progressEvent("week-a"));

        expect(client.getQueryData(["discover-batch-status"])).toEqual({
            active: false,
            status: null,
            batchId: "week-a",
        });
    });

    it("progress for a new week shows at once after another week ended", async () => {
        await render();

        await deliver({ type: "discover:complete", batchId: "week-a" });
        await deliver(progressEvent("week-b"));

        expect(client.getQueryData(["discover-batch-status"])).toEqual({
            active: true,
            status: "scanning",
            batchId: "week-b",
            progress: 100,
            completed: 3,
            failed: 1,
            total: 4,
        });
    });

    it("progress for a week that has not ended shows", async () => {
        await render();

        await deliver(progressEvent("week-a"));

        expect(client.getQueryData(["discover-batch-status"])).toEqual({
            active: true,
            status: "scanning",
            batchId: "week-a",
            progress: 100,
            completed: 3,
            failed: 1,
            total: 4,
        });
    });

    it("a connect's status read before its week ended leaves the week ended", async () => {
        let answer!: (status: unknown) => void;
        getDiscoverBatchStatus.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
        await render();

        await deliver({ type: "connected" });
        await deliver({ type: "discover:complete", batchId: "week-a" });
        await act(async () => answer({ active: true, status: "scanning", batchId: "week-a", progress: 100, completed: 3, failed: 1, total: 4 }));

        expect(client.getQueryData(["discover-batch-status"])).toEqual({
            active: false,
            status: null,
            batchId: "week-a",
        });
    });

    it("a connect whose status check fails leaves the shown week and marks it to be asked again", async () => {
        getDiscoverBatchStatus.mockRejectedValue(new Error("503"));
        await render();
        await deliver(progressEvent("week-a"));

        await deliver({ type: "connected" });

        expect(client.getQueryData(["discover-batch-status"])).toMatchObject({ active: true, batchId: "week-a" });
        expect(client.getQueryState(["discover-batch-status"])?.isInvalidated).toBe(true);
    });

    it("a week's end marks the Discover playlist to be read again", async () => {
        client.setQueryData(["discover", "week"], { tracks: [] });
        await render();

        await deliver({ type: "discover:complete", batchId: "week-a" });

        expect(client.getQueryState(["discover", "week"])?.isInvalidated).toBe(true);
    });
});

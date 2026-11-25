// A refused library scan says "only an admin" from the reply's status (403), never from words in the message.
import { describe, it, expect, vi, beforeEach } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const { scanLibrary, notifyError } = vi.hoisted(() => ({ scanLibrary: vi.fn(), notifyError: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { scanLibrary, getScanStatus: vi.fn() } }));
vi.mock("@/lib/notify", () => ({ notify: { error: notifyError } }));

import { useLibrarySync } from "../useLibrarySync";

const dom = mountHost();

function refusal(message: string, status?: number) {
    return Object.assign(new Error(message), { status });
}

async function syncOnce() {
    let sync!: () => Promise<boolean>;
    function Probe() {
        sync = useLibrarySync().sync;
        return null;
    }
    await act(async () =>
        dom.root.render(
            <QueryClientProvider client={new QueryClient()}>
                <Probe />
            </QueryClientProvider>,
        ),
    );
    await act(async () => {
        await sync();
    });
}

beforeEach(() => {
    scanLibrary.mockReset();
    notifyError.mockReset();
});

describe("a library scan that was refused", () => {
    it("says only an admin can scan when the reply was 403", async () => {
        scanLibrary.mockRejectedValue(refusal("Request failed", 403));
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("only an admin can scan the library");
    });

    it("does not blame permissions for a 500 whose message mentions admin or 403", async () => {
        scanLibrary.mockRejectedValue(refusal("admin job 403 crashed", 500));
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan");
    });

    it("says it could not start when there is no reply at all", async () => {
        scanLibrary.mockRejectedValue(new TypeError("Failed to fetch"));
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan");
    });

    it("still says it could not start when something other than an error was thrown", async () => {
        scanLibrary.mockRejectedValue(null);
        await syncOnce();
        expect(notifyError).toHaveBeenCalledWith("couldn't start the library scan");
    });
});

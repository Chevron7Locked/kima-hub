/**
 * With Audiobookshelf off the server answers a progress save or clear with 400 and an error. The book's page must
 * show that as a failure: no refresh as if it were saved or cleared, and a notice in the tray.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";

vi.mock("@/lib/audio-context", () => ({
    useAudio: () => ({
        currentAudiobook: null,
        playbackType: null,
        isPlaying: false,
        pause: vi.fn(),
        resumeWithGesture: vi.fn(),
        playAudiobook: vi.fn(),
        updateCurrentTime: vi.fn(),
        seek: vi.fn(),
    }),
    useCurrentTime: () => 0,
}));
vi.mock("@/lib/audio-controls-context", () => ({ useAudioControls: () => ({ playAudiobookAt: vi.fn() }) }));
vi.mock("@/lib/audio-state-context", () => ({ useAudioSetters: () => ({ setCurrentAudiobook: vi.fn() }) }));
const error = vi.fn();
vi.mock("@/lib/notify", () => ({ notify: { error: (...a: unknown[]) => error(...a), info: vi.fn() } }));

import { useAudiobookActions } from "@/features/audiobook/hooks/useAudiobookActions";
import type { Audiobook } from "@/features/audiobook/types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const refused = () =>
    ({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        headers: { entries: () => [] },
        json: async () => ({ error: "Audiobookshelf not enabled" }),
    }) as unknown as Response;

const book = { id: "b1", duration: 600 } as Audiobook;
const refetch = vi.fn();
type Actions = ReturnType<typeof useAudiobookActions>;
let latest: Actions | undefined;

function Probe({ onActions }: { onActions: (a: Actions) => void }) {
    onActions(useAudiobookActions("b1", book, refetch));
    return null;
}
const actions = () => latest!;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => refused()));
    vi.spyOn(console, "error").mockImplementation(() => {});
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root.render(<Probe onActions={(a) => (latest = a)} />));
});
afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe("saving or clearing audiobook progress while the server refuses it", () => {
    it("marking a book completed shows the failure and does not refresh as if saved", async () => {
        await act(async () => {
            await actions().handleMarkAsCompleted();
        });
        expect(error).toHaveBeenCalledTimes(1);
        expect(refetch).not.toHaveBeenCalled();
    });

    it("resetting progress shows the failure and does not refresh as if cleared", async () => {
        await act(async () => {
            await actions().handleResetProgress();
        });
        expect(error).toHaveBeenCalledTimes(1);
        expect(refetch).not.toHaveBeenCalled();
    });
});

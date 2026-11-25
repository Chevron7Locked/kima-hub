/** A page's big play button: it says and does what the loaded queue calls for, by the source that started it. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const audio = {
    isPlaying: false,
    queueSource: null as string | null,
    pause: vi.fn(),
    resumeWithGesture: vi.fn(async () => undefined),
};

vi.mock("@/lib/audio-state-context", () => ({
    useQueueState: () => ({ currentQueueSource: audio.queueSource }),
}));
vi.mock("@/lib/audio-playback-context", () => ({ useAudioPlayback: () => ({ isPlaying: audio.isPlaying }) }));
vi.mock("@/lib/audio-controls-context", () => ({
    useAudioControls: () => ({ pause: audio.pause, resumeWithGesture: audio.resumeWithGesture }),
}));

import { useSourcePlay } from "@/hooks/useSourcePlay";

const dom = mountHost();
const start = vi.fn();

function Probe({ name }: { name?: string }) {
    const { showPause, label, onPress } = useSourcePlay("album:a1", start, "play all", name);
    return (
        <button onClick={onPress} data-pause={String(showPause)}>
            {label}
        </button>
    );
}

const button = () => dom.host.querySelector("button")!;
const press = () => act(async () => button().click());

beforeEach(() => {
    audio.isPlaying = false;
    audio.queueSource = null;
    audio.pause.mockClear();
    audio.resumeWithGesture.mockClear();
    start.mockClear();
});

describe("useSourcePlay", () => {
    it("starts the source, named by its start label, when another queue or none is loaded", async () => {
        audio.queueSource = "album:other";
        act(() => dom.root.render(<Probe />));
        expect(button().textContent).toBe("play all");
        expect(button().dataset.pause).toBe("false");
        await press();
        expect(start).toHaveBeenCalledTimes(1);
    });

    it("pauses while the source's queue sounds, and names what it pauses when given a name", async () => {
        audio.queueSource = "album:a1";
        audio.isPlaying = true;
        act(() => dom.root.render(<Probe name="thriller" />));
        expect(button().textContent).toBe("pause thriller");
        expect(button().dataset.pause).toBe("true");
        await press();
        expect(audio.pause).toHaveBeenCalledTimes(1);
        expect(start).not.toHaveBeenCalled();
    });

    it("resumes while the source's queue is loaded and paused", async () => {
        audio.queueSource = "album:a1";
        act(() => dom.root.render(<Probe />));
        expect(button().textContent).toBe("resume");
        expect(button().dataset.pause).toBe("false");
        await press();
        expect(audio.resumeWithGesture).toHaveBeenCalledTimes(1);
        expect(start).not.toHaveBeenCalled();
    });
});

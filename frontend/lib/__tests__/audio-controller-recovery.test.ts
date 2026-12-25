import { describe, it, expect, vi, afterEach } from "vitest";
import { newController } from "./helpers/audioControllerEnv";

afterEach(() => {
    vi.unstubAllGlobals();
});

/**
 * A stream error during the first load used to drop the resume position: the retry started at zero, the trackbar
 * reset, and the next autosave overwrote the listener's saved place. The recovery now carries the pending seek
 * (and the seek target after canplay) across retries.
 */
describe("AudioController -- a failed load keeps the resume position", () => {
    it("an error before canplay retries at the seekTo position", () => {
        const { controller, audio } = newController();
        controller.load("http://x.com/book.m4b", { autoplay: true, seekTo: 16635 });
        expect(audio.currentTime).toBe(0);

        audio.error = { code: 2, message: "network" };
        audio.__fire("error");
        expect(controller.getSnapshot().pendingSeek).toBe(16635);

        audio.error = null;
        audio.duration = 85922;
        audio.__fire("canplay");
        expect(audio.currentTime).toBe(16635);
    });

    it("an error after canplay, before the first tick, keeps the target", () => {
        const { controller, audio } = newController();
        controller.load("http://x.com/book.m4b", { autoplay: true, seekTo: 16635 });
        audio.duration = 85922;
        audio.__fire("canplay");
        expect(audio.currentTime).toBe(16635);

        audio.error = { code: 2, message: "network" };
        audio.__fire("error");
        expect(controller.getSnapshot().pendingSeek).toBe(16635);

        audio.error = null;
        audio.__fire("canplay");
        expect(audio.currentTime).toBe(16635);
    });

    it("a seek moves the engine's own position, so a retry resumes at the new place", () => {
        const { controller, audio } = newController();
        controller.load("http://x.com/book.m4b", { autoplay: true });
        audio.duration = 85922;
        audio.__fire("canplay");
        audio.paused = false;
        audio.__fire("playing");

        controller.seek(500);
        expect(audio.currentTime).toBe(500);
        expect(controller.getSnapshot().currentTime).toBe(500);

        audio.error = { code: 2, message: "network" };
        audio.__fire("error");
        expect(controller.getSnapshot().pendingSeek).toBe(500);
    });
});

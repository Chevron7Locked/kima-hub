/**
 * The one reading of a file's mime type: what a codec string fixes, else the file's extension. The listing (Subsonic's
 * contentType) and serving (`getMimeType`) both read it, so a file is never listed as one type and sent as another.
 */
import { audioMime } from "../audioCodec";
import { getAudioStreamingService } from "../../services/audioStreaming";

const serving = getAudioStreamingService("/tmp/kima-audiomime-cache", 1);

describe("a file's mime type", () => {
    it.each([
        ["a.mp3", "audio/mpeg"],
        ["a.M4A", "audio/mp4"],
        ["a.aiff", "audio/aiff"],
        ["a.aif", "audio/aiff"],
        ["a.dsf", "audio/x-dsf"],
        ["a.dff", "audio/x-dff"],
        ["a.wv", "audio/x-wavpack"],
        ["a.wma", "audio/x-ms-wma"],
    ])("%s is %s, listed and served alike", (file, mime) => {
        expect(audioMime("PCM", file)).toBe(mime);
        expect(serving.getMimeType(file)).toBe(mime);
    });

    it("is audio/mpeg when served with an extension nothing knows, and none when listed", () => {
        expect(serving.getMimeType("a.xyz")).toBe("audio/mpeg");
        expect(audioMime("PCM", "a.xyz")).toBeNull();
    });
});

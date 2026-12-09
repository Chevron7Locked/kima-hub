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
        expect(audioMime({ mime: "PCM", filePath: file })).toBe(mime);
        expect(serving.getMimeType(file)).toBe(mime);
    });

    it("is audio/mpeg when served with an extension nothing knows, and none when listed", () => {
        expect(serving.getMimeType("a.xyz")).toBe("audio/mpeg");
        expect(audioMime({ mime: "PCM", filePath: "a.xyz" })).toBeNull();
    });
});

describe("a container string the scan stored for a file with no codec", () => {
    it.each([
        ["Monkey's Audio", "audio/x-ape"],
        ["AIFF", "audio/aiff"],
        ["AIFF-C", "audio/aiff"],
        ["DSF", "audio/x-dsf"],
        ["DSDIFF/DSD", "audio/x-dff"],
        ["ASF/audio", "audio/x-ms-wma"],
        ["WAVE", "audio/wav"],
        ["Ogg", "audio/ogg"],
        ["M4A/mp42/isom", "audio/mp4"],
    ])("%s is %s, with or without the file", (container, mime) => {
        expect(audioMime({ mime: container })).toBe(mime);
        expect(audioMime({ mime: container, filePath: "a.bin" })).toBe(mime);
    });
});

describe("the audio/mpeg an older scan stored for a file with no codec", () => {
    it.each([
        ["a.ape", "audio/x-ape"],
        ["a.WMA", "audio/x-ms-wma"],
        ["a.wv", "audio/x-wavpack"],
        ["a.wav", "audio/wav"],
        ["a.aiff", "audio/aiff"],
        ["a.dsf", "audio/x-dsf"],
    ])("gives way to the extension: %s is %s", (file, mime) => expect(audioMime({ mime: "audio/mpeg", filePath: file })).toBe(mime));

    it.each(["a.mp3", "a.xyz", "noext", ""])("stays audio/mpeg for %p, which an mp3 may carry", (file) => {
        expect(audioMime({ mime: "audio/mpeg", filePath: file })).toBe("audio/mpeg");
    });

    it("is left alone with no file, and any other stored mime type is never overruled by the extension", () => {
        expect(audioMime({ mime: "audio/mpeg" })).toBe("audio/mpeg");
        expect(audioMime({ mime: "audio/flac", filePath: "a.ape" })).toBe("audio/flac");
        expect(audioMime({ mime: "audio/mp4", filePath: "a.wma" })).toBe("audio/mp4");
    });
});

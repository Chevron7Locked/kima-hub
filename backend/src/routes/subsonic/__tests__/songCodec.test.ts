/**
 * What a song's reply says of its format, from the codec string the scan stores (music-metadata's `format.codec`):
 * contentType, suffix, the format a client may ask for, and the bitRate estimate. A row per kind of string the parsers
 * emit for a file the scan admits. A string that fixes no container (PCM, DSD) is settled by the file's extension; no
 * string is handed on as a contentType.
 */
import { mapSong, songFormat, type TrackRow } from "../mappers";

const album = { id: "alb", title: "Album", displayTitle: null, year: null, originalYear: null, displayYear: null };
const song = (mime: string | null, filePath: string, bitrate: number | null = null) => {
    const track: TrackRow = { id: "t", title: "T", displayTitle: null, trackNo: 1, discNumber: null, duration: 200, filePath, mime, bitrate, fileSize: 1n };
    const row = mapSong(track, album, "Artist", "art");
    return { contentType: row["@_contentType"], suffix: row["@_suffix"], bitRate: row["@_bitRate"], format: songFormat(track) };
};

describe("a codec string that fixes the container", () => {
    it.each([
        ["MPEG 1 Layer 3", "a.mp3", "audio/mpeg", "mp3", 192],
        ["MPEG 2 Layer 3", "a.mp3", "audio/mpeg", "mp3", 192],
        ["MPEG 2.5 Layer 3", "a.mp3", "audio/mpeg", "mp3", 192],
        ["MPEG 1 Layer 2", "a.mp2", "audio/mpeg", "mp3", 192],
        ["MPEG-4/AAC", "a.m4a", "audio/mp4", "m4a", 256],
        ["MPEG-4/AAC+MP4S", "a.m4a", "audio/mp4", "m4a", 256],
        ["ALAC+MPEG-4/AAC", "a.m4a", "audio/mp4", "m4a", 900],
        ["ALAC", "a.m4a", "audio/mp4", "m4a", 900],
        ["MPEG-1 layer 3", "a.m4a", "audio/mp4", "m4a", 256],
        ["AAC", "a.aac", "audio/aac", "aac", 256],
        ["FLAC", "a.flac", "audio/flac", "flac", 900],
        ["Vorbis I", "a.ogg", "audio/ogg", "ogg", 192],
        ["Speex 1.2.1", "a.spx", "audio/ogg", "ogg", 192],
        ["Opus", "a.opus", "audio/opus", "opus", 128],
        ["Opus", "a.ogg", "audio/ogg", "ogg", 128],
        ["FLAC", "a.ogg", "audio/ogg", "ogg", 900],
        ["WAVE", "a.wav", "audio/wav", "wav", 1400],
        ["WAV", "a.wav", "audio/wav", "wav", 1400],
    ])("%s (%s) is %s, suffix %s", (codec, file, contentType, suffix, bitRate) => {
        expect(song(codec, file)).toEqual({ contentType, suffix, bitRate, format: suffix });
    });

    it("is not decided by the file name", () => {
        expect(song("MPEG-4/AAC", "a.mp3")).toMatchObject({ contentType: "audio/mp4", suffix: "m4a" });
        expect(song("FLAC", "a.wav")).toMatchObject({ contentType: "audio/flac", suffix: "flac" });
    });
});

describe("a codec string that fixes no container is settled by the file's extension", () => {
    it.each([
        ["PCM", "a.wav", "audio/wav", "wav", 1400],
        ["IEEE_FLOAT", "a.wav", "audio/wav", "wav", 1400],
        ["PCM", "a.aiff", "audio/aiff", "aiff", 900],
        ["PCM", "a.aif", "audio/aiff", "aiff", 900],
        ["not compressed\tPCM\tApple Computer", "a.aifc", "audio/aiff", "aiff", 900],
        ["32-bit floating point IEEE 32-bit float", "a.aifc", "audio/aiff", "aiff", 900],
        ["PCM", "a.wv", "audio/x-wavpack", "wv", 900],
        ["DSD", "a.wv", "audio/x-wavpack", "wv", 900],
        ["PCM (hybrid)", "a.wv", "audio/x-wavpack", "wv", 192],
        ["non-PCM (65534)", "a.wav", "audio/wav", "wav", 1400],
        ["non-PCM (353)", "a.wav", "audio/wav", "wav", 192],
        ["DSD (DSD uncompressed)", "a.dff", "audio/x-dff", "dff", 900],
        ["MPEG", "a.wav", "audio/wav", "wav", 192],
        ["MPEGLAYER3", "a.wav", "audio/wav", "wav", 192],
        ["ADPCM", "a.wav", "audio/wav", "wav", 192],
        ["Windows Media Audio 9.1", "a.wma", "audio/x-ms-wma", "wma", 192],
    ])("%s in %s is %s, suffix %s", (codec, file, contentType, suffix, bitRate) => {
        expect(song(codec, file)).toEqual({ contentType, suffix, bitRate, format: suffix });
    });

    it("a codec with no usable extension is listed as the default mp3, and played by the file's own extension", () => {
        expect(song("PCM", "a.xyz")).toMatchObject({ contentType: "audio/mpeg", suffix: "mp3", format: "xyz" });
        expect(song("PCM", "noext")).toMatchObject({ contentType: "audio/mpeg", suffix: "mp3", format: "" });
    });
});

describe("a mime type an older scan stored", () => {
    it.each([
        ["audio/flac", "audio/flac", "flac"],
        ["audio/mp4", "audio/mp4", "m4a"],
        ["audio/mpeg", "audio/mpeg", "mp3"],
        ["audio/ogg", "audio/ogg", "ogg"],
    ])("%s stays %s", (mime, contentType, suffix) => {
        expect(song(mime, "a.bin")).toMatchObject({ contentType, suffix });
    });
});

describe("a song the scan stored by its container, or as audio/mpeg when it named none", () => {
    it.each([
        ["Monkey's Audio", "a.ape", "audio/x-ape", "ape", 900],
        ["audio/mpeg", "a.ape", "audio/x-ape", "ape", 900],
        ["audio/mpeg", "a.wma", "audio/x-ms-wma", "wma", 192],
        ["audio/mpeg", "a.wv", "audio/x-wavpack", "wv", 900],
        ["AIFF", "a.aiff", "audio/aiff", "aiff", 900],
        ["DSF", "a.dsf", "audio/x-dsf", "dsf", 900],
        ["audio/mpeg", "a.mp3", "audio/mpeg", "mp3", 192],
    ])("%s in %s is %s, suffix %s", (mime, file, contentType, suffix, bitRate) => {
        expect(song(mime, file)).toEqual({ contentType, suffix, bitRate, format: suffix });
    });
});

describe("no codec string", () => {
    it("is read from the file's extension, else defaults to mp3", () => {
        expect(song(null, "a.flac")).toMatchObject({ contentType: "audio/flac", suffix: "flac" });
        expect(song(null, "a.bin")).toMatchObject({ contentType: "audio/mpeg", suffix: "mp3", bitRate: 192 });
    });
});

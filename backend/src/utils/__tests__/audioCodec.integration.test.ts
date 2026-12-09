/**
 * What "lossless" means for a codec, written once (`utils/audioCodec.ts`): the library sweep chooses the better copy of
 * a song in SQL and the Subsonic listing estimates a bitrate in TypeScript, and both must call the same codecs
 * lossless. The codec strings are those the scanner stores (`metadata.format.codec`), and the mime types a client or an
 * older row may carry. Real suite database, so the SQL is judged by Postgres itself.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { foundNoAudio, isLosslessCodec, losslessCodecSql } from "../audioCodec";

const LOSSLESS = [
    "FLAC", "flac", "ALAC", "PCM", "WavPack", "Monkey's Audio", "APE", "TTA", "DSD", "DSD64", "Lossless", "WAV", "AIFF",
    "audio/flac", "audio/x-flac", "audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave", "audio/aiff", "audio/x-aiff",
    "MPEG 4 Audio (ALAC)", "FLAC (Free Lossless Audio Codec)",
    "DSF", "DSDIFF/DSD", "AIFF-C", "WAVE", "IEEE_FLOAT",
    "32-bit floating point IEEE 32-bit float", "64-bit floating point IEEE 64-bit float\tApple Computer", "Float 32\tIEEE 32-bit float ",
    "float",
    "non-PCM (65534)", "NON-PCM (65534)", "hybridized PCM", "WavPack PCM", "WavPack DSD",
];
const LOSSY = [
    "MPEG 1 Layer 3", "MPEG 2 Layer 3", "AAC", "MPEG-4/AAC", "Opus", "Vorbis", "OGG", "WMA", "audio/mpeg", "audio/mp3",
    "audio/mp4", "audio/aac", "audio/ogg", "audio/opus", "Musepack", "AC-3", "", "unknown", "capella", "leapfrog", "grape",
    "non-PCM (353)", "non-PCM (065534)", "non-PCM (22358)", "PCM (hybrid)", "DSD (hybrid)",
    "WavPack PCM (hybrid)", "WavPack DSD (hybrid)",
    "floating", "afloat", "floated point",
];

describe("isLosslessCodec", () => {
    it.each(LOSSLESS)("%s is lossless", (codec) => expect(isLosslessCodec({ mime: codec, filePath: null })).toBe(true));
    it.each(LOSSY)("%s is not", (codec) => expect(isLosslessCodec({ mime: codec, filePath: null })).toBe(false));
    it("a song with no codec stored and no file is not", () => {
        expect(isLosslessCodec({ mime: null, filePath: null })).toBe(false);
        expect(isLosslessCodec({ mime: undefined, filePath: undefined })).toBe(false);
    });
});

// The song's path, for a song with no codec stored: "audio/mpeg" is what an older scan stored for such a file.
const WITH_FILE: Array<[string | null, string | null, boolean]> = [
    ["audio/mpeg", "a.ape", true],
    ["audio/mpeg", "dir/a.FLAC", true],
    ["audio/mpeg", "a.wv", true],
    ["audio/mpeg", "a.dsf", true],
    ["AUDIO/MPEG", "a.APE", true],
    [" audio/mpeg ", "a.wv", true],
    [null, "a.wav", true],
    ["", "a.aiff", true],
    ["", "x/.flac", false],
    ["", ".flac", false],
    ["", "..flac", true],
    ["audio/mpeg", "a.mp3", false],
    ["audio/mpeg", "a.wma", false],
    ["audio/mpeg", "a.xyz", false],
    ["audio/mpeg", null, false],
    ["   ", "a.flac", true],
    ["\t\n", "a.flac", true],
    ["\taudio/mpeg\n", "a.ape", true],
    ["\n audio/mpeg \r", "a.mp3", false],
    ["", "a.flac.bak", false],
    ["", "a.flacx", false],
    ["audio/mpeg", "a.flac.bak", false],
    ["audio/mpeg", "a.flacx", false],
    ["audio/mpeg", "ape/a.mp3", false],
    [null, "a.mp3", false],
    // A codec that is stored decides, whatever the file is called.
    ["MPEG 1 Layer 3", "a.flac", false],
    ["audio/mp4", "a.ape", false],
    ["FLAC", "a.mp3", true],
];

describe("isLosslessCodec with the song's file", () => {
    it.each(WITH_FILE)("%p in %s is %s", (codec, file, lossless) => expect(isLosslessCodec({ mime: codec, filePath: file })).toBe(lossless));
    it("is not lossless for no codec and no file", () => expect(isLosslessCodec({ mime: "audio/mpeg", filePath: null })).toBe(false));
});

describe("losslessCodecSql", () => {
    afterAll(() => prisma.$disconnect());

    it("agrees with isLosslessCodec on every codec string, as the database judges them", async () => {
        const codecs = [...LOSSLESS, ...LOSSY];
        const rows = await prisma.$queryRaw<Array<{ codec: string; lossless: boolean }>>`
            SELECT c.codec, (${losslessCodecSql({ mime: Prisma.sql`c.codec`, filePath: Prisma.sql`${null}::text` })}) AS lossless
              FROM unnest(${codecs}::text[]) AS c(codec)`;
        expect(rows.map((r) => [r.codec, r.lossless])).toEqual(expect.arrayContaining(codecs.map((c) => [c, isLosslessCodec({ mime: c, filePath: null })])));
        expect(rows).toHaveLength(codecs.length);
    });

    it("agrees with isLosslessCodec on the song's file too", async () => {
        const rows = await prisma.$queryRaw<Array<{ i: number; lossless: boolean }>>`
            SELECT c.i::int AS i, (${losslessCodecSql({ mime: Prisma.sql`c.codec`, filePath: Prisma.sql`c.path` })}) AS lossless
              FROM unnest(${WITH_FILE.map((w) => w[0])}::text[], ${WITH_FILE.map((w) => w[1])}::text[])
                   WITH ORDINALITY AS c(codec, path, i) ORDER BY c.i`;
        expect(rows.map((r) => [r.i - 1, r.lossless])).toEqual(WITH_FILE.map((w, i) => [i, w[2]]));
    });

    it("answers false, not null, for a song with no codec stored", async () => {
        const [row] = await prisma.$queryRaw<Array<{ lossless: boolean | null }>>`
            SELECT (${losslessCodecSql({ mime: Prisma.sql`${null}::text`, filePath: Prisma.sql`${null}::text` })}) AS lossless`;
        expect(row.lossless).toBe(false);
    });
});

describe("foundNoAudio", () => {
    const head = (id: string) => Buffer.from(id);

    it.each([
        ["text named .wav", {}, "a.wav", "text", true],
        ["an MP3 named .wav", {}, "a.WAV", "ID3\u0003", true],
        ["a head shorter than four bytes", {}, "a.wav", "RI", true],
        ["RIFF with no audio found", {}, "a.wav", "RIFF", false],
        ["RF64", {}, "a.wav", "RF64", false],
        ["RIFX", {}, "a.wav", "RIFX", false],
        ["BW64", {}, "a.wav", "BW64", false],
        ["audio found", { hasAudio: true }, "a.wav", "text", false],
        ["audio unknown", { hasAudio: undefined }, "a.wav", "text", false],
        ["a codec named", { codec: "Windows Media Audio 9" }, "a.wav", "text", false],
        ["another extension", {}, "a.ape", "text", false],
    ])("%s", (_name, format, file, id, expected) => {
        expect(foundNoAudio({ hasAudio: false, ...format }, file, head(id))).toBe(expected);
    });
});

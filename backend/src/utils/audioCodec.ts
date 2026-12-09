/**
 * The codec vocabulary: which codecs are lossless, the one place it is written. A song's `Track.mime` holds what the
 * scanner read (`format.codec`, else `format.container`: "FLAC", "PCM", "MPEG 1 Layer 3", "Monkey's Audio", "DSF"), or
 * a mime type such as "audio/flac" on an older row. An older scan stored "audio/mpeg" for a file with no codec, so
 * that value, like none, says nothing about the file and the file's extension decides.
 *
 * Two readers ask: the library sweep prefers a lossless copy of a song in SQL (`losslessCodecSql`), and the Subsonic
 * listing estimates a bitrate in TypeScript (`isLosslessCodec`). Both match the same names as whole words, so "ape" is
 * Monkey's Audio and "grape" is not, and they can never disagree. The same module reads that string as a mime type
 * (`audioMime`), for the listing and for serving.
 *
 * Two stored strings are exceptions to the names: a WAV format tag music-metadata cannot name is stored as
 * "non-PCM (n)" and is lossless only for 65534 (extensible, which carries PCM or float); a hybrid WavPack file is
 * stored as "WavPack PCM (hybrid)" and is lossy. A bare "PCM" in a .wv file is one stored before the scan checked.
 */
import path from "path";
import { Prisma } from "@prisma/client";

/** A pattern in the one dialect JavaScript and Postgres share: the text for SQL, and its case-blind RegExp. */
function shared(pattern: string): { pattern: string; re: RegExp } {
    return { pattern, re: new RegExp(pattern, "i") };
}

/** The names a lossless codec goes by, in lower case: each is a whole word in the stored string. */
const LOSSLESS_CODECS = [
    "flac", "alac", "pcm", "float", "wavpack", "ape", "monkey", "tta", "dsd", "dsf", "lossless", "wav", "wave", "aiff",
] as const;

/** A name between two non-letters (or an end), whatever the case: both readers match it. */
const LOSSLESS = shared(`(^|[^a-z])(${LOSSLESS_CODECS.join("|")})([^a-z]|$)`);

/** The exceptions: a hybrid file, an unnamed WAV tag, and the unnamed tag that is lossless. */
const HYBRID = shared(`(^|[^a-z])hybrid([^a-z]|$)`);
const UNNAMED_WAV = shared(`^non-pcm \\(\\d+\\)$`);
const EXTENSIBLE_WAV = shared(`^non-pcm \\(65534\\)$`);

/** The extensions of files that are always lossless, which decide for a song with no codec stored. */
const LOSSLESS_EXTENSIONS = ["flac", "wav", "aif", "aiff", "aifc", "wv", "ape", "dsf", "dff"] as const;

/** A stored value that says nothing about the file: none, blank, or the "audio/mpeg" an older scan stored for a file
 * with no codec. */
const NO_CODEC = shared(`^[ \\t\\n\\r\\f\\v]*(audio/mpeg)?[ \\t\\n\\r\\f\\v]*$`);

/** What a format reader asks of a song: the codec string the scan stored (`Track.mime`) and the file's path. */
export interface SongFile {
    mime?: string | null;
    filePath?: string | null;
}

/** `SongFile` as SQL expressions, for a query: a column or `NULL::text` for each. */
export interface SongFileSql {
    mime: Prisma.Sql;
    filePath: Prisma.Sql;
}

/** What music-metadata read of a file's format that decides the codec a scan stores, and whether it found audio. */
export interface ScannedFormat {
    codec?: string;
    container?: string;
    lossless?: boolean;
    hasAudio?: boolean;
}

/**
 * The codec a scan stores: what music-metadata names (`codec`, else `container`), none when it names neither, never a
 * made-up type. A WavPack file is stored with its container ("WavPack PCM"), and "hybrid" in it when it is lossy.
 */
export function storedCodec(format: ScannedFormat): string | null {
    const named = format.codec || format.container || null;
    if (!named || format.container !== "WavPack") return named;
    return format.lossless === false ? `WavPack ${named} (hybrid)` : `WavPack ${named}`;
}

const WAV_FAMILY_IDS = new Set(["RIFF", "RIFX", "RF64", "BW64"]);

/**
 * Whether a `.wav` holds no WAV data at all (text, an MP3): its headers found no audio, name no codec or container,
 * and its first four bytes (`head`) are not a WAV-family chunk id. An RF64, RIFX or BW64 file the parser cannot read
 * is a real song and is not meant. Nor is an ASF that names a codec yet reports no audio.
 */
export function foundNoAudio(format: ScannedFormat, filePath: string, head: Uint8Array): boolean {
    if (format.hasAudio !== false || storedCodec(format) !== null || fileExtension(filePath) !== "wav") return false;
    return !WAV_FAMILY_IDS.has(String.fromCharCode(...head.subarray(0, 4)));
}

/** A WavPack song stored before the scan said whether it was hybrid: its codec is a bare "PCM" or "DSD". */
export function isUncheckedWavPack(song: SongFile): boolean {
    return fileExtension(song.filePath) === "wv" && /^(PCM|DSD)$/i.test(song.mime ?? "");
}

/** Whether a song is uncompressed WAV audio: a WAV type whose stored codec is PCM, float or extensible (or a mime
 * type, which says nothing more). The type alone cannot tell a lossy codec in a WAV. */
export function isUncompressedWav(song: SongFile): boolean {
    const codec = song.mime ?? "";
    const plain = /^(WAVE?|PCM|IEEE_FLOAT|audio\/.*)$/i.test(codec);
    return /wav(?!pack)/i.test(audioMime(song) ?? "") && (plain || EXTENSIBLE_WAV.re.test(codec));
}

/**
 * Whether a song's stored codec string names a lossless codec. With no codec stored (or the old "audio/mpeg" default),
 * the file's extension decides (a song with no file is then not lossless).
 */
export function isLosslessCodec(song: SongFile): boolean {
    const codec = song.mime;
    if (!codec || NO_CODEC.re.test(codec)) return (LOSSLESS_EXTENSIONS as readonly string[]).includes(fileExtension(song.filePath));
    if (HYBRID.re.test(codec)) return false;
    if (UNNAMED_WAV.re.test(codec)) return EXTENSIBLE_WAV.re.test(codec);
    return LOSSLESS.re.test(codec);
}

/**
 * `isLosslessCodec` for raw SQL, on a column or other text expression for the codec and the file path (`NULL::text`
 * for none); false, never null, when there is no codec.
 */
export function losslessCodecSql({ mime, filePath }: SongFileSql): Prisma.Sql {
    const byExtension = Prisma.sql`((${mime}) IS NULL OR (${mime}) ~* ${NO_CODEC.pattern})
        AND (${filePath}) ~* ${`[^/]\\.(${LOSSLESS_EXTENSIONS.join("|")})$`}`;
    const named = Prisma.sql`(${mime}) ~* ${LOSSLESS.pattern} AND (${mime}) !~* ${HYBRID.pattern}
        AND ((${mime}) !~* ${UNNAMED_WAV.pattern} OR (${mime}) ~* ${EXTENSIBLE_WAV.pattern})`;
    return Prisma.sql`COALESCE((${named}) OR (${byExtension}), false)`;
}

/** The mime types a codec or container string fixes (music-metadata's `format.codec`, else `format.container`). */
const CODEC_MIMES: [RegExp, string][] = [
    [/^flac$/i, "audio/flac"],
    [/^MPEG [12](\.5)? Layer [123]$/i, "audio/mpeg"],
    // AAC, ALAC and an mp3 stream the MP4 parser reads are all m4a files; a bare "AAC" is an ADTS .aac file.
    [/^(MPEG-4\/AAC|ALAC|MPEG-1 layer 3|M4A)(\+|$)/i, "audio/mp4"],
    [/^AAC$/i, "audio/aac"],
    [/^(OGG|Vorbis( I)?|Speex\b.*)$/i, "audio/ogg"],
    [/^opus$/i, "audio/opus"],
    [/^WAVE?$/i, "audio/wav"],
    // Containers: the strings a file with no codec of its own is stored by.
    [/^Monkey's Audio$/i, "audio/x-ape"],
    [/^AIFF(-C)?$/i, "audio/aiff"],
    [/^DSF$/i, "audio/x-dsf"],
    [/^DSDIFF\//i, "audio/x-dff"],
    [/^ASF\//i, "audio/x-ms-wma"],
    [/^Ogg$/i, "audio/ogg"],
    [/^(M4A|M4B|isom|iso2|mp4[12])(\/|$)/i, "audio/mp4"],
];

/** A file extension's mime type, the one table for listing and serving. PCM, float, DSD and the like sit in several
 * containers, so the file decides. */
const EXTENSION_MIMES: Record<string, string> = {
    mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", m4b: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac",
    ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/opus", wav: "audio/wav", aif: "audio/aiff", aiff: "audio/aiff",
    aifc: "audio/aiff", wv: "audio/x-wavpack", dsf: "audio/x-dsf", dff: "audio/x-dff", wma: "audio/x-ms-wma",
    ape: "audio/x-ape",
};

/** A path's extension in lower case, without the dot ("" for none). */
export function fileExtension(filePath: string | null | undefined): string {
    return path.extname(filePath ?? "").slice(1).toLowerCase();
}

/**
 * The mime type of a stored codec string: a stored mime type as it is (but "audio/mpeg", the old no-codec default,
 * gives way to a known extension), else what the codec fixes, else what the file's extension says, else null. A codec
 * string is never handed on as a mime type.
 */
export function audioMime(song: SongFile): string | null {
    const c = song.mime?.trim() ?? "";
    const ext = fileExtension(song.filePath);
    const byExtension = Object.prototype.hasOwnProperty.call(EXTENSION_MIMES, ext) ? EXTENSION_MIMES[ext] : null;
    if (/^audio\//i.test(c)) return NO_CODEC.re.test(c) && byExtension ? byExtension : c;
    const fixed = CODEC_MIMES.find(([pattern]) => pattern.test(c));
    // Opus or FLAC in an .ogg file is the Ogg file the stream sends, so it lists as one.
    const inOgg = ext === "ogg" || ext === "oga";
    if (fixed) return inOgg && (fixed[1] === "audio/opus" || fixed[1] === "audio/flac") ? "audio/ogg" : fixed[1];
    return byExtension;
}

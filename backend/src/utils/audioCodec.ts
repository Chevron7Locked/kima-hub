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

/** The names a lossless codec goes by, in lower case: each is a whole word in the stored string. */
const LOSSLESS_CODECS = [
    "flac", "alac", "pcm", "ieee_float", "wavpack", "ape", "monkey", "tta", "dsd", "dsf", "lossless", "wav", "wave", "aiff",
] as const;

/** The pattern both readers use: a name between two non-letters (or an end), whatever the case. */
const LOSSLESS_PATTERN = `(^|[^a-z])(${LOSSLESS_CODECS.join("|")})([^a-z]|$)`;
const LOSSLESS_RE = new RegExp(LOSSLESS_PATTERN, "i");

/** The exceptions, in the one dialect JavaScript and Postgres share: a hybrid file, an unnamed WAV tag, and the
 * unnamed tag that is lossless. */
const HYBRID_PATTERN = `(^|[^a-z])hybrid([^a-z]|$)`;
const UNNAMED_WAV_PATTERN = `^non-pcm \\(\\d+\\)$`;
const EXTENSIBLE_WAV_PATTERN = `^non-pcm \\(65534\\)$`;
const HYBRID_RE = new RegExp(HYBRID_PATTERN, "i");
const UNNAMED_WAV_RE = new RegExp(UNNAMED_WAV_PATTERN, "i");
const EXTENSIBLE_WAV_RE = new RegExp(EXTENSIBLE_WAV_PATTERN, "i");

/** The extensions of files that are always lossless, which decide for a song with no codec stored. */
const LOSSLESS_EXTENSIONS = ["flac", "wav", "aif", "aiff", "aifc", "wv", "ape", "dsf", "dff"] as const;

/** A stored value that says nothing about the file: none, blank, or the "audio/mpeg" an older scan stored for a file
 * with no codec. */
const NO_CODEC_PATTERN = `^[ \\t\\n\\r\\f\\v]*(audio/mpeg)?[ \\t\\n\\r\\f\\v]*$`;
const NO_CODEC_RE = new RegExp(NO_CODEC_PATTERN, "i");

/** What music-metadata read of a file's format that decides the codec a scan stores. */
export interface ScannedFormat {
    codec?: string;
    container?: string;
    lossless?: boolean;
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

/** A WavPack song stored before the scan said whether it was hybrid: its codec is a bare "PCM" or "DSD". */
export function isUncheckedWavPack(codec: string | null | undefined, filePath: string | null | undefined): boolean {
    return fileExtension(filePath) === "wv" && /^(PCM|DSD)$/i.test(codec ?? "");
}

/** Whether a stored codec is uncompressed WAV audio (or a mime type, which says nothing more). */
export function isUncompressedWavCodec(codec: string | null | undefined): boolean {
    return /^(WAVE?|PCM|IEEE_FLOAT|audio\/.*)$/i.test(codec ?? "") || EXTENSIBLE_WAV_RE.test(codec ?? "");
}

/**
 * Whether a stored codec string names a lossless codec. With no codec stored (or the old "audio/mpeg" default), the
 * file's extension decides (`filePath` is null for a song with no file, which is then not lossless).
 */
export function isLosslessCodec(codec: string | null | undefined, filePath: string | null | undefined): boolean {
    if (!codec || NO_CODEC_RE.test(codec)) return (LOSSLESS_EXTENSIONS as readonly string[]).includes(fileExtension(filePath));
    if (HYBRID_RE.test(codec)) return false;
    if (UNNAMED_WAV_RE.test(codec)) return EXTENSIBLE_WAV_RE.test(codec);
    return LOSSLESS_RE.test(codec);
}

/**
 * `isLosslessCodec` for raw SQL, on a column or other text expression and the file path's (`NULL::text` for none);
 * false, never null, when there is no codec.
 */
export function losslessCodecSql(codec: Prisma.Sql, filePath: Prisma.Sql): Prisma.Sql {
    const byExtension = Prisma.sql`((${codec}) IS NULL OR (${codec}) ~* ${NO_CODEC_PATTERN})
        AND (${filePath}) ~* ${`[^/]\\.(${LOSSLESS_EXTENSIONS.join("|")})$`}`;
    const named = Prisma.sql`(${codec}) ~* ${LOSSLESS_PATTERN} AND (${codec}) !~* ${HYBRID_PATTERN}
        AND ((${codec}) !~* ${UNNAMED_WAV_PATTERN} OR (${codec}) ~* ${EXTENSIBLE_WAV_PATTERN})`;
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
export function audioMime(codec: string | null, filePath?: string | null): string | null {
    const c = codec?.trim() ?? "";
    const ext = fileExtension(filePath);
    const byExtension = Object.prototype.hasOwnProperty.call(EXTENSION_MIMES, ext) ? EXTENSION_MIMES[ext] : null;
    if (/^audio\//i.test(c)) return NO_CODEC_RE.test(c) && byExtension ? byExtension : c;
    const fixed = CODEC_MIMES.find(([pattern]) => pattern.test(c));
    // Opus or FLAC in an .ogg file is the Ogg file the stream sends, so it lists as one.
    const inOgg = ext === "ogg" || ext === "oga";
    if (fixed) return inOgg && (fixed[1] === "audio/opus" || fixed[1] === "audio/flac") ? "audio/ogg" : fixed[1];
    return byExtension;
}

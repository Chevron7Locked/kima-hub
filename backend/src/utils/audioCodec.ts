/**
 * The codec vocabulary: which codecs are lossless, the one place it is written. A song's `Track.mime` holds the codec
 * string the scanner read (`metadata.format.codec`: "FLAC", "ALAC", "PCM", "MPEG 1 Layer 3"), or a mime type such as
 * "audio/flac" on an older row.
 *
 * Two readers ask: the library sweep prefers a lossless copy of a song in SQL (`losslessCodecSql`), and the Subsonic
 * listing estimates a bitrate in TypeScript (`isLosslessCodec`). Both match the same names as whole words, so "ape" is
 * Monkey's Audio and "grape" is not, and they can never disagree. The same module reads that string as a mime type
 * (`audioMime`), for the listing and for serving.
 */
import path from "path";
import { Prisma } from "@prisma/client";

/** The names a lossless codec goes by, in lower case: each is a whole word in the stored string. */
const LOSSLESS_CODECS =["flac", "alac", "pcm", "wavpack", "ape", "monkey", "tta", "dsd", "lossless", "wav", "wave", "aiff"] as const;

/** The pattern both readers use: a name between two non-letters (or an end), whatever the case. */
const LOSSLESS_PATTERN = `(^|[^a-z])(${LOSSLESS_CODECS.join("|")})([^a-z]|$)`;
const LOSSLESS_RE = new RegExp(LOSSLESS_PATTERN, "i");

/** Whether a stored codec string names a lossless codec. A song with none stored is not. */
export function isLosslessCodec(codec: string | null | undefined): boolean {
    return codec ? LOSSLESS_RE.test(codec) : false;
}

/** `isLosslessCodec` for raw SQL, on a column or other text expression; false (never null) when there is no codec. */
export function losslessCodecSql(codec: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`COALESCE((${codec}) ~* ${LOSSLESS_PATTERN}, false)`;
}

/** The mime types a codec string fixes (music-metadata's `format.codec`, as the scan stores it). */
const CODEC_MIMES: [RegExp, string][] = [
    [/^flac$/i, "audio/flac"],
    [/^MPEG [12](\.5)? Layer [123]$/i, "audio/mpeg"],
    // AAC, ALAC and an mp3 stream the MP4 parser reads are all m4a files; a bare "AAC" is an ADTS .aac file.
    [/^(MPEG-4\/AAC|ALAC|MPEG-1 layer 3|M4A)(\+|$)/i, "audio/mp4"],
    [/^AAC$/i, "audio/aac"],
    [/^(OGG|Vorbis( I)?|Speex\b.*)$/i, "audio/ogg"],
    [/^opus$/i, "audio/opus"],
    [/^WAV$/i, "audio/wav"],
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
 * The mime type of a stored codec string: a stored mime type as it is, else what the codec fixes, else what the file's
 * extension says, else null. A codec string is never handed on as a mime type.
 */
export function audioMime(codec: string | null, filePath?: string | null): string | null {
    const c = codec?.trim() ?? "";
    if (/^audio\//i.test(c)) return c;
    const fixed = CODEC_MIMES.find(([pattern]) => pattern.test(c));
    const ext = fileExtension(filePath);
    // Opus in an .ogg file is the Ogg file the stream sends, so it lists as one.
    if (fixed) return fixed[1] === "audio/opus" && (ext === "ogg" || ext === "oga") ? "audio/ogg" : fixed[1];
    return Object.prototype.hasOwnProperty.call(EXTENSION_MIMES, ext) ? EXTENSION_MIMES[ext] : null;
}

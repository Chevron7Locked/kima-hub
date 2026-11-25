/**
 * The saved queue: the list of songs a person's player left behind, kept on their playback state so any device can
 * pick it up. This is the one place that knows what an entry holds and which entries a client may be shown.
 *
 * - An entry carries what a player needs to draw it (title, artist, album, cover), so a device lists the queue without
 *   asking for every song. Kima is the source of truth for those details: a save, web or Subsonic, sends song ids (a
 *   web save sends entries, of which only the id is read), and the entry stored is Kima's own description of the song.
 *   An id Kima does not know is left out.
 * - A Discover song is never stored in a queue ("Discover is only Discover"): a save leaves it out like an unknown id
 *   (`ON_LIBRARY_ALBUM_LOCATION`, which the library sweep also reads a replacing copy with). A song whose file went
 *   missing, or that was read as corrupt, is stored (it may come back) and hidden on read. A client sends back the
 *   queue it was shown, which lacks those songs, so a save that replaces the queue keeps the ones the stored queue
 *   holds, each beside the songs it sat between (`planQueue`).
 * - A client is shown each song as it is now (an edited title, a renamed artist, a new cover), not as saved, and only
 *   the playable songs of the stored queue. The stored queue is left as it is, so a song whose file comes back returns
 *   to it. When the current song is left out, the next playable one becomes current (else the last one before it), and
 *   the position is the saved current song's own, so the song standing in for it starts from 0.
 * - The index kept with the queue and the entries stay in one coordinate system: the stored one. A client counts what
 *   it was shown, so a save carries the index into the stored queue (`planQueue` for a queue sent as ids, whole or as
 *   entries, `indexIntoStoredQueue` for one that sends no queue and names the current song), and no index is stored
 *   past the stored queue's last entry.
 * - Every save takes the person's turn (`lockPlaybackState`) in the transaction that writes: an advisory lock on the
 *   person, then their state row, which is what the library sweep waits on when it rewrites a queue that holds a song
 *   it retires. The sweep waits on no row of a person whose queue lacks the song it retires (or who has no row yet), so
 *   a save that sends song ids first holds the songs it stores until it commits (`lockForQueueSave`: only the ones that
 *   will be stored). The order is the sweep's: the person's turn, the songs, then the state row. A save that sends no
 *   queue but names the current song holds that one song (a limit of 1), and a podcast episode a save names is checked
 *   under the same turn (`namesEpisode`), so a song or episode that is gone is stored as none.
 * - A save reads the queue limit (`queueLimit`) before it opens its transaction, never inside it: the read may take its
 *   own connection from the pool, and a save must not hold one connection while it waits for a second.
 *
 * The interface is what a caller does with a person's playback state: read a web request into a save (`readWebSave`),
 * save it (`saveWebState`), read the state a client is shown (`readPlaybackState`), clear it (`clearPlaybackState`),
 * save a Subsonic app's queue (`saveQueueOfIds`) and read it for one (`playableQueue`). The locks, the plan and the
 * write are inside, in one order. `entriesOf`, `hydrateQueue` and `ON_LIBRARY_ALBUM_LOCATION` are what the library
 * sweep reads a queue it rewrites with.
 */
import { prisma, Prisma } from "../utils/db";
import { PLAYABLE_SONG } from "../utils/playableSong";
import { getSystemSettings, QUEUE_LENGTH } from "../utils/systemSettings";
import { logger } from "../utils/logger";

export type QueueEntry = {
    id: string;
    title?: string;
    /** The title as edited in Kima; the web player reads it too. */
    displayTitle?: string | null;
    duration?: number;
    artist?: { id?: string; name?: string } | null;
    album?: { id?: string; title?: string; coverArt?: string | null } | null;
};

/** The entries of a stored queue; anything in it that is not an entry with an id is left out. */
export function entriesOf(queue: unknown): QueueEntry[] {
    if (!Array.isArray(queue)) return [];
    return queue
        .map((item) => (item && typeof item === "object" ? (item as QueueEntry) : null))
        .filter((item): item is QueueEntry => Boolean(item?.id));
}

/** What a song is read for when an entry is made of it: the one select, so a saved entry and a shown one agree. */
const DESCRIBED = {
    id: true,
    title: true,
    displayTitle: true,
    duration: true,
    album: {
        select: {
            id: true,
            title: true,
            displayTitle: true,
            coverUrl: true,
            userCoverUrl: true,
            artist: { select: { id: true, name: true, displayName: true } },
        },
    },
} satisfies Prisma.TrackSelect;

function describeSong(t: Prisma.TrackGetPayload<{ select: typeof DESCRIBED }>): QueueEntry {
    return {
        id: t.id,
        title: t.title,
        displayTitle: t.displayTitle,
        duration: t.duration ?? undefined,
        artist: t.album?.artist ? { id: t.album.artist.id, name: t.album.artist.displayName || t.album.artist.name } : null,
        album: t.album ? { id: t.album.id, title: t.album.displayTitle || t.album.title, coverArt: t.album.userCoverUrl || t.album.coverUrl } : null,
    };
}

/**
 * Song ids as the full entries a player stores and renders, in the given order; ids Kima does not know are left out. It
 * describes the song as it is now (edited title, display artist name, chosen cover). `only` narrows which songs count.
 */
export async function hydrateQueue(
    ids: string[],
    db: Pick<Prisma.TransactionClient, "track"> = prisma,
    only: Prisma.TrackWhereInput = {},
): Promise<QueueEntry[]> {
    if (ids.length === 0) return [];

    const tracks = await db.track.findMany({ where: { id: { in: ids }, ...only }, select: DESCRIBED });
    const byId = new Map(tracks.map((t) => [t.id, describeSong(t)]));
    return ids.map((id) => byId.get(id)).filter((entry): entry is QueueEntry => entry != null);
}

// The operator's queue length limit, clamped on read in case the stored value was edited by hand, through the system
// settings (a save drops the cache, so a new limit applies at once). Every save cuts to it. A failed read must not stop
// a queue saving: it falls back to the default and says so.
export async function queueLimit(): Promise<number> {
    let value: number = QUEUE_LENGTH.default;
    try {
        const settings = await getSystemSettings();
        if (settings?.maxQueueLength) value = settings.maxQueueLength;
    } catch (error) {
        logger.warn("[SavedQueue] Could not read the queue length limit, using the default:", error);
    }
    return Math.min(QUEUE_LENGTH.max, Math.max(QUEUE_LENGTH.min, Math.floor(value)));
}

// The song ids of a queue a web client sends as entries, and the place it is on counted over those ids. Only an entry's
// id is read (`planQueue`). Entries without an id are dropped, and the index (a whole number of 0 or more, checked with
// `isQueueIndex`) moves back by the ones dropped before it, so an index whose own entry was dropped points at the next
// entry kept.
function queueIdsOf(raw: readonly unknown[], index: number): { ids: string[]; clientIndex: number } {
    const idOf = (item: unknown): string | null => {
        const id = item && typeof item === "object" ? (item as { id?: unknown }).id : undefined;
        return id ? String(id) : null;
    };
    const droppedBefore = raw.slice(0, index).filter((item) => idOf(item) === null).length;
    return { ids: raw.flatMap((item) => idOf(item) ?? []), clientIndex: index - droppedBefore };
}

// Where in the stored queue a save that sends no queue puts the current song. The client counts what it was shown,
// which leaves out the unplayable songs, so its index is mapped onto the stored queue. When it names the song, the song
// decides: the stored index that holds it (the client's own count when that is where the song is, else the nearest
// place it sits). A song the stored queue does not hold, or none named, leaves the mapped index.
function pointIntoStored(stored: readonly QueueEntry[], clientIndex: number, trackId: unknown, playable: ReadonlySet<string>): number {
    if (stored.length === 0) return 0;
    const shownAt = stored.flatMap((item, i) => (playable.has(item.id) ? [i] : []));
    const counted = Math.min(clientIndex, stored.length - 1);
    const mapped = shownAt.length === 0 ? counted : shownAt[Math.min(clientIndex, shownAt.length - 1)];
    if (!namesSong(trackId)) return mapped;
    for (const at of [mapped, counted]) if (stored[at].id === trackId) return at;
    return placeNearest(stored, trackId, mapped) ?? mapped;
}

/** Where the stored queue holds the song, the place nearest `to` when it sits more than once; null when it does not. */
function placeNearest(stored: readonly QueueEntry[], id: unknown, to: number): number | null {
    const holding = stored.flatMap((item, i) => (item.id === id ? [i] : []));
    if (holding.length === 0) return null;
    return holding.reduce((best, i) => (Math.abs(i - to) < Math.abs(best - to) ? i : best));
}

/** Whether a save names a song: an id that is text and not empty. */
const namesSong = (trackId: unknown): trackId is string => typeof trackId === "string" && trackId !== "";

/** Whether a value is a place in a queue: a whole number of 0 or more. */
const isQueueIndex = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Whether a save that sends no queue says where the player is: an index, or the song it is on. */
function namesCurrentSong(clientIndex: unknown, trackId: unknown): boolean {
    return typeof clientIndex === "number" || namesSong(trackId);
}

// Takes the person's turn to save, then their state row, until the transaction ends. The turn is a lock on the person
// (a first save has no row yet, and two saves of one person never meet); the row is what the library sweep rewriting a
// queue waits on. Every save takes it, web or Subsonic.
async function lockPlaybackState(tx: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">, userId: string): Promise<void> {
    await takeTurn(tx, userId);
    await lockStateRow(tx, userId);
}

async function takeTurn(tx: Pick<Prisma.TransactionClient, "$executeRaw">, userId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`playback-state:${userId}`}, 0))`;
}

async function lockStateRow(tx: Pick<Prisma.TransactionClient, "$queryRaw">, userId: string): Promise<void> {
    await tx.$queryRaw`SELECT "userId" FROM "PlaybackState" WHERE "userId" = ${userId} FOR UPDATE`;
}

// The index to store for a save that sends no queue, worked out against the queue as it stands. The state row is
// locked first, so a queue being written at the same moment finishes first and the caller's write lands before any
// other. A song the stored queue does not hold moves nothing (`null`: stored index and song stay). With an index, no
// stored queue gives 0; naming the song with no index finds it (nearest the stored index if twice).
async function indexIntoStoredQueue(
    tx: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw" | "playbackState" | "track">,
    userId: string,
    clientIndex: number | null | undefined,
    trackId: unknown,
): Promise<number | null> {
    await lockPlaybackState(tx, userId);
    const state = await tx.playbackState.findUnique({ where: { userId }, select: { queue: true, currentIndex: true } });
    const stored = entriesOf(state?.queue);
    if (namesSong(trackId) && !stored.some((item) => item.id === trackId)) return null;
    if (typeof clientIndex !== "number") return placeNearest(stored, trackId, state?.currentIndex ?? 0);
    if (stored.length === 0) return 0;
    const playable = new Set(
        (await tx.track.findMany({ where: { id: { in: stored.map((item) => item.id) }, ...PLAYABLE_SONG }, select: { id: true } })).map((t) => t.id),
    );
    return pointIntoStored(stored, clientIndex, trackId, playable);
}

/** A playback state row as stored. */
type PlaybackStateRow = Prisma.PlaybackStateGetPayload<object>;

// Where the client's current place sits in the queue as stored, which leaves out the ids Kima did not know. Dropped
// places before it no longer count, so the stored index still names the client's place, counted by place, not by song
// (a song listed twice is two places). `queueLength` is the stored queue's size. `placeKept` is whether that place is
// stored; when not, the stored index is the place now standing in for it, the last one at most.
function storedPlaceOf(
    ids: readonly string[],
    known: ReadonlySet<string>,
    queueLength: number,
    clientIndex: number,
): { index: number; placeKept: boolean } {
    if (queueLength === 0) return { index: 0, placeKept: false };
    const before = ids.slice(0, clientIndex).filter((id) => known.has(id)).length;
    return { index: Math.min(before, queueLength - 1), placeKept: known.has(ids[clientIndex]) && before < queueLength };
}

// Holds the rows of the songs a save is about to read until the transaction ends, so the sweep (which holds the rows of
// the songs it retires and skips ones another transaction holds until its next run) and the save go one at a time: a
// song retired first is not read, one read first is not retired. A key lock, which only a retiring or deleting
// transaction conflicts with, so ordinary edits go on.
async function holdSongs(tx: Pick<Prisma.TransactionClient, "$queryRaw">, ids: readonly string[]): Promise<ReadonlySet<string>> {
    if (ids.length === 0) return new Set();
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Track" WHERE id = ANY(${[...new Set(ids)]}::text[]) ORDER BY id FOR KEY SHARE`;
    return new Set(rows.map((row) => row.id));
}

/**
 * A location filter, not the playable-song rule: a stored queue keeps a song whose file is missing or corrupt (it may
 * come back) and hides it on read, so only a Discover song is left out, by its album's location.
 */
export const ON_LIBRARY_ALBUM_LOCATION = { album: { location: "LIBRARY" } } satisfies Prisma.TrackWhereInput;

// What a save that sends song ids takes before it reads them, in the sweep's order: the person's turn, the songs
// (`holdSongs`), then the state row. Only the songs the queue will store are held (library songs, the first `limit`
// in id order) and returned for `planQueue`. A save with no ids takes the turn and the row; one storing no queue but
// naming a song has a `limit` of 1, read before the transaction opens.
async function lockForQueueSave(
    tx: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw" | "track">,
    userId: string,
    ids: readonly string[],
    limit: number,
): Promise<ReadonlySet<string>> {
    await takeTurn(tx, userId);
    const storable =
        ids.length === 0 ? new Set<string>() : new Set((await tx.track.findMany({ where: { id: { in: [...new Set(ids)] }, ...ON_LIBRARY_ALBUM_LOCATION }, select: { id: true } })).map((t) => t.id));
    const candidates = ids.filter((id) => storable.has(id));
    const taken = new Set<string>();
    // That read takes no lock, so a song it saw may be gone once the hold gets its turn (the sweep retired it): the
    // hold comes back short, and the next songs in line are held to fill the places it left, until the queue is full.
    for (let start = 0, end = Math.min(limit, candidates.length); start < end; ) {
        for (const id of await holdSongs(tx, candidates.slice(start, end))) taken.add(id);
        start = end;
        // Places, not songs: only the places looked at count, so a repeat further down the list takes none of the room.
        const stored = candidates.slice(0, end).filter((id) => taken.has(id)).length;
        end = Math.min(candidates.length, end + Math.max(0, limit - stored));
    }
    await lockStateRow(tx, userId);
    return taken;
}

// Whether the id a web player sends for the episode it is on names one Kima holds: `<podcast id>:<episode id>`, with
// the episode belonging to that podcast. Anything else (another shape, an episode of another show, a removed one) names
// nothing. Read under the person's turn, so it agrees with the state it is stored in.
async function namesEpisode(tx: Pick<Prisma.TransactionClient, "podcastEpisode">, podcastId: unknown): Promise<boolean> {
    if (typeof podcastId !== "string") return false;
    const parts = podcastId.split(":");
    if (parts.length !== 2 || parts[0] === "" || parts[1] === "") return false;
    return (await tx.podcastEpisode.findFirst({ where: { id: parts[1], podcastId: parts[0] }, select: { id: true } })) !== null;
}

// A queue sent as song ids, stored under `lockForQueueSave`'s locks (only `held` songs are read). Unknown ids and
// Discover songs are left out; a missing or corrupt one is kept (hidden on read), one gone from the library is not.
// The queue is cut to `limit`, `clientIndex` moves to its place now, stored hidden songs stay (`hiddenBehind`)
// without pushing one out. `sameAsShown`: queue and place match what was shown (a stand-in never does).
async function planQueue(
    tx: Pick<Prisma.TransactionClient, "track" | "playbackState">,
    userId: string,
    ids: string[],
    clientIndex: number,
    limit: number,
    held: ReadonlySet<string>,
): Promise<{ queue: QueueEntry[] | null; currentIndex: number; placeKept: boolean; sameAsShown: boolean }> {
    const known = await hydrateQueue(ids.filter((id) => held.has(id)), tx, ON_LIBRARY_ALBUM_LOCATION);
    const sent = known.slice(0, limit);
    const place = storedPlaceOf(ids, new Set(known.map((item) => item.id)), sent.length, clientIndex);

    const state = await tx.playbackState.findUnique({ where: { userId }, select: { queue: true, currentIndex: true } });
    const storedIds = entriesOf(state?.queue).map((item) => item.id);
    const every = [...new Set([...sent.map((item) => item.id), ...storedIds])];
    const playable = new Set(
        every.length === 0 ? [] : (await tx.track.findMany({ where: { id: { in: every }, ...PLAYABLE_SONG }, select: { id: true } })).map((t) => t.id),
    );

    const behind = hiddenBehind(sent.map((item) => item.id), storedIds, playable);
    const described = new Map(
        (await hydrateQueue([...new Set([...behind.values()].flat())], tx, ON_LIBRARY_ALBUM_LOCATION)).map((item) => [item.id, item] as const),
    );
    let room = limit - sent.length;
    const queue: QueueEntry[] = [];
    const sentAt: number[] = [];
    for (let at = 0; at <= sent.length; at++) {
        for (const id of behind.get(at) ?? []) {
            const hidden = described.get(id);
            if (hidden && room > 0) {
                queue.push(hidden);
                room--;
            }
        }
        if (at < sent.length) {
            sentAt.push(queue.length);
            queue.push(sent[at]);
        }
    }
    const currentIndex = sent.length > 0 ? sentAt[place.index] : 0;

    const isPlayable = (id: string) => playable.has(id);
    const before = shownPlace(storedIds, state?.currentIndex ?? 0, isPlayable);
    const after = shownPlace(queue.map((item) => item.id), currentIndex, isPlayable);
    const sameAsShown = state !== null && before.onPlace && before.index === after.index && before.ids.length === after.ids.length && before.ids.every((id, at) => id === after.ids[at]);
    return { queue: queue.length > 0 ? queue : null, currentIndex, placeKept: place.placeKept, sameAsShown };
}

// Where the songs a stored queue holds but the client was not shown (missing, corrupt) go back in a queue it sends:
// beside the song before them in the stored queue, or at the head in front of the song after, whichever the sent queue
// still holds. A queue sent with none of the stored songs is new and takes none. Stored songs match in order. Returns,
// for each place in the sent queue (and one past its end), the ids of the hidden songs that go in front of it.
function hiddenBehind(sent: readonly string[], stored: readonly string[], playable: ReadonlySet<string>): Map<number, string[]> {
    const behind = new Map<number, string[]>();
    const put = (at: number, id: string) => behind.set(at, [...(behind.get(at) ?? []), id]);
    const atHead: string[] = [];
    const sentSet = new Set(sent);
    let cursor = 0;
    let anchored = false;
    for (const id of stored) {
        const at = sent.indexOf(id, cursor);
        if (at >= 0) {
            if (!anchored) atHead.forEach((hidden) => put(at, hidden));
            anchored = true;
            cursor = at + 1;
        } else if (!playable.has(id) && !sentSet.has(id)) {
            if (anchored) put(cursor, id);
            else atHead.push(id);
        }
    }
    return behind;
}

/**
 * What a client is shown of a queue: the songs it can play, in order, and the place it is on counted over those. A
 * place that is not a playable song is stood in for by the next playable one, the last one at most.
 */
function shownPlace(
    ids: readonly string[],
    index: number,
    isPlayable: (id: string) => boolean,
): { ids: string[]; index: number; onPlace: boolean } {
    const shown = ids.filter(isPlayable);
    const placeIn = Math.min(Math.max(index, 0), Math.max(ids.length - 1, 0));
    const before = ids.slice(0, placeIn).filter(isPlayable).length;
    return {
        ids: shown,
        index: shown.length === 0 ? 0 : Math.min(before, shown.length - 1),
        // Whether the place itself is shown, and not a song standing in for it.
        onPlace: ids.length > 0 && isPlayable(ids[placeIn]),
    };
}

const INT32_MAX = 2_147_483_647;
/**
 * The wait for the row lock counts toward a transaction's time limit (5 s by default), and a long queue takes a while
 * to read.
 */
const SAVE_TIMEOUT_MS = 30_000;

// A Subsonic app's queue save: song ids and the place. The songs and the state row are locked, read, planned
// (`planQueue`) and written in one transaction (a sweep retiring a song finishes first). A current song left out is
// replaced by the song now in its place, from its start; a hidden one keeps the row's position, shown as the stand-
// in from 0 until the file returns. Index and position must be whole numbers of 0 or more, else it throws first.
export async function saveQueueOfIds(
    userId: string,
    save: { ids: string[]; clientIndex: number; position: number; changedBy: string },
): Promise<void> {
    if (!isQueueIndex(save.clientIndex) || !isQueueIndex(save.position)) {
        throw new TypeError("saveQueueOfIds: the index and the position are whole numbers of 0 or more");
    }
    const limit = await queueLimit();
    await prisma.$transaction(async (tx) => {
        const held = await lockForQueueSave(tx, userId, save.ids, limit);
        const plan = await planQueue(tx, userId, save.ids, save.clientIndex, limit, held);
        const data = {
            playbackType: "track",
            trackId: plan.queue?.[plan.currentIndex]?.id ?? null,
            audiobookId: null,
            podcastId: null,
            queue: plan.queue ? (plan.queue as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
            // A queue a Subsonic app saved did not come from a Kima page.
            queueSource: null,
            currentIndex: plan.currentIndex,
            isShuffle: false,
            // The column is a 32-bit integer; a larger number from a client is no position anyone reached.
            // The position is the current place's own: another place holding the same song does not carry it.
            position: plan.placeKept ? Math.min(save.position, INT32_MAX) : 0,
            changedBy: save.changedBy,
        };
        await tx.playbackState.upsert({ where: { userId }, update: data, create: { userId, ...data } });
    }, { timeout: SAVE_TIMEOUT_MS });
}

/** The saved queue as a client is shown it. */
export interface PlayableQueue {
    queue: QueueEntry[];
    currentIndex: number;
    position: number;
    /**
     * For a track state that names a track: the current song of the shown queue, or with no queue shown the track named
     * while it is playable. None when it names none. A podcast or audiobook state: the track as stored.
     */
    trackId: string | null;
}

export async function playableQueue(
    state: { playbackType: string; queue: unknown; currentIndex: number; position: number; trackId?: string | null } | null,
): Promise<PlayableQueue> {
    const saved = entriesOf(state?.queue);
    const named = state?.trackId ?? null;
    const shownTrack = state?.playbackType === "track" && named !== null;
    const asked = [...saved.map((item) => item.id), ...(shownTrack ? [named] : [])];
    const now = new Map(
        asked.length === 0
            ? []
            : (await prisma.track.findMany({ where: { id: { in: asked }, ...PLAYABLE_SONG }, select: DESCRIBED })).map(
                  (t) => [t.id, describeSong(t)] as const,
              ),
    );
    // Each song is shown as it is now (an edited title, a renamed artist, a new cover), not as it was when saved.
    const queue = saved.flatMap((item) => now.get(item.id) ?? []);
    const { index: currentIndex, onPlace } = shownPlace(saved.map((item) => item.id), state?.currentIndex ?? 0, (id) => now.has(id));
    // A track state that names a track is shown the current song of the queue as shown (a stand-in when the stored one
    // is hidden), whatever the stored name says. With no queue shown, the name stays only while that song is playable.
    // No name stays none. A podcast or audiobook state is not music playback: it keeps the music queue underneath and
    // returns the track as stored. `shownPlace` gives an index into the shown queue whenever it holds a song.
    let trackId: string | null = named;
    if (shownTrack) trackId = queue.length > 0 ? queue[currentIndex].id : now.has(named) ? named : null;
    return {
        queue,
        currentIndex,
        // The position is the saved current song's own: a song standing in for a hidden current one starts from 0.
        position: onPlace ? (state?.position ?? 0) : 0,
        trackId,
    };
}

/**
 * A playback state row as a client is shown it, asked for or just saved: only the queue's playable songs, the index
 * into those, and, for a track state that names a track, the shown queue's current song. No row stays no row.
 */
async function shownState(state: PlaybackStateRow | null) {
    if (!state) return state;
    const shown = await playableQueue(state);
    if (!Array.isArray(state.queue)) return { ...state, trackId: shown.trackId };
    return {
        ...state,
        queue: shown.queue.length > 0 ? shown.queue : null,
        queueSource: shown.queue.length > 0 ? state.queueSource : null,
        currentIndex: shown.currentIndex,
        position: shown.position,
        trackId: shown.trackId,
    };
}

// The time of a state as the server answers it (`updatedAt` in JSON): an ISO 8601 date and time with its zone.
const SEEN_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

// The time of the state a save or a clear says it saw (`expectedUpdatedAt`), or null when what was sent is not one: not
// text, or not an ISO 8601 date and time with its zone. `new Date` alone would take "1" as a year and "2026-01-01" as
// midnight, times the server never answered, so a check against one can only fail.
function seenTime(raw: unknown): Date | null {
    if (typeof raw !== "string" || !SEEN_TIME.test(raw)) return null;
    const at = new Date(raw);
    return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * The answer to a save or a clear that named a time other than the stored one (409): the state as stored now, shown as
 * a read shows it, so the client can take it up without asking again. The one body both answer with.
 */
async function changedSinceRead(current: PlaybackStateRow | null) {
    return { error: "Playback state changed since it was read", state: await shownState(current) };
}

/**
 * What a refused request is logged as (`reason`, which never carries a value the client sent) and, when it has one,
 * what the client is told.
 */
export type Refusal = { reason: string; answer?: string };

/** A playback state as a client is shown it (null: none), and the answer to a save or clear that named a stale time. */
export type ShownState = Awaited<ReturnType<typeof shownState>>;
export type ChangedAnswer = Awaited<ReturnType<typeof changedSinceRead>>;

/** A web save, read from a request body: every field is the shape the save needs, or left out. */
export type WebSave = {
    playbackType: "track" | "audiobook" | "podcast";
    trackId?: string | null;
    audiobookId?: string | null;
    podcastId?: string | null;
    /** The entries the client sent, of which only the ids are read. Left out unless the client sent an array. */
    queue?: readonly unknown[];
    currentIndex?: number;
    isShuffle?: boolean;
    /**
     * Where the queue came from (a short page address such as `album:<id>`); null when none was sent or it is not one.
     */
    queueSource: string | null;
    /** The time of the state the client saw (`updatedAt`): the save writes only while that is still the stored time. */
    seenAt: Date | null;
};

const PLAYBACK_TYPES = ["track", "audiobook", "podcast"] as const;
const SEEN_TIME_REQUIRED = "expectedUpdatedAt: an ISO date and time required";
const INDEX_REQUIRED = "currentIndex: a whole number of 0 or more required";
// A queue source is a short page address such as `album:<id>`; anything longer is not one and is dropped.
const MAX_QUEUE_SOURCE_LENGTH = 200;
/** Who saved the queue, as a Subsonic app reads it (`changedBy`): a save from the web is Kima's. */
const CHANGED_BY = "Kima";

// A web save as its request body sends it, or why it is refused. A refusal is a person's mistake, answered before the
// database is touched: a type that is none of the three, a time that is not an ISO date and time, an index that is no
// place in a queue (not clamped), or an id that is not text or null. A client that predates the time sends none, and
// its save then writes whatever is stored.
export function readWebSave(body: unknown): { save: WebSave } | { refused: Refusal } {
    const sent = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const { playbackType, trackId, audiobookId, podcastId, queue, currentIndex, isShuffle, queueSource, expectedUpdatedAt } = sent;

    if (!PLAYBACK_TYPES.some((type) => type === playbackType)) {
        return { refused: { reason: "playbackType: track, audiobook or podcast required", answer: "playbackType must be track, audiobook or podcast" } };
    }
    let seenAt: Date | null = null;
    if (expectedUpdatedAt !== undefined) {
        seenAt = seenTime(expectedUpdatedAt);
        if (!seenAt) return { refused: { reason: SEEN_TIME_REQUIRED } };
    }
    // Null is left out.
    if (currentIndex !== undefined && currentIndex !== null && !isQueueIndex(currentIndex)) {
        return { refused: { reason: INDEX_REQUIRED } };
    }
    for (const [name, value] of [["trackId", trackId], ["audiobookId", audiobookId], ["podcastId", podcastId]] as const) {
        if (value !== undefined && value !== null && typeof value !== "string") {
            return { refused: { reason: `${name}: text or null required` } };
        }
    }
    return {
        save: {
            playbackType: playbackType as WebSave["playbackType"],
            trackId: trackId as string | null | undefined,
            audiobookId: audiobookId as string | null | undefined,
            podcastId: podcastId as string | null | undefined,
            queue: Array.isArray(queue) ? queue : undefined,
            currentIndex: typeof currentIndex === "number" ? currentIndex : undefined,
            isShuffle: typeof isShuffle === "boolean" ? isShuffle : undefined,
            queueSource: typeof queueSource === "string" && queueSource.length > 0 && queueSource.length <= MAX_QUEUE_SOURCE_LENGTH ? queueSource : null,
            seenAt,
        },
    };
}

/** A person's playback state as a client is shown it; none when they have none. */
export async function readPlaybackState(userId: string) {
    return shownState(await prisma.playbackState.findUnique({ where: { userId } }));
}

// A web save: the state a player left (what it plays, its queue and place, shuffle), written under the person's turn.
// Answers the state as a read would show it; when the save named a time the stored state no longer has (or the state is
// gone), it writes nothing and answers the state as stored (`changed`). A save without a `queue` never clears the
// stored queue. A book or episode save sends an empty queue and index 0 and leaves the stored queue and source alone.
export async function saveWebState(
    userId: string,
    save: WebSave,
): Promise<{ saved: ShownState } | { changed: ChangedAnswer }> {
    const { playbackType, trackId, audiobookId, podcastId, queue, currentIndex, isShuffle, queueSource, seenAt } = save;
    const isTrack = playbackType === "track";
    const queueProvided = isTrack && queue !== undefined;
    const indexOnly = isTrack && !queueProvided && namesCurrentSong(currentIndex, trackId);
    const sent = queueProvided ? queueIdsOf(queue, currentIndex ?? 0) : null;
    // The limit is read here, before the transaction opens: the read may take a connection of its own, and a save
    // holding one must not wait for a second. A save that sends no queue holds at most the one song it names.
    const limit = sent ? await queueLimit() : 1;

    // The queue as it will be stored: the songs of the ids sent, as Kima describes them, cut to the limit.
    const replacementFor = async (tx: Prisma.TransactionClient, ids: string[], clientIndex: number, held: ReadonlySet<string>) => {
        const planned = await planQueue(tx, userId, ids, clientIndex, limit, held);
        return {
            currentIndex: planned.currentIndex,
            // Whether the client is shown the queue and place it already was, which is when its position stays.
            sameAsShown: planned.sameAsShown,
            // The current song is the stored queue's current entry, whatever `trackId` the save sent or left out: a
            // named song the plan left out (unknown, on a Discover album) or cut at the limit never stays beside
            // a queue that does not hold it, so the two never disagree.
            trackId: planned.queue?.[planned.currentIndex]?.id ?? null,
            storedQueue: planned.queue === null ? Prisma.DbNull : (planned.queue as unknown as Prisma.InputJsonValue),
            // Where the queue came from belongs to the queue it was saved with: a save that replaces the queue and
            // sends no source (an older client, the iOS app) clears it, and a save without a queue leaves it.
            safeQueueSource: planned.queue !== null ? queueSource : null,
        };
    };
    type Replacement = Awaited<ReturnType<typeof replacementFor>>;

    // `index` null: the save names a song the stored queue does not hold, so the stored index stays. Returns null when
    // the save named a time and the stored state is no longer the one saved at it (or is gone): nothing was written.
    // `named`: the song and episode the save names as stored, null for an id naming nothing Kima holds, undefined where
    // the stored one is left alone. `startsOver`: the save changes the queue or entry, so the position goes back to 0.
    const write = async (
        db: Pick<Prisma.TransactionClient, "playbackState">,
        { replacement, index, named, startsOver }: {
            replacement: Replacement | null;
            index: number | null;
            named: { trackId: string | null | undefined; podcastId: string | null | undefined };
            startsOver: boolean;
        },
    ): Promise<PlaybackStateRow | null> => {
        // The position is the place in the current song, which only a Subsonic client sends: it never stays beside a
        // song or a queue it was not reached in.
        const queueUpdate = replacement
            ? {
                  queue: replacement.storedQueue,
                  queueSource: replacement.safeQueueSource,
                  currentIndex: index ?? 0,
                  ...(startsOver ? { position: 0 } : {}),
              }
            : indexOnly && index !== null
              ? { currentIndex: index, ...(startsOver ? { position: 0 } : {}) }
              : {};
        const update = {
            playbackType,
            // Omitted fields are left alone: native clients send partial updates (a queue save names its own song).
            ...(named.trackId !== undefined ? { trackId: named.trackId } : {}),
            // A book is Audiobookshelf's, which Kima does not hold: its id is stored as sent.
            ...(audiobookId !== undefined ? { audiobookId: audiobookId || null } : {}),
            ...(named.podcastId !== undefined ? { podcastId: named.podcastId } : {}),
            ...queueUpdate,
            ...(typeof isShuffle === "boolean" ? { isShuffle } : {}),
            changedBy: CHANGED_BY,
        };
        // One statement matches the time and writes, so two saves naming the same time cannot both write; a
        // state that is gone is never brought back by it.
        if (seenAt) {
            const { count } = await db.playbackState.updateMany({ where: { userId, updatedAt: seenAt }, data: update });
            return count === 0 ? null : db.playbackState.findUnique({ where: { userId } });
        }
        return db.playbackState.upsert({
            where: { userId },
            update,
            create: {
                userId,
                playbackType,
                trackId: named.trackId ?? null,
                audiobookId: audiobookId || null,
                podcastId: named.podcastId ?? null,
                queue: replacement?.storedQueue ?? Prisma.DbNull,
                queueSource: replacement?.safeQueueSource ?? null,
                currentIndex: index ?? 0,
                position: 0,
                isShuffle: isShuffle || false,
                changedBy: CHANGED_BY,
            },
        });
    };

    // The index points into the queue sent, or for a save without one the queue as it stands, locked until this save is
    // written (`indexIntoStoredQueue`). Every save takes the same lock, a first save included, so a named time is
    // checked by the write inside it. A save holds the songs it stores or names first and reads them under that lock,
    // so a song the sweep retires cannot be stored after it; the episode it names is read under the same turn.
    const written = await prisma.$transaction(async (tx) => {
        const held = await lockForQueueSave(tx, userId, sent ? sent.ids : namesSong(trackId) ? [trackId] : [], limit);
        const replacement = sent ? await replacementFor(tx, sent.ids, sent.clientIndex, held) : null;
        const named = {
            trackId: replacement ? replacement.trackId : trackId === undefined ? undefined : namesSong(trackId) && held.has(trackId) ? trackId : null,
            podcastId: podcastId === undefined ? undefined : (await namesEpisode(tx, podcastId)) ? (podcastId as string) : null,
        };
        if (replacement) {
            return write(tx, { replacement, index: replacement.currentIndex, named, startsOver: !replacement.sameAsShown });
        }
        if (!indexOnly) return write(tx, { replacement: null, index: 0, named, startsOver: false });
        const index = await indexIntoStoredQueue(tx, userId, currentIndex, trackId);
        // A song the stored queue does not hold changes nothing, the stored song included.
        if (index === null) return write(tx, { replacement: null, index, named: { ...named, trackId: undefined }, startsOver: false });
        const stored = await tx.playbackState.findUnique({ where: { userId }, select: { queue: true, currentIndex: true } });
        // The stored song is the stored queue's current entry, whatever song the save named beside the index.
        const entry = entriesOf(stored?.queue)[index];
        return write(tx, {
            replacement: null,
            index,
            named: entry ? { ...named, trackId: entry.id } : named,
            startsOver: stored !== null && stored.currentIndex !== index,
        });
    }, { timeout: SAVE_TIMEOUT_MS });

    if (!written) return { changed: await changedSinceRead(await prisma.playbackState.findUnique({ where: { userId } })) };
    return { saved: await shownState(written) };
}

// Clears a person's playback state. `seen` is the time of the state the client saw (`?expectedUpdatedAt=`): the clear
// happens only while it is still the stored time, else a state another device saved is kept (`changed`). With
// `undefined` it clears whatever is stored, because the iOS app sends no time. The time travels in the address; more
// than one ISO time is refused. Check and delete run under the save turn. Clearing state already gone succeeds.
export async function clearPlaybackState(
    userId: string,
    seen: unknown,
): Promise<{ refused: Refusal } | { changed: ChangedAnswer } | { cleared: number }> {
    const at = seen === undefined ? null : seenTime(seen);
    if (seen !== undefined && !at) return { refused: { reason: SEEN_TIME_REQUIRED } };
    const { count, current } = await prisma.$transaction(async (tx) => {
        await lockPlaybackState(tx, userId);
        const { count } = await tx.playbackState.deleteMany({ where: at ? { userId, updatedAt: at } : { userId } });
        return { count, current: at && count === 0 ? await tx.playbackState.findUnique({ where: { userId } }) : null };
    }, { timeout: SAVE_TIMEOUT_MS });
    // A state that is there and is not the one seen: shown as a save shows it, so the client takes it up.
    if (current) return { changed: await changedSinceRead(current) };
    return { cleared: count };
}

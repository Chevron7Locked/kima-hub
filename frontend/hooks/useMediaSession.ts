import { useEffect, useRef } from "react";
import { useCurrentMedia } from "@/lib/audio-state-context";
import { useCurrentTime } from "@/lib/audio-playback-context";
import { useAudioControls } from "@/lib/audio-controls-context";
import { useAudioController } from "@/lib/audio-controller-context";
import type { AudioController } from "@/lib/audio-controller";
import type { CurrentMedia } from "@/lib/audio-state-context";
import type { EngineSnapshot } from "@/lib/audio-engine-policy";
import { currentMediaId, nowPlaying } from "@/lib/now-playing";
import { playbackLength } from "@/lib/format";
import { useLatest } from "@/hooks/useLatest";

/** Playing moves the time well under this between two ticks; a bigger step is a seek or a restored position. */
const JUMP_SECONDS = 2;
const ARTWORK_SIZES = [96, 128, 192, 256, 384, 512];

function absoluteUrl(url: string): string {
    if (url.startsWith("http://") || url.startsWith("https://")) return url;
    return typeof window !== "undefined" ? `${window.location.origin}${url}` : url;
}

function artworkFrom(coverUrl: string | undefined, fallback: MediaImage[]): MediaImage[] {
    return coverUrl
        ? ARTWORK_SIZES.map((s) => ({ src: coverUrl, sizes: `${s}x${s}`, type: "image/jpeg" }))
        : fallback;
}

/**
 * Tells the lock screen where the book, episode or song is. Time is the whole book's (a multi-file book's file time
 * plus its offset) and length is the progress bar's rule, so every push agrees. False when nothing was set.
 */
function setLockScreenPosition(media: CurrentMedia, time: number, engineDuration: number): boolean {
    if (!("setPositionState" in navigator.mediaSession)) return false;
    const { currentTrack, currentAudiobook, currentPodcast, playbackType } = media;
    const duration = playbackLength({
        multiFile: playbackType === "audiobook" && (currentAudiobook?.tracks?.length ?? 0) > 1,
        stored: currentTrack?.duration || currentAudiobook?.duration || currentPodcast?.duration || 0,
        engine: engineDuration,
    });
    if (duration <= 0) return false;
    try {
        navigator.mediaSession.setPositionState({ duration, playbackRate: 1, position: Math.min(time, duration) });
        return true;
    } catch {
        // the lock screen keeps the last position it was given
        return false;
    }
}

/** The controller's own position, as book time. */
function pushControllerPosition(controller: AudioController, media: CurrentMedia): boolean {
    const offset = media.playbackType === "audiobook" ? media.currentAudiobook?.trackOffset ?? 0 : 0;
    return setLockScreenPosition(media, controller.getCurrentTime() + offset, controller.getDuration());
}

export function useMediaSession() {
    const controller = useAudioController();
    const {
        currentTrack,
        currentAudiobook,
        currentPodcast,
        playbackType,
    } = useCurrentMedia();
    const currentTime = useCurrentTime();
    const { next, previous, seek, pause } = useAudioControls();

    const media: CurrentMedia = { currentTrack, currentAudiobook, currentPodcast, playbackType };
    const mediaRef = useLatest(media);
    const currentTimeRef = useLatest(currentTime);
    const playbackTypeRef = useLatest(playbackType);
    const nextRef = useLatest(next);
    const previousRef = useLatest(previous);
    const seekRef = useLatest(seek);
    const pauseRef = useLatest(pause);
    const lastPositionUpdateRef = useRef(0);

    // Sync playbackState from snapshot (single source of truth).
    useEffect(() => {
        if (!("mediaSession" in navigator)) return;
        if (!controller) return;

         
        const unsubscribe = controller.subscribe((snap: EngineSnapshot) => {
            const { status } = snap;
            if (status === "playing") {
                navigator.mediaSession.playbackState = "playing";
                lastPositionUpdateRef.current = 0;
            } else if (status === "buffering" || status === "recovering") {
                // Brief self-healing transient -- keep the lock screen "playing" to
                // avoid flicker; it corrects to "paused" if the ladder resolves to
                // error/blocked/paused.
                navigator.mediaSession.playbackState = "playing";
            } else if (status === "paused") {
                navigator.mediaSession.playbackState = "paused";
                if (pushControllerPosition(controller, mediaRef.current)) lastPositionUpdateRef.current = Date.now();
            } else if (
                status === "blocked" ||
                status === "error" ||
                status === "idle" ||
                status === "loading"
            ) {
                navigator.mediaSession.playbackState = "paused";
            }
        });

        // ended still emitted as an event; map to paused for MediaSession.
        const onEnded = () => { navigator.mediaSession.playbackState = "paused"; };
        const onError = () => { navigator.mediaSession.playbackState = "paused"; };
        const onSeeked = () => {
            if (pushControllerPosition(controller, mediaRef.current)) lastPositionUpdateRef.current = Date.now();
        };
        controller.on("ended", onEnded);
        controller.on("error", onError);
        controller.on("seeked", onSeeked);

        return () => {
            if (typeof unsubscribe === "function") unsubscribe();
            controller.off("ended", onEnded);
            controller.off("error", onError);
            controller.off("seeked", onSeeked);
        };
    }, [controller, mediaRef]);

    useEffect(() => {
        if (!("mediaSession" in navigator)) return;
        if (!controller) return;

        navigator.mediaSession.setActionHandler("play", () => {
            // Eagerly push position state before iOS defers JS execution
            pushControllerPosition(controller, mediaRef.current);

            // play() handles retry-from-error/blocked internally; no catch needed.
            controller.play();
        });

        navigator.mediaSession.setActionHandler("pause", () => {
            // Route through context pause so lock-screen pauses count as user pauses.
            pauseRef.current();
        });

        navigator.mediaSession.setActionHandler("previoustrack", () => {
            if (playbackTypeRef.current === "track") {
                previousRef.current();
            } else {
                seekRef.current(Math.max(currentTimeRef.current - 30, 0));
            }
        });

        navigator.mediaSession.setActionHandler("nexttrack", () => {
            if (playbackTypeRef.current === "track") {
                nextRef.current();
            } else {
                seekRef.current(currentTimeRef.current + 30);
            }
        });

        try {
            navigator.mediaSession.setActionHandler("seekbackward", (details) => {
                const skip = details.seekOffset || 10;
                seekRef.current(Math.max(currentTimeRef.current - skip, 0));
            });

            navigator.mediaSession.setActionHandler("seekforward", (details) => {
                const skip = details.seekOffset || 10;
                seekRef.current(currentTimeRef.current + skip);
            });

            navigator.mediaSession.setActionHandler("seekto", (details) => {
                if (details.seekTime !== undefined) {
                    seekRef.current(details.seekTime);
                }
            });
        } catch {
            // Seek actions not supported
        }

        return () => {
            const actions: MediaSessionAction[] = [
                "play", "pause", "previoustrack", "nexttrack",
                "seekbackward", "seekforward", "seekto",
            ];
            actions.forEach((action) => {
                try { navigator.mediaSession.setActionHandler(action, null); } catch {}
            });
        };
    }, [controller, mediaRef, currentTimeRef, playbackTypeRef, nextRef, previousRef, seekRef, pauseRef]);

    useEffect(() => {
        if (!("mediaSession" in navigator)) return;

        const media = { currentTrack, currentAudiobook, currentPodcast, playbackType };
        if (currentMediaId(media) === null) {
            navigator.mediaSession.metadata = null;
            navigator.mediaSession.playbackState = "none";
            return;
        }

        const shown = nowPlaying(media, 512);
        if (!shown) {
            navigator.mediaSession.metadata = null;
            return;
        }
        const fallbackArtwork = [
            { src: absoluteUrl("/assets/icons/icon-512.webp"), sizes: "512x512", type: "image/webp" },
        ];
        navigator.mediaSession.metadata = new MediaMetadata({
            title: shown.title,
            artist: shown.artist,
            album: shown.album,
            artwork: artworkFrom(shown.coverUrl ? absoluteUrl(shown.coverUrl) : undefined, fallbackArtwork),
        });
    }, [currentTrack, currentAudiobook, currentPodcast, playbackType]);

    // Position state for lock screen scrubbing: every 5s while playing, at once for a new song or a time that jumped
    // (a saved position restored).
    const mediaId = currentMediaId(media);
    const lastMediaIdRef = useRef(mediaId);
    const lastTimeRef = useRef(currentTime);
    useEffect(() => {
        if (!("mediaSession" in navigator)) return;
        if (!("setPositionState" in navigator.mediaSession)) return;

        const now = Date.now();
        const newMedia = lastMediaIdRef.current !== mediaId;
        lastMediaIdRef.current = mediaId;
        const jumped = Math.abs(currentTime - lastTimeRef.current) > JUMP_SECONDS;
        lastTimeRef.current = currentTime;
        if (!newMedia && !jumped && now - lastPositionUpdateRef.current < 5000) return;

        if (setLockScreenPosition(mediaRef.current, currentTime, controller?.getDuration() ?? 0)) {
            lastPositionUpdateRef.current = now;
        }
    }, [currentTime, mediaId, controller, mediaRef]);
}

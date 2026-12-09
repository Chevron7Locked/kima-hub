"use client";

import {
    createContext,
    useContext,
    useState,
    useRef,
    useCallback,
    useEffect,
    useLayoutEffect,
    ReactNode,
    useMemo,
} from "react";
import { useCurrentMedia, usePlayMode, useQueueState } from "./audio-state-context";
import { useAudioController } from "./audio-controller-context";
import type { EngineSnapshot } from "./audio-engine-policy";
import { usePlayReporting } from "@/hooks/usePlayReporting";
import { upNext, useLiveReporting } from "@/hooks/useLiveReporting";
import { useFeatures } from "./features-context";

interface AudioPlaybackContextType {
    isPlaying: boolean;
    duration: number;
    isBuffering: boolean;
    audioError: string | null;
    /** The latest time, read without subscribing to it: a handler reads it, a render never does. */
    getCurrentTime: () => number;
    setCurrentTime: (time: number) => void;
    setCurrentTimeFromEngine: (time: number) => void;
    setDuration: (duration: number) => void;
}

const AudioPlaybackContext = createContext<AudioPlaybackContextType | undefined>(undefined);
// The playing position changes about 4 times a second, so it has its own context: only what shows it re-renders.
const AudioTimeContext = createContext<number | undefined>(undefined);

export function AudioPlaybackProvider({ children }: { children: ReactNode }) {
    const [isPlaying, setIsPlaying] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const [isBuffering, setIsBuffering] = useState(false);
    const [audioError, setAudioError] = useState<string | null>(null);

    const lastSeekTimeRef = useRef(0);
    const currentTimeRef = useRef(0);
    useLayoutEffect(() => {
        currentTimeRef.current = currentTime;
    }, [currentTime]);
    const getCurrentTime = useCallback(() => currentTimeRef.current, []);

    const setCurrentTimeFromEngine = useCallback((time: number) => {
        if (Date.now() - lastSeekTimeRef.current < 300) return;
        setCurrentTime(time);
    }, []);

    const setCurrentTimeWithSeekMark = useCallback((time: number) => {
        lastSeekTimeRef.current = Date.now();
        setCurrentTime(time);
    }, []);

    const media = useCurrentMedia();
    const queueState = useQueueState();
    const playMode = usePlayMode();

    // Ref for trackOffset so the timeupdate handler always uses the latest value
    const trackOffsetRef = useRef(0);
    useEffect(() => {
        trackOffsetRef.current = media.playbackType === "audiobook"
            ? (media.currentAudiobook?.trackOffset ?? 0) : 0;
    }, [media.playbackType, media.currentAudiobook?.trackOffset]);

    // Sync currentTime from audiobook/podcast progress when not playing
    const progressKey = !isPlaying
        ? `${media.playbackType}-${media.currentAudiobook?.progress?.currentTime}-${media.currentPodcast?.progress?.currentTime}`
        : null;
    const [prevProgressKey, setPrevProgressKey] = useState<string | null>(progressKey);

    if (progressKey !== prevProgressKey) {
        setPrevProgressKey(progressKey);
        if (progressKey !== null) {
            if (media.playbackType === "audiobook" && media.currentAudiobook?.progress?.currentTime) {
                setCurrentTime(media.currentAudiobook.progress.currentTime);
            } else if (media.playbackType === "podcast" && media.currentPodcast?.progress?.currentTime) {
                setCurrentTime(media.currentPodcast.progress.currentTime);
            }
        }
    }

    const controller = useAudioController();

    // The only source of plays: the stream endpoint does not log them, so if
    // this stops firing, play history silently stops growing.
    usePlayReporting(
        controller as Parameters<typeof usePlayReporting>[0],
        media.currentTrack?.id ?? null,
        media.currentTrack?.duration ?? duration,
    );

    const liveTrack = media.playbackType === "track" ? media.currentTrack : null;
    const liveQueue = useMemo(
        () => liveTrack
            ? upNext(queueState.queue, queueState.currentIndex, playMode.isShuffle, queueState.shuffleIndices, playMode.repeatMode)
            : [],
        [liveTrack, queueState.queue, queueState.currentIndex, playMode.isShuffle, queueState.shuffleIndices, playMode.repeatMode],
    );
    const { liveReporting } = useFeatures();
    useLiveReporting(
        controller as Parameters<typeof useLiveReporting>[0],
        liveTrack ? { id: liveTrack.id, duration: liveTrack.duration } : null,
        liveQueue,
        liveReporting,
    );

    // Snapshot subscriber: derive isPlaying/isBuffering/audioError from engine state machine.
    useEffect(() => {
        if (!controller) return;

        const unsubscribe = controller.subscribe((snap: EngineSnapshot) => {
            const { status } = snap;

            setIsPlaying(status === "playing");
            setIsBuffering(
                status === "loading" || status === "buffering" || status === "recovering"
            );

            if (status === "error") {
                setAudioError(snap.error?.message ?? "Audio playback error");
            } else if (status === "blocked") {
                setAudioError("Tap play to resume");
            } else {
                setAudioError(null);
            }
        });

        return () => {
            unsubscribe();
        };
    }, [controller]);

    // timeupdate and canplay remain event-driven: they carry data (time, duration)
    // that the snapshot does not replace for the offset-adjusted currentTime path.
    useEffect(() => {
        if (!controller) return;

        const onTimeUpdate = (data: unknown) => {
            const { time } = data as { time: number };
            setCurrentTimeFromEngine(time + trackOffsetRef.current);
        };

        const onCanPlay = (data: unknown) => {
            const { duration: dur } = data as { duration: number };
            setDuration(dur || 0);
        };

        controller.on("timeupdate", onTimeUpdate);
        controller.on("canplay", onCanPlay);

        return () => {
            controller.off("timeupdate", onTimeUpdate);
            controller.off("canplay", onCanPlay);
        };
    }, [controller, setCurrentTimeFromEngine]);

    // BroadcastChannel single-tab claim. Pause is "system" (another tab took over).
    // onPlay postMessage fires when status transitions INTO "playing".
    useEffect(() => {
        if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return;
        if (!controller) return;

        const tabId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const channel = new BroadcastChannel("kima-audio-playback");
        let prevStatusForBc: EngineSnapshot["status"] | null = null;

        channel.onmessage = (event: MessageEvent) => {
            const msg = event.data;
            if (msg?.type === "playback-claimed" && msg.tabId !== tabId) {
                controller.pause("system");
            }
        };

        const unsubscribe = controller.subscribe((snap: EngineSnapshot) => {
            const { status } = snap;
            if (status === "playing" && prevStatusForBc !== "playing") {
                try {
                    channel.postMessage({ type: "playback-claimed", tabId });
                } catch {}
            }
            prevStatusForBc = status;
        });

        return () => {
            unsubscribe();
            channel.close();
        };
    }, [controller]);

    const value = useMemo(
        () => ({
            isPlaying,
            duration,
            isBuffering,
            audioError,
            getCurrentTime,
            setCurrentTime: setCurrentTimeWithSeekMark,
            setCurrentTimeFromEngine,
            setDuration,
        }),
        [
            isPlaying,
            duration,
            isBuffering,
            audioError,
            getCurrentTime,
            setCurrentTimeWithSeekMark,
            setCurrentTimeFromEngine,
        ]
    );

    return (
        <AudioPlaybackContext.Provider value={value}>
            <AudioTimeContext.Provider value={currentTime}>
                {children}
            </AudioTimeContext.Provider>
        </AudioPlaybackContext.Provider>
    );
}

export function useAudioPlayback() {
    const context = useContext(AudioPlaybackContext);
    if (!context) {
        throw new Error("useAudioPlayback must be used within AudioPlaybackProvider");
    }
    return context;
}

export function useCurrentTime() {
    const time = useContext(AudioTimeContext);
    if (time === undefined) {
        throw new Error("useCurrentTime must be used within AudioPlaybackProvider");
    }
    return time;
}

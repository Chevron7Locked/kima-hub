"use client";

import { useMediaInfo } from "@/hooks/useMediaInfo";
import { usePlayerControls } from "@/hooks/usePlayerControls";
import { useQueueState } from "@/lib/audio-state-context";
import { PlayCountLine } from "@/features/stats/PlayCountLine";
import Link from "next/link";
import {
    SkipBack,
    SkipForward,
    Volume2,
    VolumeX,
    Maximize2,
    Shuffle,
    Repeat,
    Repeat1,
    RotateCcw,
    RotateCw,
    AudioWaveform,
    MicVocal,
} from "lucide-react";
import { KeyboardShortcutsTooltip } from "./KeyboardShortcutsTooltip";
import { shuffleState } from "@/lib/shuffle";
import { cn } from "@/lib/cn";
import { PlayPauseButton } from "./PlayPauseButton";
import { formatTime, formatMediaDuration } from "@/lib/format";
import { SeekSlider } from "./SeekSlider";
import { SleepTimer } from "./SleepTimer";
import { useLyricsToggle } from "@/hooks/useLyricsToggle";
import { VibeToggleButton } from "./VibeToggleButton";
import { PlayerCover } from "@/components/player/PlayerCover";

export function FullPlayer() {
    const {
        currentTrack,
        playbackType,
        volume,
        isMuted,
        isShuffle,
        repeatMode,
        activeOperation,
        isPlaying,
        isBuffering,
        audioError,
        duration,
        displayTime,
        progress,
        pause,
        resumeWithGesture,
        next,
        previous,
        openOverlay,
        seek,
        skipForward,
        skipBackward,
        setVolume,
        toggleMute,
        toggleShuffle,
        toggleRepeat,
    } = usePlayerControls();
    const { queue, currentIndex } = useQueueState();

    const { handleLyricsToggle, isLyricsActive } = useLyricsToggle({ inline: false });

    const currentId = queue[currentIndex]?.id;
    const match = activeOperation.type === 'vibe' && currentId ? activeOperation.matches[currentId] : undefined;
    const vibeMatchScore = match === undefined ? null : Math.round(match * 100);

    const { title, subtitle, coverUrl, artistLink, mediaLink, hasMedia } = useMediaInfo(100);
    const shuffle = shuffleState(hasMedia, playbackType, activeOperation.type);

    const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const newVolume = parseInt(e.target.value) / 100;
        setVolume(newVolume);
    };

    // One quiet round target for every icon control on the strip; colour carries state, nothing scales.
    const iconButton =
        "flex size-9 shrink-0 items-center justify-center rounded-full transition-colors duration-200 hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent";
    const idle = "text-[var(--text-secondary)] hover:text-white";
    const on = "text-brand hover:text-brand-light";
    // The 30 sits inside the arrow's circle, small enough to clear its stroke.
    const skipLabel = "pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-[45%] text-[8px] font-bold leading-none tabular-nums";

    return (
        <div className="relative flex-shrink-0" role="region" aria-label="now playing">
            <div className="h-24 border-t border-white/[0.08] bg-black">
                <div className="grid h-full grid-cols-[minmax(17rem,1fr)_minmax(18rem,40rem)_minmax(17rem,1fr)] items-center gap-6 px-6">
                    <div className="flex min-w-0 items-center gap-4">
                        <PlayerCover
                            href={mediaLink}
                            coverUrl={coverUrl}
                            title={title}
                            isPlaying={isPlaying}
                            className="w-14 h-14"
                        />
                        <div className="flex-1 min-w-0">
                            {mediaLink ? (
                                <Link
                                    href={mediaLink}
                                    className="block hover:underline"
                                >
                                    <p data-player-title className="text-white font-semibold truncate text-sm">
                                        {title}
                                    </p>
                                </Link>
                            ) : (
                                <p data-player-title className="text-white font-semibold truncate text-sm">
                                    {title}
                                </p>
                            )}
                            {artistLink ? (
                                <Link
                                    href={artistLink}
                                    className="block hover:underline"
                                >
                                    <p className="text-xs text-[var(--text-secondary)] truncate">
                                        {subtitle}
                                    </p>
                                </Link>
                            ) : mediaLink ? (
                                <Link
                                    href={mediaLink}
                                    className="block hover:underline"
                                >
                                    <p className="text-xs text-[var(--text-secondary)] truncate">
                                        {subtitle}
                                    </p>
                                </Link>
                            ) : (
                                <p className="text-xs text-[var(--text-secondary)] truncate">
                                    {subtitle}
                                </p>
                            )}
                            {/* Beneath the subtitle rather than inside it: the
                                subtitle is itself a link to the artist, and a
                                link cannot contain another one. */}
                            <PlayCountLine
                                trackId={playbackType === "track" ? currentTrack?.id : null}
                                className="mt-0.5"
                            />
                            {vibeMatchScore !== null && (
                                <span className="inline-flex items-center gap-1 text-micro font-semibold px-1.5 py-0.5 rounded mt-1 bg-white/[0.06] text-muted">
                                    <AudioWaveform className="w-2.5 h-2.5" />
                                    {vibeMatchScore}% match
                                </span>
                            )}
                        </div>
                    </div>

                    <div className="flex min-w-0 flex-col items-center gap-1.5">
                        {/* Shuffle, the transport, repeat: the order of play, with the modes at its ends. */}
                        <div className="flex items-center gap-1" role="group" aria-label="playback controls">
                            <button
                                onClick={toggleShuffle}
                                className={cn(iconButton, "mr-2", isShuffle ? on : idle)}
                                disabled={!shuffle.enabled}
                                aria-label="shuffle"
                                aria-pressed={isShuffle}
                                title={shuffle.title}
                            >
                                <Shuffle className="w-4 h-4" />
                            </button>

                            <button
                                onClick={() => skipBackward(30)}
                                className={cn(iconButton, "relative", idle)}
                                disabled={!hasMedia}
                                aria-label="rewind 30 seconds"
                                title="rewind 30 seconds"
                            >
                                <RotateCcw className="w-5 h-5" strokeWidth={1.75} />
                                <span aria-hidden="true" className={skipLabel}>30</span>
                            </button>

                            <button
                                onClick={previous}
                                className={cn(iconButton, idle)}
                                disabled={!hasMedia || playbackType !== "track"}
                                aria-label="previous track"
                                title="previous track"
                            >
                                <SkipBack className="w-5 h-5" fill="currentColor" />
                            </button>

                            <span className="mx-2">
                                <PlayPauseButton
                                    isPlaying={isPlaying}
                                    isBuffering={isBuffering}
                                    audioError={audioError}
                                    onPlay={resumeWithGesture}
                                    onPause={pause}
                                    disabled={!hasMedia}
                                    glow
                                />
                            </span>

                            <button
                                onClick={next}
                                className={cn(iconButton, idle)}
                                disabled={!hasMedia || (playbackType !== "track" && playbackType !== "podcast")}
                                aria-label={playbackType === "podcast" ? "next episode" : "next track"}
                                title={playbackType === "podcast" ? "next episode" : "next track"}
                            >
                                <SkipForward className="w-5 h-5" fill="currentColor" />
                            </button>

                            <button
                                onClick={() => skipForward(30)}
                                className={cn(iconButton, "relative", idle)}
                                disabled={!hasMedia}
                                aria-label="forward 30 seconds"
                                title="forward 30 seconds"
                            >
                                <RotateCw className="w-5 h-5" strokeWidth={1.75} />
                                <span aria-hidden="true" className={skipLabel}>30</span>
                            </button>

                            <button
                                onClick={toggleRepeat}
                                className={cn(iconButton, "ml-2", repeatMode !== "off" ? on : idle)}
                                disabled={!hasMedia || playbackType !== "track"}
                                aria-label={
                                    repeatMode === "off"
                                        ? "repeat off"
                                        : repeatMode === "all"
                                        ? "repeat all"
                                        : "repeat one"
                                }
                                aria-pressed={repeatMode !== "off"}
                                title={
                                    repeatMode === "off"
                                        ? "repeat: off"
                                        : repeatMode === "all"
                                        ? "repeat: all (loop queue)"
                                        : "repeat: one (loop this track)"
                                }
                            >
                                {repeatMode === "one" ? (
                                    <Repeat1 className="w-4 h-4" />
                                ) : (
                                    <Repeat className="w-4 h-4" />
                                )}
                            </button>
                        </div>

                        <div className="w-full flex items-center gap-3">
                            <span
                                className={cn(
                                    "text-xs text-right tabular-nums font-medium shrink-0",
                                    hasMedia
                                        ? "text-[var(--text-secondary)]"
                                        : "text-[var(--text-muted)]",
                                    duration >= 3600 ? "w-14" : "w-10"
                                )}
                            >
                                {formatTime(displayTime)}
                            </span>
                            <SeekSlider
                                progress={progress}
                                duration={duration}
                                onSeek={seek}
                                hasMedia={hasMedia}
                                variant="default"
                                className="flex-1"
                            />
                            <span
                                className={cn(
                                    "text-xs tabular-nums font-medium shrink-0",
                                    hasMedia
                                        ? "text-[var(--text-secondary)]"
                                        : "text-[var(--text-muted)]",
                                    duration >= 3600 ? "w-14" : "w-10"
                                )}
                            >
                                {formatMediaDuration(playbackType, duration, displayTime)}
                            </span>
                        </div>
                    </div>

                    {/* The extras, quieter and out of the transport: vibe, lyrics, sleep, then volume and the view. */}
                    <div className="flex min-w-0 items-center justify-end gap-1">
                        <VibeToggleButton
                            unavailable={!hasMedia || playbackType !== "track"}
                            className={iconButton}
                            iconClassName="w-4 h-4"
                            idleClassName="text-[var(--text-secondary)] hover:text-white"
                            activeClassName="text-brand hover:text-brand-hover"
                        />

                        {playbackType === "track" && (
                            <button
                                onClick={handleLyricsToggle}
                                className={cn(iconButton, isLyricsActive && hasMedia ? "text-brand hover:text-brand-hover" : idle)}
                                disabled={!hasMedia}
                                aria-label="toggle lyrics"
                                aria-pressed={isLyricsActive}
                                title="show lyrics"
                            >
                                <MicVocal className="w-4 h-4" />
                            </button>
                        )}

                        <SleepTimer />

                        <div className="group/volume ml-3 flex items-center gap-1">
                            <button
                                onClick={toggleMute}
                                className={cn(iconButton, idle)}
                                aria-label={volume === 0 ? "unmute" : "mute"}
                                title={isMuted || volume === 0 ? "unmute" : "mute"}
                            >
                                {isMuted || volume === 0 ? (
                                    <VolumeX className="w-4 h-4" />
                                ) : (
                                    <Volume2 className="w-4 h-4" />
                                )}
                            </button>
                            <input
                                type="range"
                                min="0"
                                max="100"
                                value={volume * 100}
                                onChange={handleVolumeChange}
                                aria-label="volume"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={Math.round(volume * 100)}
                                aria-valuetext={`${Math.round(volume * 100)} percent`}
                                style={{
                                    background: isMuted
                                        ? "rgba(255,255,255,0.15)"
                                        : `linear-gradient(to right, var(--color-brand) ${volume * 100}%, rgba(255,255,255,0.15) ${volume * 100}%)`
                                }}
                                className="player-volume w-16 xl:w-24 h-1 rounded-full appearance-none cursor-pointer"
                            />
                        </div>

                        <span className="hidden xl:block">
                            <KeyboardShortcutsTooltip />
                        </span>

                        <button
                            onClick={openOverlay}
                            className={cn(iconButton, idle)}
                            disabled={!hasMedia}
                            aria-label="expand player"
                            title="expand to full screen"
                        >
                            <Maximize2 className="w-4 h-4" />
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

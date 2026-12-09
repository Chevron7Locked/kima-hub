"use client";

import { pathFor } from "@/lib/paths";
import {
    Bell,
    Check,
    Trash2,
    ListMusic,
    AlertCircle,
    CheckCircle,
    Clock,
    ExternalLink,
} from "lucide-react";
import { GradientSpinner } from "../ui/GradientSpinner";
import { cn } from "@/lib/cn";
import Link from "next/link";
import { useNotifications, type Notification } from "@/hooks/useNotifications";
import { timeAgo } from "@/lib/relative-time";
import { ListHeader } from "./ListHeader";
import { ActivityRow } from "./ActivityRow";
import { plural } from "@/lib/format";
import { RowAction } from "./DownloadRow";

export function NotificationsTab() {
    const {
        notifications,
        isLoading: loading,
        markAsRead: handleMarkAsRead,
        clearNotification: handleClear,
        clearAll: handleClearAll,
    } = useNotifications();

    const getIcon = (type: string) => {
        switch (type) {
            case "download_complete":
                return <CheckCircle className="h-3.5 w-3.5 text-success" />;
            case "download_failed":
            case "error":
                return <AlertCircle className="h-3.5 w-3.5 text-danger-light" />;
            case "download_waiting":
                return <Clock className="h-3.5 w-3.5 text-warning" />;
            case "playlist_ready":
            case "import_complete":
                return <ListMusic className="h-3.5 w-3.5 text-brand" />;
            case "system":
            default:
                return <Bell className="h-3.5 w-3.5 text-[var(--text-muted)]" />;
        }
    };

    const getLink = (notification: Notification): string | null => {
        if (notification.metadata?.href) {
            return notification.metadata.href;
        }
        if (notification.metadata?.playlistId) {
            return pathFor("/playlist", notification.metadata.playlistId);
        }
        if (notification.metadata?.albumId) {
            return pathFor("/album", notification.metadata.albumId);
        }
        if (notification.metadata?.artistId) {
            return pathFor("/artist", notification.metadata.artistId);
        }
        return null;
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center py-8">
                <GradientSpinner size="sm" />
            </div>
        );
    }

    if (notifications.length === 0) {
        return <p className="px-3 py-4 text-xs text-[var(--text-muted)]">no alerts: you&apos;re all caught up</p>;
    }

    const unread = notifications.filter((n) => !n.read).length;

    return (
        <div className="flex flex-col h-full">
            <ListHeader action={{ label: "clear all", onClick: handleClearAll }}>
                <span>
                    {plural(notifications.length, "alert")}
                    {unread > 0 && <span className="text-brand"> · {unread} new</span>}
                </span>
            </ListHeader>

            <ul className="flex-1 overflow-y-auto pb-1">
                {notifications.map((notification) => {
                    const link = getLink(notification);

                    return (
                        <ActivityRow
                            key={notification.id}
                            icon={getIcon(notification.type)}
                            unread={!notification.read}
                            actions={
                                <>
                                    {!notification.read && (
                                        <RowAction
                                            label={`mark ${notification.title} as read`}
                                            onClick={() => handleMarkAsRead(notification.id)}
                                        >
                                            <Check aria-hidden="true" className="h-3.5 w-3.5" />
                                        </RowAction>
                                    )}
                                    <RowAction
                                        label={`dismiss ${notification.title}`}
                                        onClick={() => handleClear(notification.id)}
                                        danger
                                    >
                                        <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                                    </RowAction>
                                </>
                            }
                        >
                            <p
                                className={cn(
                                    "truncate text-[13px] leading-5",
                                    notification.read ? "text-[var(--text-secondary)]" : "text-[var(--text-primary)]",
                                )}
                            >
                                {/* The dot is for the eye; a screen reader hears the word. */}
                                {!notification.read && <span className="sr-only">new: </span>}
                                {notification.title}
                            </p>
                            {notification.message && (
                                <p className="line-clamp-2 text-xs leading-4 text-[var(--text-muted)]">
                                    {notification.message}
                                </p>
                            )}
                            <p className="mt-1 flex items-center gap-2 text-[11px] tabular-nums text-[var(--text-muted)]">
                                {timeAgo(notification.createdAt)}
                                {link && (
                                    <Link
                                        href={link}
                                        className="inline-flex items-center gap-1 rounded-sm text-brand outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand/60"
                                    >
                                        view
                                        <ExternalLink aria-hidden="true" className="h-2.5 w-2.5" />
                                    </Link>
                                )}
                            </p>
                        </ActivityRow>
                    );
                })}
            </ul>
        </div>
    );
}

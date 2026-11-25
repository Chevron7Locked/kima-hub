"use client";

/**
 * The release window, the one surface allowed to block: the newest release's note and items, older unread releases
 * below. Exactly one active view — one pane below `lg`, list left and page right from `lg` up. Choices default to off;
 * closing answers no to every untouched one, and anything still owed stays on /changelog until the server sees it done.
 */

import { pathFor } from "@/lib/paths";
import { useCallback, useEffect, useRef, useState } from "react";
import { refreshOpenCount } from "./useVersionChip";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { X, ChevronLeft, ChevronRight, Star } from "lucide-react";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { api } from "@/lib/api";
import { notify } from "@/lib/notify";
import { useDialog } from "@/hooks/useDialog";
import { Button } from "@/components/ui/Button";
import { ReleaseBody } from "./ReleaseBody";
import { ReleaseLinks } from "./ReleaseLinks";
import { ChoiceButton } from "./ChoiceButton";
import type { Release, ReleaseItem } from "./types";

/**
 * The window shows exactly one of these below `lg`; from `lg` the list stays put and this selects the right column.
 * An item opened from an older release's page remembers that release, so going back returns there.
 */
type WindowView =
    | { pane: "list" }
    | { pane: "needs" }
    | { pane: "release"; version: string }
    | { pane: "item"; key: string; from?: string };

/** The main repository, which the star request asks people to star. */
const KIMA_REPO = "https://github.com/Chevron7Locked/kima-hub";

/**
 * A click that replaces this page: a plain left click. Cmd, ctrl, shift or a middle click opens another tab or window.
 */
export function opensHere(e: React.MouseEvent): boolean {
    return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

export function WhatsNewWindow({
    releases,
    onClose,
    onDismiss,
    renderAction,
    onNavigate,
    done = [],
    answered,
}: {
    /** Every release the user has not closed, oldest first. */
    releases: Release[];
    onClose: () => void;
    /** Records the closing server-side. */
    onDismiss: () => Promise<void>;
    /** An `action` item supplies its own controls; the window only frames them. */
    renderAction?: (item: Extract<ReleaseItem, { kind: "action" }>) => React.ReactNode;
    /** A link to a page in the app was followed. */
    onNavigate?: () => void;
    /** Action items the user has already taken. */
    done?: string[];
    /** Choices already answered, shown as answered instead of asked again. */
    answered?: Record<string, boolean>;
}) {
    const queryClient = useQueryClient();
    const [choices, setChoices] = useState<Record<string, boolean>>(answered ?? {});
    const [closing, setClosing] = useState(false);
    const [closeError, setCloseError] = useState<string | null>(null);
    const [view, setView] = useState<WindowView>({ pane: "list" });
    const dialogRef = useRef<HTMLDivElement>(null);
    const doneRef = useRef<HTMLButtonElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    // Where the user came from, so going back lands focus on the row they left.
    const previousView = useRef<WindowView>({ pane: "list" });
    const lastRow = useRef<{ kind: "item" | "release"; key: string } | null>(null);

    const release = releases[releases.length - 1];
    const older = releases.slice(0, -1).reverse();
    const items = releases.flatMap((r) => r.items);
    const versionOf = (key: string) => releases.find((r) => r.items.some((i) => i.key === key))?.version ?? release.version;

    const opened = view.pane === "item" ? (items.find((i) => i.key === view.key) ?? null) : null;
    const readRelease = view.pane === "release" ? (releases.find((r) => r.version === view.version) ?? null) : null;

    // Closes only once the server has the acknowledgement; on failure the window stays open and says so, since the
    // answer was not recorded.
    const close = useCallback(async () => {
        if (closing) return;
        setClosing(true);
        setCloseError(null);
        try {
            await onDismiss();
        } catch {
            setClosing(false);
            setCloseError("Couldn't save. Try again.");
            return;
        }
        onClose();
    }, [onDismiss, onClose, closing]);

    // `from` is the older release whose page the row was on; rows in the list have none, whatever is open beside it.
    const openItem = (key: string, from?: string) => {
        lastRow.current = { kind: "item", key };
        setView(from ? { pane: "item", key, from } : { pane: "item", key });
    };
    // Back from an item opened on an older release's page is that page; from anything else, the list.
    const goBack = useCallback(
        () => setView(view.pane === "item" && view.from ? { pane: "release", version: view.from } : { pane: "list" }),
        [view],
    );
    const openRelease = (version: string) => {
        lastRow.current = { kind: "release", key: version };
        setView({ pane: "release", version });
    };

    // Each view starts at its top, and focus follows: the back button on a page, the row it came from on the way back.
    useEffect(() => {
        contentRef.current?.scrollTo(0, 0);
        // Leaving a release's page, the list's row to land on is that release's.
        const leftRelease = previousView.current;
        previousView.current = view;
        if (view.pane === "list" && leftRelease.pane === "release") lastRow.current = { kind: "release", key: leftRelease.version };
        const returning = view.pane === "list" || (view.pane === "release" && lastRow.current?.kind === "item");
        const selector =
            returning && lastRow.current
                ? lastRow.current.kind === "item"
                    ? `[data-item="${lastRow.current.key}"]`
                    : `[data-release="${lastRow.current.key}"]`
                : view.pane === "list"
                  ? null
                  : "[data-back]";
        if (selector) dialogRef.current?.querySelector<HTMLElement>(selector)?.focus();
    }, [view]);

    // A dialog like any other: focus starts on Done, Tab stays inside, and Escape (the newest dialog's alone, so a
    // confirm opened inside takes it first) leaves a page, or on the list closes the window through the same path as
    // the buttons.
    useDialog(dialogRef, true, () => (view.pane !== "list" ? goBack() : void close()), { initialFocusRef: doneRef });

    const answer = async (key: string, enabled: boolean) => {
        setChoices((c) => ({ ...c, [key]: enabled }));
        try {
            await api.post(pathFor("/whats-new", versionOf(key), "choice"), { key, enabled });
            refreshOpenCount(queryClient);
        } catch {
            setChoices((c) => {
                const n = { ...c };
                delete n[key];
                return n;
            });
            notify.error("couldn't save your choice");
        }
    };

    const isDecision = (item: ReleaseItem) => item.kind === "choice" || (item.kind === "action" && (!!item.run || !!item.ifClosed));
    const isOpenDecision = (item: ReleaseItem) =>
        item.kind === "choice" ? choices[item.key] === undefined : isDecision(item) && !done.includes(item.key);
    const waiting = items.filter(isOpenDecision);
    const unanswered = items.filter((i) => i.kind === "choice" && choices[i.key] === undefined).length;

    const status = (item: ReleaseItem): string | null => {
        if (item.kind === "choice" && choices[item.key] !== undefined) return choices[item.key] ? "On" : "Off";
        if (item.kind === "action" && done.includes(item.key)) return "Done";
        return null;
    };

    const itemList = (list: ReleaseItem[], from?: string) => (
        <ul className="-mx-3 flex flex-col">
            {list.map((item) => {
                const tag = status(item);
                const current = view.pane === "item" && view.key === item.key;
                return (
                    <li key={item.key}>
                        <button
                            type="button"
                            data-item={item.key}
                            aria-current={current ? "true" : undefined}
                            onClick={() => openItem(item.key, from)}
                            className={`group w-full rounded-lg px-3 py-3 flex items-center gap-3 text-left transition-colors hover:bg-white/[0.06] ${current ? "bg-white/[0.13] ring-1 ring-inset ring-white/[0.07]" : ""}`}
                        >
                            <span className="min-w-0 flex-1">
                                <span className="flex items-baseline justify-between gap-3">
                                    <span className="text-sm font-medium text-white">{item.title}</span>
                                    {tag && <span className="shrink-0 text-xs text-[var(--text-muted)]">{tag}</span>}
                                </span>
                                <span className="mt-0.5 block text-sm leading-snug text-[var(--text-secondary)]">{item.summary}</span>
                            </span>
                            <ChevronRight className="w-4 h-4 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5" />
                        </button>
                    </li>
                );
            })}
        </ul>
    );

    const group = (id: string, label: string, list: ReleaseItem[], from?: string) =>
        list.length > 0 && (
            <div className="flex flex-col gap-1">
                <h4 id={id} tabIndex={-1} className="text-sm font-medium text-[var(--text-secondary)] outline-none">
                    {label}
                </h4>
                {itemList(list, from)}
            </div>
        );

    const list = (
        <section aria-labelledby="whats-new-list" className="flex flex-col gap-5">
            <h3 id="whats-new-list" className="text-base font-semibold text-white">
                In this release
            </h3>
            {group("whats-new-needs", "Needs you", release.items.filter(isDecision))}
            {group("whats-new-changed", "What changed", release.items.filter((i) => !isDecision(i)))}
            {older.length > 0 && (
                <div className="flex flex-col gap-1">
                    <h4 className="text-sm font-medium text-[var(--text-secondary)]">Before this</h4>
                    <ul className="-mx-3 flex flex-col">
                        {older.map((r) => (
                            <li key={r.version}>
                                <button
                                    type="button"
                                    data-release={r.version}
                                    onClick={() => openRelease(r.version)}
                                    className="group w-full rounded-lg px-3 py-2.5 flex items-center gap-3 text-left transition-colors hover:bg-white/[0.06]"
                                >
                                    <span className="min-w-0 flex-1">
                                        <span className="text-sm font-medium text-white">
                                            {r.title}
                                            {r.note && <span className="font-normal text-[var(--text-secondary)]"> — a note from {r.note.from}</span>}
                                        </span>
                                        <span className="mt-0.5 block text-sm leading-snug text-[var(--text-muted)]">{r.summary}</span>
                                    </span>
                                    <ChevronRight className="w-4 h-4 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5" />
                                </button>
                            </li>
                        ))}
                    </ul>
                    <p className="pt-1 text-xs text-[var(--text-muted)]">
                        <Link
                            href="/changelog"
                            onClick={(e) => {
                                if (opensHere(e)) onNavigate?.();
                            }}
                            className="text-[var(--text-secondary)] underline underline-offset-4 decoration-white/20 hover:text-white hover:decoration-white/50"
                        >
                            The full history lives at /changelog, newest first.
                        </Link>
                    </p>
                </div>
            )}
        </section>
    );

    const intro = (
        <section aria-labelledby="whats-new-title" className="flex flex-col gap-4 max-w-prose">
            <p className="text-[0.9375rem] leading-relaxed text-[var(--text-secondary)]">{release.summary}</p>
            <p className="text-sm text-[var(--text-muted)]">Pick anything from the list to read it.</p>
        </section>
    );

    // Asked in the header, so it stays in view on every page of every release, whatever the release says.
    const starRequest = (
        <div data-testid="whatsnew-star" className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="hidden sm:block text-sm text-[var(--text-secondary)]">
                If you haven&apos;t yet, please star Kima on GitHub. Stars help more people find Kima.
            </p>
            <a
                href={KIMA_REPO}
                target="_blank"
                rel="noopener noreferrer"
                className="min-h-11 py-2.5 px-4 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] text-white text-sm font-medium flex items-center gap-2 transition-colors"
            >
                <Star className="w-4 h-4 text-[var(--color-brand)]" />
                Star Kima on GitHub
            </a>
        </div>
    );

    const noteSection = (r: Release) => (
        <section aria-labelledby={`whats-new-note-${r.version}`} className="flex flex-col gap-4">
            <h3 id={`whats-new-note-${r.version}`} className="text-base font-semibold text-white">
                A note from {r.note!.from}
            </h3>
            <ReleaseBody size="window" text={r.note!.body} />
            <p className="pt-1 text-[0.9375rem] font-medium text-white">{r.note!.from}</p>
        </section>
    );

    const back = (
        <button
            type="button"
            data-back
            onClick={goBack}
            className="-ml-2 self-start min-h-9 py-1.5 pl-1 pr-3 rounded-lg flex items-center gap-1 text-sm text-[var(--text-secondary)] hover:text-white hover:bg-white/5 transition-colors"
        >
            <ChevronLeft className="w-4 h-4" />
            What&apos;s new
        </button>
    );

    // An item's own controls, the same on its page and on the needs-you page.
    const controls = (item: ReleaseItem) => (
        <>
            {item.kind === "choice" && (
                <div className="flex flex-col gap-3">
                    {item.discloses && (
                        <p className="text-sm leading-relaxed text-[var(--text-secondary)] max-w-[62ch]">
                            <span className="text-white">What leaves your server: </span>
                            {item.discloses}
                        </p>
                    )}
                    <div className="flex gap-2">
                        <ChoiceButton selected={choices[item.key] === true} onClick={() => answer(item.key, true)} label="Turn it on" />
                        <ChoiceButton selected={choices[item.key] === false} onClick={() => answer(item.key, false)} label="No thanks" />
                    </div>
                    {choices[item.key] === undefined && (
                        <p className="text-sm text-[var(--text-muted)] max-w-[62ch]">If you don&apos;t answer, it stays off.</p>
                    )}
                </div>
            )}
            {item.kind === "action" && renderAction?.(item)}
            {item.kind === "action" && item.ifClosed && !done.includes(item.key) && (
                <p className="text-sm text-[var(--text-muted)] max-w-[62ch]">{item.ifClosed}</p>
            )}
        </>
    );

    const needsPage = (
        <section aria-labelledby="whats-new-needs-page" className="flex flex-col gap-5 max-w-prose">
            {back}
            <h3 id="whats-new-needs-page" className="text-xl font-semibold tracking-tight text-white text-balance">
                Needs you
            </h3>
            {waiting.map((item) => (
                <div key={item.key} className="flex flex-col gap-3 pt-5 border-t border-white/10">
                    <h4 className="text-base font-semibold text-white">{item.title}</h4>
                    <ReleaseBody size="window" text={item.body} />
                    {controls(item)}
                </div>
            ))}
        </section>
    );

    const releasePage = (r: Release) => (
        <section aria-labelledby="whats-new-release" className="flex flex-col gap-5 max-w-prose">
            {back}
            <h3 id="whats-new-release" className="text-xl font-semibold tracking-tight text-white text-balance">
                {r.title}
            </h3>
            {r.note && noteSection(r)}
            {group(`whats-new-${r.version}-changed`, "What changed", r.items, r.version)}
        </section>
    );

    const itemPage = (item: ReleaseItem) => (
        <section aria-labelledby="whats-new-item" className="flex flex-col gap-5 max-w-prose">
            {back}
            <h3 id="whats-new-item" className="text-xl font-semibold tracking-tight text-white text-balance">
                {item.title}
            </h3>
            <ReleaseBody size="window" text={item.body} />
            {controls(item)}
            {item.links && (
                <ReleaseLinks
                    links={item.links}
                    onFollow={(e) => {
                        if (opensHere(e)) onNavigate?.();
                    }}
                />
            )}
        </section>
    );

    const content =
        opened !== null ? (
            itemPage(opened)
        ) : readRelease ? (
            releasePage(readRelease)
        ) : view.pane === "needs" ? (
            needsPage
        ) : (
            release.note ? noteSection(release) : intro
        );

    const pageOpen = view.pane !== "list";

    return (
        <div
            className="fixed inset-0 z-(--z-modal) flex items-end sm:items-center justify-center bg-black/70 p-0 sm:p-6 animate-fade-soft"
            role="dialog"
            aria-modal="true"
            aria-labelledby="whats-new-title"
        >
            <div
                ref={dialogRef}
                className="w-full sm:max-w-5xl max-h-[92vh] sm:max-h-[88vh] flex flex-col bg-[var(--bg-secondary)] border border-white/10 rounded-t-2xl sm:rounded-2xl overflow-hidden animate-rise"
            >
                <header className="shrink-0 px-5 sm:px-6 pt-4 sm:pt-6 pb-4 sm:pb-5 border-b border-white/10 flex items-start justify-between gap-4">
                    <div className="flex flex-col gap-3 min-w-0">
                        <h2 id="whats-new-title" className="text-xl sm:text-2xl font-bold tracking-tight text-white text-balance">
                            {release.title}
                        </h2>
                        {starRequest}
                    </div>
                    <Button variant="icon" onClick={close} disabled={closing} aria-label="close" className="shrink-0 -mr-2">
                        {closing ? <GradientSpinner size="sm" className="w-5 h-5" /> : <X className="w-5 h-5" />}
                    </Button>
                </header>

                <div className="flex-1 min-h-0 flex flex-col-reverse lg:flex-row">
                    <div
                        className={`min-h-0 overflow-y-auto px-5 sm:px-6 py-6 border-t lg:border-t-0 lg:border-r border-white/10 lg:flex-[0.9] ${
                            pageOpen ? "hidden lg:block" : "flex-1"
                        }`}
                    >
                        {list}
                    </div>
                    <div
                        ref={contentRef}
                        className={`min-h-0 overflow-y-auto px-5 sm:px-6 py-6 flex-1 block ${
                            pageOpen ? "" : "max-h-[38vh] lg:max-h-none"
                        }`}
                    >
                        {content}
                    </div>
                </div>

                <footer className="shrink-0 px-5 sm:px-6 py-4 border-t border-white/10 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                        {closeError ? (
                            <p className="text-xs text-danger-light" data-testid="whatsnew-close-error" role="alert">
                                {closeError}
                            </p>
                        ) : waiting.length > 0 ? (
                            <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                                <button
                                    type="button"
                                    onClick={() => setView({ pane: "needs" })}
                                    data-testid="whatsnew-waiting"
                                    className="text-white underline underline-offset-4 decoration-white/30 hover:decoration-white"
                                >
                                    {waiting.length === 1 ? `Needs you: ${waiting[0].title}` : `${waiting.length} things need you`}
                                </button>
                                <span className="hidden sm:inline">. Anything you don&apos;t answer stays as it is.</span>
                            </p>
                        ) : (
                            <p className="text-xs text-[var(--text-muted)]">Press Esc to close.</p>
                        )}
                    </div>
                    <Button ref={doneRef} variant="primary" onClick={close} disabled={closing} data-testid="whatsnew-done" className="shrink-0">
                        {closing ? "Saving..." : unanswered > 0 ? "Close" : "Done"}
                    </Button>
                </footer>
            </div>
        </div>
    );
}

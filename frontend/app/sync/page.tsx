"use client";

import { useState, useEffect, useRef, useMemo } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { worthRetrying } from "@/lib/notify";
import { AuthShell, AuthBrandHeading } from "@/components/layout/AuthShell";
import { FractionBar } from "@/components/ui/FractionBar";
import { scanUnreachable, useScanStatus } from "@/hooks/useScanStatus";

const START_RETRY_MS = 10_000;

function deriveProgress(p: number): number {
    return Math.min(p, 90);
}

function deriveSteps(p: number): string[] {
    const steps: string[] = [];
    if (p >= 15) steps.push("tracks");
    if (p >= 30) steps.push("library");
    if (p >= 50) steps.push("albums");
    if (p >= 70) steps.push("indexes");
    return steps;
}

function deriveMessage(p: number): string {
    if (p > 0 && p < 30) return "Discovering tracks...";
    if (p >= 30 && p < 60) return "Indexing albums...";
    if (p >= 60 && p < 90) return "Organizing artists...";
    if (p >= 90) return "Almost done...";
    return "Scanning your music library...";
}

const stopped = (title: string, reason: string) => ({
    title,
    progress: 0,
    message: "",
    completedSteps: [] as string[],
    error: reason,
});

const running = (percent: number, text: string, steps: string[]) => ({
    title: "Setting Things Up",
    progress: percent,
    message: text,
    completedSteps: steps,
    error: "",
});

export default function SyncPage() {
    const queryClient = useQueryClient();
    const router = useRouter();
    const [initError, setInitError] = useState("");
    const [initFailed, setInitFailed] = useState(false);
    const [scanJobId, setScanJobId] = useState<string | null>(null);
    const [startWaiting, setStartWaiting] = useState(false);
    const handledRef = useRef(false);
    const redirectRef = useRef<ReturnType<typeof setTimeout>>(undefined);

    const { data: scanStatus } = useScanStatus(scanJobId);

    // Derive display state from scanStatus (no setState in effects)
    const { title, progress, message, completedSteps, error } = useMemo(() => {
        if (initFailed) return stopped("Sync Didn't Finish", initError);
        if (startWaiting) {
            return stopped(
                "Lost Touch With The Server",
                "The server is not answering, so the scan has not started. This page keeps trying.",
            );
        }
        if (scanUnreachable(scanStatus?.status)) {
            return stopped(
                "Lost Touch With The Server",
                "The server stopped answering, so the scan's outcome is not known. This page keeps checking.",
            );
        }
        if (scanStatus?.status === "failed") {
            return stopped("Sync Didn't Finish", "Scan failed. You can skip and try again later.");
        }
        if (scanStatus?.status === "completed") {
            return running(100, "All set! Redirecting...", ["tracks", "library", "albums", "indexes"]);
        }
        if (scanStatus?.status === "active") {
            const p = scanStatus.progress || 0;
            return running(deriveProgress(p), deriveMessage(p), deriveSteps(p));
        }
        return running(0, "Scanning your music library...", []);
    }, [scanStatus, initFailed, initError, startWaiting]);

    useEffect(() => {
        let mounted = true;
        let retry: ReturnType<typeof setTimeout> | undefined;

        const startSync = async () => {
            try {
                const scanResult = await api.scanLibrary();
                if (!mounted) return;
                setStartWaiting(false);
                // Every manual scan has the same job id; the last scan's status
                // must not stand in for this one.
                queryClient.removeQueries({ queryKey: ["scan-status", scanResult.jobId] });
                setScanJobId(scanResult.jobId);
            } catch (err: unknown) {
                if (!mounted) return;
                if (worthRetrying(err)) {
                    setStartWaiting(true);
                    retry = setTimeout(startSync, START_RETRY_MS);
                    return;
                }
                console.error("Sync error:", err);
                setInitError("Failed to start sync. You can skip and start manually later.");
                setInitFailed(true);
            }
        };

        startSync();
        return () => {
            mounted = false;
            clearTimeout(retry);
        };
    }, [queryClient]);

    // Once the scan is done, go home. Audiobooks need nothing here: finishing onboarding already started their
    // sync on the server when Audiobookshelf is on.
    useEffect(() => {
        if (!scanStatus || handledRef.current) return;
        if (scanStatus.status !== "completed") return;

        handledRef.current = true;
        redirectRef.current = setTimeout(() => {
            void queryClient.invalidateQueries();
            router.push("/");
        }, 1500);
    }, [scanStatus, queryClient, router]);

    useEffect(() => () => clearTimeout(redirectRef.current), []);

    const handleSkip = () => {
        clearTimeout(redirectRef.current);
        router.push("/");
    };

    const steps = [
        { id: "tracks", label: "Scanning tracks" },
        { id: "library", label: "Building library" },
        { id: "albums", label: "Organizing albums" },
        { id: "indexes", label: "Creating indexes" },
    ];

    return (
        <AuthShell className="p-6">
            <div className="w-full max-w-lg">
                <div className="text-center mb-8">
                    <AuthBrandHeading />
                </div>

                <div className="bg-[#111]/90 rounded-lg border border-white/10 overflow-hidden">
                    <div className="p-6 md:p-8 space-y-6">
                        <div>
                            <h2 className="text-2xl font-bold text-white mb-1">
                                {title}
                            </h2>
                            {!error && (
                                <p className="text-[var(--text-secondary)]">
                                    {message}
                                </p>
                            )}
                        </div>

                        {!error && (
                            <div className="space-y-2">
                                <FractionBar value={progress / 100} />
                                <p className="text-xs text-[var(--text-muted)] text-center">
                                    {progress}% complete
                                </p>
                            </div>
                        )}

                        {error && (
                            <div className="p-4 bg-danger/10 border border-danger/20 rounded-lg">
                                <p className="text-danger-light text-sm">
                                    {error}
                                </p>
                            </div>
                        )}

                        <div className="grid grid-cols-2 gap-3 pt-4 border-t border-white/10">
                            {steps.map((step) => {
                                const isComplete = completedSteps.includes(step.id);
                                return (
                                    <div
                                        key={step.id}
                                        className="flex items-center gap-2 text-sm"
                                    >
                                        <div
                                            className={`w-4 h-4 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                                                isComplete
                                                    ? "bg-brand/20"
                                                    : "bg-white/10"
                                            }`}
                                        >
                                            {isComplete && (
                                                <svg
                                                    className="w-2.5 h-2.5 text-brand"
                                                    fill="none"
                                                    stroke="currentColor"
                                                    viewBox="0 0 24 24"
                                                >
                                                    <path
                                                        strokeLinecap="round"
                                                        strokeLinejoin="round"
                                                        strokeWidth={3}
                                                        d="M5 13l4 4L19 7"
                                                    />
                                                </svg>
                                            )}
                                        </div>
                                        <span
                                            className={
                                                isComplete
                                                    ? "text-[var(--text-secondary)] font-medium"
                                                    : "text-[var(--text-muted)]"
                                            }
                                        >
                                            {step.label}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                </div>

                <div className="flex justify-end mt-4">
                    <button
                        onClick={handleSkip}
                        className="px-4 py-2 text-sm text-[var(--text-secondary)] hover:text-white/70 transition-colors focus:outline-none focus:ring-2 focus:ring-brand/30 rounded"
                    >
                        Skip for now
                    </button>
                </div>

                <p className="text-center text-[var(--text-muted)] text-xs mt-6">
                    Enrichment and metadata analysis will continue in the background once you&apos;re in.
                </p>
            </div>
        </AuthShell>
    );
}

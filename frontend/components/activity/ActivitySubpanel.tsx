"use client";

import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/Button";

/** A page inside the activity panel: a back button and title above its content. */
export function ActivitySubpanel({ title, onBack, children }: { title: string; onBack: () => void; children: ReactNode }) {
    return (
        <div className="h-full flex flex-col bg-[var(--bg-primary)]">
            <div className="flex items-center gap-3 px-5 py-4 border-b-2 border-white/20">
                <Button variant="icon" onClick={onBack} title="back to activity" aria-label="back to activity">
                    <ArrowLeft className="w-4 h-4" />
                </Button>
                <h3 className="text-sm font-bold text-white">{title}</h3>
            </div>
            {children}
        </div>
    );
}

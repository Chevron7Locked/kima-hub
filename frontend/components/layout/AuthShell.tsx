import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { GalaxyBackground } from "@/components/ui/GalaxyBackground";
import { KimaMark } from "@/components/ui/KimaMark";

/** The signed-out pages' frame (sign-in, first-run setup): black with a faint brand wash, content centred on it. */
export function AuthShell({ galaxy = false, className, children }: { galaxy?: boolean; className?: string; children: ReactNode }) {
    return (
        <div className="min-h-screen w-full relative overflow-hidden">
            <div className="absolute inset-0 bg-[#000]">
                <div className="absolute inset-0 bg-gradient-to-br from-brand/5 via-transparent to-transparent" />
                {galaxy && (
                    <div className="opacity-[0.08]">
                        <GalaxyBackground primaryColor="#fca200" />
                    </div>
                )}
            </div>
            <div className={cn("relative z-(--z-raised) min-h-screen flex items-center justify-center", className)}>{children}</div>
        </div>
    );
}

/** The mark and "Kima Hub" heading that open the first-run setup pages. */
export function AuthBrandHeading() {
    return (
        <div className="inline-flex items-center gap-4 mb-4">
            <div className="relative">
                <div className="absolute inset-0 bg-white/10 blur-xl rounded-full" />
                <KimaMark size={48} className="relative z-(--z-raised)" />
            </div>
            <h1 className="text-4xl font-bold text-white">
                Kima Hub
            </h1>
        </div>
    );
}

"use client";

import { Book, Mic2 } from "lucide-react";
import type { ReactNode } from "react";
import Link from "next/link";
import type { ColorPalette } from "@/hooks/useImageColor";
import { MediaHero, MetaLine } from "@/components/ui/MediaHero";
import { cn } from "@/lib/cn";

const AUDIOBOOKS = {
    backHref: "/audiobooks",
    backLabel: "Audiobooks",
    Icon: Book,
    fallback: ["#2a1e0a", "#1a140a"] as [string, string],
};

const KINDS = {
    audiobook: AUDIOBOOKS,
    series: AUDIOBOOKS,
    podcast: {
        backHref: "/podcasts",
        backLabel: "Podcasts",
        Icon: Mic2,
        fallback: ["#251a33", "#120e18"] as [string, string],
    },
};

export interface SpokenHeroDetail {
    text: string;
    className?: string;
}

interface SpokenHeroTag {
    label: string;
    accent?: boolean;
    href?: string;
}

interface SpokenHeroProps {
    kind: keyof typeof KINDS;
    title: string;
    author: string;
    description?: string;
    details: SpokenHeroDetail[];
    tags: SpokenHeroTag[];
    heroImage: string | null;
    colors: ColorPalette | null;
    children?: ReactNode;
}

function truncateDescription(description: string, maxLen: number): string {
    const clean = description.replace(/<[^>]*>/g, "").trim();
    if (clean.length <= maxLen) return clean;
    return clean.substring(0, maxLen).trimEnd() + "...";
}

export function SpokenHero({
    kind,
    title,
    author,
    description,
    details,
    tags,
    heroImage,
    colors,
    children,
}: SpokenHeroProps) {
    const { backHref, backLabel, Icon, fallback } = KINDS[kind];

    return (
        <MediaHero
            image={heroImage}
            alt={title}
            colors={colors}
            tint="spoken"
            fallback={fallback}
            fallbackIcon={<Icon className="w-16 h-16 text-[var(--text-muted)]" />}
            coverBgClass="bg-[var(--bg-primary)]"
            title={title}
            back={{ href: backHref, label: backLabel }}
            description={description ? truncateDescription(description, 200) : undefined}
            meta={
                <MetaLine
                    items={[
                        <span key="author" className="font-medium text-white">{author}</span>,
                        ...details.map(({ text, className }) => (
                            <span key={text} className={cn("tabular-nums", className)}>{text}</span>
                        )),
                    ]}
                />
            }
            metaExtra={
                tags.length > 0 ? (
                    // Linked tags are navigation, so they show on phones too; plain ones are detail.
                    <div className={cn("flex-wrap gap-1.5 mt-3", tags.some((t) => t.href) ? "flex" : "hidden md:flex")}>
                        {tags.map(({ label: tag, accent, href }) => {
                            const look = cn(
                                "px-2.5 py-0.5 bg-white/5 border border-white/10 rounded text-xs tabular-nums",
                                accent ? "text-brand" : "text-[var(--text-secondary)]",
                            );
                            return href ? (
                                <Link key={tag} href={href} className={cn(look, "transition-colors hover:border-white/25 hover:text-white")}>
                                    {tag}
                                </Link>
                            ) : (
                                <span key={tag} className={look}>
                                    {tag}
                                </span>
                            );
                        })}
                    </div>
                ) : undefined
            }
        >
            {children}
        </MediaHero>
    );
}

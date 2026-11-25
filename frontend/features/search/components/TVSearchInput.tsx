"use client";

import { useState, useRef } from "react";
import { useIsTV } from "@/lib/tv-utils";
import { SearchField } from "@/components/layout/SearchField";

interface TVSearchInputProps {
    initialQuery?: string;
    onSearch: (query: string) => void;
}

export function TVSearchInput({ initialQuery = "", onSearch }: TVSearchInputProps) {
    const isTV = useIsTV();
    const inputRef = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState(initialQuery);

    const [lastInitialQuery, setLastInitialQuery] = useState(initialQuery);
    if (initialQuery !== lastInitialQuery) {
        setLastInitialQuery(initialQuery);
        setQuery(initialQuery);
    }

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (query.trim()) {
            onSearch(query.trim());
            // Hand the remote back to the D-pad.
            inputRef.current?.blur();
        }
    };

    // Enter submits the form.
    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === "Escape") {
            // First Back leaves the field; the next one reaches the tab row.
            e.preventDefault();
            inputRef.current?.blur();
        }
    };

    if (!isTV) {
        return null;
    }

    return (
        <div className="mb-8" data-tv-section="tv-search">
            <SearchField
                value={query}
                onChange={setQuery}
                onSubmit={handleSubmit}
                size="tv"
                inputRef={inputRef}
                onKeyDown={handleKeyDown}
                placeholder="press enter to search..."
                autoComplete="off"
                data-tv-card
                data-tv-card-index={0}
                tabIndex={0}
                formClassName="block max-w-2xl"
                trailing={
                    query && (
                        <div className="absolute right-5 top-1/2 -translate-y-1/2 text-sm text-[var(--text-muted)]">
                            press enter to search
                        </div>
                    )
                }
            />
        </div>
    );
}

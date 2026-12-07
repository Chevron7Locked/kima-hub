"use client";

import { useEffect } from "react";

/**
 * The vibe page's search, kept across a layout flip. A flip remounts the whole page, so the typed query lives here
 * for as long as the page stays mounted or is remounted at once; leaving it for another page drops it.
 */
let kept = "";
let dropTimer: ReturnType<typeof setTimeout> | undefined;

/** The search the page was showing when it was last remounted, or "" if the person had left it. */
export const readKeptSearchQuery = () => kept;

export function useKeepSearchQuery(query: string) {
    useEffect(() => {
        clearTimeout(dropTimer);
        kept = query;
    }, [query]);
    useEffect(() => () => {
        dropTimer = setTimeout(() => { kept = ""; }, 0);
    }, []);
}

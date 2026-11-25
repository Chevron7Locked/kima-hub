// A refresh or retry control that is working shows the shared spinner in place of its icon, stays disabled, and keeps
// its label and its click. Each control is rendered where it lives: the podcast action bar and the discover
// unavailable-albums card. The spinner is told apart by the gradient the shared component draws.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";

vi.mock("@/components/ui/MediaActionBar", () => ({ PlayDisc: () => null }));
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }));

import { PodcastActionBar } from "@/features/podcast/components/PodcastActionBar";
import { UnavailableAlbums } from "@/features/discover/components/UnavailableAlbums";
import type { UnavailableAlbum } from "@/features/discover/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLDivElement;

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    container?.remove();
});

function draw(node: React.ReactNode) {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() => root!.render(node));
}

const sharedSpinner = (scope: ParentNode) => scope.querySelector('svg linearGradient[id^="spinnerGrad"]');
const buttonNamed = (name: RegExp) =>
    Array.from(container.querySelectorAll("button")).find((b) => name.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))!;

describe("the podcast action bar's refresh button", () => {
    const bar = (isRefreshing: boolean, onRefresh = vi.fn(async () => {})) => (
        <PodcastActionBar
            isSubscribed
            isSubscribing={false}
            showDeleteConfirm={false}
            onSubscribe={() => {}}
            onRemove={() => {}}
            onShowDeleteConfirm={() => {}}
            onRefresh={onRefresh}
            isRefreshing={isRefreshing}
        />
    );

    it("is plain and clickable when idle", () => {
        const onRefresh = vi.fn(async () => {});
        draw(bar(false, onRefresh));
        const button = buttonNamed(/check for new episodes/);
        expect(button.disabled).toBe(false);
        expect(sharedSpinner(button)).toBeNull();
        act(() => button.click());
        expect(onRefresh).toHaveBeenCalledTimes(1);
    });

    it("shows the shared spinner and cannot be clicked again while it works", () => {
        draw(bar(true));
        const button = buttonNamed(/check for new episodes/);
        expect(button.disabled).toBe(true);
        expect(sharedSpinner(button)).not.toBeNull();
    });
});

describe("the unavailable-albums card's retry all button", () => {
    const album = { id: "a1", title: "Thriller", artist: "Michael Jackson", album: "Thriller", tier: "high", previewUrl: null } as unknown as UnavailableAlbum;
    const card = (isRetrying: boolean, onRetryAll = vi.fn()) => (
        <UnavailableAlbums unavailable={[album]} currentPreview={null} onTogglePreview={() => {}} onRetryAll={onRetryAll} isRetrying={isRetrying} />
    );

    it("is plain and clickable when idle", () => {
        const onRetryAll = vi.fn();
        draw(card(false, onRetryAll));
        const button = buttonNamed(/retry all/i);
        expect(button.disabled).toBe(false);
        expect(sharedSpinner(button)).toBeNull();
        act(() => button.click());
        expect(onRetryAll).toHaveBeenCalledTimes(1);
    });

    it("shows the shared spinner and the same label while it works", () => {
        draw(card(true));
        const button = buttonNamed(/retry all/i);
        expect(button.disabled).toBe(true);
        expect(button.textContent).toContain("Retry All");
        expect(sharedSpinner(button)).not.toBeNull();
    });
});

// A rename that fails tells the person once, closes the field and keeps the old name. Leaving the field afterwards
// is not a second save.
// The real page; the server, the player and the router are stand-ins.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("next/link", () => ({
    default: ({ children, href, ...rest }: { children?: React.ReactNode; href: string; [k: string]: unknown }) =>
        React.createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
    useParams: () => ({ id: "p-1" }),
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
    usePathname: () => "/playlist/p-1",
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true, user: { id: "u-1" } }) }));
vi.mock("@/lib/audio-context", () => ({
    useCurrentMedia: () => ({ currentTrack: null }),
    useQueueState: () => ({ currentQueueKey: null }),
    useAudioPlayback: () => ({ isPlaying: false }),
    useAudioControls: () => ({ playTracks: vi.fn(), addToQueue: vi.fn(), pause: vi.fn(), resumeWithGesture: vi.fn() }),
}));
vi.mock("@/hooks/usePreview", () => ({ usePreview: () => ({ toggle: vi.fn(), previewId: null }) }));
const updatePlaylist = vi.fn(async (..._args: unknown[]): Promise<unknown> => {
    throw new Error("server said no");
});
const createNotification = vi.fn(async (..._args: unknown[]) => ({}));
vi.mock("@/lib/api", () => ({
    api: {
        getPlaylist: async () => ({ id: "p-1", name: "Mine", isOwner: true, isPublic: false, isHidden: false, items: [], pendingTracks: [] }),
        getPublicConfig: async () => ({ publicUrl: "", canAcquire: false }),
        updatePlaylist: (...args: unknown[]) => updatePlaylist(...args),
        createNotification: (...args: unknown[]) => createNotification(...args),
    },
    getApiBaseUrl: () => "",
}));

import PlaylistPage from "@/app/playlist/[id]/page";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    vi.clearAllMocks();
});

async function openRenameField(): Promise<HTMLInputElement> {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root.render(<QueryClientProvider client={client}><PlaylistPage /></QueryClientProvider>));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    await act(async () => container.querySelector<HTMLElement>("h1")!.click());
    return container.querySelector<HTMLInputElement>('input[type="text"]')!;
}

function typeName(field: HTMLInputElement, value: string) {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("the playlist page's rename field when the save fails", () => {
    it("shows one notice, closes the field and keeps the old name when Enter fails, and leaving it saves nothing more", async () => {
        const field = await openRenameField();
        await act(async () => typeName(field, "Renamed"));

        await act(async () =>
            field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })),
        );
        expect(updatePlaylist).toHaveBeenCalledTimes(1);
        expect(createNotification).toHaveBeenCalledTimes(1);
        expect(container.querySelector('input[type="text"]')).toBeNull();
        expect(container.querySelector("h1")!.textContent).toBe("Mine");

        await act(async () => field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

        expect(updatePlaylist).toHaveBeenCalledTimes(1);
        expect(createNotification).toHaveBeenCalledTimes(1);
    });

    it("does not save on the Enter that confirms a text composition", async () => {
        const field = await openRenameField();
        await act(async () => typeName(field, "Renamed"));

        await act(async () =>
            field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })),
        );

        expect(updatePlaylist).not.toHaveBeenCalled();
        expect(container.querySelector('input[type="text"]')).not.toBeNull();
    });

    it("closes the field with the old name and one notice when leaving it makes a save that fails", async () => {
        const field = await openRenameField();
        await act(async () => typeName(field, "Renamed"));

        await act(async () => field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

        expect(updatePlaylist).toHaveBeenCalledTimes(1);
        expect(createNotification).toHaveBeenCalledTimes(1);
        expect(container.querySelector('input[type="text"]')).toBeNull();
        expect(container.querySelector("h1")!.textContent).toBe("Mine");
    });

    it("still saves on leaving a field opened after an earlier Escape", async () => {
        const field = await openRenameField();
        await act(async () =>
            field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
        );
        await act(async () => container.querySelector<HTMLElement>("h1")!.click());
        const reopened = container.querySelector<HTMLInputElement>('input[type="text"]')!;
        await act(async () => typeName(reopened, "Renamed"));

        await act(async () => reopened.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

        expect(updatePlaylist).toHaveBeenCalledTimes(1);
    });
});

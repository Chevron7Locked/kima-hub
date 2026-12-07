/**
 * The Soulseek concurrent downloads select shows the number the server stored; the frontend's own default (named once)
 * shows only before the settings have loaded.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useEffect } from "react";
import { mountHost } from "./helpers/dom";

const { api } = vi.hoisted(() => ({
    api: { getSystemSettings: vi.fn(), updateSystemSettings: vi.fn() },
}));
vi.mock("@/lib/api", () => ({ api }));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true, user: { id: "me", role: "admin" } }) }));

import { useSystemSettings } from "@/features/settings/hooks/useSystemSettings";
import { DownloadPreferencesSection } from "@/features/settings/components/sections/DownloadPreferencesSection";
import {
    SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT,
    SOULSEEK_CONCURRENT_DOWNLOADS_MAX,
    type SystemSettings,
} from "@/features/settings/types";

const dom = mountHost();

let shown: SystemSettings;
function Form() {
    const { systemSettings, updateSystemSettings } = useSystemSettings();
    useEffect(() => {
        shown = systemSettings;
    });
    return <DownloadPreferencesSection settings={systemSettings} onUpdate={updateSystemSettings} />;
}

// The one select that lists 1 to 10.
const select = () =>
    [...dom.host.querySelectorAll("select")].find((s) => s.querySelector('option[value="10"]')) as HTMLSelectElement;

beforeEach(() => {
    api.getSystemSettings.mockReset();
});

describe("the soulseek concurrent downloads setting", () => {
    it("shows the one named default before the settings load, marked in the list", async () => {
        api.getSystemSettings.mockReturnValue(new Promise(() => {}));
        await act(async () => dom.root.render(<Form />));

        const named = SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT;
        expect(shown.soulseekConcurrentDownloads).toBe(named);
        expect(select().value).toBe(String(named));
        expect(select().selectedOptions[0].textContent).toBe(`${named} (default)`);
        expect([...select().options].filter((o) => /default/.test(o.textContent ?? "")).length).toBe(1);
        expect([...select().options].map((o) => o.value)).toEqual(
            Array.from({ length: 10 }, (_, i) => String(i + 1))
        );
        expect(select().options[select().options.length - 1].value).toBe(String(SOULSEEK_CONCURRENT_DOWNLOADS_MAX));
        expect(dom.host.textContent).toContain(
            `Number of simultaneous downloads when using Soulseek (1-${SOULSEEK_CONCURRENT_DOWNLOADS_MAX})`
        );
    });

    it("shows the server's number when it is not the default", async () => {
        const stored = SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT + 1;
        api.getSystemSettings.mockResolvedValue({ musicPath: "/music", soulseekConcurrentDownloads: stored });

        await act(async () => dom.root.render(<Form />));

        expect(shown.soulseekConcurrentDownloads).toBe(stored);
        expect(select().value).toBe(String(stored));
        expect(select().selectedOptions[0].textContent).toBe(String(stored));
    });

    it("keeps the chosen number when it is changed", async () => {
        api.getSystemSettings.mockResolvedValue({ musicPath: "/music", soulseekConcurrentDownloads: 2 });
        await act(async () => dom.root.render(<Form />));

        await act(async () => {
            const el = select();
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, "9");
            el.dispatchEvent(new Event("change", { bubbles: true }));
        });

        expect(shown.soulseekConcurrentDownloads).toBe(9);
        expect(select().value).toBe("9");
    });
});

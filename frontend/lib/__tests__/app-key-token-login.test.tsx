/**
 * The app-key list marks each key the server cannot use for Subsonic token login, with one hint for the list.
 */
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mountHost } from "./helpers/dom";

const { api } = vi.hoisted(() => ({
    api: { get: vi.fn(), post: vi.fn(), delete: vi.fn(async () => ({})), setToken: vi.fn() },
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "me", username: "me", role: "user" } }) }));
vi.mock("@/lib/api", () => ({ api }));
vi.mock("@/hooks/useQueries", () => ({ usePublicConfig: () => ({ publicUrl: "http://kima.test", settled: true }) }));

import { SubsonicSection } from "@/features/settings/components/sections/SubsonicSection";

const dom = mountHost();
const key = (id: string, name: string, tokenLogin: boolean) => ({ id, name, createdAt: "2026-01-01", lastUsed: null, tokenLogin });
const notes = () => [...document.querySelectorAll("p")].filter((p) => p.textContent === "replace for token login");
const hint = () => document.body.textContent?.includes("apps that use token login need a new token");

describe("app keys and token login", () => {
    it("marks only the keys that cannot token-login, and shows the hint once", async () => {
        api.get.mockResolvedValue({ apiKeys: [key("1", "new app", true), key("2", "old app", false), key("3", "locked app", false)] });
        await act(async () => dom.root.render(<SubsonicSection />));

        expect(notes()).toHaveLength(2);
        expect(notes()[0].parentElement?.textContent).toContain("old app");
        expect(hint()).toBe(true);
        expect(document.body.textContent).toContain("password-style login keeps working");
    });

    it("shows no note and no hint when every key works", async () => {
        api.get.mockResolvedValue({ apiKeys: [key("1", "new app", true)] });
        await act(async () => dom.root.render(<SubsonicSection />));

        expect(notes()).toHaveLength(0);
        expect(hint()).toBe(false);
    });
});

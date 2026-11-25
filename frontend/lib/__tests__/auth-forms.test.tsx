/**
 * The sign-in and first-run forms, through the real pages: every field is reached by its label, a refused sign-in or
 * sign-up shows the reason, and the integration inputs of the setup's second step take what is typed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "./helpers/dom";

const { login, api, auth } = vi.hoisted(() => ({
    login: vi.fn(),
    api: { get: vi.fn(), post: vi.fn(), setToken: vi.fn(), login: vi.fn() },
    auth: { user: null as { onboardingComplete: boolean } | null },
}));
vi.mock("@/lib/api", () => ({ api }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ login, user: auth.user, isLoading: false }) }));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));

import LoginPage from "@/app/login/page";
import OnboardingPage from "@/app/onboarding/page";

const dom = mountHost();

function type(input: HTMLInputElement, value: string) {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
        set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

/** The input a visible label names. */
function field(label: string): HTMLInputElement {
    const el = [...document.querySelectorAll("label")].find((l) => l.textContent?.trim() === label);
    expect(el, `a label "${label}"`).toBeTruthy();
    return document.getElementById(el!.htmlFor) as HTMLInputElement;
}

const submit = () => act(async () => document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

beforeEach(() => {
    login.mockReset();
    api.get.mockReset().mockResolvedValue({ hasAccount: true });
    api.post.mockReset();
    auth.user = null;
});

describe("sign-in form", () => {
    it("names the username and password fields and shows why a sign-in was refused", async () => {
        login.mockRejectedValueOnce(Object.assign(new Error("Invalid credentials"), { status: 401, data: { error: "Invalid credentials" } }));
        await act(async () => dom.root.render(<LoginPage />));

        type(field("username"), "someone");
        type(field("password"), "hunter22");
        expect(field("password").type).toBe("password");
        await submit();

        expect(login).toHaveBeenCalledWith("someone", "hunter22");
        expect(document.body.textContent).toContain("Invalid credentials");
    });
});

describe("first-run setup form", () => {
    it("names the account fields and says when the two passwords differ", async () => {
        await act(async () => dom.root.render(<OnboardingPage />));

        type(field("username"), "owner");
        type(field("password"), "hunter22");
        type(field("confirm password"), "hunter23");
        expect(field("confirm password").type).toBe("password");
        await submit();

        expect(document.body.textContent).toContain("Passwords don't match");
        expect(api.post).not.toHaveBeenCalled();
    });

    it("says why a short password is refused", async () => {
        await act(async () => dom.root.render(<OnboardingPage />));

        type(field("username"), "owner");
        type(field("password"), "abc");
        type(field("confirm password"), "abc");
        await submit();

        expect(document.body.textContent).toContain("Password must be at least 6 characters");
    });

    it("takes the address and key of an integration on the second step", async () => {
        auth.user = { onboardingComplete: false };
        await act(async () => dom.root.render(<OnboardingPage />));

        await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="enable Lidarr"]')!.click());
        const url = document.querySelector<HTMLInputElement>('input[type="url"]')!;
        const key = document.querySelector<HTMLInputElement>('input[placeholder="api key"]')!;
        type(url, "http://localhost:8686");
        type(key, "abc123");

        expect(url.value).toBe("http://localhost:8686");
        expect(key.value).toBe("abc123");
        expect(key.type).toBe("password");
        const test = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Test Connection")!;
        expect(test.disabled).toBe(false);
    });

    it("shows the reason when the integrations could not be saved", async () => {
        auth.user = { onboardingComplete: false };
        api.post.mockRejectedValue(new Error("save failed"));
        await act(async () => dom.root.render(<OnboardingPage />));

        const finish = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save & Finish")!;
        await act(async () => finish.click());

        expect(document.body.textContent).toContain("save failed");
    });
});

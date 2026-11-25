"use client";

import { useState, useEffect, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { api } from "@/lib/api";
import { AuthShell } from "@/components/layout/AuthShell";
import { AuthError, AuthField } from "@/components/layout/AuthFields";
import { Button } from "@/components/ui/Button";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { KimaMark } from "@/components/ui/KimaMark";
import { RECOVERY_CODE_LENGTH, SECOND_FACTOR_CODE, recoveryCodeInput, signInCode } from "@/lib/second-factor";

const LOGIN_ERROR_MESSAGES: Record<string, string> = {
    "session_expired": "Your session has expired. Please sign in again.",
    "unauthorized": "You must be signed in to access that page.",
    "account_disabled": "Your account has been disabled.",
    "invalid_token": "Invalid authentication token.",
};

// Separate component to handle search params (needs Suspense boundary)
function LoginErrorHandler({
    setError,
}: {
    setError: (error: string) => void;
}) {
    const searchParams = useSearchParams();

    useEffect(() => {
        const errorCode = searchParams.get("error");
        if (errorCode) {
            const message = LOGIN_ERROR_MESSAGES[errorCode] ?? "An error occurred. Please try again.";
            setError(message);
        }
    }, [searchParams, setError]);

    return null;
}

export default function LoginPage() {
    const { login } = useAuth();
    const router = useRouter();
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [twoFactorToken, setTwoFactorToken] = useState("");
    const [requires2FA, setRequires2FA] = useState(false);
    const [useRecoveryCode, setUseRecoveryCode] = useState(false);
    const [error, setError] = useState("");
    const [isLoading, setIsLoading] = useState(false);
    const [isCheckingOnboarding, setIsCheckingOnboarding] = useState(true);

    // Defense in depth: Check if onboarding is needed
    // If no users exist, redirect to onboarding instead of showing login
    useEffect(() => {
        const checkOnboarding = async () => {
            try {
                const status = await api.get<{ hasAccount: boolean }>(
                    "/onboarding/status"
                );
                if (!status.hasAccount) {
                    router.replace("/onboarding");
                    return;
                }
            } catch {
                // If check fails, show login form (fail open)
            }
            setIsCheckingOnboarding(false);
        };
        checkOnboarding();
    }, [router]);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError("");
        setIsLoading(true);

        try {
            // First step: Send username and password
            if (!requires2FA) {
                await login(username, password);
                // If we get here, either:
                // 1. Login succeeded (no 2FA)
                // 2. We'll catch the requires2FA response below
            } else {
                // Second step: Send 2FA token
                await login(username, password, twoFactorToken);
                // If successful, login() will redirect
            }
        } catch (err) {
            const errorMsg =
                err instanceof Error ? err.message : "Login failed";

            // The server's code says what happened; its words are only shown.
            const code = signInCode(err);
            if (code === SECOND_FACTOR_CODE.required) {
                setRequires2FA(true);
                setError("");
            } else if (
                code === SECOND_FACTOR_CODE.invalid ||
                code === SECOND_FACTOR_CODE.invalidRecovery
            ) {
                setError(errorMsg);
                setTwoFactorToken(""); // Clear the token for retry
            } else {
                setError(errorMsg);
                setRequires2FA(false);
                setTwoFactorToken("");
            }
        } finally {
            setIsLoading(false);
        }
    };

    if (isCheckingOnboarding) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-black">
                <GradientSpinner size="md" />
            </div>
        );
    }

    return (
        <AuthShell galaxy className="p-4">
            <Suspense fallback={null}>
                <LoginErrorHandler setError={setError} />
            </Suspense>
            <div className="w-full max-w-md">
                <div className="flex items-center justify-center mb-8">
                    <div className="relative flex gap-3 items-center group">
                        <div className="relative">
                            <div className="absolute inset-0 bg-white/10 blur-xl rounded-full group-hover:bg-white/20 transition-all duration-300" />
                            <KimaMark size={40} className="relative z-(--z-raised)" />
                        </div>
                        <span className="text-3xl font-bold text-white">
                            Kima
                        </span>
                    </div>
                </div>

                <div className="bg-[#111]/90 rounded-lg p-6 md:p-8 border border-white/10 animate-rise transition-shadow duration-200">
                    <h1 className="text-2xl font-bold text-white mb-1 text-center">
                        Welcome back
                    </h1>
                    <p className="text-[var(--text-secondary)] text-center mb-8">
                        Sign in to continue to Kima
                    </p>

                    <form onSubmit={handleSubmit} className="space-y-4">
                        {error && <AuthError>{error}</AuthError>}

                        {/* Step 1: Username & Password */}
                        {!requires2FA && (
                            <>
                                <AuthField
                                    id="username"
                                    label="username"
                                    type="text"
                                    value={username}
                                    onChange={(e) => setUsername(e.target.value)}
                                    placeholder="enter your username"
                                    required
                                    autoFocus
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                />
                                <AuthField
                                    id="password"
                                    label="password"
                                    type="password"
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    placeholder="enter your password"
                                    required
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                />
                            </>
                        )}

                        {/* Step 2: 2FA Token Input */}
                        {requires2FA && (
                            <div className="animate-fade-in space-y-4">
                                <div className="p-4 bg-brand/10 border border-brand/20 rounded-lg">
                                    <p className="text-[var(--text-primary)] text-sm font-semibold mb-1">
                                        Two-Factor Authentication Required
                                    </p>
                                    <p className="text-[var(--text-secondary)] text-xs">
                                        Logging in as{" "}
                                        <strong>{username}</strong>
                                    </p>
                                </div>
                                <AuthField
                                    id="twoFactorToken"
                                    label={useRecoveryCode ? "recovery code" : "authentication code"}
                                    type="text"
                                    value={twoFactorToken}
                                    onChange={(e) => {
                                        if (useRecoveryCode) {
                                            // Recovery code: 16 hex characters (8 on older lists), pasted with spaces
                                            // or dashes
                                            setTwoFactorToken(recoveryCodeInput(e.target.value));
                                        } else {
                                            // TOTP: 6 digits
                                            setTwoFactorToken(e.target.value.replace(/\D/g, "").slice(0, 6));
                                        }
                                    }}
                                    placeholder={useRecoveryCode ? "ABCD1234EF567890" : "000000"}
                                    maxLength={useRecoveryCode ? RECOVERY_CODE_LENGTH : 6}
                                    required
                                    autoFocus
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    className="text-center text-xl tracking-[0.5em]"
                                    hint={useRecoveryCode ? "enter your recovery code" : "enter the 6-digit code from your authenticator app"}
                                />

                                <div className="flex items-center justify-center">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setUseRecoveryCode(
                                                !useRecoveryCode
                                            );
                                            setTwoFactorToken("");
                                            setError("");
                                        }}
                                        className="text-xs text-brand hover:text-brand-light transition-colors underline"
                                    >
                                        {useRecoveryCode
                                            ? "Use authenticator app instead"
                                            : "Use recovery code instead"}
                                    </button>
                                </div>
                            </div>
                        )}

                        <Button
                            variant="primary"
                            size="lg"
                            type="submit"
                            isLoading={isLoading}
                            className="w-full"
                        >
                            {isLoading ? "Signing in..." : "Sign In"}
                        </Button>

                        {requires2FA && (
                            <button
                                type="button"
                                onClick={() => {
                                    setRequires2FA(false);
                                    setTwoFactorToken("");
                                    setUseRecoveryCode(false);
                                    setError("");
                                }}
                                className="w-full text-xs text-[var(--text-secondary)] hover:text-white/80 transition-colors"
                            >
                                ← Back to login
                            </button>
                        )}
                    </form>
                </div>

                <p className="text-center text-[var(--text-muted)] text-sm mt-6" suppressHydrationWarning>
                    © {new Date().getFullYear()} Kima. Your music, your way.
                </p>
            </div>
        </AuthShell>
    );
}

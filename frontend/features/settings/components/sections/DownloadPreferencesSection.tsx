"use client";

import { SettingsSection, SettingsRow, SettingsSelect, SettingsToggle } from "../ui";
import {
    SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT,
    SOULSEEK_CONCURRENT_DOWNLOADS_MAX,
    SystemSettings,
    soulseekConfigured,
} from "../../types";

interface DownloadPreferencesSectionProps {
    settings: SystemSettings;
    onUpdate: (updates: Partial<SystemSettings>) => void;
}

export function DownloadPreferencesSection({
    settings,
    onUpdate,
}: DownloadPreferencesSectionProps) {
    const isLidarrConfigured =
        settings.lidarrEnabled === true &&
        settings.lidarrUrl.trim() !== "" &&
        settings.lidarrApiKey.trim() !== "";

    const isSoulseekConfigured = soulseekConfigured(settings);

    const areBothServicesConfigured = isLidarrConfigured && isSoulseekConfigured;
    const isDisabled = !areBothServicesConfigured;

    const getFallbackOptions = () => {
        if (settings.downloadSource === "soulseek") {
            return [
                { value: "none", label: "Skip track" },
                { value: "lidarr", label: "Download full album via Lidarr" },
            ];
        } else {
            return [
                { value: "none", label: "Skip album" },
                { value: "soulseek", label: "Try Soulseek for individual tracks" },
            ];
        }
    };

    return (
        <SettingsSection
            id="download-preferences"
            title="Downloads"
            description="Configure how music is downloaded for playlists and discovery"
        >
            <SettingsRow
                label="Member Downloads"
                description="Off: only operators can request downloads. On: signed-in members can acquire music too — deleting stays operator-only."
            >
                <SettingsToggle
                    id="allow-member-acquire"
                    checked={settings.allowMemberAcquire === true}
                    onChange={(v) => onUpdate({ allowMemberAcquire: v })}
                />
            </SettingsRow>

            <SettingsRow
                label="Primary Download Source"
                description={
                    isDisabled
                        ? "Requires both Soulseek and Lidarr to be configured"
                        : "Choose how to download music for imported playlists"
                }
            >
                <SettingsSelect
                    value={settings.downloadSource || "soulseek"}
                    onChange={(v) =>
                        onUpdate({
                            downloadSource: v as "soulseek" | "lidarr",
                            primaryFailureFallback: "none"
                        })
                    }
                    options={[
                        { value: "soulseek", label: "Soulseek (Per-track)" },
                        { value: "lidarr", label: "Lidarr (Full albums)" },
                    ]}
                    disabled={isDisabled}
                />
            </SettingsRow>

            <SettingsRow
                label={
                    settings.downloadSource === "soulseek"
                        ? "When Soulseek Fails"
                        : "When Lidarr Fails"
                }
                description={
                    isDisabled
                        ? "Requires both Soulseek and Lidarr to be configured"
                        : settings.downloadSource === "soulseek"
                        ? "What to do if a track can't be found on Soulseek"
                        : "What to do if an album can't be found on Lidarr"
                }
            >
                <SettingsSelect
                    value={settings.primaryFailureFallback || "none"}
                    onChange={(v) =>
                        onUpdate({
                            primaryFailureFallback: v as "none" | "lidarr" | "soulseek",
                        })
                    }
                    options={getFallbackOptions()}
                    disabled={isDisabled}
                />
            </SettingsRow>

            <SettingsRow
                label="Soulseek Concurrent Downloads"
                description={`Number of simultaneous downloads when using Soulseek (1-${SOULSEEK_CONCURRENT_DOWNLOADS_MAX})`}
            >
                <SettingsSelect
                    value={String(settings.soulseekConcurrentDownloads ?? SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT)}
                    onChange={(v) =>
                        onUpdate({
                            soulseekConcurrentDownloads: parseInt(v),
                        })
                    }
                    options={Array.from({ length: SOULSEEK_CONCURRENT_DOWNLOADS_MAX }, (_, i) => {
                        const n = i + 1;
                        return {
                            value: String(n),
                            label: n === SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT ? `${n} (Default)` : String(n),
                        };
                    })}
                    disabled={!isSoulseekConfigured}
                />
            </SettingsRow>
        </SettingsSection>
    );
}

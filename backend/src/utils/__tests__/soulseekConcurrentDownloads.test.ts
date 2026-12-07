/**
 * How many Soulseek downloads run at once is the stored setting, or 4 when no settings are stored: one answer for
 * every queue that asks.
 */
import { soulseekConcurrentDownloads, SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT } from "../systemSettings";

it("is 4 with no settings stored", () => {
    expect(SOULSEEK_CONCURRENT_DOWNLOADS_DEFAULT).toBe(4);
    expect(soulseekConcurrentDownloads(null)).toBe(4);
    expect(soulseekConcurrentDownloads(undefined)).toBe(4);
});

it("is the stored setting when there is one", () => {
    expect(soulseekConcurrentDownloads({ soulseekConcurrentDownloads: 7 })).toBe(7);
    expect(soulseekConcurrentDownloads({ soulseekConcurrentDownloads: 1 })).toBe(1);
});

it("is 4 when the stored settings hold no count", () => {
    expect(soulseekConcurrentDownloads({ soulseekConcurrentDownloads: null })).toBe(4);
    expect(soulseekConcurrentDownloads({})).toBe(4);
});

import Parser from "rss-parser";
import axios from "axios";
import { logger } from "../utils/logger";
import { guardedAxios } from "../utils/ssrf";
import { UpstreamReplyError } from "../utils/upstream";
import { APP_VERSION } from "../config";

interface RSSPodcast {
    title: string;
    author?: string;
    description?: string;
    imageUrl?: string;
    language?: string;
    explicit?: boolean;
    itunesId?: string;
    /** The feed's own `itunes:category` names, top-level and nested. */
    categoryNames: string[];
}

export interface RSSEpisode {
    guid: string;
    title: string;
    description?: string;
    audioUrl: string;
    duration: number; // seconds
    publishedAt: Date;
    /**
     * Whether the feed gave a readable date; when not, publishedAt is the time of reading and is not the feed's word.
     */
    publishedGiven?: boolean;
    episodeNumber?: number;
    season?: number;
    imageUrl?: string;
    fileSize?: number; // bytes
    mimeType?: string;
}

interface ParsedPodcastFeed {
    podcast: RSSPodcast;
    episodes: RSSEpisode[];
}

interface FeedFetchOptions {
    etag?: string | null;
    lastModified?: string | null;
}

interface FeedFetchResult extends ParsedPodcastFeed {
    notModified: false;
    etag?: string;
    lastModified?: string;
}

interface FeedNotModifiedResult {
    notModified: true;
}

type ParseFeedResult = FeedFetchResult | FeedNotModifiedResult;

/** The largest value a 32-bit database column holds: an episode's length, number and season. */
const INT4_MAX = 2147483647;

/** A feed's figure when it is a whole number from `min` to `max`, else undefined. A feed's figures are its word, not a
 * fact: one with a fraction or trailing text, below `min` or past what is stored is unknown, and never stops its
 * episode being stored. */
function feedWhole(text: unknown, min: number, max: number): number | undefined {
    const n = typeof text === "string" && /^\s*\d+\s*$/.test(text) ? Number(text) : NaN;
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined;
}

/** Every string in a parsed feed with each lone surrogate (an entity such as `&#xD800;`) made U+FFFD: the database
 * refuses one, and one bad title must not lose a show's new episodes. A parsed feed holds only strings, arrays and
 * plain objects, which is all it copies. */
function wellFormed<T>(value: T): T {
    if (typeof value === "string") {
        return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD") as T;
    }
    if (Array.isArray(value)) return value.map(wellFormed) as T;
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, wellFormed(v)])) as T;
    }
    return value;
}

/** A feed that could not be fetched or read; its cause says which (utils/upstream tells them apart). */
export class FeedReadError extends UpstreamReplyError {
    name = "FeedReadError";
}

class RSSParserService {
    private parser: Parser;

    constructor() {
        this.parser = new Parser({
            customFields: {
                feed: [
                    ["itunes:author", "itunesAuthor"] as any,
                    ["itunes:image", "itunesImage"] as any,
                    ["itunes:explicit", "itunesExplicit"] as any,
                ],
                item: [
                    ["itunes:duration", "itunesDuration"] as any,
                    ["itunes:image", "itunesImage"] as any,
                    ["itunes:episode", "itunesEpisode"] as any,
                    ["itunes:season", "itunesSeason"] as any,
                ],
            },
        });
    }

    /**
     * Parse an RSS podcast feed from a URL. With etag/lastModified (a refresh), sends If-None-Match /
     * If-Modified-Since and answers { notModified: true } on a 304; without them no 304 can come back.
     */
    async parseFeed(feedUrl: string): Promise<FeedFetchResult>;
    async parseFeed(feedUrl: string, options: FeedFetchOptions): Promise<ParseFeedResult>;
    async parseFeed(feedUrl: string, options?: FeedFetchOptions): Promise<ParseFeedResult> {
        try {
            logger.debug(`[RSS PARSER] Fetching feed: ${feedUrl}`);

            const headers: Record<string, string> = {
                "User-Agent": `Kima/${APP_VERSION} (+https://github.com/Chevron7Locked/kima-hub; podcast aggregator)`,
                "Accept": "application/rss+xml, application/xml, text/xml, */*",
                "Accept-Encoding": "gzip, deflate",
            };

            if (options?.etag) {
                headers["If-None-Match"] = options.etag;
            }
            if (options?.lastModified) {
                headers["If-Modified-Since"] = options.lastModified;
            }

            const response = await axios.get(feedUrl, {
                ...guardedAxios,
                headers,
                timeout: 30000,
                maxRedirects: 5,
                validateStatus: (status) => status < 400 || status === 304,
                responseType: "text",
            });

            if (response.status === 304) {
                // Only an answer to a conditional request; anything else is a host breaking the protocol.
                if (!options?.etag && !options?.lastModified) {
                    throw new Error("the host answered 304 Not Modified to a request that named no earlier copy");
                }
                logger.debug(`   Feed not modified (304)`);
                return { notModified: true };
            }

            // XML allows no NUL character and Postgres text refuses one, so a feed carrying it loses it here.
            const feed = wellFormed(await this.parser.parseString((response.data as string).replace(/\u0000/g, "")));

            const podcast: RSSPodcast = {
                title: feed.title || "Unknown Podcast",
                author: (feed as any).itunesAuthor || feed.author || undefined,
                description: feed.description || undefined,
                imageUrl: this.extractImageUrl(feed),
                language: feed.language || undefined,
                explicit: this.parseExplicit((feed as any).itunesExplicit),
                itunesId: this.extractItunesId(feed),
                categoryNames: this.categoryNames(feed),
            };

            logger.debug(`   Podcast: ${podcast.title}`);
            logger.debug(`   Author: ${podcast.author || "Unknown"}`);
            logger.debug(`   Episodes found: ${feed.items?.length || 0}`);

            const episodes: RSSEpisode[] = (feed.items || [])
                .map((item) => {
                    try {
                        const audioEnclosure = this.findAudioEnclosure(item);
                        if (!audioEnclosure) {
                            logger.warn(
                                `Skipping episode "${item.title}" - no audio found`
                            );
                            return null;
                        }

                        // An item with no readable date, or one past year 9999 (which the database refuses), takes
                        // today's, so it can still be listed and stored.
                        const parsedDate = item.pubDate ? new Date(item.pubDate) : null;
                        const year = parsedDate?.getUTCFullYear() ?? NaN;
                        const published = parsedDate && year >= 1 && year <= 9999 ? parsedDate : null;

                        const episode: RSSEpisode = {
                            // An item's identity: its guid, else its link, else its title, else its audio address.
                            // findAudioEnclosure has already refused an item without one, so none shares an empty guid.
                            guid: item.guid || item.link || item.title || audioEnclosure.url,
                            title: item.title || "Unknown Episode",
                            description:
                                item.content ||
                                item.contentSnippet ||
                                undefined,
                            audioUrl: audioEnclosure.url,
                            duration: this.parseDuration(
                                (item as any).itunesDuration
                            ),
                            publishedAt: published ?? new Date(),
                            publishedGiven: published !== null,
                            episodeNumber: feedWhole((item as any).itunesEpisode, 0, INT4_MAX),
                            season: feedWhole((item as any).itunesSeason, 0, INT4_MAX),
                            imageUrl:
                                this.extractImageUrl(item) ||
                                podcast.imageUrl ||
                                undefined,
                            // 0 is how many feeds say "not known".
                            fileSize: feedWhole(audioEnclosure.length, 1, Number.MAX_SAFE_INTEGER),
                            mimeType: audioEnclosure.type || "audio/mpeg",
                        };

                        return episode;
                    } catch (error: any) {
                        logger.error(
                            `    Error parsing episode "${item.title}":`,
                            error.message
                        );
                        return null;
                    }
                })
                .filter((ep): ep is RSSEpisode => ep !== null);

            logger.debug(`   Successfully parsed ${episodes.length} episodes`);

            return {
                notModified: false,
                podcast,
                episodes,
                etag: response.headers["etag"] || undefined,
                lastModified: response.headers["last-modified"] || undefined,
            };
        } catch (error: any) {
            logger.error(
                `\n [RSS PARSER] Failed to parse feed:`,
                error.message
            );
            // An upstream reply problem, with the cause attached, so a caller can tell a refused or missing feed
            // from one that is down or unreadable.
            throw Object.assign(new FeedReadError(`Could not read podcast feed: ${error.message}`), { cause: error });
        }
    }

    /** The feed's or episode's picture: its itunes:image, else its standard image. */
    private extractImageUrl(data: any): string | undefined {
        if (data.itunesImage) {
            if (typeof data.itunesImage === "string") {
                return data.itunesImage;
            }
            if (data.itunesImage.href) {
                return data.itunesImage.href;
            }
            if (data.itunesImage.$ && data.itunesImage.$.href) {
                return data.itunesImage.$.href;
            }
        }

        if (data.image) {
            if (typeof data.image === "string") {
                return data.image;
            }
            if (data.image.url) {
                return data.image.url;
            }
        }

        return undefined;
    }

    /** The episode's first enclosure that is audio. */
    private findAudioEnclosure(
        item: any
    ): { url: string; type?: string; length?: string } | null {
        const candidates = [
            item.enclosure,
            ...(Array.isArray(item.enclosures) ? item.enclosures : []),
        ].filter(Boolean);
        for (const enc of candidates) {
            if (enc.url && this.isAudioMimeType(enc.type)) {
                return {
                    url: enc.url,
                    type: enc.type,
                    length: enc.length,
                };
            }
        }

        return null;
    }

    private isAudioMimeType(mimeType?: string): boolean {
        if (!mimeType) return false;
        return (
            mimeType.startsWith("audio/") ||
            mimeType.includes("mpeg") ||
            mimeType.includes("mp3") ||
            mimeType.includes("m4a")
        );
    }

    /** An itunes:duration in seconds: "HH:MM:SS", "MM:SS" or plain seconds; 0 when unreadable or past storing. */
    private parseDuration(duration?: string): number {
        const parts = duration?.trim().match(/^(?:(\d+):)?(?:(\d+):)?(\d+)(?:\.\d+)?$/);
        if (!parts) return 0;
        const seconds = parts.slice(1).reduce((total, p) => (p === undefined ? total : total * 60 + Number(p)), 0);
        return seconds <= INT4_MAX ? seconds : 0;
    }

    private parseExplicit(explicit?: string): boolean {
        if (!explicit) return false;
        const lower = explicit.toLowerCase();
        return lower === "yes" || lower === "true" || lower === "explicit";
    }

    /** The show's Apple id, from its link (…/podcast/name/id123456789) or its image address. */
    private extractItunesId(feed: any): string | undefined {
        if (feed.link) {
            const match = feed.link.match(/\/id(\d+)/);
            if (match) {
                return match[1];
            }
        }

        if (feed.image?.url) {
            const match = feed.image.url.match(/\/id(\d+)/);
            if (match) {
                return match[1];
            }
        }

        return undefined;
    }

    /** The show's `itunes:category` names, top-level and nested, as the feed library read them. */
    private categoryNames(feed: { itunes?: { [key: string]: unknown } }): string[] {
        // The library reads them (rss-parser 3.x) but its types leave `categoriesWithSubs` out.
        const withSubs = (feed.itunes?.categoriesWithSubs ?? []) as Array<{ name: string; subs: Array<{ name: string }> | null }>;
        const names = withSubs.flatMap((c) => [c.name, ...(c.subs ?? []).map((sub) => sub.name)]);
        return [...new Set(names.map((n) => n?.trim()).filter((n): n is string => !!n))];
    }
}

export const rssParserService = new RSSParserService();

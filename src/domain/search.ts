// src/search.ts
// Shared search pipeline used by both the Torznab API and the dashboard UI.
// Owns query building, upstream paging, cache/stale-if-error behavior and sorting.

import type { Context } from "hono";
import { config } from "../core/config";
import { torznabCatsToGroups } from "./categories";
import { searchTorrents, browseTorrents } from "./tbd-client";
import {
  parseSearchResults,
  parseBrowseResults,
  type TorrentItem,
} from "./parser";
import { cache } from "../core/cache";
import { metrics } from "../core/metrics";
import { logger, safeError } from "../core/logger";
import { singleFlight } from "../core/inflight";

export interface SearchResult {
  items: TorrentItem[];
  proxyBase: string;
}

export const SEARCH_TYPES = ["search", "tvsearch", "movie", "music", "book"];

const PAGE_SIZE = 100;
const SORTABLE_FIELDS = new Set(["added", "size", "seeders", "title"]);

/** Derive the canonical proxy base URL from the request (or config override). */
export function getProxyBase(c: Context): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const rawHost = c.req.header("host") ?? new URL(c.req.url).host;
  if (!/^[A-Za-z0-9.\-:[\]]+$/.test(rawHost)) {
    return `http://localhost:${config.port}`;
  }
  const forwarded = config.trustProxy ? c.req.header("x-forwarded-proto") : undefined;
  const scheme = forwarded === "https" || forwarded === "http" ? forwarded : "http";
  return `${scheme}://${rawHost}`;
}

/** Map Torznab parameters to a TorrentBD search query string. */
export function buildSearchQuery(c: Context): string {
  const parts: string[] = [];
  const q = c.req.query("q");
  if (q) parts.push(q);
  const imdb = c.req.query("imdbid");
  if (imdb) parts.push(`imdb:${imdb}`);
  const tmdb = c.req.query("tmdbid");
  if (tmdb) parts.push(`tmdb:${tmdb}`);
  const artist = c.req.query("artist");
  const album = c.req.query("album");
  if (artist && album) parts.push(`${artist} ${album}`);
  else if (artist) parts.push(artist);
  else if (album) parts.push(album);
  const author = c.req.query("author");
  if (author) parts.push(author);
  const season = c.req.query("season");
  const ep = c.req.query("ep");
  if (season) {
    const tag = `S${String(Number(season)).padStart(2, "0")}`;
    if (!parts.join(" ").includes(tag)) parts.push(tag);
  }
  if (ep) {
    const tag = `E${String(Number(ep)).padStart(2, "0")}`;
    if (!parts.join(" ").includes(tag)) parts.push(tag);
  }
  return parts.join(" ").trim();
}

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed)
    ? Math.min(max, Math.max(min, parsed))
    : fallback;
}

function sortItems(items: TorrentItem[], sort: string | undefined): TorrentItem[] {
  if (!sort || !SORTABLE_FIELDS.has(sort)) return items;
  return [...items].sort((a, b) => {
    if (sort === "title") return a.title.localeCompare(b.title);
    if (sort === "size") return (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
    if (sort === "seeders") return (b.seeders ?? 0) - (a.seeders ?? 0);
    return b.publishDate.getTime() - a.publishDate.getTime();
  });
}

interface StoredItem extends Omit<TorrentItem, "publishDate"> {
  publishDate: string;
}

export async function runSearch(c: Context): Promise<SearchResult> {
  const query = buildSearchQuery(c);
  const cats = c.req.query("cat");
  const sort = c.req.query("sort");
  const limit = clampInt(c.req.query("limit"), 100, 1, 100);
  const offset = clampInt(c.req.query("offset"), 0, 0, 10_000);
  const proxyBase = getProxyBase(c);

  const firstPage = Math.floor(offset / PAGE_SIZE) + 1;
  const lastPage = Math.ceil((offset + limit) / PAGE_SIZE);
  const cacheKey = `items|${query}|${cats ?? ""}|${firstPage}-${lastPage}`;

  const cached = cache.entry(cacheKey);
  let stale: TorrentItem[] | null = null;
  let staleAge = 0;
  if (cached) {
    if (cached.fresh) {
      metrics.cacheHit();
      const items = JSON.parse(cached.value) as StoredItem[];
      return {
        items: sortItems(
          items.map((i) => ({ ...i, publishDate: new Date(i.publishDate) })),
          sort,
        ),
        proxyBase,
      };
    }
    stale = (JSON.parse(cached.value) as StoredItem[]).map((i) => ({
      ...i,
      publishDate: new Date(i.publishDate),
    }));
    staleAge = cached.ageSeconds;
  } else {
    metrics.cacheMiss();
  }

  let combined: TorrentItem[];
  try {
    combined = await singleFlight(cacheKey, async () => {
      const groups = torznabCatsToGroups(cats);
      const pages: TorrentItem[][] = [];
      for (let page = firstPage; page <= lastPage; page += 1) {
        const html = query
          ? await searchTorrents(query, groups, page)
          : await browseTorrents(page);
        pages.push(
          query ? parseSearchResults(html) : parseBrowseResults(html),
        );
      }
      const seen = new Set<string>();
      const deduped = pages.flat().filter((item) => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      cache.set(cacheKey, JSON.stringify(deduped));
      return deduped;
    });
  } catch (err) {
    if (stale) {
      metrics.cacheStaleHit(staleAge);
      logger.warn(
        "search",
        `Using stale cache after upstream failure: ${safeError(err)}`,
      );
      combined = stale;
    } else {
      throw err;
    }
  }

  const start = offset % PAGE_SIZE;
  const items = sortItems(combined.slice(start, start + limit), sort);
  metrics.search();
  return { items, proxyBase };
}

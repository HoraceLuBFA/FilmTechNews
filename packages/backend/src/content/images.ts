// One suitable picture from already collected article content; no fetch or model request at read time.
import * as cheerio from "cheerio";
import type { MediaItem } from "./materials.ts";
import { unwrapProxyUrl } from "./sanitize.ts";

const CHROME_IMAGE = /(?:^|[\s/_.-])(?:logo|avatar|favicon|icon|sprite|spacer|pixel|tracking|tracker|advert|advertisement|ads|banner|newsletter|emoji|badges?|affiliateimages|affiliates|showban|share_icons|share-icons|social-media)(?:[\s/_.-]|$)/i;

export function suitableImageDimensions(width: number | null, height: number | null): boolean {
  if (width !== null && width < 200 || height !== null && height < 100) return false;
  return !(width && height && (width / height > 5 || height / width > 4));
}

function dimension(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function image(raw: Partial<MediaItem>, base: string, includeExcluded = false): MediaItem | null {
  if (raw.kind && raw.kind !== "image" || typeof raw.url !== "string" || !raw.url) return null;
  try {
    const decoded = raw.url.replace(/&amp;|&#0*38;|&#x0*26;/gi, "&");
    const url = new URL(unwrapProxyUrl(decoded), base);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    const width = dimension(raw.width), height = dimension(raw.height);
    // Small marks and extreme strips are generally page furniture, not useful summary illustrations.
    if (!includeExcluded && !suitableImageDimensions(width, height)) return null;
    const alt = typeof raw.alt === "string" ? raw.alt.replace(/\s+/g, " ").trim().slice(0, 300) : null;
    if (!includeExcluded && CHROME_IMAGE.test(decodeURIComponent(url.pathname) + " " + (alt ?? ""))) return null;
    return { kind: "image", url: url.href, width, height, alt: alt || null };
  } catch { return null; }
}

/** Prefer a useful body image over a feed's often-small thumbnail; retain article order. */
export function leadImageCandidates(bodyHtml: string | null, media: unknown, articleUrl: string): MediaItem[] {
  const found = new Map<string, MediaItem>();
  const add = (raw: Partial<MediaItem>) => {
    const candidate = image(raw, articleUrl);
    if (candidate && !found.has(candidate.url)) found.set(candidate.url, candidate);
  };
  if (bodyHtml && /<img\b/i.test(bodyHtml)) {
    const $ = cheerio.load(bodyHtml, null, false);
    for (const el of $("img").toArray()) {
      const img = $(el);
      add({ kind: "image", url: img.attr("src"), width: dimension(img.attr("width")), height: dimension(img.attr("height")), alt: img.attr("alt") });
    }
  }
  for (const raw of Array.isArray(media) ? media : []) {
    if (!raw || typeof raw !== "object") continue;
    add(raw);
  }
  // Bound source downloads for articles containing many inline illustrations.
  return [...found.values()].slice(0, 8);
}

export function selectLeadImage(bodyHtml: string | null, media: unknown, articleUrl: string): MediaItem | null {
  return leadImageCandidates(bodyHtml, media, articleUrl)[0] ?? null;
}

/** Persist only URL-based exclusions; a small HTML display size is not a property of the shared asset. */
export function excludedLeadImageUrls(bodyHtml: string | null, media: unknown, articleUrl: string): string[] {
  const raw: Partial<MediaItem>[] = [];
  if (bodyHtml) {
    const $ = cheerio.load(bodyHtml, null, false);
    for (const el of $("img").toArray()) raw.push({ url: $(el).attr("src") });
  }
  raw.push(...(Array.isArray(media) ? media.filter((m) => m && typeof m === "object") : []));
  const urls = raw.map((m) => image(m, articleUrl, true)?.url).filter((url): url is string => !!url);
  return [...new Set(urls.filter((url) => {
    try { return CHROME_IMAGE.test(decodeURIComponent(new URL(url).pathname)); }
    catch { return false; }
  }))].slice(0, 32);
}

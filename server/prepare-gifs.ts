import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import path from "node:path";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { isGifSource } from "../remotion/prepared-gif";
import { renderDownloadUrl } from "./auth";
import type { RenderJobData } from "./portfolio-render";

type Destination = { directory: string; port: number } | { s3: S3Client; bucket: string };

const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const DOWNLOAD_MAX_ATTEMPTS = 3;
const MAX_GIF_BYTES = 128 * 1024 * 1024;
const S3_CACHE_TTL_MS = 15 * 60 * 1000;

interface CachedS3Gif {
  bucket: string;
  key: string;
  s3: S3Client;
  refs: number;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

const s3GifCache = new Map<string, CachedS3Gif>();
const inFlightS3Gifs = new Map<string, Promise<CachedS3Gif>>();

// Remotion's IAM user (`remotion-user`) has PutObject/GetObject/DeleteObject
// on the remotionlambda-* site bucket, which is also same-origin with the
// Lambda render bundle so @remotion/gif's fetch() needs no cross-origin CORS.
export function gifPrepBucketName(serveUrl: string | undefined, fallbackBucket: string): string {
  if (serveUrl && URL.canParse(serveUrl)) {
    const url = new URL(serveUrl);
    const virtualHosted = url.hostname.match(/^([^.]+)\.s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/i);
    if (virtualHosted?.[1]) return virtualHosted[1];
    if (/^s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/i.test(url.hostname)) {
      const pathBucket = url.pathname.split("/").filter(Boolean)[0];
      if (pathBucket) return pathBucket;
    }
  }
  return fallbackBucket;
}

function collectSources(data: RenderJobData) {
  const sources = new Set<string>();
  function visit(ids: string[], items: RenderJobData["trackItemsMap"], nested: boolean) {
    for (const id of ids) {
      const item = items[id];
      if (!item || item.details?.hidden) continue;
      const src = item.details?.src;
      if (item.type === "image" && typeof src === "string" && isGifSource(src)) sources.add(src);
      const content = item.details?.content;
      if (!nested && item.type === "scene" && content?.trackItemsMap && Array.isArray(content.trackItemIds)) {
        visit(content.trackItemIds, content.trackItemsMap, true);
      }
    }
  }
  if (data.type === "video" || data.type === "image-sequence" || data.type === "image") {
    visit(data.trackItemIds, data.trackItemsMap, false);
  }
  return sources;
}

// Only direct S3 GIF URLs from another bucket (e.g. licensed originals on
// ensemble-storage without CORS for remotionlambda-*) need a same-origin copy.
// CloudFront proxies already allow CORS and data URLs are inline.
function needsCorsMirror(src: string, targetBucket?: string): boolean {
  if (/^data:image\/gif[;,]/i.test(src)) return false;
  const url = URL.canParse(src) ? new URL(src) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return false;
  if (!/(?:^|\.)s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/i.test(url.hostname)) return false;
  if (targetBucket && gifPrepBucketName(src, "") === targetBucket) return false;
  return true;
}

function stableSourceKey(src: string): string {
  const url = new URL(src);
  return `${url.origin}${url.pathname}`;
}

function downloadBufferOnce(src: string, family?: 4): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(error);
    };

    const req = https.get(src, { ...(family ? { family } : {}), timeout: DOWNLOAD_IDLE_TIMEOUT_MS }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        fail(new Error(`GIF download redirected (${status})`));
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        fail(new Error(`GIF download failed (${status})`));
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;

      res.setTimeout(DOWNLOAD_IDLE_TIMEOUT_MS, () => {
        fail(new Error(`GIF download stalled for ${DOWNLOAD_IDLE_TIMEOUT_MS / 1000}s`));
      });
      res.on("error", (err) => fail(err));
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_GIF_BYTES) {
          res.destroy();
          fail(new Error("GIF exceeds preparation size"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, size));
      });
    });

    req.on("timeout", () => {
      fail(new Error(`GIF download connection timed out after ${DOWNLOAD_IDLE_TIMEOUT_MS / 1000}s`));
    });
    req.on("error", (err) => fail(err));
  });
}

async function downloadBuffer(src: string): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt++) {
    try {
      return await downloadBufferOnce(src, attempt < DOWNLOAD_MAX_ATTEMPTS ? 4 : undefined);
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      if (/\(4\d\d\)|redirected|exceeds preparation size/i.test(msg)) throw error;
      if (attempt < DOWNLOAD_MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, attempt * 750));
      }
    }
  }
  throw lastError;
}

function retainCachedS3Gif(cacheKey: string, entry: CachedS3Gif): () => Promise<void> {
  if (entry.cleanupTimer) {
    clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = null;
  }
  entry.refs += 1;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0 && s3GifCache.get(cacheKey) === entry) {
      entry.cleanupTimer = setTimeout(() => {
        if (entry.refs > 0 || s3GifCache.get(cacheKey) !== entry) return;
        s3GifCache.delete(cacheKey);
        void entry.s3.send(new DeleteObjectCommand({ Bucket: entry.bucket, Key: entry.key })).catch(() => {
          console.warn("Could not remove mirrored GIF.");
        });
      }, S3_CACHE_TTL_MS);
      entry.cleanupTimer.unref();
    }
  };
}

function rewriteGifSources(data: RenderJobData, replacements: Map<string, string>): RenderJobData {
  if (!replacements.size) return data;
  const rewriteItems = (items: RenderJobData["trackItemsMap"], nested: boolean): RenderJobData["trackItemsMap"] => {
    let changed = false;
    const next: RenderJobData["trackItemsMap"] = {};
    for (const [id, item] of Object.entries(items)) {
      if (!item) {
        next[id] = item;
        continue;
      }
      const src = item.details?.src;
      const replacement = item.type === "image" && typeof src === "string" ? replacements.get(src) : undefined;
      if (replacement) {
        next[id] = { ...item, details: { ...item.details, src: replacement } };
        changed = true;
        continue;
      }
      const content = item.details?.content;
      if (!nested && item.type === "scene" && content?.trackItemsMap) {
        const nextNested = rewriteItems(content.trackItemsMap, true);
        if (nextNested !== content.trackItemsMap) {
          next[id] = {
            ...item,
            details: {
              ...item.details,
              content: { ...content, trackItemsMap: nextNested },
            },
          };
          changed = true;
          continue;
        }
      }
      next[id] = item;
    }
    return changed ? next : items;
  };

  const nextTrackItemsMap = rewriteItems(data.trackItemsMap, false);
  return nextTrackItemsMap === data.trackItemsMap ? data : { ...data, trackItemsMap: nextTrackItemsMap };
}

export function createGifPreparation(destination: Destination) {
  const release: Array<() => Promise<unknown>> = [];

  async function mirrorToS3(
    src: string,
    s3: S3Client,
    bucket: string,
    cancelled: () => boolean,
  ): Promise<string> {
    const cacheKey = `${bucket}:${stableSourceKey(src)}`;
    const cached = s3GifCache.get(cacheKey);
    if (cached) {
      release.push(retainCachedS3Gif(cacheKey, cached));
      return getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: cached.bucket, Key: cached.key }),
        { expiresIn: 10800 },
      );
    }

    let pending = inFlightS3Gifs.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        let stage = "download";
        try {
          const bytes = await downloadBuffer(src);
          stage = "upload";
          const key = `renders/gif-${randomUUID()}.gif`;
          await s3.send(new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: bytes,
            ContentLength: bytes.length,
            ContentType: "image/gif",
          }));
          const entry: CachedS3Gif = { bucket, key, s3, refs: 0, cleanupTimer: null };
          s3GifCache.set(cacheKey, entry);
          return entry;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`[${stage}] ${message}`);
        }
      })();
      inFlightS3Gifs.set(cacheKey, pending);
      pending.finally(() => {
        if (inFlightS3Gifs.get(cacheKey) === pending) inFlightS3Gifs.delete(cacheKey);
      }).catch(() => {});
    }

    const entry = await pending;
    if (cancelled()) throw new Error("GIF mirroring cancelled");
    release.push(retainCachedS3Gif(cacheKey, entry));
    return getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: entry.bucket, Key: entry.key }),
      { expiresIn: 10800 },
    );
  }

  async function mirrorToLocal(src: string, directory: string, port: number): Promise<string> {
    const bytes = await downloadBuffer(src);
    await mkdir(directory, { recursive: true });
    const name = `gif-${randomUUID()}.gif`;
    const output = path.join(directory, name);
    release.push(() => rm(output, { force: true }));
    await writeFile(output, bytes);
    return renderDownloadUrl(`http://127.0.0.1:${port}`, name);
  }

  return {
    async prepare(data: RenderJobData, cancelled: () => boolean) {
      const targetBucket = "s3" in destination ? destination.bucket : undefined;
      const sources = [...collectSources(data)].filter((src) => needsCorsMirror(src, targetBucket));
      if (!sources.length) return data;

      const replacements = new Map<string, string>();
      for (const src of sources) {
        if (cancelled()) break;
        try {
          const mirrored = "s3" in destination
            ? await mirrorToS3(src, destination.s3, destination.bucket, cancelled)
            : await mirrorToLocal(src, destination.directory, destination.port);
          replacements.set(src, mirrored);
        } catch (error) {
          console.warn(
            "GIF mirroring failed; using the original GIF.",
            error instanceof Error ? error.message : String(error),
          );
        }
      }

      return rewriteGifSources(data, replacements);
    },
    async dispose() {
      await Promise.all(release.map((cleanup) => cleanup().catch(() => console.warn("Could not remove mirrored GIF."))));
    },
  };
}

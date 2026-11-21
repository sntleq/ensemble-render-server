import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { isGifSource, type PreparedGif } from "../remotion/prepared-gif";
import { renderDownloadUrl } from "./auth";
import type { RenderJobData } from "./portfolio-render";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
type Destination = { directory: string; port: number } | { s3: S3Client; bucket: string };

// Resolve ffmpeg/ffprobe from env, Remotion's bundled compositor package, or PATH.
function resolveMediaBinary(name: "ffmpeg" | "ffprobe"): string {
  const envPath = name === "ffmpeg" ? process.env.FFMPEG_PATH : process.env.FFPROBE_PATH;
  if (envPath) return envPath;
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const compositorPackages = [
    process.platform === "win32"
      ? "@remotion/compositor-win32-x64-msvc"
      : process.platform === "darwin"
        ? (process.arch === "arm64" ? "@remotion/compositor-darwin-arm64" : "@remotion/compositor-darwin-x64")
        : (process.arch === "arm64" ? "@remotion/compositor-linux-arm64-gnu" : "@remotion/compositor-linux-x64-gnu"),
    ...(process.platform === "linux"
      ? [process.arch === "arm64" ? "@remotion/compositor-linux-arm64-musl" : "@remotion/compositor-linux-x64-musl"]
      : []),
  ];
  for (const pkg of compositorPackages) {
    try {
      const candidate = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), exe);
      if (existsSync(candidate)) return candidate;
    } catch { /* try next package */ }
  }
  return name;
}

const FFMPEG_BIN = resolveMediaBinary("ffmpeg");
const FFPROBE_BIN = resolveMediaBinary("ffprobe");

// Remotion's IAM user (`remotion-user`) always has PutObject/GetObject/DeleteObject
// on the remotionlambda-* site bucket, whereas OUTPUT_BUCKET_NAME may only grant
// write access to the Lambda execution role. Upload temporary prepared GIF proxies
// to the site bucket derived from REMOTION_LAMBDA_SERVE_URL when available.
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

// Fetch only inline data or media from the project's storage providers on the server.
// Other URLs retain their existing browser-side GIF path.
function canDownload(src: string) {
  if (/^data:image\/gif[;,]/i.test(src)) return true;
  const url = URL.canParse(src) ? new URL(src) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const cdn = process.env.CLOUDFRONT_DOMAIN;
  return /(?:^|\.)s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/.test(url.hostname)
    || url.hostname.endsWith(".cloudfront.net") || (!!cdn && URL.canParse(cdn) && url.origin === new URL(cdn).origin);
}

async function download(src: string, file: string) {
  const response = await fetch(src, { redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error("GIF download failed");
  const hash = createHash("sha256");
  let size = 0;
  const reader = response.body.getReader();
  await pipeline(async function* () {
    try {
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        size += chunk.length;
        if (size > 128 * 1024 * 1024) throw new Error("GIF exceeds preparation size");
        hash.update(chunk);
        yield chunk;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }, createWriteStream(file));
  return hash.digest("hex");
}

async function convert(input: string, output: string) {
  // One frame per GIF image. The separate delay table preserves centisecond
  // timing even when a loop doesn't span a whole number of composition frames.
  const inputOptions = ["-v", "error", "-protocol_whitelist", "file", "-f", "gif", "-ignore_loop", "1", "-min_delay", "1"];
  const { stdout } = await exec(FFPROBE_BIN, [...inputOptions, "-show_entries", "packet=duration_time",
    "-of", "csv=p=0", input], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  const lines = stdout.trim().split(/\r?\n/).filter((line) => line.trim().length > 0);
  const frameDurationsMs = (lines.length ? lines : ["0.1"]).map((line) => {
    const raw = line.split(",")[0]?.trim() ?? "";
    const parsed = Math.round(Number(raw) * 1000);
    // Match browser GIF behavior: missing, N/A, or zero frame delays default to 100ms
    // instead of failing preparation and falling back to a CORS-blocked S3 fetch.
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 100;
  });

  // Extract raw GIF frames to a temporary PNG sequence and re-encode at 25fps
  // without -vf settb/setpts, since Remotion's bundled FFmpeg builds strip
  // those filters out.
  const framesDir = path.join(path.dirname(output), `frames-${randomUUID()}`);
  await mkdir(framesDir, { recursive: true });
  try {
    const framePattern = path.join(framesDir, "frame_%06d.png");
    await exec(FFMPEG_BIN, [
      "-nostdin", ...inputOptions, "-i", input,
      "-fps_mode", "passthrough", framePattern,
    ], { timeout: 120_000 });

    const extractedCount = (await readdir(framesDir)).filter((name) => name.endsWith(".png")).length;
    if (extractedCount === 0) throw new Error("GIF produced no video frames");

    await exec(FFMPEG_BIN, [
      "-nostdin", "-v", "error", "-framerate", "25", "-i", framePattern,
      "-an", "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le",
      "-threads", "2", "-movflags", "+faststart", "-y", output,
    ], { timeout: 180_000 });

    let endMs = 0;
    const endsMs: number[] = [];
    for (let i = 0; i < extractedCount; i++) {
      endMs += frameDurationsMs[i] ?? frameDurationsMs[frameDurationsMs.length - 1] ?? 100;
      endsMs.push(endMs);
    }
    return endsMs;
  } finally {
    await rm(framesDir, { recursive: true, force: true });
  }
}

export function createGifPreparation(destination: Destination) {
  const release: Array<() => Promise<unknown>> = [];

  async function publish(file: string) {
    const name = `gif-${randomUUID()}.mov`;
    if ("directory" in destination) {
      await mkdir(destination.directory, { recursive: true });
      const output = path.join(destination.directory, name);
      release.push(() => rm(output, { force: true }));
      await copyFile(file, output);
      return renderDownloadUrl(`http://127.0.0.1:${destination.port}`, name);
    }
    const object = { Bucket: destination.bucket, Key: `renders/${name}` };
    release.push(() => destination.s3.send(new DeleteObjectCommand(object)));
    const body = createReadStream(file);
    try {
      await destination.s3.send(new PutObjectCommand({ ...object, Body: body,
        ContentLength: (await stat(file)).size, ContentType: "video/quicktime" }));
    } finally {
      body.destroy();
    }
    return getSignedUrl(destination.s3, new GetObjectCommand(object), { expiresIn: 10800 });
  }

  return {
    async prepare(data: RenderJobData, cancelled: () => boolean) {
      const sources = [...collectSources(data)].filter(canDownload);
      if (!sources.length) return data;
      const directory = await mkdtemp(path.join(tmpdir(), "ensemble-gif-"));
      const preparedGifs: Record<string, PreparedGif> = {};
      const byDigest = new Map<string, PreparedGif>();
      const input = path.join(directory, "source.gif");
      const output = path.join(directory, "prepared.mov");
      try {
        for (const src of sources) {
          if (cancelled()) break;
          try {
            const digest = await download(src, input);
            let gif = byDigest.get(digest);
            if (!gif) {
              const endsMs = await convert(input, output);
              if (cancelled()) break;
              gif = { src: await publish(output), endsMs };
              byDigest.set(digest, gif);
            }
            preparedGifs[src] = gif;
          } catch (error) {
            // The original GIF remains available if the host cannot prepare a proxy.
            console.warn(
              "GIF preparation failed; using the original GIF.",
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      return { ...data, preparedGifs };
    },
    async dispose() {
      await Promise.all(release.map(cleanup => cleanup().catch(() => console.warn("Could not remove prepared GIF video."))));
    },
  };
}

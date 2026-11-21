import { S3Client } from "@aws-sdk/client-s3";
import { renderStillOnLambda } from "@remotion/lambda/client";
import type { VideoEditorSchemaProps } from "../remotion/schema";
import { createGifPreparation, gifPrepBucketName } from "./prepare-gifs";

type LambdaRegion = Parameters<typeof renderStillOnLambda>[0]["region"];

const {
  REMOTION_AWS_REGION,
  REMOTION_LAMBDA_SERVE_URL,
  REMOTION_LAMBDA_FUNCTION_NAME,
  OUTPUT_BUCKET_NAME,
} = process.env;

const JPEG_QUALITY = 80;
// Thumbnails run outside the lambda queue's lane accounting, so keep them
// from piling onto Lambda when many rooms empty at once.
const MAX_CONCURRENT = 3;

// Only lets the editor write under thumbnails/<projectId>/<hash>.jpg
export const THUMBNAIL_KEY_PATTERN = /^thumbnails\/[\w-]+\/[0-9a-f]{16}\.jpg$/;

let active = 0;
const waiting: Array<() => void> = [];

const acquire = async (): Promise<void> => {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return;
  }
  // the releasing job hands its slot straight to us, so active stays as is
  await new Promise<void>((resolve) => waiting.push(resolve));
};

const release = (): void => {
  const next = waiting.shift();
  if (next) next();
  else active -= 1;
};

export async function renderThumbnail(
  data: VideoEditorSchemaProps,
  outKey: string,
  isCancelled: () => boolean = () => false,
): Promise<{ key: string; sizeBytes: number }> {
  const missing = [
    ["REMOTION_AWS_REGION", REMOTION_AWS_REGION],
    ["REMOTION_LAMBDA_SERVE_URL", REMOTION_LAMBDA_SERVE_URL],
    ["REMOTION_LAMBDA_FUNCTION_NAME", REMOTION_LAMBDA_FUNCTION_NAME],
    ["OUTPUT_BUCKET_NAME", OUTPUT_BUCKET_NAME],
  ].filter(([, v]) => !v);
  if (missing.length > 0) {
    throw new Error(
      `Missing lambda env vars: ${missing.map(([n]) => n).join(", ")}`,
    );
  }

  await acquire();
  if (isCancelled()) {
    release();
    throw new Error("Thumbnail request cancelled");
  }
  const s3 = new S3Client({
    region: REMOTION_AWS_REGION as string,
    credentials: {
      accessKeyId: process.env.REMOTION_AWS_ACCESS_KEY_ID as string,
      secretAccessKey: process.env.REMOTION_AWS_SECRET_ACCESS_KEY as string,
    },
  });
  const gifs = createGifPreparation({
    s3,
    bucket: gifPrepBucketName(REMOTION_LAMBDA_SERVE_URL, OUTPUT_BUCKET_NAME as string),
  });
  try {
    const shorterDimension = Math.min(data.size.width, data.size.height);
    // never upscale a composition that's already smaller than the target
    const scale = Math.min(1, data.resolution / shorterDimension);
    const frame = Math.max(
      0,
      Math.round(((data.currentTime ?? 0) / 1000) * data.fps),
    );
    const inputProps = await gifs.prepare(data, isCancelled);
    if (isCancelled()) {
      throw new Error("Thumbnail request cancelled");
    }

    const result = await renderStillOnLambda({
      region: REMOTION_AWS_REGION as LambdaRegion,
      functionName: REMOTION_LAMBDA_FUNCTION_NAME as string,
      serveUrl: REMOTION_LAMBDA_SERVE_URL as string,
      composition: "VideoEditor",
      inputProps,
      imageFormat: "jpeg",
      jpegQuality: JPEG_QUALITY,
      scale,
      frame,
      privacy: "no-acl",
      outName: { bucketName: OUTPUT_BUCKET_NAME as string, key: outKey },
      // no downloadBehavior: it should display inline, not force a download
    });

    return { key: outKey, sizeBytes: result.sizeInBytes };
  } finally {
    await gifs.dispose();
    release();
  }
}
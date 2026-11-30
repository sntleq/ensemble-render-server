import type { ITrackItem } from "@designcombo/types";

export type KeyframeProperty =
  | "left"
  | "top"
  | "width"
  | "height"
  | "rotate"
  | "skewX"
  | "skewY"
  | "opacity"
  | "borderRadius"
  | "blur"
  | "brightness"
  | "volume";

export type KeyframeEasingPreset =
  | "linear"
  | "ease-in"
  | "ease-out"
  | "ease-in-out"
  | "steps"
  | "spring";

export type LegacyKeyframeEasingType = "ease-in-out-cubic" | "hold";

export type CubicBezierPoints = [number, number, number, number];

export type KeyframeStepPosition = "end" | "start";

export interface KeyframeSpringParams {
  bounce: number;
  speed: number;
}

export interface KeyframeEasing {
  type: KeyframeEasingPreset | "cubic-bezier" | LegacyKeyframeEasingType;
  bezier?: CubicBezierPoints;
  steps?: number;
  stepPosition?: KeyframeStepPosition;
  spring?: KeyframeSpringParams;
}

export interface KeyframePoint {
  id: string;
  /** Time offset in ms relative to item.display.from */
  timeMs: number;
  value: number;
  /** Easing curve from this keyframe to the next keyframe */
  easing?: KeyframeEasing;
}

export type KeyframeTracks = Partial<Record<KeyframeProperty, KeyframePoint[]>>;

const PRESET_BEZIERS: Record<string, CubicBezierPoints> = {
  linear: [0, 0, 1, 1],
  "ease-in": [0.7, 0, 0.84, 0],
  "ease-out": [0.16, 1, 0.3, 1],
  "ease-in-out": [0.83, 0, 0.17, 1],
  "ease-in-out-cubic": [0.83, 0, 0.17, 1],
};

function clampSteps(steps?: number): number {
  if (typeof steps !== "number" || !Number.isFinite(steps)) return 1;
  return Math.max(1, Math.min(12, Math.round(steps)));
}

function clampSpringParams(spring?: Partial<KeyframeSpringParams>): KeyframeSpringParams {
  const bounce = typeof spring?.bounce === "number" && Number.isFinite(spring.bounce)
    ? Math.max(-0.25, Math.min(0.74, Math.round(spring.bounce * 100) / 100))
    : 0.55;
  const speed = typeof spring?.speed === "number" && Number.isFinite(spring.speed)
    ? Math.max(0.12, Math.min(0.95, Math.round(spring.speed * 100) / 100))
    : 0.55;
  return { bounce, speed };
}

function evaluateSteps(
  t: number,
  steps: number,
  stepPosition: KeyframeStepPosition = "end"
): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const n = clampSteps(steps);
  if (stepPosition === "start") {
    return Math.min(1, (Math.floor(t * n) + 1) / n);
  }
  if (n <= 1) return 0;
  return Math.floor(t * n) / n;
}

function rawSpringResponse(t: number, zeta: number, omega: number): number {
  if (t <= 0) return 0;
  if (zeta > 1.001) {
    const r = Math.sqrt(zeta * zeta - 1);
    const s1 = -omega * (zeta - r);
    const s2 = -omega * (zeta + r);
    return 1 - (s2 * Math.exp(s1 * t) - s1 * Math.exp(s2 * t)) / (s2 - s1);
  }
  if (zeta >= 0.999) {
    return 1 - (1 + omega * t) * Math.exp(-omega * t);
  }
  const sqrtTerm = Math.sqrt(1 - zeta * zeta);
  const omegaD = omega * sqrtTerm;
  const decay = Math.exp(-zeta * omega * t);
  return 1 - decay * (Math.cos(omegaD * t) + (zeta / sqrtTerm) * Math.sin(omegaD * t));
}

function evaluateSpring(t: number, spring?: KeyframeSpringParams): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const { bounce, speed } = clampSpringParams(spring);
  const zeta = bounce >= 0 ? 1 - bounce : 1 - bounce * 1.4;
  const omega = 4.5 + speed * speed * 28;
  const endVal = rawSpringResponse(1, zeta, omega);
  return rawSpringResponse(t, zeta, omega) + (1 - endVal) * t * t * t;
}

function getEasingBezier(easing?: KeyframeEasing): CubicBezierPoints | null {
  if (!easing || easing.type === "linear") return [0, 0, 1, 1];
  if (easing.type === "hold" || easing.type === "steps" || easing.type === "spring") return null;
  if (easing.type === "cubic-bezier" && easing.bezier && easing.bezier.length === 4) {
    return easing.bezier;
  }
  return PRESET_BEZIERS[easing.type] ?? [0, 0, 1, 1];
}

function cubicBezierCoord(u: number, p1: number, p2: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

function cubicBezierSlope(u: number, p1: number, p2: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}

export function evaluateCubicBezier(t: number, x1: number, y1: number, x2: number, y2: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (x1 === y1 && x2 === y2) return t;

  const cx1 = Math.max(0, Math.min(1, x1));
  const cx2 = Math.max(0, Math.min(1, x2));

  let u = t;
  for (let i = 0; i < 8; i++) {
    const xErr = cubicBezierCoord(u, cx1, cx2) - t;
    if (Math.abs(xErr) < 1e-6) {
      return cubicBezierCoord(u, y1, y2);
    }
    const slope = cubicBezierSlope(u, cx1, cx2);
    if (Math.abs(slope) < 1e-6) break;
    u -= xErr / slope;
    if (u < 0 || u > 1) break;
  }

  let lo = 0;
  let hi = 1;
  u = t;
  for (let i = 0; i < 20; i++) {
    const x = cubicBezierCoord(u, cx1, cx2);
    if (Math.abs(x - t) < 1e-6) break;
    if (x < t) lo = u;
    else hi = u;
    u = (lo + hi) * 0.5;
  }

  return cubicBezierCoord(u, y1, y2);
}

export function evaluateEasing(t: number, easing?: KeyframeEasing): number {
  const clamped = Math.max(0, Math.min(1, t));
  if (!easing || easing.type === "linear") return clamped;
  if (easing.type === "hold") return evaluateSteps(clamped, 1, "end");
  if (easing.type === "steps") {
    return evaluateSteps(clamped, clampSteps(easing.steps ?? 1), easing.stepPosition === "start" ? "start" : "end");
  }
  if (easing.type === "spring") return evaluateSpring(clamped, easing.spring);
  const bezier = getEasingBezier(easing);
  if (!bezier) return clamped;
  return evaluateCubicBezier(clamped, bezier[0], bezier[1], bezier[2], bezier[3]);
}

function isSortedByTime(points: KeyframePoint[]): boolean {
  for (let i = 1; i < points.length; i++) {
    if (points[i].timeMs < points[i - 1].timeMs) return false;
  }
  return true;
}

export function evaluateKeyframeTrack(
  points: KeyframePoint[] | undefined,
  localTimeMs: number,
  fallbackValue: number
): number {
  if (!points || points.length === 0) return fallbackValue;
  if (points.length === 1) return points[0].value;

  const sorted = isSortedByTime(points) ? points : [...points].sort((a, b) => a.timeMs - b.timeMs);

  if (localTimeMs <= sorted[0].timeMs) return sorted[0].value;
  const last = sorted[sorted.length - 1];
  if (localTimeMs >= last.timeMs) return last.value;

  for (let i = 0; i < sorted.length - 1; i++) {
    const k0 = sorted[i];
    const k1 = sorted[i + 1];
    if (localTimeMs >= k0.timeMs && localTimeMs <= k1.timeMs) {
      const span = k1.timeMs - k0.timeMs;
      if (span <= 0) return k1.value;
      const rawT = (localTimeMs - k0.timeMs) / span;
      const easedT = evaluateEasing(rawT, k0.easing);
      return k0.value + (k1.value - k0.value) * easedT;
    }
  }

  return last.value;
}

function parseNumeric(v: number | string | undefined): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const parsed = parseFloat(v ?? "");
  return Number.isNaN(parsed) ? 0 : parsed;
}

function parseRotate(v: number | string | undefined): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const parsed = parseFloat((v as string) ?? "");
  return Number.isNaN(parsed) ? 0 : parsed;
}

function getScaleXY(transform?: string): [number, number] {
  const match = (transform || "").match(/scale\(\s*([-\d.]+)\s*,\s*([-\d.]+)/);
  if (!match) return [1, 1];
  const sx = parseFloat(match[1]);
  const sy = parseFloat(match[2]);
  return [Number.isFinite(sx) ? sx : 1, Number.isFinite(sy) ? sy : 1];
}

function resizeMediaFrameInline(
  details: { width: number; height: number; crop?: { x: number; y: number; width: number; height: number } },
  width: number,
  height: number
) {
  const crop = details.crop;
  if (!crop?.width || !crop.height) return { width, height };
  const xRatio = width / crop.width;
  const yRatio = height / crop.height;
  return {
    width: details.width * xRatio,
    height: details.height * yRatio,
    crop: { ...crop, x: crop.x * xRatio, y: crop.y * yRatio, width, height },
  };
}

function isMediaLayoutType(type?: string): boolean {
  return type === "image" || type === "video" || type === "scene";
}

export function getItemKeyframes(item: ITrackItem | null | undefined): KeyframeTracks {
  const kf = (item?.details as Record<string, unknown> | undefined)?.keyframes;
  if (!kf || typeof kf !== "object") return {};
  return kf as KeyframeTracks;
}

export function hasAnyKeyframes(item: ITrackItem | null | undefined): boolean {
  const kf = getItemKeyframes(item);
  for (const list of Object.values(kf)) {
    if (Array.isArray(list) && list.length > 0) return true;
  }
  return false;
}

export function getStaticPropertyValue(item: ITrackItem, property: KeyframeProperty): number {
  const details = (item.details ?? {}) as Record<string, any>;

  if (isMediaLayoutType(item.type)) {
    const crop = details.crop;
    const hasCrop = !!(crop && crop.width && crop.height);
    const baseW = hasCrop ? crop.width : (details.width ?? 0);
    const baseH = hasCrop ? crop.height : (details.height ?? 0);
    const [sx, sy] = getScaleXY(details.transform);
    const absSx = Math.abs(sx);
    const absSy = Math.abs(sy);

    if (property === "width") return baseW * absSx;
    if (property === "height") return baseH * absSy;
    if (property === "left") return parseNumeric(details.left) + (baseW * (1 - absSx)) / 2;
    if (property === "top") return parseNumeric(details.top) + (baseH * (1 - absSy)) / 2;
  }

  switch (property) {
    case "width":
      return parseNumeric(details.width);
    case "height":
      return parseNumeric(details.height);
    case "left":
      return parseNumeric(details.left);
    case "top":
      return parseNumeric(details.top);
    case "rotate":
      return parseRotate(details.rotate);
    case "skewX":
      return parseNumeric(details.skewX);
    case "skewY":
      return parseNumeric(details.skewY);
    case "opacity":
      return details.opacity !== undefined ? Number(details.opacity) : 100;
    case "borderRadius":
      return details.borderRadius !== undefined ? Number(details.borderRadius) : 0;
    case "blur":
      return details.blur !== undefined ? Number(details.blur) : 0;
    case "brightness":
      return details.brightness !== undefined ? Number(details.brightness) : 100;
    case "volume":
      return details.volume !== undefined ? Number(details.volume) : 100;
    default:
      return 0;
  }
}

export function evaluateItemPropertyAtTime(
  item: ITrackItem,
  property: KeyframeProperty,
  localTimeMs: number
): number {
  const fallback = getStaticPropertyValue(item, property);
  const track = getItemKeyframes(item)[property];
  return evaluateKeyframeTrack(track, localTimeMs, fallback);
}

export function resolveKeyframedItem<T extends ITrackItem>(
  item: T,
  globalFrame: number,
  fps: number
): T {
  if (!hasAnyKeyframes(item)) return item;
  const localTimeMs = (globalFrame / fps) * 1000 - (item.display?.from ?? 0);
  return resolveKeyframedItemAtLocalTime(item, localTimeMs);
}

export function resolveKeyframedItemAtLocalTime<T extends ITrackItem>(
  item: T,
  localTimeMs: number
): T {
  if (!hasAnyKeyframes(item)) return item;

  const kf = getItemKeyframes(item);
  const details = (item.details ?? {}) as Record<string, any>;
  const nextDetails: Record<string, any> = { ...details };

  const hasW = !!(kf.width && kf.width.length > 0);
  const hasH = !!(kf.height && kf.height.length > 0);
  const hasL = !!(kf.left && kf.left.length > 0);
  const hasT = !!(kf.top && kf.top.length > 0);

  if (isMediaLayoutType(item.type)) {
    if (hasW || hasH || hasL || hasT) {
      const crop = details.crop;
      const hasCrop = !!(crop && crop.width && crop.height);
      const baseW = hasCrop ? crop.width : (details.width ?? 0);
      const baseH = hasCrop ? crop.height : (details.height ?? 0);
      const [curSx, curSy] = getScaleXY(details.transform);
      const signX = curSx < 0 ? -1 : 1;
      const signY = curSy < 0 ? -1 : 1;
      const absSx = Math.abs(curSx);
      const absSy = Math.abs(curSy);

      const resolvedDisplayW = Math.max(
        1,
        hasW ? evaluateKeyframeTrack(kf.width, localTimeMs, baseW * absSx) : baseW * absSx
      );
      const resolvedDisplayH = Math.max(
        1,
        hasH ? evaluateKeyframeTrack(kf.height, localTimeMs, baseH * absSy) : baseH * absSy
      );
      const resolvedEffLeft = hasL
        ? evaluateKeyframeTrack(kf.left, localTimeMs, parseNumeric(details.left) + (baseW * (1 - absSx)) / 2)
        : parseNumeric(details.left) + (baseW * (1 - absSx)) / 2;
      const resolvedEffTop = hasT
        ? evaluateKeyframeTrack(kf.top, localTimeMs, parseNumeric(details.top) + (baseH * (1 - absSy)) / 2)
        : parseNumeric(details.top) + (baseH * (1 - absSy)) / 2;

      if (item.type === "image" || item.type === "video") {
        let newBaseW = baseW;
        let newBaseH = baseH;
        if (hasW || hasH) {
          const unscaledW = Math.max(1, resolvedDisplayW / (absSx || 1));
          const unscaledH = Math.max(1, resolvedDisplayH / (absSy || 1));
          Object.assign(nextDetails, resizeMediaFrameInline(details as any, unscaledW, unscaledH));
          newBaseW = unscaledW;
          newBaseH = unscaledH;
        }
        const offsetX = (newBaseW * (1 - absSx)) / 2;
        const offsetY = (newBaseH * (1 - absSy)) / 2;
        nextDetails.left = resolvedEffLeft - offsetX;
        nextDetails.top = resolvedEffTop - offsetY;
      } else {
        const nextSx = baseW > 0 ? signX * (resolvedDisplayW / baseW) : curSx;
        const nextSy = baseH > 0 ? signY * (resolvedDisplayH / baseH) : curSy;
        if (hasW || hasH) {
          nextDetails.transform = `scale(${nextSx}, ${nextSy})`;
        }
        const offsetX = (baseW * (1 - Math.abs(nextSx))) / 2;
        const offsetY = (baseH * (1 - Math.abs(nextSy))) / 2;
        nextDetails.left = resolvedEffLeft - offsetX;
        nextDetails.top = resolvedEffTop - offsetY;
      }
    }
  } else {
    if (hasW) nextDetails.width = Math.max(1, evaluateKeyframeTrack(kf.width, localTimeMs, parseNumeric(details.width)));
    if (hasH) nextDetails.height = Math.max(1, evaluateKeyframeTrack(kf.height, localTimeMs, parseNumeric(details.height)));
    if (hasL) nextDetails.left = evaluateKeyframeTrack(kf.left, localTimeMs, parseNumeric(details.left));
    if (hasT) nextDetails.top = evaluateKeyframeTrack(kf.top, localTimeMs, parseNumeric(details.top));
  }

  if (kf.rotate && kf.rotate.length > 0) {
    const val = evaluateKeyframeTrack(kf.rotate, localTimeMs, parseRotate(details.rotate));
    nextDetails.rotate = `${val}deg`;
  }
  if (kf.skewX && kf.skewX.length > 0) {
    nextDetails.skewX = evaluateKeyframeTrack(kf.skewX, localTimeMs, parseNumeric(details.skewX));
  }
  if (kf.skewY && kf.skewY.length > 0) {
    nextDetails.skewY = evaluateKeyframeTrack(kf.skewY, localTimeMs, parseNumeric(details.skewY));
  }
  if (kf.opacity && kf.opacity.length > 0) {
    const val = evaluateKeyframeTrack(kf.opacity, localTimeMs, details.opacity ?? 100);
    nextDetails.opacity = Math.max(0, Math.min(100, val));
  }
  if (kf.borderRadius && kf.borderRadius.length > 0) {
    const val = evaluateKeyframeTrack(kf.borderRadius, localTimeMs, details.borderRadius ?? 0);
    nextDetails.borderRadius = Math.max(0, Math.min(50, val));
  }
  if (kf.blur && kf.blur.length > 0) {
    const val = evaluateKeyframeTrack(kf.blur, localTimeMs, details.blur ?? 0);
    nextDetails.blur = Math.max(0, Math.min(100, val));
  }
  if (kf.brightness && kf.brightness.length > 0) {
    const val = evaluateKeyframeTrack(kf.brightness, localTimeMs, details.brightness ?? 100);
    nextDetails.brightness = Math.max(0, Math.min(200, val));
  }
  if (kf.volume && kf.volume.length > 0) {
    const val = evaluateKeyframeTrack(kf.volume, localTimeMs, details.volume ?? 100);
    nextDetails.volume = Math.max(0, Math.min(100, val));
  }

  return {
    ...item,
    details: nextDetails,
  };
}

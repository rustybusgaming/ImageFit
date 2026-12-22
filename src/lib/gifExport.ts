/**
 * Platform-preset export for GIF sources, keeping them as (animated) GIF.
 *
 * Each frame is composited by the same `renderResize` the still exports use, so crop, rotation,
 * backgrounds and colour treatments behave identically, and FFmpeg only stitches the rendered
 * frames back together with their original timing. Re-implementing the compositing as FFmpeg
 * filters would have created a second copy of `imageRenderCore` to keep in step.
 */

import type { PlatformPreset } from "../data/platforms";
import { buildGifFilter, getGifColours } from "./animatedProcessor";
import { domBackend } from "./imageProcessor";
import type { ExportSettings, ImageTransform } from "./imageProcessor";
import { getCanvasFilter, offscreenBackend, renderResize } from "./imageRenderCore";
import { getFFmpeg } from "./videoProcessor";
import { applyEffectOnGPU } from "./webglEffects";

interface DecodedFrame {
  bitmap: ImageBitmap;
  durationMs: number;
}

/**
 * A decoded GIF. `dispose` is explicit rather than left to a generator's `finally`, because a
 * generator that is never iterated never runs its `finally` — and an export can fail (budget,
 * render error) before the first frame is pulled.
 */
interface FrameSource {
  count: number;
  frames: () => AsyncGenerator<DecodedFrame>;
  dispose: () => Promise<void>;
}

/**
 * Browsers show a GIF frame delay under 20 ms as 100 ms, and GIF authors rely on it, so the
 * export does the same rather than turning those frames into a blur.
 */
function normaliseDelay(durationMs: number | null | undefined): number {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs < 20) return 100;
  return durationMs;
}

/**
 * Upper bound on frames × output pixels. Every rendered frame sits in FFmpeg's wasm memory as
 * a PNG until the GIF is written; past this the tab risks running out of memory mid-export.
 */
const MAX_TOTAL_PIXELS = 400_000_000;

function assertWithinBudget(frameCount: number, preset: { width: number; height: number }): void {
  if (frameCount * preset.width * preset.height > MAX_TOTAL_PIXELS) {
    throw new Error(
      `This GIF has ${frameCount} frames, which is too many to export at ${preset.width}×${preset.height}. ` +
      "Pick a smaller preset, or export a still image format instead."
    );
  }
}

/** Fast path: the browser's own decoder, which reports each frame's exact duration. */
async function decodeWithImageDecoder(file: Blob): Promise<FrameSource> {
  const decoder = new ImageDecoder({ data: await file.arrayBuffer(), type: "image/gif" });
  try {
    await decoder.tracks.ready;
    await decoder.completed;
  } catch (error) {
    decoder.close();
    throw new Error("ImageFit could not read the frames of this GIF.", { cause: error });
  }
  const count = decoder.tracks.selectedTrack?.frameCount ?? 1;

  return {
    count,
    async *frames() {
      for (let frameIndex = 0; frameIndex < count; frameIndex += 1) {
        const { image } = await decoder.decode({ frameIndex });
        try {
          // VideoFrame durations are in microseconds.
          yield { bitmap: await createImageBitmap(image), durationMs: normaliseDelay((image.duration ?? 0) / 1000) };
        } finally {
          image.close();
        }
      }
    },
    async dispose() {
      decoder.close();
    },
  };
}

/**
 * Fallback for browsers without `ImageDecoder`: FFmpeg writes every frame out as a PNG, with
 * disposal already applied, and `showinfo` logs each frame's timestamp for the durations.
 */
async function decodeWithFFmpeg(file: Blob): Promise<FrameSource> {
  const encoder = await getFFmpeg();
  const stamp = Date.now();
  const inputName = `gifexport-${stamp}-in.gif`;
  const framePattern = `gifexport-${stamp}-src-%05d.png`;
  const timestamps: number[] = [];
  let totalDuration: number | null = null;
  const logHandler = ({ message }: { message: string }) => {
    const pts = /n:\s*\d+\s+pts:\s*\d+\s+pts_time:([\d.]+)/.exec(message);
    if (pts) timestamps.push(Number(pts[1]) * 1000);
    const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(message);
    if (duration && totalDuration === null) {
      totalDuration = (Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])) * 1000;
    }
  };
  const nameOf = (index: number) => framePattern.replace("%05d", String(index + 1).padStart(5, "0"));
  let count = 0;
  const dispose = async () => {
    for (let index = 0; index < count; index += 1) await encoder.deleteFile(nameOf(index)).catch(() => undefined);
  };

  await encoder.writeFile(inputName, new Uint8Array(await file.arrayBuffer()));
  encoder.on("log", logHandler);
  try {
    const exitCode = await encoder.exec(["-i", inputName, "-vf", "showinfo", "-fps_mode", "passthrough", "-f", "image2", framePattern]);
    count = Math.max(1, timestamps.length);
    if (exitCode !== 0) {
      await dispose();
      throw new Error("ImageFit could not read the frames of this GIF.");
    }
  } finally {
    encoder.off("log", logHandler);
    await encoder.deleteFile(inputName).catch(() => undefined);
  }

  const end = totalDuration ?? (timestamps.at(-1) ?? 0) + 100;

  return {
    count,
    async *frames() {
      for (let index = 0; index < count; index += 1) {
        const data = await encoder.readFile(nameOf(index));
        if (typeof data === "string") throw new Error("ImageFit could not read the frames of this GIF.");
        // Freed as soon as it is read, so source and rendered frames are not both held in full.
        await encoder.deleteFile(nameOf(index)).catch(() => undefined);
        const bytes = new Uint8Array(data.byteLength);
        bytes.set(data);
        const next = timestamps[index + 1] ?? end;
        yield {
          bitmap: await createImageBitmap(new Blob([bytes.buffer], { type: "image/png" })),
          durationMs: normaliseDelay(next - (timestamps[index] ?? 0)),
        };
      }
    },
    dispose,
  };
}

/**
 * Renders `file` (a GIF, animated or still) to `preset` and returns it as a GIF. The animation
 * and its frame timing are kept; `onProgress` receives 0–1 across decoding, rendering and encoding.
 */
export async function exportGifForPreset(
  file: Blob,
  preset: PlatformPreset,
  transform: ImageTransform | undefined,
  settings: ExportSettings,
  onProgress: (progress: number) => void = () => undefined
): Promise<Blob> {
  const size = settings.forcePOT
    ? { width: 2 ** Math.ceil(Math.log2(preset.width)), height: 2 ** Math.ceil(Math.log2(preset.height)) }
    : { width: preset.width, height: preset.height };
  // Frames are rendered losslessly; the palette step is where quality is spent.
  const frameSettings: ExportSettings = { ...settings, format: "png" };
  const backend = typeof OffscreenCanvas !== "undefined" ? offscreenBackend : domBackend;
  const canvasFilter = getCanvasFilter(settings.effect);

  const source = typeof ImageDecoder !== "undefined" && (await ImageDecoder.isTypeSupported("image/gif"))
    ? await decodeWithImageDecoder(file)
    : await decodeWithFFmpeg(file);

  const encoder = await getFFmpeg();
  const stamp = Date.now();
  const listName = `gifexport-${stamp}-frames.txt`;
  const outputName = `gifexport-${stamp}-out.gif`;
  const written: string[] = [];
  const list: string[] = [];

  try {
    assertWithinBudget(source.count, size);
    let index = 0;
    for await (const { bitmap, durationMs } of source.frames()) {
      const treated = await applyEffectOnGPU(bitmap, settings.effect);
      try {
        const png = await renderResize(backend, {
          source: bitmap,
          foreground: treated ?? bitmap,
          canvasFilter: treated ? "none" : canvasFilter,
          preset: size,
          transform,
          settings: frameSettings,
        });
        const name = `gifexport-${stamp}-${String(index).padStart(5, "0")}.png`;
        await encoder.writeFile(name, new Uint8Array(await png.arrayBuffer()));
        written.push(name);
        list.push(`file '${name}'`, `duration ${(durationMs / 1000).toFixed(3)}`);
      } finally {
        treated?.close();
        bitmap.close();
      }
      index += 1;
      onProgress(Math.min(0.9, (index / source.count) * 0.9));
    }

    // The concat demuxer ignores the last entry's duration unless the file is listed again.
    list.push(`file '${written.at(-1)}'`);
    await encoder.writeFile(listName, new TextEncoder().encode(`${list.join("\n")}\n`));

    const exitCode = await encoder.exec([
      "-f", "concat",
      "-safe", "0",
      "-i", listName,
      // Keep each frame's own delay instead of resampling to a constant rate.
      "-fps_mode", "vfr",
      // The repeated last entry above adds one identical frame. An animation keeps it, because
      // capping the count also drops the real last frame's delay; a still has no delay to lose.
      ...(written.length === 1 ? ["-frames:v", "1"] : []),
      "-vf", buildGifFilter("", getGifColours(settings.quality)),
      "-loop", "0",
      outputName,
    ]);
    if (exitCode !== 0) throw new Error("ImageFit could not build the GIF.");

    const output = await encoder.readFile(outputName);
    if (typeof output === "string") throw new Error("ImageFit could not build the GIF.");
    const bytes = new Uint8Array(output.byteLength);
    bytes.set(output);
    onProgress(1);
    return new Blob([bytes.buffer], { type: "image/gif" });
  } finally {
    await source.dispose();
    for (const name of [...written, listName, outputName]) {
      await encoder.deleteFile(name).catch(() => undefined);
    }
  }
}

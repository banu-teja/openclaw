import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

const FFMPEG_TIMEOUT_MS = 30_000;

const SUPPORTED_MIME_TYPES = new Set([
  "audio/ogg",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/wav",
  "audio/wave",
  "audio/webm",
  "audio/aac",
]);

function normalizeMimeType(mimeType: string): string {
  // Strip parameters like ;codecs=opus and lowercase
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

export class AudioPcmConversionError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "AudioPcmConversionError";
  }
}

/**
 * Converts an audio buffer (OGG Opus, MP4, MP3, M4A, WAV, WebM) to PCM16 LE mono at 16kHz.
 * Uses ffmpeg via pipe — no temp files created.
 * @throws AudioPcmConversionError on empty input, unsupported MIME, or ffmpeg failure
 */
export async function convertAudioToPcm16(input: Buffer, mimeType: string): Promise<Buffer> {
  if (input.length === 0) {
    throw new AudioPcmConversionError("Empty audio buffer");
  }

  const normalized = normalizeMimeType(mimeType);
  if (!SUPPORTED_MIME_TYPES.has(normalized)) {
    throw new AudioPcmConversionError(`Unsupported audio MIME type: ${mimeType}`);
  }

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const settle = <T>(fn: () => T): T | undefined => {
      if (settled) return undefined;
      settled = true;
      return fn();
    };

    let childInit: ChildProcessWithoutNullStreams;
    try {
      childInit = spawn(
        "ffmpeg",
        ["-y", "-i", "pipe:0", "-f", "s16le", "-ar", "16000", "-ac", "1", "pipe:1"],
        { stdio: "pipe" },
      );
    } catch (err) {
      settle(() => reject(new AudioPcmConversionError("ffmpeg spawn failed", err)));
      return;
    }
    const child = childInit;

    // Handle ENOENT from the process error event (emitted before close on spawn failure)
    child.on("error", (err) => {
      const isEnoent = (err as NodeJS.ErrnoException).code === "ENOENT";
      if (isEnoent) {
        settle(() => reject(new AudioPcmConversionError("ffmpeg not found in PATH", err)));
      } else {
        settle(() => reject(new AudioPcmConversionError("ffmpeg spawn failed", err)));
      }
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    const timeout = setTimeout(() => {
      child.kill();
      settle(() => reject(new AudioPcmConversionError("ffmpeg conversion timed out")));
    }, FFMPEG_TIMEOUT_MS);

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        const stderrContent = Buffer.concat(stderrChunks).toString("utf8");
        settle(() =>
          reject(new AudioPcmConversionError(`ffmpeg conversion failed: ${stderrContent}`)),
        );
        return;
      }
      settle(() => resolve(Buffer.concat(stdoutChunks)));
    });

    // Write input and close stdin
    child.stdin.write(input, (err) => {
      if (err) {
        // stdin write error is recoverable — ffmpeg will fail on close
        child.stdin.destroy();
        return;
      }
      child.stdin.end();
    });
  });
}

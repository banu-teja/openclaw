import { describe, expect, it } from "vitest";
import { AudioPcmConversionError, convertAudioToPcm16 } from "./audio-note-pcm-convert.js";

describe("convertAudioToPcm16", () => {
  it("rejects empty buffer", async () => {
    await expect(convertAudioToPcm16(Buffer.alloc(0), "audio/ogg")).rejects.toThrow(
      AudioPcmConversionError,
    );
  });

  it("rejects unsupported MIME type", async () => {
    await expect(convertAudioToPcm16(Buffer.from([1, 2, 3]), "video/mp4")).rejects.toThrow(
      "Unsupported audio MIME type",
    );
  });

  it("rejects MIME type with unrecognised base type even with params", async () => {
    await expect(
      convertAudioToPcm16(Buffer.from([1, 2, 3]), "video/mp4;codecs=avc1"),
    ).rejects.toThrow("Unsupported audio MIME type");
  });

  it("accepts MIME type with codec params stripped", async () => {
    // audio/ogg;codecs=opus should be accepted (codec param stripped before lookup)
    // It will fail at ffmpeg (invalid data), not at MIME validation
    const result = convertAudioToPcm16(Buffer.from([1, 2, 3]), "audio/ogg;codecs=opus");
    // Should throw ffmpeg error, not MIME error
    await expect(result).rejects.toThrow(AudioPcmConversionError);
    await expect(result).rejects.not.toThrow("Unsupported audio MIME type");
  });

  it("produces PCM16 output from a valid OGG buffer", async () => {
    // Use a minimal valid OGG Opus file — create a tiny one via ffmpeg if needed,
    // or use a fixture. For a simple test, generate silence:
    const { execSync } = await import("node:child_process");
    let silenceOgg: Buffer;
    try {
      // Generate 0.1s of silence as OGG Opus
      silenceOgg = execSync(
        "ffmpeg -y -f lavfi -i anullsrc=r=16000:cl=mono -t 0.1 -c:a libopus -f ogg pipe:1",
        { timeout: 5000 },
      );
    } catch {
      // Skip if ffmpeg not available in CI
      return;
    }
    const pcm = await convertAudioToPcm16(silenceOgg, "audio/ogg");
    expect(pcm).toBeInstanceOf(Buffer);
    expect(pcm.length).toBeGreaterThan(0);
    // 0.1s * 16000 samples/s * 2 bytes/sample = 3200 bytes (approximately)
    expect(pcm.length).toBeGreaterThanOrEqual(2000);
  });
});

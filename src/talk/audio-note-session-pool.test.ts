import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Module mocks must appear before any imports that use those modules.
vi.mock("./session-runtime.js", () => ({
  createRealtimeVoiceBridgeSession: vi.fn(),
}));
vi.mock("./provider-resolver.js", () => ({
  resolveConfiguredRealtimeVoiceProvider: vi.fn(),
}));
vi.mock("./audio-note-pcm-convert.js", () => ({
  convertAudioToPcm16: vi.fn().mockResolvedValue(Buffer.alloc(3200)),
}));

import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RealtimeNotesConfig } from "../config/types.tools.js";
import { convertAudioToPcm16 } from "./audio-note-pcm-convert.js";
import {
  AudioNoteSessionPool,
  getAudioNoteSessionPool,
  resetAudioNoteSessionPool,
} from "./audio-note-session-pool.js";
import { resolveConfiguredRealtimeVoiceProvider } from "./provider-resolver.js";
import { createRealtimeVoiceBridgeSession } from "./session-runtime.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type SessionParams = Parameters<typeof createRealtimeVoiceBridgeSession>[0];

function makeMockSession() {
  const mockBridge = {
    isConnected: vi.fn().mockReturnValue(true),
    connect: vi.fn().mockResolvedValue(undefined),
    sendAudio: vi.fn(),
    close: vi.fn(),
    acknowledgeMark: vi.fn(),
    setMediaTimestamp: vi.fn(),
    submitToolResult: vi.fn(),
  };
  return {
    bridge: mockBridge,
    connect: vi.fn().mockResolvedValue(undefined),
    sendAudio: vi.fn(),
    close: vi.fn(),
    acknowledgeMark: vi.fn(),
    setMediaTimestamp: vi.fn(),
    submitToolResult: vi.fn(),
    sendUserMessage: vi.fn(),
    handleBargeIn: vi.fn(),
    triggerGreeting: vi.fn(),
  };
}

type MockSession = ReturnType<typeof makeMockSession>;

function buildCfg(overrides?: Partial<RealtimeNotesConfig>): OpenClawConfig {
  return {
    tools: {
      media: {
        audio: {
          realtimeNotes: {
            enabled: true,
            sessionTtlMs: 5_000,
            responseTimeoutMs: 10_000,
            ...overrides,
          },
        },
      },
    },
  } as unknown as OpenClawConfig;
}

const AUDIO_BUF = Buffer.from("fake-audio");
const MIME_TYPE = "audio/ogg";

/** Flush pending microtasks to let async chains settle. */
async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// describe block
// ---------------------------------------------------------------------------

describe("AudioNoteSessionPool", () => {
  let mockSessions: MockSession[];
  let capturedParams: SessionParams | null;

  beforeEach(() => {
    mockSessions = [];
    capturedParams = null;

    vi.mocked(resolveConfiguredRealtimeVoiceProvider).mockReturnValue({
      provider: {} as any,
      providerConfig: {},
    });

    vi.mocked(createRealtimeVoiceBridgeSession).mockImplementation((params) => {
      capturedParams = params;
      const session = makeMockSession();
      mockSessions.push(session);
      return session as any;
    });

    vi.mocked(convertAudioToPcm16).mockResolvedValue(Buffer.alloc(3200));
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // process() — basic session lifecycle
  // -------------------------------------------------------------------------

  describe("process()", () => {
    it("creates a new session on first call", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      const processPromise = pool.process({
        key: "user1",
        audioBuffer: AUDIO_BUF,
        mimeType: MIME_TYPE,
        cfg,
      });
      await flushMicrotasks();

      // Resolve via onTranscript
      capturedParams!.onTranscript!("assistant", "hello", true);
      const result = await processPromise;

      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledOnce();
      expect(result.replyText).toBe("hello");
    });

    it("reuses the existing session on a second call with the same key", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      // First call
      const p1 = pool.process({ key: "user1", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "first", true);
      await p1;

      // Second call — bridge.isConnected() returns true by default
      await flushMicrotasks(); // let TTL timer registration settle
      const p2 = pool.process({ key: "user1", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "second", true);
      await p2;

      // createRealtimeVoiceBridgeSession should have been called only once
      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledOnce();
    });

    it("creates a new bridge when the existing bridge is not connected", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      // First call — completes normally
      const p1 = pool.process({ key: "user1", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "first", true);
      await p1;

      // Simulate bridge disconnect without triggering onClose
      mockSessions[0]!.bridge.isConnected.mockReturnValue(false);

      // Second call — ensureConnected detects isConnected() === false and reconnects
      const p2 = pool.process({ key: "user1", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "reconnected", true);
      await p2;

      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledTimes(2);
      expect(mockSessions[0]!.close).toHaveBeenCalledOnce();
    });

    it("serializes concurrent calls to the same key", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      const p1 = pool.process({ key: "user1", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      const p2 = pool.process({ key: "user1", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });

      // Let p1's processInternal reach the awaiting-Promise state
      await flushMicrotasks(10);

      // Resolve p1
      capturedParams!.onTranscript!("assistant", "first", true);
      const r1 = await p1;

      // Let p2's processInternal settle (reset state + set currentResolve)
      await flushMicrotasks(10);

      // Resolve p2
      capturedParams!.onTranscript!("assistant", "second", true);
      const r2 = await p2;

      expect(r1.replyText).toBe("first");
      expect(r2.replyText).toBe("second");
      // Bridge session created only once — same session reused for both calls
      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledOnce();
    });

    it("throws when realtimeNotes is not enabled", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg({ enabled: false });

      await expect(
        pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg }),
      ).rejects.toThrow("realtimeNotes is not enabled");
    });

    it("throws when maxSessions cap is reached", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg({ maxSessions: 1 });

      // Occupy the one allowed slot (don't resolve so the process stays active)
      const p1 = pool.process({ key: "key1", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();

      await expect(
        pool.process({ key: "key2", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg }),
      ).rejects.toThrow("maxSessions cap (1) reached");

      // Clean up dangling promise
      capturedParams!.onTranscript!("assistant", "done", true);
      await p1;
    });

    it("propagates errors from processInternal to caller", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      // Make the bridge session's connect() reject so processInternal throws.
      vi.mocked(createRealtimeVoiceBridgeSession).mockImplementationOnce((params) => {
        capturedParams = params;
        const session = makeMockSession();
        session.connect.mockRejectedValue(new Error("connect failed"));
        mockSessions.push(session);
        return session as any;
      });

      await expect(
        pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg }),
      ).rejects.toThrow("connect failed");
    });

    it("includes user inputTranscript when provided", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      const p = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();

      capturedParams!.onTranscript!("user", "what is the weather?", true);
      capturedParams!.onTranscript!("assistant", "Sunny!", true);
      const result = await p;

      expect(result.inputTranscript).toBe("what is the weather?");
      expect(result.replyText).toBe("Sunny!");
    });

    it("accumulates audio chunks into replyAudio", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      const p = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();

      // Simulate audio arriving at the sink before the transcript finalises
      const params = capturedParams!;
      params.audioSink.sendAudio(Buffer.from([1, 2]));
      params.audioSink.sendAudio(Buffer.from([3, 4]));
      params.onTranscript!("assistant", "Hi", true);

      const result = await p;
      expect(result.replyAudio).toEqual(Buffer.from([1, 2, 3, 4]));
    });
  });

  // -------------------------------------------------------------------------
  // TTL timer
  // -------------------------------------------------------------------------

  describe("TTL timer", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("evicts the session after sessionTtlMs of inactivity", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg({ sessionTtlMs: 5_000 });

      // Complete one call so the session exists and the TTL timer is armed
      const p = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks(10);
      capturedParams!.onTranscript!("assistant", "ok", true);
      await p;

      // Session should still be alive — TTL hasn't elapsed
      const createdBefore = vi.mocked(createRealtimeVoiceBridgeSession).mock.calls.length;
      expect(createdBefore).toBe(1);

      // Advance past TTL
      vi.advanceTimersByTime(5_001);

      // Start a new call — a fresh bridge session should be created
      const p2 = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks(10);
      capturedParams!.onTranscript!("assistant", "new", true);
      await p2;

      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // cleanup(key)
  // -------------------------------------------------------------------------

  describe("cleanup(key)", () => {
    it("removes session and closes its bridge session", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      const p = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "done", true);
      await p;

      const sessionBefore = mockSessions[0]!;
      pool.cleanup("u");

      expect(sessionBefore.close).toHaveBeenCalledOnce();

      // Next call creates a new bridge (session was evicted)
      const p2 = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "fresh", true);
      await p2;

      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledTimes(2);
    });

    it("rejects an in-flight request when cleaning up", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      const p = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();

      pool.cleanup("u");

      await expect(p).rejects.toThrow("Session cleaned up");
    });

    it("is a no-op for an unknown key", () => {
      const pool = new AudioNoteSessionPool();
      expect(() => pool.cleanup("nope")).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // closeAll()
  // -------------------------------------------------------------------------

  describe("closeAll()", () => {
    it("closes all open sessions", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      // Open two sessions
      const p1 = pool.process({ key: "a", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "a", true);
      await p1;

      const p2 = pool.process({ key: "b", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "b", true);
      await p2;

      expect(mockSessions).toHaveLength(2);

      pool.closeAll();

      for (const session of mockSessions) {
        expect(session.close).toHaveBeenCalledOnce();
      }
    });
  });

  // -------------------------------------------------------------------------
  // Response timeout
  // -------------------------------------------------------------------------

  describe("response timeout", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("rejects and evicts session when responseTimeoutMs elapses", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg({ responseTimeoutMs: 10_000 });

      const p = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      // Let processInternal reach the awaiting-Promise state
      await flushMicrotasks(10);

      // Trigger the response timeout
      vi.advanceTimersByTime(10_001);

      await expect(p).rejects.toThrow("timed out after 10000ms");

      // Session should have been evicted — next call creates a new bridge
      const p2 = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks(10);
      capturedParams!.onTranscript!("assistant", "fresh", true);
      await p2;

      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // onClose callback
  // -------------------------------------------------------------------------

  describe("onClose callback", () => {
    it("rejects the pending request and evicts the session", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      const p = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();

      // Simulate provider closing the bridge while a request is in flight
      capturedParams!.onClose!("completed" as any);

      await expect(p).rejects.toThrow("Realtime bridge closed");

      // Session should be evicted — next call creates a new bridge
      const p2 = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "fresh", true);
      await p2;

      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // onError callback
  // -------------------------------------------------------------------------

  describe("onError callback", () => {
    it("rejects the pending request and evicts the session", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      const p = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();

      capturedParams!.onError!(new Error("provider error"));

      await expect(p).rejects.toThrow("provider error");

      // Session evicted
      const p2 = pool.process({ key: "u", audioBuffer: AUDIO_BUF, mimeType: MIME_TYPE, cfg });
      await flushMicrotasks();
      capturedParams!.onTranscript!("assistant", "fresh", true);
      await p2;

      expect(vi.mocked(createRealtimeVoiceBridgeSession)).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // null-guard race: bridgeSession becomes null during convertAudioToPcm16
  // -------------------------------------------------------------------------

  describe("null-guard race in processInternal", () => {
    it("rejects with 'Bridge session was closed during PCM conversion' when onClose fires during convertAudioToPcm16", async () => {
      const pool = new AudioNoteSessionPool();
      const cfg = buildCfg();

      // Controllable PCM conversion — does not resolve until we say so.
      let resolvePcm!: (buf: Buffer) => void;
      const pcmPromise = new Promise<Buffer>((res) => {
        resolvePcm = res;
      });
      vi.mocked(convertAudioToPcm16).mockImplementationOnce(() => pcmPromise);

      const processPromise = pool.process({
        key: "u",
        audioBuffer: AUDIO_BUF,
        mimeType: MIME_TYPE,
        cfg,
      });

      // Let ensureConnected complete and convertAudioToPcm16 start (but not yet resolve).
      await flushMicrotasks(10);

      // Fire onClose while PCM conversion is still in flight.
      // rejectCurrentPending is a no-op here (currentReject not set yet);
      // pool.cleanup() sets bridgeSession = null via session.cleanup().
      capturedParams!.onClose!("completed" as any);

      // Now let the PCM conversion resolve.
      resolvePcm(Buffer.alloc(3200));
      await flushMicrotasks(10);

      // processInternal detects bridgeSession === null after the await and rejects.
      await expect(processPromise).rejects.toThrow(
        "Bridge session was closed during PCM conversion",
      );
    });
  });

  // -------------------------------------------------------------------------
  // Module-level singleton helpers
  // -------------------------------------------------------------------------

  describe("getAudioNoteSessionPool / resetAudioNoteSessionPool", () => {
    afterEach(() => {
      resetAudioNoteSessionPool();
    });

    it("returns the same instance across calls", () => {
      const a = getAudioNoteSessionPool();
      const b = getAudioNoteSessionPool();
      expect(a).toBe(b);
    });

    it("creates a fresh instance after reset", () => {
      const a = getAudioNoteSessionPool();
      resetAudioNoteSessionPool();
      const b = getAudioNoteSessionPool();
      expect(a).not.toBe(b);
    });
  });
});

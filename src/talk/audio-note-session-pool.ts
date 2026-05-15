import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RealtimeNotesConfig } from "../config/types.tools.js";
import { convertAudioToPcm16 } from "./audio-note-pcm-convert.js";
import { resolveConfiguredRealtimeVoiceProvider } from "./provider-resolver.js";
import {
  createRealtimeVoiceBridgeSession,
  type RealtimeVoiceAudioSink,
  type RealtimeVoiceBridgeSession,
} from "./session-runtime.js";

export type AudioNoteResult = {
  inputTranscript?: string;
  replyText?: string;
  replyAudio?: Buffer;
};

export type AudioNoteProcessParams = {
  key: string;
  audioBuffer: Buffer;
  mimeType: string;
  cfg: OpenClawConfig;
  /** reserved for v2 agent-context forwarding */
  agentDir?: string;
};

// Simple serial async queue — only one task runs at a time.
class SerialQueue {
  private queue: Array<() => Promise<unknown>> = [];
  private running = false;

  add<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push(async () => {
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
      });
      if (!this.running) void this.drain();
    });
  }

  private async drain(): Promise<void> {
    this.running = true;
    while (this.queue.length > 0) {
      await this.queue.shift()!();
    }
    this.running = false;
  }
}

class AudioNoteSession {
  readonly queue = new SerialQueue();
  private bridgeSession: RealtimeVoiceBridgeSession | null = null;
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  // Per-request state — reset before each processInternal call.
  private currentResolve: ((r: AudioNoteResult) => void) | null = null;
  private currentReject: ((e: Error) => void) | null = null;
  private currentAudioChunks: Buffer[] = [];
  private currentInputTranscript = "";
  private currentAssistantText = "";
  private currentResponseTimeout: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly pool: AudioNoteSessionPool,
    private readonly key: string,
    private readonly cfg: OpenClawConfig,
    private readonly rtNotesCfg: RealtimeNotesConfig,
  ) {}

  private async ensureConnected(): Promise<void> {
    if (this.bridgeSession?.bridge.isConnected()) return;

    const stale = this.bridgeSession;
    this.bridgeSession = null;
    try {
      stale?.close();
    } catch {
      /* replacing anyway */
    }

    const resolved = resolveConfiguredRealtimeVoiceProvider({
      configuredProviderId: this.rtNotesCfg.provider,
      providerConfigs: this.cfg.talk?.realtime?.providers ?? {},
      cfg: this.cfg,
      cfgForResolve: this.cfg,
      noRegisteredProviderMessage: "No realtime voice provider for audio notes",
    });

    const audioSink: RealtimeVoiceAudioSink = {
      sendAudio: (audio) => {
        this.currentAudioChunks.push(audio);
      },
    };

    this.bridgeSession = createRealtimeVoiceBridgeSession({
      provider: resolved.provider,
      cfg: this.cfg,
      providerConfig: resolved.providerConfig,
      audioSink,
      tools: [],
      autoRespondToAudio: true,
      onTranscript: (role, text, isFinal) => {
        if (role === "user") {
          this.currentInputTranscript += text;
        } else if (role === "assistant") {
          this.currentAssistantText += text;
          if (isFinal) this.resolveCurrentPending();
        }
      },
      onError: (err) => {
        this.rejectCurrentPending(err);
        this.pool.cleanup(this.key);
      },
      onClose: () => {
        this.rejectCurrentPending(new Error("Realtime bridge closed"));
        this.pool.cleanup(this.key);
      },
    });

    await this.bridgeSession.connect();
  }

  async processInternal(audioBuffer: Buffer, mimeType: string): Promise<AudioNoteResult> {
    clearTimeout(this.cleanupTimer ?? undefined);
    this.cleanupTimer = null;

    try {
      await this.ensureConnected();

      // Reset per-request state.
      this.currentAudioChunks = [];
      this.currentInputTranscript = "";
      this.currentAssistantText = "";

      const pcm = await convertAudioToPcm16(audioBuffer, mimeType);

      const result = await new Promise<AudioNoteResult>((resolve, reject) => {
        this.currentResolve = resolve;
        this.currentReject = reject;

        const timeoutMs = this.rtNotesCfg.responseTimeoutMs ?? 15_000;
        this.currentResponseTimeout = setTimeout(() => {
          this.rejectCurrentPending(
            new Error(`Realtime audio note response timed out after ${timeoutMs}ms`),
          );
        }, timeoutMs);

        // Stream PCM in 3200-byte chunks (100ms at 16kHz PCM16 mono).
        const CHUNK_BYTES = 3200;
        if (!this.bridgeSession) {
          reject(new Error("Bridge session was closed during PCM conversion"));
          return;
        }
        for (let offset = 0; offset < pcm.length; offset += CHUNK_BYTES) {
          this.bridgeSession.sendAudio(pcm.subarray(offset, offset + CHUNK_BYTES));
        }
      });

      return result;
    } catch (err) {
      this.pool.cleanup(this.key);
      throw err;
    } finally {
      if (!this.closed) this.resetTimer();
    }
  }

  private resolveCurrentPending(): void {
    clearTimeout(this.currentResponseTimeout ?? undefined);
    this.currentResponseTimeout = null;
    const resolve = this.currentResolve;
    this.currentResolve = null;
    this.currentReject = null;
    if (!resolve) return;
    resolve({
      inputTranscript: this.currentInputTranscript || undefined,
      replyText: this.currentAssistantText || undefined,
      replyAudio:
        this.currentAudioChunks.length > 0 ? Buffer.concat(this.currentAudioChunks) : undefined,
    });
  }

  private rejectCurrentPending(err: Error): void {
    clearTimeout(this.currentResponseTimeout ?? undefined);
    this.currentResponseTimeout = null;
    const reject = this.currentReject;
    this.currentResolve = null;
    this.currentReject = null;
    if (!reject) return;
    reject(err);
  }

  private resetTimer(): void {
    if (this.cleanupTimer !== null) clearTimeout(this.cleanupTimer);
    const ttlMs = this.rtNotesCfg.sessionTtlMs ?? 300_000;
    this.cleanupTimer = setTimeout(() => {
      this.pool.cleanup(this.key);
    }, ttlMs);
  }

  cleanup(): void {
    if (this.cleanupTimer !== null) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (this.currentResponseTimeout !== null) {
      clearTimeout(this.currentResponseTimeout);
      this.currentResponseTimeout = null;
    }
    this.closed = true;
    const stale = this.bridgeSession;
    this.bridgeSession = null;
    try {
      stale?.close();
    } catch {
      /* tearing down anyway */
    }
    this.rejectCurrentPending(new Error("Session cleaned up"));
  }
}

export class AudioNoteSessionPool {
  private sessions = new Map<string, AudioNoteSession>();

  async process(params: AudioNoteProcessParams): Promise<AudioNoteResult> {
    const { key, audioBuffer, mimeType, cfg } = params;
    const rtCfg = cfg.tools?.media?.audio?.realtimeNotes;
    if (!rtCfg?.enabled) {
      throw new Error("realtimeNotes is not enabled in config");
    }

    let session = this.sessions.get(key);
    if (!session) {
      // Enforce maxSessions cap.
      if (rtCfg.maxSessions !== undefined && this.sessions.size >= rtCfg.maxSessions) {
        throw new Error(`AudioNoteSessionPool: maxSessions cap (${rtCfg.maxSessions}) reached`);
      }
      session = new AudioNoteSession(this, key, cfg, rtCfg);
      this.sessions.set(key, session);
    }

    return session.queue.add(() => session!.processInternal(audioBuffer, mimeType));
  }

  cleanup(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;
    this.sessions.delete(key);
    session.cleanup();
  }

  closeAll(): void {
    for (const [key] of this.sessions) {
      this.cleanup(key);
    }
  }
}

let _pool: AudioNoteSessionPool | null = null;

export function getAudioNoteSessionPool(): AudioNoteSessionPool {
  if (!_pool) _pool = new AudioNoteSessionPool();
  return _pool;
}

/** Reset the module-level singleton. Intended for testing only. */
export function resetAudioNoteSessionPool(): void {
  _pool?.closeAll();
  _pool = null;
}

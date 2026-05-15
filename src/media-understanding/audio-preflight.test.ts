import { beforeEach, describe, expect, it, vi } from "vitest";
import { transcribeFirstAudio } from "./audio-preflight.js";

const runAudioTranscriptionMock = vi.hoisted(() => vi.fn());
const sendTranscriptEchoMock = vi.hoisted(() => vi.fn());
const getAudioNoteSessionPoolMock = vi.hoisted(() => vi.fn());
const fsReadFileMock = vi.hoisted(() => vi.fn());

vi.mock("./audio-transcription-runner.js", () => ({
  runAudioTranscription: (...args: unknown[]) => runAudioTranscriptionMock(...args),
}));

vi.mock("./echo-transcript.js", () => ({
  DEFAULT_ECHO_TRANSCRIPT_FORMAT: '📝 "{transcript}"',
  sendTranscriptEcho: (...args: unknown[]) => sendTranscriptEchoMock(...args),
}));

vi.mock("../talk/audio-note-session-pool.js", () => ({
  getAudioNoteSessionPool: (...args: unknown[]) => getAudioNoteSessionPoolMock(...args),
}));

vi.mock("node:fs/promises", () => ({
  readFile: (...args: unknown[]) => fsReadFileMock(...args),
}));

describe("transcribeFirstAudio", () => {
  beforeEach(() => {
    runAudioTranscriptionMock.mockReset();
    sendTranscriptEchoMock.mockReset();
    getAudioNoteSessionPoolMock.mockReset();
    fsReadFileMock.mockReset();
  });

  it("runs audio preflight in auto mode when audio config is absent", async () => {
    runAudioTranscriptionMock.mockResolvedValueOnce({
      transcript: "voice note transcript",
      attachments: [],
    });

    const transcript = await transcribeFirstAudio({
      ctx: {
        Body: "<media:audio>",
        MediaPath: "/tmp/voice.ogg",
        MediaType: "audio/ogg",
      },
      cfg: {},
    });

    expect(transcript).toBe("voice note transcript");
    expect(runAudioTranscriptionMock).toHaveBeenCalledTimes(1);
    expect(sendTranscriptEchoMock).not.toHaveBeenCalled();
  });

  it("skips audio preflight when audio config is explicitly disabled", async () => {
    const transcript = await transcribeFirstAudio({
      ctx: {
        Body: "<media:audio>",
        MediaPath: "/tmp/voice.ogg",
        MediaType: "audio/ogg",
      },
      cfg: {
        tools: {
          media: {
            audio: {
              enabled: false,
            },
          },
        },
      },
    });

    expect(transcript).toBeUndefined();
    expect(runAudioTranscriptionMock).not.toHaveBeenCalled();
    expect(sendTranscriptEchoMock).not.toHaveBeenCalled();
  });

  it("echoes the preflight transcript when echoTranscript is enabled", async () => {
    runAudioTranscriptionMock.mockResolvedValueOnce({
      transcript: "hello from dm audio",
      attachments: [],
    });

    const ctx = {
      Body: "<media:audio>",
      Provider: "telegram",
      OriginatingTo: "telegram:42",
      AccountId: "default",
      MediaPath: "/tmp/voice.ogg",
      MediaType: "audio/ogg",
    };
    const cfg = {
      tools: {
        media: {
          audio: {
            enabled: true,
            echoTranscript: true,
            echoFormat: "Heard: {transcript}",
          },
        },
      },
    };

    const transcript = await transcribeFirstAudio({ ctx, cfg });

    expect(transcript).toBe("hello from dm audio");
    expect(sendTranscriptEchoMock).toHaveBeenCalledOnce();
    expect(sendTranscriptEchoMock).toHaveBeenCalledWith({
      ctx,
      cfg,
      transcript: "hello from dm audio",
      format: "Heard: {transcript}",
    });
  });

  describe("realtimeNotes intercept", () => {
    const ctx = {
      Body: "<media:audio>",
      Provider: "telegram",
      OriginatingTo: "telegram:42",
      MediaPath: "/tmp/voice.ogg",
      MediaType: "audio/ogg",
    };

    const realtimeEnabledCfg = {
      tools: {
        media: {
          audio: {
            enabled: true,
            realtimeNotes: { enabled: true },
          },
        },
      },
    };

    it("skips realtime path and uses STT when realtimeNotes.enabled is false", async () => {
      runAudioTranscriptionMock.mockResolvedValueOnce({
        transcript: "stt transcript",
        attachments: [],
      });

      const transcript = await transcribeFirstAudio({
        ctx,
        cfg: {
          tools: {
            media: {
              audio: { enabled: true, realtimeNotes: { enabled: false } },
            },
          },
        },
      });

      expect(transcript).toBe("stt transcript");
      expect(runAudioTranscriptionMock).toHaveBeenCalledTimes(1);
      expect(getAudioNoteSessionPoolMock).not.toHaveBeenCalled();
    });

    it("returns realtime transcript and skips STT when realtime succeeds", async () => {
      const processMock = vi.fn().mockResolvedValueOnce({ inputTranscript: "realtime result" });
      getAudioNoteSessionPoolMock.mockReturnValueOnce({ process: processMock });
      fsReadFileMock.mockResolvedValueOnce(Buffer.from("audio data"));

      const transcript = await transcribeFirstAudio({ ctx, cfg: realtimeEnabledCfg });

      expect(transcript).toBe("realtime result");
      expect(runAudioTranscriptionMock).not.toHaveBeenCalled();
    });

    it("falls through to STT when realtime throws and fallbackToStt defaults to true", async () => {
      const processMock = vi.fn().mockRejectedValueOnce(new Error("realtime connection error"));
      getAudioNoteSessionPoolMock.mockReturnValueOnce({ process: processMock });
      fsReadFileMock.mockResolvedValueOnce(Buffer.from("audio data"));
      runAudioTranscriptionMock.mockResolvedValueOnce({
        transcript: "stt fallback",
        attachments: [],
      });

      const transcript = await transcribeFirstAudio({ ctx, cfg: realtimeEnabledCfg });

      expect(transcript).toBe("stt fallback");
      expect(runAudioTranscriptionMock).toHaveBeenCalledTimes(1);
    });

    it("propagates error when realtime throws and fallbackToStt is false", async () => {
      const err = new Error("realtime fatal");
      const processMock = vi.fn().mockRejectedValueOnce(err);
      getAudioNoteSessionPoolMock.mockReturnValueOnce({ process: processMock });
      fsReadFileMock.mockResolvedValueOnce(Buffer.from("audio data"));

      await expect(
        transcribeFirstAudio({
          ctx,
          cfg: {
            tools: {
              media: {
                audio: {
                  enabled: true,
                  realtimeNotes: { enabled: true, fallbackToStt: false },
                },
              },
            },
          },
        }),
      ).rejects.toThrow("realtime fatal");

      expect(runAudioTranscriptionMock).not.toHaveBeenCalled();
    });

    it("falls through to STT when firstAudio.path is undefined (URL-only attachment)", async () => {
      runAudioTranscriptionMock.mockResolvedValueOnce({
        transcript: "stt from url",
        attachments: [],
      });

      const transcript = await transcribeFirstAudio({
        ctx: {
          Body: "<media:audio>",
          MediaUrl: "https://example.com/voice.ogg",
          MediaType: "audio/ogg",
        },
        cfg: realtimeEnabledCfg,
      });

      expect(transcript).toBe("stt from url");
      expect(runAudioTranscriptionMock).toHaveBeenCalledTimes(1);
      // readFile must not be called since path is absent
      expect(fsReadFileMock).not.toHaveBeenCalled();
    });

    it("falls through to STT when realtime returns inputTranscript: undefined", async () => {
      const processMock = vi.fn().mockResolvedValueOnce({ inputTranscript: undefined });
      getAudioNoteSessionPoolMock.mockReturnValueOnce({ process: processMock });
      fsReadFileMock.mockResolvedValueOnce(Buffer.from("audio data"));
      runAudioTranscriptionMock.mockResolvedValueOnce({
        transcript: "stt after undefined",
        attachments: [],
      });

      const transcript = await transcribeFirstAudio({ ctx, cfg: realtimeEnabledCfg });

      expect(transcript).toBe("stt after undefined");
      expect(runAudioTranscriptionMock).toHaveBeenCalledTimes(1);
    });
  });
});

import * as fs from "node:fs/promises";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import type { MediaUnderstandingConfig } from "../config/types.tools.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { logWarn } from "../logger.js";
import { getAudioNoteSessionPool } from "../talk/audio-note-session-pool.js";
import type { ActiveMediaModel } from "./active-model.types.js";
import { isAudioAttachment } from "./attachments.js";
import { runAudioTranscription } from "./audio-transcription-runner.js";
import { DEFAULT_ECHO_TRANSCRIPT_FORMAT, sendTranscriptEcho } from "./echo-transcript.js";
import { normalizeMediaAttachments, resolveMediaAttachmentLocalRoots } from "./runner.js";
import type { MediaAttachment, MediaUnderstandingProvider } from "./types.js";

async function tryRealtimeNoteTranscription(params: {
  firstAudio: MediaAttachment;
  ctx: MsgContext;
  cfg: OpenClawConfig;
  realtimeNotesCfg: NonNullable<MediaUnderstandingConfig["realtimeNotes"]>;
}): Promise<string | undefined> {
  const { firstAudio, ctx, cfg } = params;
  if (!firstAudio.path) return undefined; // URL attachments: v2

  const audioBuffer = await fs.readFile(firstAudio.path);
  const mimeType = firstAudio.mime ?? "audio/ogg";

  const pool = getAudioNoteSessionPool();
  const sessionKey = `${ctx.Surface ?? ctx.Provider ?? "unknown"}:${ctx.OriginatingTo ?? ctx.To ?? "default"}`;

  const result = await pool.process({ key: sessionKey, audioBuffer, mimeType, cfg });
  return result.inputTranscript;
}

/**
 * Transcribes the first audio attachment BEFORE mention checking.
 * This allows voice notes to be processed in group chats with requireMention: true.
 * Returns the transcript or undefined if transcription fails or no audio is found.
 */
export async function transcribeFirstAudio(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  agentDir?: string;
  providers?: Record<string, MediaUnderstandingProvider>;
  activeModel?: ActiveMediaModel;
}): Promise<string | undefined> {
  const { ctx, cfg } = params;

  // Check if audio transcription is enabled in config
  const audioConfig = cfg.tools?.media?.audio;
  if (audioConfig?.enabled === false) {
    return undefined;
  }

  const attachments = normalizeMediaAttachments(ctx);
  if (!attachments || attachments.length === 0) {
    return undefined;
  }

  // Find first audio attachment
  const firstAudio = attachments.find(
    (att) => att && isAudioAttachment(att) && !att.alreadyTranscribed,
  );

  if (!firstAudio) {
    return undefined;
  }

  if (shouldLogVerbose()) {
    logVerbose(`audio-preflight: transcribing attachment ${firstAudio.index} for mention check`);
  }

  const realtimeNotesCfg = audioConfig?.realtimeNotes;
  if (realtimeNotesCfg?.enabled) {
    try {
      const realtimeTranscript = await tryRealtimeNoteTranscription({
        firstAudio,
        ctx,
        cfg,
        realtimeNotesCfg,
      });
      if (realtimeTranscript !== undefined) {
        if (audioConfig?.echoTranscript) {
          await sendTranscriptEcho({
            ctx,
            cfg,
            transcript: realtimeTranscript,
            format: audioConfig.echoFormat ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT,
          });
        }
        firstAudio.alreadyTranscribed = true;
        return realtimeTranscript;
      }
      // inputTranscript undefined → fall through to STT
    } catch (err) {
      if (!realtimeNotesCfg.fallbackToStt && realtimeNotesCfg.fallbackToStt !== undefined)
        throw err;
      // fallbackToStt defaults to true → fall through silently
      logWarn(`audio-preflight: realtime audio note failed, falling back to STT: ${String(err)}`);
    }
  }

  try {
    const { transcript } = await runAudioTranscription({
      ctx,
      cfg,
      attachments,
      agentDir: params.agentDir,
      providers: params.providers,
      activeModel: params.activeModel,
      localPathRoots: resolveMediaAttachmentLocalRoots({ cfg, ctx }),
    });
    if (!transcript) {
      return undefined;
    }

    if (audioConfig?.echoTranscript) {
      await sendTranscriptEcho({
        ctx,
        cfg,
        transcript,
        format: audioConfig.echoFormat ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT,
      });
    }

    // Mark this attachment as transcribed to avoid double-processing
    firstAudio.alreadyTranscribed = true;

    if (shouldLogVerbose()) {
      logVerbose(
        `audio-preflight: transcribed ${transcript.length} chars from attachment ${firstAudio.index}`,
      );
    }

    return transcript;
  } catch (err) {
    // Log but don't throw - let the message proceed with text-only mention check
    if (shouldLogVerbose()) {
      logVerbose(`audio-preflight: transcription failed: ${String(err)}`);
    }
    return undefined;
  }
}

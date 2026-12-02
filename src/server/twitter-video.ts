// A video on X goes up in X's own chunked upload: initialize, append each
// segment, finalize, then wait for X to process it. The action catalogue has an
// initialize action but no append or finalize, so every step here is one raw
// request to X's v2 API through the broker, which signs it with the org's X
// connection (the `media.write` scope; checked on the Clawnify org 2026-12-02).
//
// Segments go as JSON with base64 media, because the broker's raw request
// carries a JSON body and no multipart. It refuses a body over 4.5 MiB, and
// base64 grows the bytes by a third, so a segment is 3 MB.
//
// The media id belongs to the account that uploaded it, so the upload is made
// as the same account the tweet is. It expires after 24 hours, so this runs at
// publish time, not when the post is queued.

import { proxyRequest, type ExecResult } from "./credentials";
import { getUpload } from "./uploads";

export const SEGMENT_BYTES = 3_000_000;
// How long to wait for X to finish processing before failing the channel.
// A short clip took seconds; X tells us how long to wait between checks.
const PROCESSING_DEADLINE_MS = 120_000;

type Processing = { state?: string; check_after_secs?: number; error?: { message?: string } };

function body(r: ExecResult | null): { id?: string; processing_info?: Processing } {
  return ((r?.data as { data?: unknown } | null)?.data ?? {}) as { id?: string; processing_info?: Processing };
}

// The containers X's upload takes (its initialize action lists these four).
const X_VIDEO_TYPES = new Set(["video/mp4", "video/quicktime", "video/webm", "video/mp2t"]);
const BY_EXTENSION: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", ts: "video/mp2t" };

// The video's bytes and type. A file this app stored is read from its own
// bucket rather than fetched back through its public address.
async function readVideo(url: string): Promise<{ bytes: Uint8Array; type: string } | null> {
  const path = new URL(url).pathname;
  const key = /\/api\/uploads\/([^/]+)$/.exec(path)?.[1];
  const own = key ? await getUpload(decodeURIComponent(key)) : null;
  let bytes: Uint8Array;
  let type: string;
  if (own) {
    bytes = new Uint8Array(await new Response(own.data).arrayBuffer());
    type = own.contentType;
  } else {
    const res = await fetch(url);
    if (!res.ok) return null;
    bytes = new Uint8Array(await res.arrayBuffer());
    type = res.headers.get("content-type") || "";
  }
  type = type.split(";")[0].trim().toLowerCase();
  if (!X_VIDEO_TYPES.has(type)) type = BY_EXTENSION[/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""] ?? type;
  return { bytes, type };
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function uploadTwitterVideo(
  videoUrl: string,
  account?: string,
): Promise<{ mediaId: string } | { error: string }> {
  const video = await readVideo(videoUrl);
  if (!video) return { error: "Couldn't read the video to upload it to X." };
  if (!X_VIDEO_TYPES.has(video.type)) return { error: "X takes MP4, MOV or WebM video. Export the video as MP4 and attach it again." };
  const { bytes } = video;

  const init = await proxyRequest("twitter", {
    method: "POST",
    endpoint: "/2/media/upload/initialize",
    body: { media_type: video.type, total_bytes: bytes.length, media_category: "tweet_video" },
  }, account);
  if (!init) return { error: "Couldn't upload the video to X. Reconnect X in Clawnify." };
  const mediaId = body(init).id;
  if (!init.successful || !mediaId) return { error: `X video upload failed: ${init.error || "no media id returned"}` };

  for (let at = 0, segment = 0; at < bytes.length; at += SEGMENT_BYTES, segment++) {
    const r = await proxyRequest("twitter", {
      method: "POST",
      endpoint: `/2/media/upload/${mediaId}/append`,
      body: { media: base64(bytes.subarray(at, at + SEGMENT_BYTES)), segment_index: segment },
    }, account);
    if (!r?.successful) return { error: `X video upload failed at part ${segment + 1}: ${r?.error || "no answer"}` };
  }

  const fin = await proxyRequest("twitter", { method: "POST", endpoint: `/2/media/upload/${mediaId}/finalize` }, account);
  if (!fin?.successful) return { error: `X video upload failed to finish: ${fin?.error || "no answer"}` };

  // X processes a video after finalize; a tweet that attaches it before then is
  // refused. No processing_info means it is ready now.
  let info = body(fin).processing_info;
  const deadline = Date.now() + PROCESSING_DEADLINE_MS;
  while (info && info.state !== "succeeded") {
    if (info.state === "failed") {
      return { error: `X couldn't process the video: ${info.error?.message || "no reason given"}` };
    }
    if (Date.now() > deadline) return { error: "X is still processing the video. Retry this channel in a few minutes." };
    await sleep(Math.max(1, info.check_after_secs ?? 2) * 1000);
    const st = await proxyRequest("twitter", {
      method: "GET",
      endpoint: "/2/media/upload",
      parameters: [
        { name: "command", value: "STATUS", in: "query" },
        { name: "media_id", value: mediaId, in: "query" },
      ],
    }, account);
    if (!st?.successful) return { error: `Couldn't check the X video's processing: ${st?.error || "no answer"}` };
    info = body(st).processing_info;
  }
  return { mediaId };
}

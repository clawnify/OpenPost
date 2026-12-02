// Media that lives in another Clawnify app in the same workspace (a video
// rendered in OpenMotion, an image made in OpenDesign) is copied into this
// app's own uploads when a post is saved.
//
// Why a copy: the other app's link is members-only. It opens in a signed-in
// browser, so the composer can show it, but a social platform fetching it at
// publish time gets the sign-in wall, and so does this app's own server when
// it stages a file for an upload call. This app's uploads are public by design
// (clawnify.json public_routes), because the platforms fetch from them.
//
// The copy goes app to app through the platform's proxy with the org token
// every app is given, so it needs nobody signed in, and it happens once, when
// the post is saved, not on every view or publish. A link that is already
// ours, or not on Clawnify at all, is left exactly as it was given.

import { putUpload, uploadsEnabled, makeKey } from "./uploads";
import { mediaTypeFromMime, type MediaItem } from "../shared/media";
import { MAX_VIDEO_BYTES } from "../shared/platforms";

const APP_HOST = /^([a-z0-9][a-z0-9-]*)\.apps\.clawnify\.com$/;
const API = "https://api.clawnify.com/v1/apps/by-slug";

export class AppFileError extends Error {}

// The slug of a link to another app in the workspace, or null when the link is
// this app's own or is not a Clawnify app link at all.
export function otherAppSlug(url: string, ownOrigin: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const m = u.hostname.match(APP_HOST);
  if (!m) return null;
  let own = "";
  try {
    own = new URL(ownOrigin).hostname;
  } catch {}
  return u.hostname === own ? null : m[1];
}

export async function importAppFiles(
  items: MediaItem[],
  env: { CLAWNIFY_TOKEN?: string },
  ownOrigin: string,
): Promise<MediaItem[]> {
  const out: MediaItem[] = [];
  for (const item of items) {
    const slug = otherAppSlug(item.url, ownOrigin);
    out.push(slug ? await importOne(item, slug, env, ownOrigin) : item);
  }
  return out;
}

const tooBig = (where: string) =>
  new AppFileError(`Couldn't copy ${where}: videos are limited to ${Math.round(MAX_VIDEO_BYTES / (1024 * 1024))} MB.`);

async function importOne(
  item: MediaItem,
  slug: string,
  env: { CLAWNIFY_TOKEN?: string },
  ownOrigin: string,
): Promise<MediaItem> {
  const where = `the file from ${slug}`;
  if (!env.CLAWNIFY_TOKEN) {
    throw new AppFileError(`Couldn't copy ${where}: this app isn't running on Clawnify, so it can't read another app's files. Upload the file instead.`);
  }
  if (!uploadsEnabled()) {
    throw new AppFileError(`Couldn't copy ${where}: uploads aren't switched on for this app.`);
  }

  const u = new URL(item.url);
  const res = await fetch(`${API}/${slug}/proxy${u.pathname}${u.search}`, {
    headers: { Authorization: `Bearer ${env.CLAWNIFY_TOKEN}` },
  });
  if (!res.ok || !res.body) {
    // 404 covers both "no such file" and "no such app in this workspace": the
    // platform answers an app from another workspace exactly like a missing one.
    throw new AppFileError(`Couldn't copy ${where}: it answered ${res.status}. Check the link opens in your browser.`);
  }

  const contentType = (res.headers.get("Content-Type") || "").split(";")[0].trim();
  const type = mediaTypeFromMime(contentType);
  if (!type) {
    await res.body.cancel();
    throw new AppFileError(`Couldn't copy ${where}: it isn't an image or a video (${contentType || "no type"}).`);
  }

  const length = Number(res.headers.get("Content-Length"));
  if (type === "video" && length > MAX_VIDEO_BYTES) {
    await res.body.cancel();
    throw tooBig(where);
  }

  // R2 takes a stream only when its length is known up front. With a length
  // the bytes stream through; without one they are read whole, then capped.
  let body: ReadableStream | ArrayBuffer = res.body;
  if (!(length > 0)) {
    body = await res.arrayBuffer();
    if (type === "video" && body.byteLength > MAX_VIDEO_BYTES) throw tooBig(where);
  }

  const name = decodeURIComponent(u.pathname.split("/").pop() || type);
  const key = makeKey(name);
  await putUpload(key, body, contentType);
  return { url: `${ownOrigin}/api/uploads/${key}`, type };
}

import { createApp } from "@clawnify/app";
import { query, get, run } from "./db";
import { initCredentials, executeTool, getCredentials, stageFile, listConnections } from "./credentials";
import type { CredentialServiceBinding, StagedFile } from "./credentials";
import { publishToBluesky, blueskyProfile, type BlueskyCreds } from "./bluesky";
import { scheduleDelivery, cancelDelivery, verifyDelivery } from "./queue";
import { initUploads, uploadsEnabled, putUpload, getUpload, makeKey } from "./uploads";
import { mediaError, MAX_VIDEO_BYTES, PLATFORM_LABELS, MULTI_ACCOUNT_PLATFORMS } from "../shared/platforms";
import { splitMedia, toMediaItem, mediaTypeFromMime, type MediaItem } from "../shared/media";
import { awaitPublish, tiktokPostUrl } from "./tiktok";
import { pollOutcome, type PublishOutcome } from "./confirm";
import { listLinkedInPages, linkedInPage } from "./linkedin";
import { importAppFiles, AppFileError } from "./app-files";

type Env = {
  Bindings: {
    DB: D1Database;
    // R2 bucket for uploaded post images (clawnify.json app.storage: true)
    UPLOADS?: R2Bucket;
    // Service binding (production — injected by Clawnify builder)
    CREDENTIALS?: CredentialServiceBinding;
    // App owner's org ID (injected by builder as env var)
    CLAWNIFY_ORG_ID?: string;
    // Managed-service token (injected by Clawnify builder) — authorizes the
    // queue service that fires scheduled posts.
    CLAWNIFY_TOKEN?: string;
  };
};

interface PublishResult {
  channelId: number;
  channel: string;
  platform: string;
  success: boolean;
  // Handed to the platform, which hasn't said whether it went live yet. Not a
  // success and not a failure: the row stays `pending` so nothing re-sends it
  // (a re-send would double-post) and the next delivery re-checks instead.
  // Only the platforms that publish asynchronously produce this: TikTok, and
  // Facebook video (see CONFIRMERS).
  pending?: boolean;
  error?: string;
  ref?: string;   // platform post id (Postiz: releaseId)
  url?: string;   // link to the live post (Postiz: releaseURL)
}

// Publish one post to every channel assigned to it, then update its status.
// Shared by the manual publish endpoint and the scheduled /internal/publish
// delivery. Every platform publishes via Composio execute (executeTool) —
// Composio holds the real token server-side and permanently redacts raw tokens
// since the May 2026 incident, so no raw-token path is usable.
async function publishPost(
  id: number,
  // Where to send the follow-up when a platform takes the post but doesn't
  // finish it while we wait. Optional: without it (and without a
  // CLAWNIFY_TOKEN) publishing still works, the unconfirmed channel just waits
  // for the next delivery instead of arranging its own.
  recheck?: { env: Env["Bindings"]; origin: string },
  // "deliver" sends every channel that hasn't gone out: the scheduled delivery
  // and the author's Publish / Retry. "recheck" only asks the platforms about
  // channels they accepted but never confirmed, and touches nothing else — it is
  // what the queued follow-up runs, and the author may have edited, rescheduled
  // or added channels since the post first went out.
  mode: "deliver" | "recheck" = "deliver",
): Promise<{ published: boolean; results: PublishResult[] } | null> {
  const post = await get<any>("SELECT * FROM posts WHERE id = ?", [id]);
  if (!post) return null;

  // channel_content is this channel's own version of the text; NULL means it
  // inherits the shared draft (posts.content). The pc.* delivery columns come
  // along because this function is re-entrant: it must know which channels are
  // already live before it sends anything.
  const channels = await query<any>(
    `SELECT c.*,
            pc.content AS channel_content,
            pc.status AS delivery_status,
            pc.ref AS delivery_ref,
            pc.url AS delivery_url,
            pc.attempts AS delivery_attempts
     FROM channels c
     JOIN post_channels pc ON pc.channel_id = c.id
     WHERE pc.post_id = ?`,
    [id],
  );
  // Every attachment, in the order the composer shows them, images and video
  // alike. Each platform decides what it can carry (see mediaError) — none of
  // them silently gets a subset, and none of them silently gets none.
  const media = (await query<any>("SELECT * FROM media WHERE post_id = ? ORDER BY id ASC", [id]))
    .map((m: any) => toMediaItem({ url: m.url, type: m.type }))
    .filter((m): m is MediaItem => m !== null);

  // A post is publishable when at least one channel has text to send: the
  // shared draft, or its own override. Overriding every channel and clearing
  // the shared draft is a legitimate post, not an empty one.
  if (!channels.some((ch: any) => channelContent(ch, post.content).trim())) return null;

  const results: PublishResult[] = [];
  for (const channel of channels) {
    const base = {
      channelId: channel.id as number,
      channel: channel.name as string,
      platform: channel.platform as string,
    };

    // Already live. Report it as delivered — with the link it got the first
    // time — and send nothing. This is what makes the whole function safe to
    // run twice: the queue delivers at least once, so a redelivery (or a user
    // retrying a partial post) re-enters here with some channels already
    // published, and a tweet cannot be un-posted.
    if (channel.delivery_status === "published") {
      results.push({ ...base, success: true, ref: channel.delivery_ref ?? undefined, url: channel.delivery_url ?? undefined });
      continue;
    }

    // A re-check leaves alone every channel that isn't waiting on a platform's
    // verdict: a failed one waits for the author's Retry, and a new or
    // rescheduled one waits for its own delivery.
    if (mode === "recheck" && !(channel.delivery_status === "pending" && channel.delivery_ref)) continue;

    // Claim the channel before sending: bump attempts only if it still holds
    // the value we read. Two deliveries racing each other both read the same
    // attempts, both try the swap, and exactly one wins — the loser skips
    // rather than posting a duplicate. Using the existing attempts counter (a
    // column that was written but never read) rather than a "sending" status
    // means a crashed run leaves no wedged row: the status is still
    // pending/failed, so the next retry simply claims it again.
    //
    // What this cannot cover: a crash after the platform accepted the post but
    // before the result was written. Only a platform-side idempotency key
    // could, and none of these APIs offers one.
    const claim = await run(
      `UPDATE post_channels SET attempts = attempts + 1
        WHERE post_id = ? AND channel_id = ? AND status != 'published' AND attempts = ?`,
      [id, channel.id, channel.delivery_attempts ?? 0],
    );
    if (claim.changes !== 1) continue;

    // Accepted by the platform on an earlier delivery but never confirmed (a
    // pending row that already carries a ref). Ask what became of it instead of
    // sending again — a second upload is a second post (TikTok's docs say it
    // outright), and only the platforms in CONFIRMERS produce such a row.
    const checked = await recheckChannel(channel, base);
    if (!checked && mode === "recheck") continue;
    const r = checked ?? (await publishToChannel(channel, channelContent(channel, post.content), media, !!post.ai_generated));
    // Persist this channel's delivery outcome on its post_channels row.
    // attempts was already incremented by the claim above. `pending` is a third
    // outcome, not a failure: the platform has the post and hasn't ruled on it,
    // so the row must neither claim delivery nor invite a re-send.
    await run(
      `UPDATE post_channels
         SET status = ?, ref = ?, url = ?, error = ?,
             published_at = CASE WHEN ? THEN datetime('now') ELSE published_at END
       WHERE post_id = ? AND channel_id = ?`,
      [
        r.success ? "published" : r.pending ? "pending" : "failed",
        r.ref ?? null,
        r.url ?? null,
        r.error ?? null,
        r.success ? 1 : 0,
        id,
        r.channelId,
      ],
    );
    results.push(r);
  }

  // Roll the post's status up from what the table now says, not from this
  // run's results: a retry only touches the channels that had not gone out,
  // and a concurrent delivery may have settled the rest. Re-reading is the
  // only view that covers both.
  const states = await query<any>("SELECT status, ref, attempts FROM post_channels WHERE post_id = ?", [id]);
  const delivered = states.filter((s: any) => s.status === "published").length;
  // Two different pending rows. One carries a ref: the platform has the post
  // and hasn't ruled on it (see CONFIRMERS). One doesn't: nothing has been
  // sent, so another delivery is holding it.
  const unconfirmed = states.filter((s: any) => s.status === "pending" && s.ref);
  const awaiting = unconfirmed.length;
  const inFlight = states.filter((s: any) => s.status === "pending" && !s.ref).length;
  const rollup =
    delivered === states.length ? "published"
    // Something has left the building — delivered, or handed to a platform that
    // hasn't finished. Either way the post isn't fully out, and `partial` is
    // what puts the retry back in the author's hands. A retry re-checks an
    // unconfirmed channel rather than re-sending it (see recheckChannel).
    : delivered > 0 || awaiting > 0 ? "partial"
    // Nothing sent, but something is still pending: another delivery holds it.
    // Don't call the post failed on its behalf.
    : inFlight > 0 ? (post.status as string)
    : "failed";
  await run(
    `UPDATE posts
       SET status = ?,
           published_at = CASE WHEN ? THEN datetime('now') ELSE published_at END,
           updated_at = datetime('now')
     WHERE id = ?`,
    [rollup, delivered > 0 ? 1 : 0, id],
  );

  // Something is still unconfirmed: come back to it. Nobody is watching this
  // request by then, so the follow-up is a queued delivery, not work held open
  // past the response — a Worker's waitUntil budget is 30s and its promises are
  // dropped at the end of it, which is neither long enough for a video nor
  // durable enough to rely on.
  if (awaiting && recheck) {
    await scheduleRecheck(recheck.env, recheck.origin, id, Math.max(...unconfirmed.map((s: any) => Number(s.attempts) || 1)));
  }
  return { published: delivered > 0, results };
}

// How long to wait before asking the platform again, indexed by how many
// deliveries this post has already had. Widening gaps: a video that needs a
// minute is the common case, one still unresolved after half an hour is a
// stuck one, and there is no point hammering either. The ladder runs out after
// roughly an hour — past that the post keeps its unconfirmed row and the
// author's retry button, rather than this rescheduling itself forever.
//
// It normally ends long before the ladder does: once TikTok forgets a
// publish_id the status call answers invalid_publish_id, which is terminal (see
// tiktok.ts), so the row settles on its own.
const RECHECK_DELAYS_S = [60, 120, 300, 900, 1800];

// Queue one follow-up to this app's own /internal/publish, marked as a
// re-check. The mark matters: an unmarked delivery is a full publish, which
// sends every channel that hasn't gone out and clears posts.queue_job_id — right
// for the scheduled delivery, wrong an hour later, when the author may have
// rescheduled the post or added channels to it.
//
// No-op without a CLAWNIFY_TOKEN (local dev, and any self-hosted deploy without
// the managed queue). That is why the in-request poll in tiktok.ts still exists:
// it is the confirmation those deployments get.
async function scheduleRecheck(env: Env["Bindings"], origin: string, postId: number, tries: number): Promise<void> {
  const token = env.CLAWNIFY_TOKEN;
  const delay = RECHECK_DELAYS_S[tries - 1];
  if (!token || delay === undefined) return;
  // Deliberately not stored on posts.queue_job_id: that column tracks the
  // post's scheduled publish, so overwriting it here would make editing the
  // post cancel the wrong job. This one is fire-and-forget — the worst a stray
  // delivery can do is re-check a channel that already settled.
  await scheduleDelivery({
    token,
    origin,
    postId,
    runAt: new Date(Date.now() + delay * 1000).toISOString(),
    recheck: true,
  });
}

// Re-check a delivery the platform accepted but never confirmed, rather than
// sending it a second time. Returns null when there is nothing to re-check —
// the ordinary case — and the caller publishes normally.
//
// Only a platform in CONFIRMERS writes a pending row with a ref. A pending row
// on any other platform is one that was never sent, so it falls through to a
// real publish.
//
// When the follow-up ladder has run out and the platform still hasn't ruled,
// the row stops being pending and becomes a failure that says so. Left pending,
// the author's retry would only ever re-check it, and a post the platform
// silently dropped could never be sent again.
async function recheckChannel(channel: any, base: { channelId: number; channel: string; platform: string }): Promise<PublishResult | null> {
  if (channel.delivery_status !== "pending" || !channel.delivery_ref) return null;
  const confirm = CONFIRMERS[channel.platform];
  if (!confirm) return null;
  // Asked as the account that made the post. If that account has since been
  // disconnected there is no one to ask, so it stays pending and the follow-up
  // ladder decides, rather than asking the default account about a post it
  // never made.
  const who = await channelAccount(channel);
  const r: Settled =
    "error" in who
      ? { success: false, pending: true, ref: channel.delivery_ref as string, error: who.error }
      : await confirm(channel, channel.delivery_ref as string, who.account);
  // The claim has already bumped attempts, so this delivery is attempt n+1.
  const tries = (Number(channel.delivery_attempts) || 0) + 1;
  if (r.pending && tries > RECHECK_DELAYS_S.length) {
    const label = channel.platform === "tiktok" ? "TikTok" : "Facebook";
    return {
      ...base,
      ...r,
      pending: false,
      error: `${label} never confirmed this post. Check the account before retrying — a retry uploads it again.`,
    };
  }
  return { ...base, ...r };
}

// The text this channel actually publishes: its own version when it has one,
// otherwise the post's shared draft. The single place the two are resolved, so
// publishing, previews and the API can never disagree about which text wins.
function channelContent(channel: any, shared: string | null | undefined): string {
  const own = channel.channel_content as string | null | undefined;
  return (own ?? shared ?? "") as string;
}

async function publishToChannel(channel: any, content: string, media: MediaItem[], aiGenerated = false): Promise<PublishResult> {
  const base = { channelId: channel.id as number, channel: channel.name as string, platform: channel.platform as string };
  const { imageUrls, videoUrl } = splitMedia(media);

  // Only reachable when the shared draft is empty and this channel wasn't
  // given its own text — the other channels still go out.
  if (!content.trim()) {
    return { ...base, success: false, error: "No content for this channel. Write a shared draft, or customize this channel." };
  }

  // Media this platform can't carry — too many images, a video it has no call
  // for, or a mix no platform takes — fails the channel rather than posting a
  // truncated set. Sending less than the user attached, silently, is the bug the
  // whole media path exists to avoid, and the per-channel delivery model means
  // the other channels still go out.
  const rejected = mediaError(channel.platform, media);
  if (rejected) return { ...base, success: false, error: rejected };

  // The connected account this channel publishes as, named on every call made
  // for it. Undefined is the org's default connection.
  const who = await channelAccount(channel);
  if ("error" in who) return { ...base, success: false, error: who.error };
  const account = who.account;

  switch (channel.platform) {
    case "twitter": {
      // Composio execute (raw tokens are permanently redacted post-incident).
      // Images are separate calls first: stage each with the broker, hand the
      // descriptor to TWITTER_UPLOAD_MEDIA, then attach every media id it mints.
      let mediaIds: string[] | undefined;
      if (imageUrls.length) {
        const ids: string[] = [];
        for (const url of imageUrls) {
          const up = await uploadTwitterMedia(url, account);
          if ("error" in up) return { ...base, success: false, error: up.error };
          ids.push(up.mediaId);
        }
        mediaIds = ids;
      }
      const r = await executeTool("twitter", "TWITTER_CREATION_OF_A_POST", {
        text: content,
        ...(mediaIds ? { media_media_ids: mediaIds } : {}),
      }, account);
      if (!r) return { ...base, success: false, error: "No Twitter credentials. Connect Twitter in Clawnify." };
      const ref = (r.data as { data?: { id?: string } } | null)?.data?.id;
      const url = ref ? `https://x.com/i/status/${ref}` : undefined;
      return { ...base, success: !!r.successful, error: r.successful ? undefined : (r.error || "Tweet failed"), ref, url };
    }
    case "linkedin": {
      // Composio permanently redacts raw tokens (May 2026 incident), so post
      // via Composio execute — it holds the real token server-side.
      let author: string;
      if (channel.linkedin_organization_id) {
        const page = await linkedInPage(channel.linkedin_organization_id, account);
        if ("error" in page) return { ...base, success: false, error: page.error };
        author = `urn:li:organization:${page.id}`;
      } else {
        const me = await executeTool("linkedin", "LINKEDIN_GET_MY_INFO", {}, account);
        if (!me?.successful) return { ...base, success: false, error: me?.error || "LinkedIn not connected" };
        const id = (me.data as { id?: string } | null)?.id;
        if (!id) return { ...base, success: false, error: "could not resolve LinkedIn member id" };
        author = `urn:li:person:${id}`;
      }
      // Video: LinkedIn pulls the file from its public URL (uploads are a
      // public route) and the upload returns once LinkedIn has processed it,
      // then a second call publishes it. Both actions are member-owned, so a
      // company Page can't take a video yet.
      if (videoUrl) {
        if (channel.linkedin_organization_id) {
          return { ...base, success: false, error: "LinkedIn video posts go to a personal profile only for now. Post the video from a profile channel, or remove it for the company Page." };
        }
        const up = await executeTool("linkedin", "LINKEDIN_UPLOAD_VIDEO", { video_url: videoUrl }, account);
        if (!up) return { ...base, success: false, error: "No LinkedIn credentials. Connect LinkedIn in Clawnify." };
        if (!up.successful) return { ...base, success: false, error: `LinkedIn video upload failed: ${up.error || "unknown error"}` };
        const videoUrn = findUrn(up.data, /urn:li:video:[A-Za-z0-9_-]+/);
        if (!videoUrn) return { ...base, success: false, error: "LinkedIn took the video but returned no video id, so it wasn't posted. Try again." };
        const r = await executeTool("linkedin", "LINKEDIN_CREATE_VIDEO_POST", {
          video_urn: videoUrn,
          commentary: content,
          visibility: "PUBLIC",
        }, account);
        const ref = findUrn(r?.data, /urn:li:(?:share|ugcPost):\d+/) ?? (r?.data as { x_restli_id?: string } | null)?.x_restli_id;
        const url = ref ? `https://www.linkedin.com/feed/update/${ref}` : undefined;
        return { ...base, success: !!r?.successful, error: r?.successful ? undefined : (r?.error || "LinkedIn video post failed"), ref, url };
      }
      // LinkedIn's action uploads the images itself, but only from files
      // staged through the broker — a URL in `images` is not a shape it takes.
      // The action carries 1-20 of them; slide order follows this array.
      let images: StagedFile[] | undefined;
      if (imageUrls.length) {
        const staged: StagedFile[] = [];
        for (const url of imageUrls) {
          const s = await stageFile("linkedin", "LINKEDIN_CREATE_LINKED_IN_POST", url);
          // No staging available at all: off-platform, or a runtime older than
          // the broker's stageFile. Either way the image cannot go out, and the
          // channel fails rather than quietly posting the text on its own.
          if (!s) return { ...base, success: false, error: "Couldn't upload the images to LinkedIn. Reconnect LinkedIn in Clawnify." };
          if (!s.descriptor) return { ...base, success: false, error: `LinkedIn image upload failed: ${s.error}` };
          staged.push(s.descriptor);
        }
        images = staged;
      }
      const r = await executeTool("linkedin", "LINKEDIN_CREATE_LINKED_IN_POST", {
        author,
        commentary: content,
        visibility: "PUBLIC",
        lifecycleState: "PUBLISHED",
        ...(images ? { images } : {}),
      }, account);
      const ref = (r?.data as { x_restli_id?: string } | null)?.x_restli_id;
      const url = ref ? `https://www.linkedin.com/feed/update/${ref}` : undefined;
      return { ...base, success: !!r?.successful, error: r?.successful ? undefined : (r?.error || "LinkedIn post failed"), ref, url };
    }
    case "instagram": {
      // Composio execute, two-step: create media container → publish it.
      // IG requires a Business account, an image, and the IG Business Account
      // ID (resolved from the connection, see resolveInstagramAccount).
      //
      // One image is a plain container; two or more is a carousel, which takes
      // its children as URLs directly (no per-child container round-trip). Both
      // publish through the same media_publish call.
      //
      // INSTAGRAM_CREATE_MEDIA_CONTAINER / INSTAGRAM_CREATE_POST — what this
      // used to call — are both marked deprecated in Composio's catalogue, and
      // the carousel container has no deprecated publish partner anyway.
      if (!imageUrls.length) return { ...base, success: false, error: "Instagram requires an image." };
      const ig = await resolveInstagramAccount(channel, account);
      if ("error" in ig) return { ...base, success: false, error: ig.error };
      const igUserId = ig.id;
      const container =
        imageUrls.length === 1
          ? await executeTool("instagram", "INSTAGRAM_POST_IG_USER_MEDIA", {
              ig_user_id: igUserId,
              image_url: imageUrls[0],
              caption: content,
            }, account)
          : await executeTool("instagram", "INSTAGRAM_CREATE_CAROUSEL_CONTAINER", {
              ig_user_id: igUserId,
              child_image_urls: imageUrls,
              caption: content,
            }, account);
      if (!container) return { ...base, success: false, error: "No Instagram credentials. Connect Instagram in Clawnify." };
      if (!container.successful) return { ...base, success: false, error: container.error || "Instagram container failed" };
      const creationId = (container.data as { id?: string } | null)?.id;
      if (!creationId) return { ...base, success: false, error: "Instagram: no creation_id returned" };
      const pub = await executeTool("instagram", "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH", {
        ig_user_id: igUserId,
        creation_id: creationId,
      }, account);
      const ref = (pub?.data as { id?: string } | null)?.id;
      return { ...base, success: !!pub?.successful, error: pub?.successful ? undefined : (pub?.error || "Instagram publish failed"), ref };
    }
    case "tiktok": {
      // Video: upload the bytes, then let the same call publish them.
      //
      // Not TIKTOK_PUBLISH_VIDEO, which is the URL-pull sibling and would be
      // one call instead of two: TikTok only pulls from a domain verified in
      // the developer portal that owns the app, and this app's own hostname is
      // not one, so it answers 403. Uploading the bytes sidesteps verification
      // — at the cost of the broker's own staging ceiling (10 MB), which comes
      // back as the staging error below rather than as a TikTok rejection.
      if (videoUrl) {
        const staged = await stageFile("tiktok", "TIKTOK_UPLOAD_VIDEO", videoUrl);
        if (!staged) return { ...base, success: false, error: "Couldn't upload the video to TikTok. Reconnect TikTok in Clawnify." };
        if (!staged.descriptor) return { ...base, success: false, error: `TikTok video upload failed: ${staged.error}` };
        const up = await executeTool("tiktok", "TIKTOK_UPLOAD_VIDEO", {
          file_to_upload: staged.descriptor,
          caption: content.slice(0, 2200),
          privacy_level: "PUBLIC_TO_EVERYONE",
          publish: true,
          // TikTok's own "AI-generated content" label. TIKTOK_POST_PHOTO has
          // no such field, so a photo post goes out unlabelled.
          is_aigc: aiGenerated,
        }, account);
        if (!up) return { ...base, success: false, error: "No TikTok credentials. Connect TikTok in Clawnify." };
        const d = ((up.data as any)?.data ?? up.data ?? {}) as { publish_id?: string; published?: boolean };
        if (!up.successful) return { ...base, success: false, error: tiktokError(up.error, up.data) };
        // `published` says whether the publish step was attempted at all — not
        // whether TikTok finished it. False means the bytes went to the inbox
        // instead: a draft in the creator's app, not a post on their profile.
        if (!d.published) {
          return { ...base, success: false, ref: d.publish_id,
            error: "TikTok took the video but didn't publish it — it's waiting as a draft in the TikTok app." };
        }
        return { ...base, ...(await settleTikTok(channel, d.publish_id, account)) };
      }

      // Photos: single-step post (TikTok Content Posting API). photo_images
      // carries the whole set (1-35); the first is the cover.
      if (!imageUrls.length) return { ...base, success: false, error: "TikTok requires an image or a video." };
      const r = await executeTool("tiktok", "TIKTOK_POST_PHOTO", {
        post_mode: "DIRECT_POST",
        photo_images: imageUrls,
        photo_cover_index: 0,
        title: content.slice(0, 90),
        description: content,
        privacy_level: "PUBLIC_TO_EVERYONE",
      }, account);
      if (!r) return { ...base, success: false, error: "No TikTok credentials. Connect TikTok in Clawnify." };
      const d = (r.data as any)?.data || (r.data as any) || {};
      const ref = d.publish_id as string | undefined;
      if (!r.successful) return { ...base, success: false, error: tiktokError(r.error, r.data), ref };
      // A photo post is asynchronous for the same reason a video is: TikTok
      // accepted the job, moderation still has to pass it.
      return { ...base, ...(await settleTikTok(channel, ref, account)) };
    }
    case "facebook": {
      // Composio execute against the Graph API. Facebook only lets apps publish
      // as a Page (the personal feed is closed), so the channel carries the
      // Page ID in platform_account_id — picked from the connected account's
      // Pages on the channel form. Photo posts go through /photos, text-only
      // through /feed (Postiz's facebook.provider.ts splits the same way).
      const pageId = accountId(channel);
      if (!pageId) return { ...base, success: false, error: "Facebook channel has no Page selected." };
      // Video is its own Graph endpoint (/videos, not /feed or /photos) and
      // takes the file by URL, so nothing is staged: Facebook fetches it from
      // this app's own public /api/uploads route.
      if (videoUrl) {
        const v = await executeTool("facebook", "FACEBOOK_CREATE_VIDEO_POST", {
          page_id: pageId,
          file_url: videoUrl,
          description: content,
          published: true,
        });
        if (!v) return { ...base, success: false, error: "No Facebook credentials. Connect Facebook in Clawnify." };
        if (!v.successful) return { ...base, success: false, error: v.error || "Facebook video post failed" };
        const vd = (((v.data as any)?.response_data ?? v.data) || {}) as { id?: string };
        // Accepted is not posted: Facebook still has to fetch the file from
        // file_url and encode it, and either can fail after this returns.
        return { ...base, ...(await settleFacebookVideo(channel, vd.id)) };
      }
      // Several photos need the unpublished-upload + attached_media dance;
      // FACEBOOK_CREATE_MULTI_PHOTO_POST does the whole thing in one call and
      // fails the post outright if any upload fails, so a partial set never
      // ships. One photo keeps the plain photo post.
      const r =
        imageUrls.length > 1
          ? await executeTool("facebook", "FACEBOOK_CREATE_MULTI_PHOTO_POST", {
              page_id: pageId,
              photo_urls: imageUrls,
              message: content,
            })
          : imageUrls.length === 1
            ? await executeTool("facebook", "FACEBOOK_CREATE_PHOTO_POST", {
                page_id: pageId,
                url: imageUrls[0],
                message: content,
                published: true,
              })
            : await executeTool("facebook", "FACEBOOK_CREATE_POST", {
                page_id: pageId,
                message: content,
                published: true,
              });
      if (!r) return { ...base, success: false, error: "No Facebook credentials. Connect Facebook in Clawnify." };
      // Composio wraps the raw Graph response as data.response_data. /feed
      // returns { id: "<page>_<post>" }; /photos returns { id: <photo>,
      // post_id: "<page>_<post>" } — the post id is the one that has a
      // permalink. The multi-photo action is Composio-authored and returns a
      // typed { post_id } with no response_data wrapper, which the same
      // `response_data ?? data` then `post_id || id` read already covers.
      const d = (((r.data as any)?.response_data ?? r.data) || {}) as { id?: string; post_id?: string };
      const ref = d.post_id || d.id;
      const url = ref ? facebookPostUrl(ref) : undefined;
      return { ...base, success: !!r.successful, error: r.successful ? undefined : (r.error || "Facebook post failed"), ref, url };
    }
    case "bluesky": {
      // Own-tier (AT Protocol app password), not Composio: the three-field
      // credential comes from the broker via getCredentials, and posting is a
      // raw XRPC call (see bluesky.ts). Handle + PDS host live on the vaulted
      // credential, so there is one Bluesky account per org — same as the
      // OAuth channels above.
      const creds = await resolveBlueskyCreds();
      if (!creds) return { ...base, success: false, error: "No Bluesky credentials. Connect Bluesky in Clawnify." };
      const r = await publishToBluesky(creds, content, imageUrls);
      return { ...base, success: r.success, error: r.error, ref: r.ref, url: r.url };
    }
    default:
      // Backstop for a channel whose platform has no case above (a legacy row,
      // a hand-edited DB). The picker only offers PUBLISHABLE_PLATFORMS
      // (src/client/types.ts), which must match the cases here — keep the two
      // in sync when adding a platform.
      return { ...base, success: false, error: `Publishing to ${channel.platform} not yet supported` };
  }
}

// Stage an image with the broker, then turn it into an X media id.
//
// X's own upload endpoint isn't in Composio's Twitter catalogue as a URL call:
// TWITTER_UPLOAD_MEDIA takes a file staged through the broker,
// and returns a media id good for 24h (X returns expires_after_secs: 86400).
// Longer than a publish, shorter than a schedule — so this runs at publish
// time, not when the post is queued.
//
// A failure here fails the whole channel rather than posting text-only. Sending
// the user's post without the image they attached, silently, is the bug this
// path exists to close (bluesky.ts takes the same stance on an oversized blob).
// The media id belongs to the account that uploaded it, so the upload is made
// as the same account the tweet is.
async function uploadTwitterMedia(imageUrl: string, account?: string): Promise<{ mediaId: string } | { error: string }> {
  const staged = await stageFile("twitter", "TWITTER_UPLOAD_MEDIA", imageUrl);
  // No staging available at all: off-platform, or a runtime older than the
  // broker's stageFile. Don't borrow the "no credentials" wording — that names
  // a cause this branch hasn't checked.
  if (!staged) return { error: "Couldn't upload the image to X. Reconnect X in Clawnify." };
  if (!staged.descriptor) return { error: `X image upload failed: ${staged.error}` };

  const r = await executeTool("twitter", "TWITTER_UPLOAD_MEDIA", {
    media: staged.descriptor,
    media_category: "tweet_image",
  }, account);
  if (!r) return { error: "No Twitter credentials. Connect Twitter in Clawnify." };
  const mediaId = (r.data as { data?: { id?: string } } | null)?.data?.id;
  if (!r.successful || !mediaId) return { error: `X image upload failed: ${r.error || "no media id returned"}` };
  return { mediaId };
}

// TikTok rejects PUBLIC_TO_EVERYONE (rather than silently downgrading it) from
// apps TikTok hasn't audited yet, and from personal accounts that haven't
// unlocked public posting — both surface as one of these literal error codes.
// Relabel them instead of guessing a "safe" privacy level up front, which would
// post successfully but invisibly to everyone (Postiz's tiktok.provider.ts does
// the same relabeling). Shared by the photo and the video path: the privacy
// level is the account's, not the media's, so both hit it the same way.
function tiktokError(error: string | null | undefined, data: unknown): string {
  const raw = String(error || JSON.stringify(data || {}));
  return /unaudited_client_can_only_post_to_private_accounts|privacy_level_option_mismatch/.test(raw)
    ? "TikTok hasn't approved this account for public posts (app audit or account type). Contact support, or set this account to allow public posting in the TikTok app."
    : error || "TikTok post failed";
}

// Turn a TikTok publish_id into a delivery outcome by asking TikTok what
// actually happened to it (see tiktok.ts — the Content Posting API only ever
// *accepts* a post synchronously). Both the video and the photo path land here,
// because both are asynchronous in exactly the same way.
//
// Shared by the initial publish and by the re-check on a later delivery, so a
// post can only ever be called live on TikTok's own word.
// The first LinkedIn URN of a kind anywhere in an action's answer. The video
// actions' response shapes aren't published, so this reads the id wherever
// the action puts it rather than trusting one guessed field.
function findUrn(data: unknown, pattern: RegExp): string | undefined {
  if (data == null) return undefined;
  return JSON.stringify(data).match(pattern)?.[0];
}

async function settleTikTok(channel: any, publishId: string | undefined, account?: string): Promise<Settled> {
  // TikTok accepted the post but gave us no id to poll. This must not become a
  // pending row: `pending` only means "don't re-send" while there is a ref to
  // re-check with, and a pending row without one falls through to a re-send on
  // the next delivery — a duplicate post nobody asked for. Fail it instead, and
  // say why, so retrying is the author's call rather than the machine's.
  if (!publishId) {
    return { success: false, error: "TikTok accepted the post but returned no id, so we can't confirm it went out. Check TikTok before retrying." };
  }
  // Asked as the creator account that made the post: another account can't see it.
  const outcome = await awaitPublish((s, t, a) => executeTool(s, t, a, account), publishId);
  if (outcome.state === "published") {
    return { success: true, ref: publishId, url: tiktokPostUrl(channel.profile_handle, outcome.postId) };
  }
  if (outcome.state === "processing") {
    return { success: false, pending: true, ref: publishId, error: outcome.message };
  }
  return { success: false, ref: publishId, error: outcome.message };
}

// Facebook video, confirmed the same way. /videos with file_url returns the
// video id as soon as Facebook has queued the fetch; the file is downloaded and
// encoded afterwards, and a URL it can't read or a file it can't decode fails
// there, not in the response we already have.
async function settleFacebookVideo(channel: any, videoId: string | undefined): Promise<Settled> {
  // No id means nothing to confirm with. Same reasoning as settleTikTok: a
  // pending row without a ref would re-send on the next delivery.
  if (!videoId) {
    return { success: false, error: "Facebook accepted the video but returned no id, so we can't confirm it went out. Check the Page before retrying." };
  }
  const pageId = accountId(channel);
  if (!pageId) return { success: false, ref: videoId, error: "Facebook channel has no Page selected." };
  const outcome = await pollOutcome(() => checkFacebookVideo(pageId, videoId));
  if (outcome.state === "published") {
    // The id is the video's, not a page_post id, so the fallback takes the
    // /videos permalink rather than facebookPostUrl's /posts one.
    return { success: true, ref: videoId, url: outcome.url ?? `https://www.facebook.com/${pageId}/videos/${videoId}` };
  }
  if (outcome.state === "processing") return { success: false, pending: true, ref: videoId, error: outcome.message };
  return { success: false, ref: videoId, error: outcome.message };
}

// One look at the video's processing state. There is no single-video read in
// Composio's Facebook catalogue, so this lists the Page's videos (newest first)
// and finds ours; `fields` is passed straight to the Graph API, and the tool's
// Video model carries status.video_status through. The Graph reference gives
// three values: ready (uploaded, encoded, thumbnails extracted), processing,
// and error.
async function checkFacebookVideo(pageId: string, videoId: string): Promise<PublishOutcome> {
  const r = await executeTool("facebook", "FACEBOOK_GET_PAGE_VIDEOS", {
    page_id: pageId,
    fields: "id,status,permalink_url",
    limit: 25,
  });
  if (!r) return { state: "processing", message: "Couldn't reach Facebook to confirm this video went out." };
  if (!r.successful) return { state: "processing", message: r.error || "Facebook status check failed." };
  const list = ((r.data as any)?.data ?? (r.data as any)?.response_data?.data ?? []) as Array<{
    id?: string | number;
    status?: { video_status?: string };
    permalink_url?: string;
  }>;
  const video = list.find((v) => String(v.id) === videoId);
  // Not listed yet is not a failure: a video still being fetched may not show
  // up, and we can't tell that apart from one Facebook dropped. The follow-up
  // ladder decides when to stop waiting.
  if (!video) return { state: "processing", message: "Facebook hasn't listed the video yet." };
  switch (video.status?.video_status) {
    case "ready": {
      // Graph returns the video permalink as a path on facebook.com.
      const link = video.permalink_url;
      return { state: "published", url: link ? (link.startsWith("/") ? `https://www.facebook.com${link}` : link) : undefined };
    }
    case "error":
      return { state: "failed", message: "Facebook couldn't process the video. Check that the file plays, then retry." };
    default:
      return { state: "processing", message: "Facebook is still processing this video." };
  }
}

// What a confirmer settles a delivery to: the parts of a PublishResult the
// platform decides.
type Settled = { success: boolean; pending?: boolean; error?: string; ref?: string; url?: string };

// Platforms that accept a post before it exists, and how to ask each one what
// became of it. A platform here can leave a pending row with a ref; a platform
// missing from here never does, and recheckChannel sends it normally.
const CONFIRMERS: Record<string, (channel: any, ref: string, account?: string) => Promise<Settled>> = {
  tiktok: settleTikTok,
  facebook: settleFacebookVideo,
};

// The platform-side account a channel publishes as (Facebook Page ID,
// Instagram Business Account ID). Rows from before platform_account_id existed
// kept that id in `handle`, so a purely numeric handle still counts.
function accountId(channel: any): string | undefined {
  const stored = channel.platform_account_id as string | null | undefined;
  if (stored) return stored;
  const legacy = String(channel.handle || "").trim();
  return /^\d+$/.test(legacy) ? legacy : undefined;
}

const MULTI_ACCOUNT = new Set<string>(MULTI_ACCOUNT_PLATFORMS);

// The connected account a channel acts as. Empty means the org's default
// connection, which is every channel that never picked one.
//
// A channel naming an account the org no longer has connected is refused: sent
// through the default it would post as someone else. One exception: a
// connection made before accounts were recorded can't say who it is, so an id
// an Instagram channel stored back then can't be matched against it. It is the
// org's only connection of that kind, so the channel keeps using it, and
// resolveInstagramAccount still checks it is the right account.
async function channelAccount(channel: any): Promise<{ account?: string } | { error: string }> {
  const id = MULTI_ACCOUNT.has(channel.platform) ? (channel.platform_account_id as string | null) : null;
  if (!id) return {};
  const all = await listConnections();
  // Off-platform, or a runtime that can't name accounts: the default, as before.
  if (!all) return {};
  const mine = all.filter((a) => a.service === channel.platform);
  if (mine.some((a) => a.account === id)) return { account: id };
  if (mine.length > 0 && mine.every((a) => a.account === null)) return {};
  const label = PLATFORM_LABELS[channel.platform as keyof typeof PLATFORM_LABELS] ?? channel.platform;
  const who = channel.profile_handle ? `@${channel.profile_handle}` : channel.profile_name || "The account this channel posts as";
  return {
    error: `${who} isn't connected to ${label} any more. Reconnect it in Clawnify, or pick another account for this channel.`,
  };
}

// Instagram Business Account ID for a channel: the stored one, else ask the
// connected account for itself (INSTAGRAM_GET_USER_INFO with no id returns
// the current user) and persist it. Null off-platform or when Instagram isn't
// connected — the caller turns that into a per-channel failure.
// The @handle an Instagram channel was set up with, normalised; empty when the
// author left it blank.
function instagramHandle(channel: any): string {
  return String(channel.handle || "").trim().replace(/^@/, "").toLowerCase();
}

// The Instagram account a channel publishes as, checked against the one the
// org's connection can actually reach.
//
// Instagram connects through Instagram Login (instagram_business_* scopes),
// and a token from it belongs to exactly one professional account — unlike a
// Facebook login, it can't reach any other. So every Instagram channel in an
// org publishes through the same single account. This used to resolve a
// channel without a stored account by asking the connection who it is and
// saving the answer, so a second Instagram channel silently became a copy of
// the first: its profile synced as the other account, and its posts went there.
//
// Now the account is claimed once and checked every time. The first channel to
// resolve claims the connected account; any other channel that would resolve
// to it, or that was set up as an account the connection isn't, is refused with
// the reason. `conflict` marks those refusals, as opposed to the connection
// simply being unavailable.
type InstagramAccount = { id: string; username?: string; picture?: string; bio?: string };

async function resolveInstagramAccount(
  channel: any,
  // The connected account the channel names (channelAccount). With it, "me" is
  // that account, so the checks below hold it to itself; without it, they hold
  // the channel to the org's default connection, as they always did.
  account?: string,
): Promise<InstagramAccount | { error: string; conflict?: true }> {
  const r = await executeTool("instagram", "INSTAGRAM_GET_USER_INFO", {
    ig_user_id: "me",
    fields: "id,username,profile_picture_url,biography",
  }, account);
  const d = r?.successful ? ((r.data as any) || {}) : null;
  if (!d?.id) return { error: "No Instagram credentials. Connect Instagram in Clawnify." };
  const me: InstagramAccount = {
    id: String(d.id),
    username: d.username || undefined,
    picture: d.profile_picture_url || undefined,
    bio: d.biography || undefined,
  };
  const who = me.username ? `@${me.username}` : "the connected account";
  const stored = accountId(channel);

  // The handle the author typed is the channel's own statement of which
  // account it is. When it names someone other than the connected account,
  // the channel can't publish, and an account stamped onto it by the old
  // resolve-and-save is cleared rather than left to block the real owner.
  const named = instagramHandle(channel);
  if (named && me.username && named !== me.username.toLowerCase()) {
    if (stored === me.id) await run("UPDATE channels SET platform_account_id = NULL WHERE id = ?", [channel.id]);
    return {
      conflict: true,
      error: `This channel is @${named}, but Instagram is connected as ${who}. One Instagram connection is one account: reconnect Instagram as @${named} to publish to it.`,
    };
  }
  if (stored && stored !== me.id) {
    return {
      conflict: true,
      error: `This channel is a different Instagram account from the one connected (${who}). One Instagram connection is one account: reconnect Instagram as this channel's account to publish to it.`,
    };
  }

  // Two channels on one account means one of them is posting somewhere its
  // author didn't mean. The first to claim it keeps it — unless its handle says
  // it is someone else, in which case it was never the owner.
  const claimants = await query<any>(
    `SELECT id, name, handle FROM channels
      WHERE platform = 'instagram' AND id != ? AND platform_account_id = ?
      ORDER BY id ASC`,
    [channel.id, me.id],
  );
  const owner = claimants.find((c: any) => {
    const h = instagramHandle(c);
    return !h || !me.username || h === me.username.toLowerCase();
  });
  if (owner && (!stored || owner.id < channel.id)) {
    return {
      conflict: true,
      error: `${who} is already the "${owner.name}" channel. One Instagram connection is one account, so this channel has no account of its own to publish as.`,
    };
  }
  if (!stored) await run("UPDATE channels SET platform_account_id = ? WHERE id = ?", [me.id, channel.id]);
  return me;
}

// Permalink for a Graph API post id. Composite ids ("<page>_<post>") map to
// the canonical /<page>/posts/<post> form; anything else resolves at the root.
function facebookPostUrl(ref: string): string {
  const [page, post] = ref.split("_");
  return post ? `https://www.facebook.com/${page}/posts/${post}` : `https://www.facebook.com/${ref}`;
}

// Resolve the org's Bluesky connection into the three fields createSession
// needs. Returns null off-platform (no broker) or when Bluesky isn't connected
// / is missing a field — the caller turns that into a per-channel failure.
async function resolveBlueskyCreds(): Promise<BlueskyCreds | null> {
  const c = await getCredentials("bluesky");
  if (!c?.service || !c?.identifier || !c?.password) return null;
  return { service: c.service, identifier: c.identifier, password: c.password };
}

// Reconcile a post's queue job with its current schedule. Enqueues a delivery
// when the post is scheduled with a future time, and cancels a prior job on
// reschedule/unschedule. No-op (and harmless) in local dev where there's no
// CLAWNIFY_TOKEN.
async function syncSchedule(
  env: Env["Bindings"],
  origin: string,
  postId: number,
  status: string,
  scheduledAt: string | null,
  existingJobId: string | null,
): Promise<void> {
  const token = env.CLAWNIFY_TOKEN;
  if (existingJobId && token) await cancelDelivery(token, existingJobId);

  let newJobId: string | null = null;
  if (token && status === "scheduled" && scheduledAt) {
    newJobId = await scheduleDelivery({ token, origin, postId, runAt: scheduledAt });
  }
  await run("UPDATE posts SET queue_job_id = ? WHERE id = ?", [newJobId, postId]);
}

interface ChannelProfile {
  profile_name: string | null;
  profile_handle: string | null;
  profile_avatar_url: string | null;
  profile_headline: string | null;
}

// Fetch the live platform profile for a channel via Composio so previews render
// the real name / photo / @handle / headline. Returns null when the platform
// has no profile fetch, isn't connected, or the call fails (off-platform too).
async function fetchChannelProfile(channel: any): Promise<ChannelProfile | { conflict: string } | null> {
  try {
    // The profile of the account this channel posts as. One that is no longer
    // connected can't be read, and showing the default's face instead would put
    // someone else on the card.
    const who = await channelAccount(channel);
    if ("error" in who) return { conflict: who.error };
    const account = who.account;
    switch (channel.platform) {
      case "linkedin": {
        if (channel.linkedin_organization_id) {
          const page = await linkedInPage(channel.linkedin_organization_id, account);
          if ("error" in page) return { conflict: page.error };
          return {
            profile_name: page.name,
            profile_handle: page.username,
            profile_avatar_url: null,
            profile_headline: "Company Page",
          };
        }
        const r = await executeTool("linkedin", "LINKEDIN_GET_MY_INFO", {}, account);
        if (!r?.successful) return null;
        const d = (r.data as any) || {};
        const name = [d.localizedFirstName, d.localizedLastName].filter(Boolean).join(" ").trim();
        return {
          profile_name: name || null,
          profile_handle: null,
          profile_avatar_url: d.profilePicture?.displayImage || null,
          profile_headline: null, // not exposed by LINKEDIN_GET_MY_INFO
        };
      }
      case "twitter": {
        const r = await executeTool("twitter", "TWITTER_USER_LOOKUP_ME", {
          user__fields: "name,username,profile_image_url,description",
        }, account);
        if (!r?.successful) return null;
        const d = (r.data as any)?.data || {};
        return {
          profile_name: d.name || null,
          profile_handle: d.username || null,
          // Swap Twitter's 48px "_normal" crop for the 400px original.
          profile_avatar_url: (d.profile_image_url || "").replace("_normal", "_400x400") || null,
          profile_headline: d.description || null,
        };
      }
      case "instagram": {
        // The profile is the resolved account's own — never whichever account
        // the connection happens to be, which is how two channels ended up
        // showing the same person.
        const ig = await resolveInstagramAccount(channel, account);
        if ("error" in ig) return ig.conflict ? { conflict: ig.error } : null;
        return {
          profile_name: ig.username || null,
          profile_handle: ig.username || null,
          profile_avatar_url: ig.picture || null,
          profile_headline: ig.bio || null,
        };
      }
      case "tiktok": {
        const r = await executeTool("tiktok", "TIKTOK_GET_USER_STATS", {
          fields: ["display_name", "avatar_url", "username", "bio_description"],
        }, account);
        if (!r?.successful) return null;
        const d = (r.data as any)?.data?.user || (r.data as any)?.user || (r.data as any) || {};
        return {
          profile_name: d.display_name || null,
          profile_handle: d.username || null,
          profile_avatar_url: d.avatar_url || null,
          profile_headline: d.bio_description || null,
        };
      }
      case "facebook": {
        const pageId = accountId(channel);
        if (!pageId) return null;
        const r = await executeTool("facebook", "FACEBOOK_GET_PAGE_DETAILS", {
          page_id: pageId,
          fields: "id,name,username,about,picture.type(large)",
        });
        if (!r?.successful) return null;
        const d = ((r.data as any)?.response_data ?? (r.data as any)) || {};
        return {
          profile_name: d.name || null,
          profile_handle: d.username || null,
          profile_avatar_url: d.picture?.data?.url || null,
          profile_headline: d.about || null,
        };
      }
      case "bluesky": {
        const creds = await resolveBlueskyCreds();
        if (!creds) return null;
        return blueskyProfile(creds);
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

// Fetch + persist the platform profile onto a channel row. Returns the updated
// row (or the unchanged row when the fetch yields nothing).
async function syncChannelProfile(id: number): Promise<{ row: any; error?: string } | null> {
  const channel = await get<any>("SELECT * FROM channels WHERE id = ?", [id]);
  if (!channel) return null;
  const profile = await fetchChannelProfile(channel);
  if (profile && "conflict" in profile) {
    // The stored profile described an account this channel isn't (or can't
    // reach), so it goes rather than keep showing someone else's face.
    await run(
      `UPDATE channels SET profile_name = NULL, profile_handle = NULL, profile_avatar_url = NULL,
         profile_headline = NULL, profile_synced_at = datetime('now') WHERE id = ?`,
      [id],
    );
    return { row: await get<any>("SELECT * FROM channels WHERE id = ?", [id]), error: profile.conflict };
  }
  if (profile) {
    await run(
      `UPDATE channels SET profile_name = ?, profile_handle = ?, profile_avatar_url = ?,
         profile_headline = ?, profile_synced_at = datetime('now') WHERE id = ?`,
      [profile.profile_name, profile.profile_handle, profile.profile_avatar_url, profile.profile_headline, id],
    );
  }
  return { row: await get<any>("SELECT * FROM channels WHERE id = ?", [id]) };
}

const app = createApp<Env>({
  title: "OpenPost",
  version: "1.0.0",
  description:
    "Social media post scheduler with a calendar view, multi-channel composer, queue management, and analytics.",
});

app.use("*", async (c, next) => {
  initUploads(c.env.UPLOADS);
  initCredentials({
    env: c.env as unknown as Record<string, string>,
    credentialService: c.env.CREDENTIALS,
    orgId: c.env.CLAWNIFY_ORG_ID,
  });
  await next();
});

// ── Media uploads ──

// Upload an image or a video to R2 and return its absolute, publicly-fetchable
// URL. The URL must be public because the social platforms fetch the file
// server-side at publish time — Instagram for images, Facebook for video — see
// /api/uploads/:key in the public routes (clawnify.json).
app.post("/api/upload", async (c) => {
  if (!uploadsEnabled()) return c.json({ error: "Uploads not configured" }, 503);
  const body = await c.req.parseBody();
  const file = body["file"];
  if (!file || typeof file === "string") return c.json({ error: "No file provided" }, 400);

  const type = mediaTypeFromMime(file.type);
  if (!type) return c.json({ error: "Only images and videos can be attached to a post" }, 400);
  // Videos are capped because the whole file crosses this Worker on its way to
  // R2. Images have no cap here: the platforms' own limits are far below
  // anything a Worker struggles with, and their rejection is the better error.
  if (type === "video" && file.size > MAX_VIDEO_BYTES) {
    return c.json({ error: `Videos are limited to ${Math.round(MAX_VIDEO_BYTES / (1024 * 1024))} MB.` }, 413);
  }

  // The File goes to R2 as-is (a Blob is one of the values put() takes) rather
  // than through an ArrayBuffer: a video is large enough that buffering it
  // first would put the whole file in the Worker's memory.
  const key = makeKey(file.name || type);
  await putUpload(key, file, file.type || "application/octet-stream");

  const url = `${new URL(c.req.url).origin}/api/uploads/${key}`;
  return c.json({ url, type }, 201);
});

app.get("/api/uploads/:key", async (c) => {
  const obj = await getUpload(c.req.param("key"));
  if (!obj) return c.json({ error: "Not found" }, 404);
  return new Response(obj.data, {
    headers: { "Content-Type": obj.contentType, "Cache-Control": "public, max-age=31536000" },
  });
});

// ── Platform helpers ──

// The Pages the connected Facebook account manages, for the channel form's
// Page picker. `connected: false` with no pages (not an error) off-platform or
// when Facebook isn't connected, so the form falls back to a manual Page ID.
// Only id / name / username leave this handler — the Graph response also
// carries per-Page access tokens, which must never reach the browser.
app.get("/api/platforms/facebook/pages", async (c) => {
  const r = await executeTool("facebook", "FACEBOOK_GET_USER_PAGES", { fields: "id,name,username" });
  if (!r) return c.json({ connected: false, pages: [] });
  if (!r.successful) return c.json({ error: r.error || "Could not list Facebook Pages" }, 502);
  const d = ((r.data as any)?.response_data ?? (r.data as any)) || {};
  const pages = ((d.data ?? []) as Array<{ id: string | number; name?: string; username?: string }>).map((p) => ({
    id: String(p.id),
    name: p.name || String(p.id),
    username: p.username ?? null,
  }));
  return c.json({ connected: true, pages });
});

app.get("/api/platforms/linkedin/pages", async (c) => {
  const who = await channelAccount({ platform: "linkedin", platform_account_id: c.req.query("account") });
  if ("error" in who) return c.json({ error: who.error }, 409);
  try {
    return c.json({ pages: await listLinkedInPages(who.account) });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : "Couldn't read LinkedIn Pages. Try again." }, 502);
  }
});

// The org's connected accounts on the platforms where a channel can name one:
// the channel form's account picker, and the list of accounts that have no
// channel yet. A connection that can't say which account it is is left out, as
// it can only ever be the default. Empty off-platform.
app.get("/api/accounts", async (c) => {
  const all = (await listConnections()) ?? [];
  return c.json({ accounts: all.filter((a) => MULTI_ACCOUNT.has(a.service) && a.account) });
});

// ── Channels ──

app.get("/api/channels", async (c) => {
  const rows = await query("SELECT * FROM channels ORDER BY created_at DESC");
  return c.json(rows);
});

app.post("/api/channels", async (c) => {
  const { name, platform, handle, color, platform_account_id, linkedin_organization_id } = await c.req.json<{
    name: string; platform?: string; handle?: string; color?: string; platform_account_id?: string | null; linkedin_organization_id?: string | null;
  }>();
  if (!name?.trim()) return c.json({ error: "Name required" }, 400);
  if (linkedin_organization_id != null &&
      (platform !== "linkedin" || typeof linkedin_organization_id !== "string" || !/^\d+$/.test(linkedin_organization_id))) {
    return c.json({ error: "A LinkedIn company Page requires a numeric organization ID and the LinkedIn platform." }, 400);
  }
  const result = await run(
    "INSERT INTO channels (name, platform, handle, color, platform_account_id, linkedin_organization_id) VALUES (?, ?, ?, ?, ?, ?)",
    [name.trim(), platform || "twitter", handle || "", color || "#1da1f2", platform_account_id?.trim() || null, linkedin_organization_id ?? null]
  );
  const id = Number(result.lastInsertRowid);
  // Pull the real platform profile so previews are accurate from the start.
  // Best-effort: a failed sync still returns the created channel.
  const row =
    (await syncChannelProfile(id))?.row ?? (await get("SELECT * FROM channels WHERE id = ?", [id]));
  return c.json(row, 201);
});

// Re-sync a channel's cached platform profile on demand.
app.post("/api/channels/:id/sync-profile", async (c) => {
  const id = Number(c.req.param("id"));
  const synced = await syncChannelProfile(id);
  if (!synced) return c.json({ error: "Not found" }, 404);
  // 409 so the dashboard's error banner says why, instead of the card quietly
  // showing nothing.
  if (synced.error) return c.json({ error: synced.error }, 409);
  return c.json(synced.row);
});

app.put("/api/channels/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const { name, platform, handle, color, platform_account_id, linkedin_organization_id } = await c.req.json<{
    name?: string; platform?: string; handle?: string; color?: string; platform_account_id?: string | null; linkedin_organization_id?: string | null;
  }>();
  const existing = await get<any>("SELECT * FROM channels WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Not found" }, 404);
  const nextPlatform = platform ?? existing.platform;
  if (linkedin_organization_id != null &&
      (nextPlatform !== "linkedin" || typeof linkedin_organization_id !== "string" || !/^\d+$/.test(linkedin_organization_id))) {
    return c.json({ error: "A LinkedIn company Page requires a numeric organization ID and the LinkedIn platform." }, 400);
  }
  const nextOrganizationId = nextPlatform === "linkedin"
    ? linkedin_organization_id === undefined ? existing.linkedin_organization_id : linkedin_organization_id
    : null;
  // An account id belongs to one platform: drop it when the platform changes
  // unless the request supplies a new one.
  const nextAccountId =
    platform_account_id !== undefined
      ? platform_account_id?.trim() || null
      : nextPlatform === existing.platform ? existing.platform_account_id : null;
  await run(
    "UPDATE channels SET name = ?, platform = ?, handle = ?, color = ?, platform_account_id = ?, linkedin_organization_id = ? WHERE id = ?",
    [
      name ?? existing.name,
      nextPlatform,
      handle ?? existing.handle,
      color ?? existing.color,
      nextAccountId,
      nextOrganizationId,
      id,
    ]
  );
  // A channel moved to another account shows that account's profile, not the
  // one it was synced as before.
  if (nextPlatform !== existing.platform || nextOrganizationId !== existing.linkedin_organization_id ||
      (MULTI_ACCOUNT.has(nextPlatform) && nextAccountId !== existing.platform_account_id)) {
    // A company destination must never retain a personal profile's face (or
    // another Page's name), even if the new profile cannot be fetched.
    await run("UPDATE channels SET profile_name = NULL, profile_handle = NULL, profile_avatar_url = NULL, profile_headline = NULL WHERE id = ?", [id]);
    const synced = await syncChannelProfile(id);
    if (synced) return c.json(synced.row);
  }
  const row = await get("SELECT * FROM channels WHERE id = ?", [id]);
  return c.json(row);
});

app.delete("/api/channels/:id", async (c) => {
  const id = Number(c.req.param("id"));
  await run("DELETE FROM channels WHERE id = ?", [id]);
  return c.json({ ok: true });
});

// ── Labels ──

app.get("/api/labels", async (c) => {
  const rows = await query("SELECT * FROM labels ORDER BY name ASC");
  return c.json(rows);
});

app.post("/api/labels", async (c) => {
  const { name, color } = await c.req.json<{ name: string; color?: string }>();
  if (!name?.trim()) return c.json({ error: "Name required" }, 400);
  const result = await run(
    "INSERT INTO labels (name, color) VALUES (?, ?)",
    [name.trim(), color || "#6b7280"]
  );
  const row = await get("SELECT * FROM labels WHERE id = ?", [result.lastInsertRowid]);
  return c.json(row, 201);
});

app.put("/api/labels/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const { name, color } = await c.req.json<{ name?: string; color?: string }>();
  const existing = await get("SELECT * FROM labels WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Not found" }, 404);
  await run(
    "UPDATE labels SET name = ?, color = ? WHERE id = ?",
    [name ?? (existing as any).name, color ?? (existing as any).color, id]
  );
  const row = await get("SELECT * FROM labels WHERE id = ?", [id]);
  return c.json(row);
});

app.delete("/api/labels/:id", async (c) => {
  const id = Number(c.req.param("id"));
  await run("DELETE FROM labels WHERE id = ?", [id]);
  return c.json({ ok: true });
});

// ── Posts ──

// Reconcile a post's channel rows against the set the request asked for,
// carrying each channel's own version of the text where it supplied one. A
// blank override is stored as NULL — "no override, inherit the shared draft" —
// so an emptied box never publishes an empty post.
//
// Channels that stay on the post are updated in place, never deleted and
// re-inserted. Their post_channels row carries the delivery state (status /
// ref / url / published_at), so re-inserting would drop the link to a post
// that is already live and reset it to "pending" — losing the link the user
// clicks through, and re-arming publishPost to send the same thing again.
// Editing a post must not be able to double-post it.
async function setPostChannels(
  postId: number,
  channelIds: number[],
  overrides: Record<string, string | null> | undefined,
): Promise<void> {
  // Drop only the channels the post no longer has. The NOT IN list binds one
  // parameter per channel against a 100-parameter ceiling, so this breaks at
  // 100 channels on a single post — but the serial publish loop above would hit
  // the request time limit long before that, so it is not the first wall.
  if (channelIds.length) {
    await run(
      `DELETE FROM post_channels
        WHERE post_id = ? AND channel_id NOT IN (${channelIds.map(() => "?").join(", ")})`,
      [postId, ...channelIds],
    );
  } else {
    await run("DELETE FROM post_channels WHERE post_id = ?", [postId]);
  }
  for (const cid of channelIds) {
    const own = overrides?.[String(cid)];
    await run(
      `INSERT INTO post_channels (post_id, channel_id, content) VALUES (?, ?, ?)
       ON CONFLICT(post_id, channel_id) DO UPDATE SET content = excluded.content`,
      [postId, cid, typeof own === "string" && own.trim() ? own : null],
    );
  }
}

// Replace a post's attachments with exactly what the request carried.
//
// Wholesale replacement is right here and wrong for post_channels: an
// attachment holds no delivery state to lose, so re-inserting it costs
// nothing, while a post_channels row carries the link to a post that is
// already live (see setPostChannels).
// The attachments a request named, normalised, with any file from another
// app in the workspace copied into our uploads (see app-files.ts). undefined
// when the request didn't name any; a 422 Response when a copy failed.
async function resolveMedia(
  media: unknown[] | undefined,
  env: Env["Bindings"],
  origin: string,
): Promise<MediaItem[] | undefined | Response> {
  if (media === undefined) return undefined;
  const items = media.map(toMediaItem).filter((m): m is MediaItem => m !== null);
  try {
    return await importAppFiles(items, env, origin);
  } catch (err) {
    if (err instanceof AppFileError) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 422,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw err;
  }
}

async function setPostMedia(postId: number, items: MediaItem[]): Promise<void> {
  await run("DELETE FROM media WHERE post_id = ?", [postId]);
  for (const item of items) {
    await run("INSERT INTO media (post_id, url, type) VALUES (?, ?, ?)", [postId, item.url, item.type]);
  }
}

async function enrichPost(post: any) {
  // Include the per-channel delivery state (Postiz-style) so the UI can show
  // each channel's status, link out to the live post, and surface failures.
  const channels = await query(
    `SELECT c.*,
            pc.content AS content_override,
            pc.status AS delivery_status,
            pc.ref AS delivery_ref,
            pc.url AS delivery_url,
            pc.error AS delivery_error,
            pc.published_at AS delivery_published_at
     FROM channels c
     JOIN post_channels pc ON pc.channel_id = c.id
     WHERE pc.post_id = ?`,
    [post.id]
  );
  const labels = await query(
    `SELECT l.* FROM labels l
     JOIN post_labels pl ON pl.label_id = l.id
     WHERE pl.post_id = ?`,
    [post.id]
  );
  const mediaItems = await query(
    "SELECT * FROM media WHERE post_id = ? ORDER BY id ASC",
    [post.id]
  );
  return { ...post, ai_generated: !!post.ai_generated, channels, labels, media: mediaItems };
}

app.get("/api/posts", async (c) => {
  const status = c.req.query("status");
  const channelId = c.req.query("channel_id");
  const from = c.req.query("from");
  const to = c.req.query("to");

  let sql = "SELECT * FROM posts";
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (status) {
    // Accept a comma-separated list, e.g. status=scheduled,failed,partial.
    const statuses = status.split(",").map((s) => s.trim()).filter(Boolean);
    if (statuses.length === 1) {
      conditions.push("status = ?");
      params.push(statuses[0]);
    } else if (statuses.length > 1) {
      conditions.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
  }
  if (channelId) {
    conditions.push("id IN (SELECT post_id FROM post_channels WHERE channel_id = ?)");
    params.push(Number(channelId));
  }
  if (from) {
    conditions.push("scheduled_at >= ?");
    params.push(from);
  }
  if (to) {
    conditions.push("scheduled_at <= ?");
    params.push(to);
  }

  if (conditions.length > 0) {
    sql += " WHERE " + conditions.join(" AND ");
  }
  sql += " ORDER BY COALESCE(scheduled_at, created_at) DESC";

  const rows = await query(sql, params);
  const enriched = await Promise.all(rows.map(enrichPost));
  return c.json(enriched);
});

app.get("/api/posts/calendar", async (c) => {
  const month = c.req.query("month"); // YYYY-MM
  if (!month) return c.json({ error: "month param required (YYYY-MM)" }, 400);

  const from = `${month}-01T00:00:00`;
  const [y, m] = month.split("-").map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const to = `${month}-${String(lastDay).padStart(2, "0")}T23:59:59`;

  const rows = await query(
    "SELECT * FROM posts WHERE scheduled_at >= ? AND scheduled_at <= ? ORDER BY scheduled_at ASC",
    [from, to]
  );
  const enriched = await Promise.all(rows.map(enrichPost));

  const grouped: Record<string, any[]> = {};
  for (const post of enriched) {
    const day = (post as any).scheduled_at?.slice(0, 10) || "unscheduled";
    if (!grouped[day]) grouped[day] = [];
    grouped[day].push(post);
  }
  return c.json(grouped);
});

app.get("/api/posts/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const post = await get("SELECT * FROM posts WHERE id = ?", [id]);
  if (!post) return c.json({ error: "Not found" }, 404);
  return c.json(await enrichPost(post));
});

app.post("/api/posts", async (c) => {
  const { content, status, scheduled_at, channel_ids, channel_content, label_ids, media, ai_generated } = await c.req.json<{
    content: string;
    status?: string;
    // The post's media was made or changed with AI; see posts.ai_generated.
    ai_generated?: boolean;
    scheduled_at?: string;
    channel_ids?: number[];
    // Per-channel text overrides, keyed by channel id. Additive: a request that
    // omits it posts the same shared draft everywhere, exactly as before.
    channel_content?: Record<string, string | null>;
    label_ids?: number[];
    // Attachments, in display order. A bare string is an image URL whose type
    // is read off the extension; { url, type } says it outright, which is what
    // /api/upload returns and what a pasted .mp4 link needs.
    media?: Array<string | { url: string; type?: string }>;
  }>();

  // Before anything is written: a file that can't be copied in from another
  // app fails the whole save, rather than leaving a post with a link no
  // platform can open.
  const items = await resolveMedia(media, c.env, new URL(c.req.url).origin);
  if (items instanceof Response) return items;

  const postStatus = status || (scheduled_at ? "scheduled" : "draft");
  const result = await run(
    "INSERT INTO posts (content, status, scheduled_at, ai_generated) VALUES (?, ?, ?, ?)",
    [content || "", postStatus, scheduled_at || null, ai_generated ? 1 : 0]
  );
  const postId = result.lastInsertRowid;

  if (channel_ids?.length) {
    await setPostChannels(Number(postId), channel_ids, channel_content);
  }
  if (label_ids?.length) {
    for (const lid of label_ids) {
      await run("INSERT INTO post_labels (post_id, label_id) VALUES (?, ?)", [postId, lid]);
    }
  }
  if (items?.length) {
    await setPostMedia(Number(postId), items);
  }

  await syncSchedule(c.env, new URL(c.req.url).origin, Number(postId), postStatus, scheduled_at || null, null);

  const post = await get("SELECT * FROM posts WHERE id = ?", [postId]);
  return c.json(await enrichPost(post), 201);
});

app.put("/api/posts/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const existing = await get("SELECT * FROM posts WHERE id = ?", [id]);
  if (!existing) return c.json({ error: "Not found" }, 404);

  const { content, status, scheduled_at, channel_ids, channel_content, label_ids, media, ai_generated } = await c.req.json<{
    content?: string;
    status?: string;
    ai_generated?: boolean;
    scheduled_at?: string | null;
    channel_ids?: number[];
    channel_content?: Record<string, string | null>;
    label_ids?: number[];
    media?: Array<string | { url: string; type?: string }>;
  }>();

  const items = await resolveMedia(media, c.env, new URL(c.req.url).origin);
  if (items instanceof Response) return items;

  await run(
    "UPDATE posts SET content = ?, status = ?, scheduled_at = ?, ai_generated = ?, updated_at = datetime('now') WHERE id = ?",
    [
      content ?? (existing as any).content,
      status ?? (existing as any).status,
      scheduled_at !== undefined ? scheduled_at : (existing as any).scheduled_at,
      ai_generated !== undefined ? (ai_generated ? 1 : 0) : (existing as any).ai_generated,
      id,
    ]
  );

  if (channel_ids !== undefined) {
    await setPostChannels(id, channel_ids, channel_content);
  }
  if (label_ids !== undefined) {
    await run("DELETE FROM post_labels WHERE post_id = ?", [id]);
    for (const lid of label_ids) {
      await run("INSERT INTO post_labels (post_id, label_id) VALUES (?, ?)", [id, lid]);
    }
  }
  if (items !== undefined) {
    await setPostMedia(id, items);
  }

  const resolvedStatus = status ?? (existing as any).status;
  const resolvedScheduledAt =
    scheduled_at !== undefined ? scheduled_at : (existing as any).scheduled_at;
  await syncSchedule(
    c.env,
    new URL(c.req.url).origin,
    id,
    resolvedStatus,
    resolvedScheduledAt || null,
    (existing as any).queue_job_id ?? null,
  );

  const post = await get("SELECT * FROM posts WHERE id = ?", [id]);
  return c.json(await enrichPost(post));
});

app.delete("/api/posts/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const existing = await get<any>("SELECT queue_job_id FROM posts WHERE id = ?", [id]);
  if (existing?.queue_job_id && c.env.CLAWNIFY_TOKEN) {
    await cancelDelivery(c.env.CLAWNIFY_TOKEN, existing.queue_job_id);
  }
  await run("DELETE FROM posts WHERE id = ?", [id]);
  return c.json({ ok: true });
});

// ── Publish (manual — "post now" from the dashboard) ──

app.post("/api/posts/:id/publish", async (c) => {
  const id = Number(c.req.param("id"));
  const post = await get<any>("SELECT * FROM posts WHERE id = ?", [id]);
  if (!post) return c.json({ error: "Post not found" }, 404);

  const channelCount = await get<{ count: number }>(
    "SELECT COUNT(*) as count FROM post_channels WHERE post_id = ?",
    [id],
  );
  if (!channelCount?.count) return c.json({ error: "No channels assigned to this post" }, 400);

  // The post exists and has channels, so a null here means no channel had any
  // text to send — neither the shared draft nor its own version.
  const result = await publishPost(id, { env: c.env, origin: new URL(c.req.url).origin });
  if (!result) return c.json({ error: "Post has no content" }, 400);
  return c.json(result);
});

// ── Scheduled delivery (called by the Clawnify queue at scheduled_at) ──
//
// Must live under /api/ — the Clawnify builder only routes /api/* to this Hono
// server; other paths go to the static-asset handler (which 405s a POST). It's
// declared public in clawnify.json so the queue's tokenless server-to-server
// POST clears the perimeter; authenticity is enforced by the HMAC signature.

app.post("/api/internal/publish", async (c) => {
  const raw = await c.req.text();
  // app-router strips incoming X-Clawnify-* headers, so the queue sends
  // delivery metadata under X-Queue-*.
  const valid = await verifyDelivery(raw, {
    signature: c.req.header("X-Queue-Signature"),
    timestamp: c.req.header("X-Queue-Timestamp"),
    keyId: c.req.header("X-Queue-Key-Id"),
  });
  if (!valid) return c.json({ error: "invalid signature" }, 401);

  const { post_id, recheck } = JSON.parse(raw || "{}") as { post_id?: number; recheck?: boolean };
  if (!post_id) return c.json({ error: "post_id required" }, 400);

  // The post's scheduled job fired — clear its id so reconciliation doesn't try
  // to cancel a delivered job. A re-check is not that job, and the column may
  // now hold a newer one if the author rescheduled the post.
  if (!recheck) await run("UPDATE posts SET queue_job_id = NULL WHERE id = ?", [post_id]);

  const result = await publishPost(
    post_id,
    { env: c.env, origin: new URL(c.req.url).origin },
    recheck ? "recheck" : "deliver",
  );
  if (!result) return c.json({ error: "post not found or empty" }, 404);
  // 200 so the queue marks the job done even if a channel rejected the content
  // (a platform-level rejection isn't a delivery failure to retry).
  return c.json(result);
});

// ── Stats ──

app.get("/api/stats", async (c) => {
  const totalPosts = await get<{ count: number }>("SELECT COUNT(*) as count FROM posts");
  const scheduled = await get<{ count: number }>("SELECT COUNT(*) as count FROM posts WHERE status = 'scheduled'");
  const drafts = await get<{ count: number }>("SELECT COUNT(*) as count FROM posts WHERE status = 'draft'");
  const published = await get<{ count: number }>("SELECT COUNT(*) as count FROM posts WHERE status = 'published'");
  const channels = await get<{ count: number }>("SELECT COUNT(*) as count FROM channels");

  const perChannel = await query(
    `SELECT c.id, c.name, c.platform, c.color, COUNT(pc.post_id) as post_count
     FROM channels c
     LEFT JOIN post_channels pc ON pc.channel_id = c.id
     GROUP BY c.id ORDER BY post_count DESC`
  );

  const perLabel = await query(
    `SELECT l.id, l.name, l.color, COUNT(pl.post_id) as post_count
     FROM labels l
     LEFT JOIN post_labels pl ON pl.label_id = l.id
     GROUP BY l.id ORDER BY post_count DESC`
  );

  // Posts per day for the last 30 days
  const daily = await query(
    `SELECT date(scheduled_at) as day, COUNT(*) as count
     FROM posts
     WHERE scheduled_at >= datetime('now', '-30 days')
     GROUP BY day ORDER BY day ASC`
  );

  return c.json({
    total: totalPosts?.count || 0,
    scheduled: scheduled?.count || 0,
    drafts: drafts?.count || 0,
    published: published?.count || 0,
    channels: channels?.count || 0,
    per_channel: perChannel,
    per_label: perLabel,
    daily,
  });
});

export default app;

/**
 * A post can carry a video, and it reaches the platforms that can take one.
 *
 * Two failure modes matter more than the happy path:
 *
 *   • Publishing the text and quietly dropping the video. Every platform here
 *     accepts a text-only post, so a video that never got attached still comes
 *     back "successful" — the author finds out from their timeline. So every
 *     check below reads the video off the call the app actually made.
 *
 *   • Calling a channel delivered when nothing is live. TikTok's upload can
 *     succeed while leaving the video as a draft in the creator's inbox; a
 *     "published" row there would hide a post that never went out.
 *
 * Run with `pnpm test`.
 */
import { boot, check, section, report, EXAMPLE_FILE_BYTES } from "./harness.mjs";

// X's chunked upload, as the broker's raw request reaches it. Records every
// call so a check can read what was sent; `processing` decides what X says
// after finalize, one state per STATUS check.
function xUpload({ processing = ["succeeded"] } = {}) {
  const calls = [];
  let checks = 0;
  return {
    calls,
    async proxyRequest(service, _org, req) {
      calls.push({ service, ...req });
      const ok = (data) => ({ data: { data }, error: null, successful: true });
      if (req.endpoint === "/2/media/upload/initialize") return ok({ id: "xm-1" });
      if (/\/append$/.test(req.endpoint)) return ok({});
      if (/\/finalize$/.test(req.endpoint)) return ok({ id: "xm-1", processing_info: { state: "pending", check_after_secs: 0 } });
      if (req.endpoint === "/2/media/upload") {
        const state = processing[Math.min(checks++, processing.length - 1)];
        return ok({ id: "xm-1", processing_info: { state, check_after_secs: 0, ...(state === "failed" ? { error: { message: "InvalidMedia" } } : {}) } });
      }
      return { data: null, error: `no stub for ${req.endpoint}`, successful: false };
    },
  };
}

const VIDEO = "https://app.example.com/api/uploads/ab12-clip.mp4";
const IMAGE = "https://app.example.com/api/uploads/cd34-photo.jpg";

async function channels(h) {
  const mk = (name, platform, extra = {}) =>
    h.post("/api/channels", { name, platform, ...extra }).then((r) => r.body);
  return {
    tiktok: await mk("TikTok", "tiktok"),
    facebook: await mk("Page", "facebook", { platform_account_id: "9001" }),
    x: await mk("X", "twitter"),
    linkedin: await mk("LinkedIn", "linkedin"),
  };
}

const by = (results, id) => results.find((r) => r.channelId === id);

section("A video post reaches the platforms that can take one");
{
  const x = xUpload();
  const h = await boot({ proxyRequest: x.proxyRequest });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "our new spot",
    channel_ids: [ch.tiktok.id, ch.facebook.id, ch.x.id, ch.linkedin.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const res = (await h.post(`/api/posts/${post.id}/publish`)).body.results;

  check("TikTok takes it", by(res, ch.tiktok.id).success);
  check("Facebook takes it", by(res, ch.facebook.id).success);
  check("X takes it", by(res, ch.x.id).success, by(res, ch.x.id).error);
  check("LinkedIn refuses it, and says why",
    !by(res, ch.linkedin.id).success && /video posts aren't supported yet/.test(by(res, ch.linkedin.id).error));

  check("sends nothing at all to the one that can't take it", h.sends.length === 3,
    h.sends.map((s) => s.toolSlug).join(", "));
  check("the tweet carries the uploaded video, not just the text",
    JSON.stringify(h.sends.find((s) => s.service === "twitter")?.images) === '["xm-1"]',
    JSON.stringify(h.sends.find((s) => s.service === "twitter")));
  check("the video itself reached TikTok, not just the caption",
    h.sends.find((s) => s.service === "tiktok")?.video === VIDEO,
    JSON.stringify(h.sends.find((s) => s.service === "tiktok")));
  check("the video itself reached Facebook, not just the message",
    h.sends.find((s) => s.service === "facebook")?.video === VIDEO);
  check("Facebook posted it as a video, not as a plain text post",
    h.sends.find((s) => s.service === "facebook")?.toolSlug === "FACEBOOK_CREATE_VIDEO_POST");
  check("the post is partial, not published",
    h.row("SELECT status FROM posts WHERE id = ?", post.id).status === "partial");
  check("the refused channel is retryable, not stuck as delivered",
    h.rows("SELECT status FROM post_channels WHERE post_id = ? AND status = 'failed'", post.id).length === 1);
}

section("An X video goes up in X's own chunked upload, whole, before the tweet");
{
  const x = xUpload({ processing: ["in_progress", "succeeded"] });
  const h = await boot({ proxyRequest: x.proxyRequest });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "clip", channel_ids: [ch.x.id], media: [{ url: VIDEO, type: "video" }],
  })).body;
  const r = (await h.post(`/api/posts/${post.id}/publish`)).body.results[0];

  check("it is published", r.success, r.error);
  check("every step went to X through the broker", x.calls.every((c) => c.service === "twitter"));
  const init = x.calls[0];
  check("initialize names the file's real size and type, as a tweet video",
    init.body?.total_bytes === EXAMPLE_FILE_BYTES && init.body?.media_type === "video/mp4" && init.body?.media_category === "tweet_video",
    JSON.stringify(init.body));
  const appends = x.calls.filter((c) => /\/append$/.test(c.endpoint));
  const sent = appends.reduce((n, c) => n + Buffer.from(c.body.media, "base64").length, 0);
  check("every byte was appended, in order", sent === EXAMPLE_FILE_BYTES &&
    appends.every((c, i) => c.body.segment_index === i), `${sent} bytes in ${appends.length}`);
  check("no request body passes the broker's 4.5 MiB limit",
    appends.every((c) => JSON.stringify(c.body).length <= 4_718_592));
  check("it waited for X to finish processing before tweeting",
    x.calls.filter((c) => c.endpoint === "/2/media/upload").length === 2 &&
      x.calls.at(-1).parameters?.some((p) => p.name === "command" && p.value === "STATUS" && p.in === "query"));
}

section("An X video X can't process fails the channel, and tweets nothing");
{
  const x = xUpload({ processing: ["failed"] });
  const h = await boot({ proxyRequest: x.proxyRequest });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "bad file", channel_ids: [ch.x.id], media: [{ url: VIDEO, type: "video" }],
  })).body;
  const r = (await h.post(`/api/posts/${post.id}/publish`)).body.results[0];
  check("the channel fails with X's reason", !r.success && /couldn't process the video: InvalidMedia/.test(r.error), r.error);
  check("and no tweet went out with the text alone", h.sends.length === 0);
}

section("A video X doesn't take is refused before anything is uploaded");
{
  const x = xUpload();
  const h = await boot({ proxyRequest: x.proxyRequest });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "avi", channel_ids: [ch.x.id], media: [{ url: "https://app.example.com/api/uploads/ef56-clip.avi", type: "video" }],
  })).body;
  const r = (await h.post(`/api/posts/${post.id}/publish`)).body.results[0];
  check("it says which formats X takes", !r.success && /MP4, MOV or WebM/.test(r.error), r.error);
  check("and nothing reached X", x.calls.length === 0 && h.sends.length === 0);
}

section("A TikTok upload that lands in the inbox is not a published post");
{
  const h = await boot({ tiktokPublished: () => false });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "draft only",
    channel_ids: [ch.tiktok.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const res = (await h.post(`/api/posts/${post.id}/publish`)).body.results;
  check("the channel fails rather than reporting a post nobody can see",
    !res[0].success && /draft in the TikTok app/.test(res[0].error), res[0].error);
  check("the post is not marked published",
    h.row("SELECT status FROM posts WHERE id = ?", post.id).status === "failed");
}

section("Attachments no platform accepts are refused before anything is sent");
{
  const h = await boot();
  const ch = await channels(h);
  const mixed = (await h.post("/api/posts", {
    content: "both",
    channel_ids: [ch.tiktok.id, ch.facebook.id],
    media: [{ url: IMAGE, type: "image" }, { url: VIDEO, type: "video" }],
  })).body;

  const res = (await h.post(`/api/posts/${mixed.id}/publish`)).body.results;
  check("images and a video together fail every channel",
    res.every((r) => !r.success && /either images or a video/.test(r.error)), res[0]?.error);
  check("and nothing was sent", h.sends.length === 0);

  const two = (await h.post("/api/posts", {
    content: "two clips",
    channel_ids: [ch.tiktok.id],
    media: [{ url: VIDEO, type: "video" }, { url: VIDEO + "?b", type: "video" }],
  })).body;
  const res2 = (await h.post(`/api/posts/${two.id}/publish`)).body.results;
  check("a second video is refused too",
    !res2[0].success && /one video/.test(res2[0].error), res2[0].error);
}

section("Image posts are untouched by any of this");
{
  const h = await boot();
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "look at this",
    channel_ids: [ch.tiktok.id, ch.facebook.id, ch.x.id],
    media: [{ url: IMAGE, type: "image" }],
  })).body;

  const res = (await h.post(`/api/posts/${post.id}/publish`)).body.results;
  check("TikTok still gets a photo post",
    by(res, ch.tiktok.id).success &&
      h.sends.some((s) => s.toolSlug === "TIKTOK_POST_PHOTO" && s.images?.[0] === IMAGE));
  check("Facebook still gets a photo post",
    by(res, ch.facebook.id).success &&
      h.sends.some((s) => s.toolSlug === "FACEBOOK_CREATE_PHOTO_POST" && s.images?.[0] === IMAGE));
  check("X still gets the image attached, not the text on its own",
    by(res, ch.x.id).success &&
      h.sends.find((s) => s.service === "twitter")?.images?.[0] === `media-${IMAGE}`,
    JSON.stringify(h.sends.find((s) => s.service === "twitter")));
}

section("The stored type is what decides, and it survives the round trip");
{
  const h = await boot();
  const ch = await channels(h);
  // A bare string is the shape a pasted link arrives in: the extension is all
  // there is to go on, so a .mp4 link must not be filed as an image and sent
  // to an image endpoint.
  const post = (await h.post("/api/posts", {
    content: "pasted",
    channel_ids: [ch.tiktok.id],
    media: [VIDEO],
  })).body;
  check("a pasted .mp4 URL is stored as a video", post.media[0].type === "video",
    JSON.stringify(post.media));

  const reread = (await h.get(`/api/posts/${post.id}`)).body;
  check("and reads back as one", reread.media[0].type === "video");

  await h.put(`/api/posts/${post.id}`, { media: [{ url: IMAGE, type: "image" }] });
  const edited = (await h.get(`/api/posts/${post.id}`)).body;
  check("replacing the video with an image leaves only the image",
    edited.media.length === 1 && edited.media[0].type === "image" && edited.media[0].url === IMAGE,
    JSON.stringify(edited.media));

  const res = (await h.post(`/api/posts/${post.id}/publish`)).body.results;
  check("and it publishes down the photo path", res[0].success &&
    h.sends.some((s) => s.toolSlug === "TIKTOK_POST_PHOTO"));
}


/**
 * TikTok's Content Posting API is asynchronous: both the video upload and the
 * photo post return once TikTok has *accepted* the job, and the post only
 * appears after a download/transcode/moderation pass that can still reject it.
 *
 * A channel marked published is terminal — publishPost() never sends to it
 * again — so believing that acceptance is what makes a post that failed
 * moderation invisible forever. Everything below is about never doing that.
 */

section("A TikTok post is only published once TikTok says it is");
{
  const h = await boot();
  const ch = await channels(h);
  h.db.prepare("UPDATE channels SET profile_handle = ? WHERE id = ?").run("thespot", ch.tiktok.id);
  const post = (await h.post("/api/posts", {
    content: "our new spot",
    channel_ids: [ch.tiktok.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const r = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.tiktok.id);

  check("it asked TikTok what happened before calling it published", h.polls.length === 1, h.polls.join(","));
  check("and it is published", r.success);
  check("with a link to the post TikTok reported", r.url === "https://www.tiktok.com/@thespot/video/7500", r.url);
}

section("A TikTok post that fails moderation is a failed channel, not a delivered one");
{
  const h = await boot({ tiktokStatus: () => ({ status: "FAILED", fail_reason: "spam_risk_text" }) });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "buy now",
    channel_ids: [ch.tiktok.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const r = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.tiktok.id);

  check("the channel fails, and says what TikTok objected to",
    !r.success && /flagged the caption as spam/.test(r.error), r.error);
  check("the row is failed, so the author can fix the caption and retry",
    h.row("SELECT status FROM post_channels WHERE post_id = ?", post.id).status === "failed");
  check("the post is not marked published",
    h.row("SELECT status FROM posts WHERE id = ?", post.id).status !== "published");
}

section("A TikTok post left as an inbox draft is not a published post");
{
  const h = await boot({ tiktokStatus: () => ({ status: "SEND_TO_USER_INBOX" }) });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "draft",
    channel_ids: [ch.tiktok.id],
    media: [{ url: IMAGE, type: "image" }],
  })).body;

  const r = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.tiktok.id);
  check("the photo path polls too — it is just as asynchronous", h.polls.length === 1);
  check("and a draft is reported as one, not as a delivery",
    !r.success && /left it as a draft/.test(r.error), r.error);
}

section("A TikTok post TikTok hasn't ruled on is re-checked, never re-sent");
{
  // TikTok never reaches a verdict on the first publish, then completes by the
  // time the next delivery looks. This is the case that would double-post: the
  // channel is not published, and re-initiating the same publish_id is exactly
  // what TikTok's docs say never to do.
  let verdict = { status: "PROCESSING_UPLOAD" };
  const h = await boot({ tiktokStatus: () => verdict });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "still cooking",
    channel_ids: [ch.tiktok.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const first = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.tiktok.id);
  check("it is neither published nor failed", !first.success && first.pending === true);
  check("and it says so plainly", /still processing/.test(first.error), first.error);

  const row = h.row("SELECT status, ref, error FROM post_channels WHERE post_id = ?", post.id);
  check("the row stays pending, holding the id TikTok gave us",
    row.status === "pending" && row.ref === "tt-1", JSON.stringify(row));
  check("the post reads partial, so the author still has a retry to press",
    h.row("SELECT status FROM posts WHERE id = ?", post.id).status === "partial",
    h.row("SELECT status FROM posts WHERE id = ?", post.id).status);

  verdict = { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7501"] };
  const sendsBefore = h.sends.length;
  const second = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.tiktok.id);

  check("the next delivery confirms it instead of uploading again",
    second.success && h.sends.length === sendsBefore, `${sendsBefore} -> ${h.sends.length}`);
  check("and the post is published now",
    h.row("SELECT status FROM posts WHERE id = ?", post.id).status === "published");
}


section("An unconfirmed TikTok post arranges its own follow-up");
{
  // Nobody is watching the request once it returns, so the re-check has to be
  // queued work. It goes to /api/internal/publish — the same endpoint the
  // scheduler uses — because publishPost already re-checks rather than re-sends.
  let verdict = { status: "PROCESSING_UPLOAD" };
  const h = await boot({ queue: true, tiktokStatus: () => verdict });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "still cooking",
    channel_ids: [ch.tiktok.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  await h.post(`/api/posts/${post.id}/publish`);

  check("it queued exactly one follow-up", h.queued.length === 1, JSON.stringify(h.queued));
  const job = h.queued[0]?.body ?? {};
  check("aimed at the endpoint that re-checks, carrying this post",
    /\/api\/internal\/publish$/.test(job.target_url || "") && job.payload?.post_id === post.id,
    JSON.stringify(job));
  check("marked as a re-check, with a key that can't collide with the scheduled delivery",
    job.payload?.recheck === true && /^recheck:/.test(job.idempotency_key || ""), JSON.stringify(job));
  check("a minute out, not immediately",
    Math.round((Date.parse(job.run_at) - Date.now()) / 1000) >= 55, job.run_at);
  check("and the schedule column is untouched — that job is the post's own",
    h.row("SELECT queue_job_id FROM posts WHERE id = ?", post.id).queue_job_id === null);

  // The follow-up lands and TikTok has made up its mind: it confirms, and asks
  // for nothing further.
  verdict = { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7502"] };
  await h.post(`/api/posts/${post.id}/publish`);
  check("once it settles, nothing more is queued", h.queued.length === 1, JSON.stringify(h.queued));
  check("and the post is published",
    h.row("SELECT status FROM posts WHERE id = ?", post.id).status === "published");
}

section("A post TikTok never rules on stops waiting, and hands the retry back");
{
  // The ladder is the runaway guard: without it a publish_id the platform never
  // settles would re-queue itself forever. At its end the row must stop being
  // pending — a pending row's retry only re-checks, so a post the platform
  // silently dropped could otherwise never be sent again.
  const h = await boot({ queue: true, tiktokStatus: () => ({ status: "PROCESSING_UPLOAD" }) });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "never settles",
    channel_ids: [ch.tiktok.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  await h.post(`/api/posts/${post.id}/publish`);
  check("the first delivery queues a follow-up", h.queued.length === 1);

  // Stand on the ladder's last rung, as a run of deliveries would have left us.
  // The claim bumps attempts before the re-check reads it, so 4 here is the 5th
  // and final delay.
  h.db.prepare("UPDATE post_channels SET attempts = 4 WHERE post_id = ?").run(post.id);
  await h.post(`/api/posts/${post.id}/publish`);
  check("the last rung still queues one", h.queued.length === 2, JSON.stringify(h.queued.length));

  const sendsBefore = h.sends.length;
  const last = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.tiktok.id);
  check("past it, nothing more is queued", h.queued.length === 2);
  check("and it still didn't upload again on its own", h.sends.length === sendsBefore);
  const row = h.row("SELECT status, ref, error FROM post_channels WHERE post_id = ?", post.id);
  check("the channel is failed now, with the id kept for reference",
    row.status === "failed" && row.ref === "tt-1", JSON.stringify(row));
  check("and it tells the author to look before retrying, because a retry re-sends",
    !last.success && /never confirmed/.test(last.error) && /uploads it again/.test(last.error), last.error);

  await h.post(`/api/posts/${post.id}/publish`);
  check("a retry after that really does send it again", h.sends.length === sendsBefore + 1);
}

section("A Facebook video is only published once Facebook has processed it");
{
  const h = await boot();
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "page video",
    channel_ids: [ch.facebook.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const r = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.facebook.id);
  check("it read the Page's videos before calling it published",
    h.polls.includes("fb:9001"), h.polls.join(","));
  check("and it is published", r.success);
  check("linking to the video's own permalink, made absolute",
    r.url === "https://www.facebook.com/thepage/videos/fbv-1/", r.url);
}

section("A Facebook video Facebook can't process is a failed channel");
{
  const h = await boot({ facebookVideoStatus: () => "error" });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "broken file",
    channel_ids: [ch.facebook.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const r = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.facebook.id);
  check("the channel fails, and says what went wrong",
    !r.success && /couldn't process the video/.test(r.error), r.error);
  check("the row is failed, so the author can fix the file and retry",
    h.row("SELECT status FROM post_channels WHERE post_id = ?", post.id).status === "failed");
}

section("A Facebook video still processing is re-checked, never re-uploaded");
{
  // Not listed at first, then processing, then ready: each is "not yet".
  let state = null;
  const h = await boot({ queue: true, facebookVideoStatus: () => state });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "slow encode",
    channel_ids: [ch.facebook.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const first = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.facebook.id);
  check("a video Facebook hasn't listed yet is pending, not failed",
    !first.success && first.pending === true, first.error);
  check("the row holds the video id", h.row("SELECT status, ref FROM post_channels WHERE post_id = ?", post.id).ref === "fbv-1");
  check("and a follow-up is queued", h.queued.length === 1);

  state = "processing";
  const sendsBefore = h.sends.length;
  const second = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.facebook.id);
  check("still processing stays pending", second.pending === true && /still processing/.test(second.error), second.error);

  state = "ready";
  const third = by((await h.post(`/api/posts/${post.id}/publish`)).body.results, ch.facebook.id);
  check("once ready it is published", third.success);
  check("and it was never uploaded a second time", h.sends.length === sendsBefore, `${sendsBefore} -> ${h.sends.length}`);
  check("the post is published",
    h.row("SELECT status FROM posts WHERE id = ?", post.id).status === "published");
}

section("Without the managed queue, publishing still works — it just can't self-resolve");
{
  // The self-hosted case. Scheduling degrades to nothing, so the in-request
  // poll is the only confirmation there is, and it must not take the post down
  // with it when there's no queue to fall back on.
  const h = await boot({ tiktokStatus: () => ({ status: "PROCESSING_UPLOAD" }) });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "no queue here",
    channel_ids: [ch.tiktok.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;

  const res = await h.post(`/api/posts/${post.id}/publish`);
  check("the publish still succeeds as a request", res.status === 200);
  check("nothing was queued", h.queued.length === 0);
  check("and the row still holds the id, so a manual retry can confirm it",
    h.row("SELECT status, ref FROM post_channels WHERE post_id = ?", post.id).ref === "tt-1");
}

section("A re-check touches only the channel waiting on a verdict");
{
  // The follow-up fires minutes after the post first went out. By then the
  // author may have edited it: rescheduled it, added a channel. A re-check must
  // ask TikTok about its one pending channel and do nothing else — not publish
  // the new channel early, not retry the failed one, not forget the new job.
  let verdict = { status: "PROCESSING_UPLOAD" };
  const h = await boot({ queue: true, tiktokStatus: () => verdict });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "launch clip",
    channel_ids: [ch.tiktok.id, ch.linkedin.id],
    media: [{ url: VIDEO, type: "video" }],
  })).body;
  await h.post(`/api/posts/${post.id}/publish`);
  check("TikTok is waiting and LinkedIn refused the video",
    h.row("SELECT status FROM post_channels WHERE post_id = ? AND channel_id = ?", post.id, ch.tiktok.id).status === "pending" &&
    h.row("SELECT status FROM post_channels WHERE post_id = ? AND channel_id = ?", post.id, ch.linkedin.id).status === "failed");

  // The author reschedules the post for tomorrow and adds Facebook to it.
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  await h.put(`/api/posts/${post.id}`, {
    status: "scheduled", scheduled_at: tomorrow,
    channel_ids: [ch.tiktok.id, ch.linkedin.id, ch.facebook.id],
  });
  const jobId = h.row("SELECT queue_job_id FROM posts WHERE id = ?", post.id).queue_job_id;
  check("the reschedule booked its own job", !!jobId, jobId);

  verdict = { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7600"] };
  const sendsBefore = h.sends.length;
  const r = await h.deliver({ post_id: post.id, recheck: true });
  check("the re-check is accepted as a genuine delivery", r.status === 200, JSON.stringify(r));
  check("TikTok is confirmed",
    h.row("SELECT status FROM post_channels WHERE post_id = ? AND channel_id = ?", post.id, ch.tiktok.id).status === "published");
  check("nothing was sent: Facebook waits for tomorrow, LinkedIn for the author's retry",
    h.sends.length === sendsBefore, JSON.stringify(h.sends.slice(sendsBefore)));
  check("Facebook is still pending, not published early",
    h.row("SELECT status FROM post_channels WHERE post_id = ? AND channel_id = ?", post.id, ch.facebook.id).status === "pending");
  check("and tomorrow's job is still on the post, so editing or deleting can cancel it",
    h.row("SELECT queue_job_id FROM posts WHERE id = ?", post.id).queue_job_id === jobId);
}

section("The scheduled delivery still sends every channel and clears its job");
{
  const h = await boot({ queue: true });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", {
    content: "on schedule",
    channel_ids: [ch.x.id, ch.facebook.id],
    status: "scheduled",
    scheduled_at: new Date(Date.now() + 3_600_000).toISOString(),
  })).body;
  check("scheduling booked a job", !!h.row("SELECT queue_job_id FROM posts WHERE id = ?", post.id).queue_job_id);

  const r = await h.deliver({ post_id: post.id });
  check("the delivery is accepted", r.status === 200, JSON.stringify(r));
  check("both channels went out", h.sends.length === 2, JSON.stringify(h.sends));
  check("and the fired job is cleared",
    h.row("SELECT queue_job_id FROM posts WHERE id = ?", post.id).queue_job_id === null);
}

section("A delivery the queue didn't sign is refused");
{
  const h = await boot({ queue: true });
  const ch = await channels(h);
  const post = (await h.post("/api/posts", { content: "x", channel_ids: [ch.x.id] })).body;
  const r = await h.post("/api/internal/publish", { post_id: post.id });
  check("unsigned: 401, nothing sent", r.status === 401 && h.sends.length === 0, JSON.stringify(r));
}

section("A post marked as made with AI is labelled on TikTok, and only then");
{
  const h = await boot();
  const ch = await channels(h);
  const plain = (await h.post("/api/posts", {
    content: "filmed for real", channel_ids: [ch.tiktok.id], media: [{ url: VIDEO, type: "video" }],
  })).body;
  const ai = (await h.post("/api/posts", {
    content: "my avatar says hi", channel_ids: [ch.tiktok.id], media: [{ url: VIDEO, type: "video" }],
    ai_generated: true,
  })).body;
  check("the API says which post is AI-generated", ai.ai_generated === true && plain.ai_generated === false,
    `${ai.ai_generated} ${plain.ai_generated}`);

  await h.post(`/api/posts/${plain.id}/publish`);
  await h.post(`/api/posts/${ai.id}/publish`);
  const ups = h.sends.filter((s) => s.toolSlug === "TIKTOK_UPLOAD_VIDEO");
  check("the AI post's upload carries TikTok's AI label", ups[1]?.aigc === true, JSON.stringify(ups[1]));
  check("the other post's upload does not", ups[0]?.aigc === false, JSON.stringify(ups[0]));

  const edited = (await h.put(`/api/posts/${plain.id}`, { ai_generated: true })).body;
  check("the flag can be set on an existing post", edited.ai_generated === true, JSON.stringify(edited.ai_generated));
  const untouched = (await h.put(`/api/posts/${ai.id}`, { content: "my avatar says hello" })).body;
  check("an edit that leaves the flag out keeps it", untouched.ai_generated === true);
}

report();

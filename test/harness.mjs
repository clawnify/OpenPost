/**
 * Run this app's real Hono server against node:sqlite, in-process.
 *
 * The app's storage layer (@clawnify/db) already abstracts its backend behind a
 * `StorageBinding` — a `query(sql, params)` call — so a third implementation
 * over node:sqlite needs no change to the server at all. That is what makes an
 * end-to-end check possible with no dev server, no hosted database and no
 * deploy: the real Hono app, the real schema, real SQL.
 *
 * Requires Node 22.5+ for node:sqlite. `pnpm test` bundles the server first.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(HERE, "..", "schema.sql"), "utf8");
const BUNDLE = join(HERE, ".server.mjs");

// A fresh module instance per scenario: the server holds module-level state
// (the db/credentials singletons), so scenarios would leak into each other if
// they shared one import. A cache-busting query gives each its own copy.
let instance = 0;

function storage(db) {
  return {
    async query(sql, params = []) {
      const head = sql.trim().slice(0, 6).toUpperCase();
      const stmt = db.prepare(sql);
      if (head === "SELECT" || head === "PRAGMA" || head.startsWith("WITH")) {
        return { rows: stmt.all(...params) };
      }
      const r = stmt.run(...params);
      return { rows: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  };
}

/**
 * Stand-in for the Clawnify credential broker. Every publish the app makes is
 * appended to `sends`, so "did this post go out twice" is a counted fact rather
 * than something inferred from the response.
 *
 * `plan.linkedinOk()` is read per call so a scenario can make LinkedIn fail and
 * then recover, which is how a partial post and its retry are reproduced.
 */
function broker(plan = {}) {
  const sends = [];
  // Every status check the app made, so "did it confirm before calling this
  // published" is a counted fact rather than something inferred.
  const polls = [];
  const linkedinOk = plan.linkedinOk ?? (() => true);
  // TikTok's upload action can succeed while leaving the video unpublished — a
  // draft in the creator's inbox rather than a post on their profile. The
  // scenario picks which of the two happened.
  const tiktokPublished = plan.tiktokPublished ?? (() => true);
  // TikTok only *accepts* a post synchronously; whether it went live is a
  // separate status call, and the scenario decides what that call reports.
  // Called once per poll, so a scenario can return PROCESSING_UPLOAD forever to
  // reproduce a post the app never gets a verdict on.
  const tiktokStatus = plan.tiktokStatus ?? (() => ({ status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["7500"] }));
  // Facebook video is accepted the same way: the Page's video list then says
  // ready / processing / error. null means the video isn't listed at all.
  const facebookVideoStatus = plan.facebookVideoStatus ?? (() => "ready");
  // The one account the org's Instagram connection signs in as (Instagram
  // Login: one token, one account). null means Instagram isn't connected.
  const instagramMe = plan.instagramMe ?? (() => ({ id: "ig-100", username: "rubenlen10" }));
  // The org's connected accounts, for a scenario about several of them:
  // [{ service, account, label, isDefault }], read per call so a scenario can
  // disconnect one. Absent, the binding has no listConnections at all: a
  // credentials worker from before accounts could be named.
  const connections = plan.connections ?? null;
  const fbVideos = [];
  return {
    sends,
    polls,
    binding: {
      ...(plan.proxyRequest ? { proxyRequest: plan.proxyRequest } : {}),
      async getToken() { return null; },
      async listConnected() { return []; },
      ...(connections ? { async listConnections() { return connections(); } } : {}),
      async getCredentials() { return null; },
      // The broker stages a file and hands back an opaque descriptor; the app's
      // only correct use is to forward it, so the stub returns a marked object
      // the assertions can recognise on the far side.
      async stageFile(service, toolSlug, file) {
        return { descriptor: { staged: file.url, tool: toolSlug }, error: null };
      },
      async executeTool(service, toolSlug, args, _orgId, opts) {
        // The account the call named; null is the org's default connection.
        // Every send below records it as `as`.
        const as = opts?.account ?? null;
        // A named account must be one the org has connected. The real broker
        // refuses anything else rather than falling back to the default.
        const conn = as ? (connections?.() ?? []).find((c) => c.service === service && c.account === as) : null;
        if (as && !conn) {
          return { data: null, error: `No ${service} account ${as} is connected. Connect or reconnect it.`, successful: false };
        }
        switch (toolSlug) {
          case "TWITTER_USER_LOOKUP_ME":
            return { data: { data: { name: "Test", username: "test" } }, error: null, successful: true };
          case "LINKEDIN_GET_MY_INFO":
            // Signed in as the named account, the member is that account.
            if (conn) return { data: { id: conn.account, localizedFirstName: conn.label }, error: null, successful: true };
            return linkedinOk()
              ? { data: { id: "li-me", localizedFirstName: "Test", localizedLastName: "User" }, error: null, successful: true }
              : { data: null, error: "LinkedIn token expired", successful: false };
          case "TWITTER_UPLOAD_MEDIA":
            // Not a send: uploading media posts nothing. It only mints the id
            // the tweet then attaches, so a tweet that lost its image still
            // shows up below as a send with no media ids.
            return { data: { data: { id: `media-${args.media?.staged ?? "?"}` } }, error: null, successful: true };
          case "TWITTER_CREATION_OF_A_POST":
            sends.push({ service, toolSlug, as, text: args.text, images: args.media_media_ids });
            return { data: { data: { id: `tw-${sends.length}` } }, error: null, successful: true };
          case "LINKEDIN_CREATE_LINKED_IN_POST":
            sends.push({ service, toolSlug, as, text: args.commentary, images: args.images, author: args.author });
            return { data: { x_restli_id: `li-${sends.length}` }, error: null, successful: true };
          case "LINKEDIN_UPLOAD_VIDEO":
            // Not a send: an uploaded video is an asset until a post uses it.
            // The real answer's shape isn't published; the app reads the URN
            // wherever it is, so the stub nests it.
            return { data: { response_data: { video: `urn:li:video:V${args.video_url?.length ?? 0}` } }, error: null, successful: true };
          case "LINKEDIN_CREATE_VIDEO_POST":
            sends.push({ service, toolSlug, as, text: args.commentary, video: args.video_urn });
            return { data: { post_urn: `urn:li:share:${7000 + sends.length}` }, error: null, successful: true };
          case "INSTAGRAM_GET_USER_INFO": {
            const me = conn ? { id: conn.account, username: conn.label.replace(/^@/, "") } : instagramMe();
            return me
              ? { data: { ...me, profile_picture_url: `https://pics.example/${me.username}.jpg`, biography: `${me.username} bio` }, error: null, successful: true }
              : { data: null, error: "Instagram is not connected", successful: false };
          }
          case "INSTAGRAM_POST_IG_USER_MEDIA":
          case "INSTAGRAM_CREATE_CAROUSEL_CONTAINER":
            // Not a send: a container is a draft until it is published.
            return { data: { id: `container-${args.ig_user_id}` }, error: null, successful: true };
          case "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH":
            sends.push({ service, toolSlug, as, account: args.ig_user_id });
            return { data: { id: `igpost-${sends.length}` }, error: null, successful: true };
          case "TIKTOK_UPLOAD_VIDEO":
            sends.push({ service, toolSlug, as, text: args.caption, video: args.file_to_upload?.staged, aigc: args.is_aigc });
            return {
              data: { publish_id: `tt-${sends.length}`, published: tiktokPublished(), upload_completed: true },
              error: null,
              successful: true,
            };
          case "TIKTOK_POST_PHOTO":
            sends.push({ service, toolSlug, as, text: args.description, images: args.photo_images });
            return { data: { publish_id: `tt-${sends.length}` }, error: null, successful: true };
          case "TIKTOK_FETCH_PUBLISH_STATUS": {
            // Not a send: asking TikTok what happened posts nothing. Composio
            // wraps TikTok's body twice — data.data plus a sibling data.error.
            polls.push(args.publish_id);
            const body = tiktokStatus(args.publish_id, polls.length);
            return { data: { data: body, error: { code: "ok", message: "", log_id: "l1" } }, error: null, successful: true };
          }
          case "FACEBOOK_CREATE_VIDEO_POST": {
            sends.push({ service, toolSlug, as, text: args.description, video: args.file_url });
            const id = `fbv-${sends.length}`;
            fbVideos.push(id);
            return { data: { id }, error: null, successful: true };
          }
          case "FACEBOOK_GET_PAGE_VIDEOS": {
            // Not a send: reading the Page's videos posts nothing.
            polls.push(`fb:${args.page_id}`);
            const data = fbVideos
              .map((id) => ({ id, status: facebookVideoStatus(id, polls.length), permalink_url: `/thepage/videos/${id}/` }))
              .filter((v) => v.status !== null)
              .map((v) => ({ ...v, status: { video_status: v.status } }));
            return { data: { data }, error: null, successful: true };
          }
          case "FACEBOOK_CREATE_POST":
            sends.push({ service, toolSlug, as, text: args.message });
            return { data: { id: `fb-${sends.length}` }, error: null, successful: true };
          case "FACEBOOK_CREATE_PHOTO_POST":
            sends.push({ service, toolSlug, as, text: args.message, images: [args.url] });
            return { data: { post_id: `fb-${sends.length}` }, error: null, successful: true };
          default:
            return { data: null, error: `harness has no stub for ${toolSlug}`, successful: false };
        }
      },
    },
  };
}

// The managed queue is a plain HTTPS call, so intercepting fetch is enough to
// see what the app asked the platform to do later. Installed once — scenarios
// run in one process — and each boot only reads the entries made after it.
const enqueued = [];
const realFetch = globalThis.fetch;

// The queue signs each delivery to /api/internal/publish with an ES256 key the
// app looks up by id, falling back to the platform's JWKS for an id it doesn't
// embed. Serving a test key there lets a scenario send a delivery the app
// genuinely verifies, rather than a route that skips the check.
const DELIVERY_KID = "harness-test-key";
const deliveryKeys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const deliveryJwk = { ...(await crypto.subtle.exportKey("jwk", deliveryKeys.publicKey)), kid: DELIVERY_KID };

globalThis.fetch = async (url, init) => {
  if (String(url) === "https://services.clawnify.com/.well-known/jwks.json") {
    return new Response(JSON.stringify({ keys: [deliveryJwk] }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (String(url).startsWith("https://services.clawnify.com/queue")) {
    enqueued.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") });
    return new Response(JSON.stringify({ job_id: `job-${enqueued.length}` }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return realFetch(url, init);
};

/** A running app with an empty database, plus helpers to drive it over HTTP. */
export async function boot(plan = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const { default: app } = await import(`${BUNDLE}?${instance++}`);
  const b = broker(plan);
  const queueMark = enqueued.length;
  const env = {
    STORAGE: storage(db),
    CREDENTIALS: b.binding,
    CLAWNIFY_ORG_ID: "org-test",
    // Present only when the scenario is about deferred work. Its absence is the
    // self-hosted deploy, where scheduling degrades to nothing.
    ...(plan.queue || plan.token ? { CLAWNIFY_TOKEN: "tok-test" } : {}),
    // An in-memory R2 bucket, for scenarios about stored files.
    ...(plan.uploads ? { UPLOADS: plan.uploads } : {}),
  };

  const send = async (method, path, body) => {
    const res = await app.request(
      path,
      body === undefined
        ? { method }
        : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      env,
    );
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  return {
    db,
    sends: b.sends,
    polls: b.polls,
    // Jobs this scenario asked the managed queue to run later.
    get queued() { return enqueued.slice(queueMark); },
    get: (path) => send("GET", path),
    // A queue delivery, signed the way the platform signs one.
    deliver: async (payload) => {
      const raw = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = new Uint8Array(await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" }, deliveryKeys.privateKey, new TextEncoder().encode(`${ts}.${raw}`)));
      const res = await app.request("/api/internal/publish", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Queue-Signature": btoa(String.fromCharCode(...sig)),
          "X-Queue-Timestamp": ts,
          "X-Queue-Key-Id": DELIVERY_KID,
        },
        body: raw,
      }, env);
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    post: (path, body) => send("POST", path, body ?? {}),
    put: (path, body) => send("PUT", path, body),
    del: (path) => send("DELETE", path),
    row: (sql, ...params) => db.prepare(sql).get(...params),
    rows: (sql, ...params) => db.prepare(sql).all(...params),
  };
}

// ── Assertions ──

const checks = [];

export function check(name, ok, detail = "") {
  checks.push({ name, ok });
  console.log(`${ok ? "  ok" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

export function section(title) {
  console.log(`\n${title}`);
}

export function report() {
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

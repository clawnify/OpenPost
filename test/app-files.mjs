/**
 * A post can carry a file that lives in another app in the workspace, such as
 * a clip rendered in OpenMotion. That app's link is members-only, so no
 * platform could fetch it; the file is copied into this app's public uploads
 * when the post is saved, and the post carries the copy.
 *
 * Run with `pnpm test`.
 */
import { boot, check, section, report } from "./harness.mjs";

const CLIP = "https://motion-graphics.apps.clawnify.com/api/uploads/renders/clip%201.mp4";
const BYTES = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);

// An in-memory R2 bucket: put() reads the body whole, like R2 stores it.
function bucket() {
  const objects = new Map();
  return {
    objects,
    async put(key, data, opts) {
      const buf = new Uint8Array(await new Response(data).arrayBuffer());
      objects.set(key, { buf, contentType: opts?.httpMetadata?.contentType });
    },
    async get(key) {
      const o = objects.get(key);
      return o ? { body: new Response(o.buf).body, httpMetadata: { contentType: o.contentType } } : null;
    },
  };
}

// The platform's app proxy, as seen from this app's fetch.
const proxied = [];
let answer = () => new Response(BYTES, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": String(BYTES.length) } });
const harnessFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.clawnify.com/v1/apps/by-slug/")) {
    proxied.push({ url: String(url), auth: new Headers(init?.headers).get("Authorization") });
    return answer();
  }
  return harnessFetch(url, init);
};

section("A clip from another app is copied in when the post is saved");
{
  const uploads = bucket();
  const h = await boot({ token: true, uploads });
  const ch = (await h.post("/api/channels", { name: "TikTok", platform: "tiktok" })).body;
  const res = await h.post("/api/posts", { content: "clip", channel_ids: [ch.id], media: [{ url: CLIP, type: "video" }] });

  check("the save succeeds", res.status === 201, String(res.status));
  check("it asked the platform proxy for that app's file, by slug and path",
    proxied.at(-1)?.url === "https://api.clawnify.com/v1/apps/by-slug/motion-graphics/proxy/api/uploads/renders/clip%201.mp4",
    proxied.at(-1)?.url);
  check("with the app's org token", proxied.at(-1)?.auth === "Bearer tok-test");
  const stored = h.row("SELECT url, type FROM media WHERE post_id = ?", res.body.id);
  check("the post carries our own public link, not the members-only one",
    /^https?:\/\/[^/]+\/api\/uploads\/[a-z0-9]{8}-clip-1\.mp4$/.test(stored.url), stored.url);
  check("still a video", stored.type === "video");
  const key = stored.url.split("/api/uploads/")[1];
  check("the bytes are in our uploads", uploads.objects.get(key)?.buf.length === BYTES.length);

  const pub = (await h.post(`/api/posts/${res.body.id}/publish`)).body.results;
  check("TikTok got the copy", h.sends.find((s) => s.service === "tiktok")?.video === stored.url,
    JSON.stringify(h.sends.at(-1)));
  check("and it published", pub[0]?.success === true, pub[0]?.error);

  const before = proxied.length;
  await h.put(`/api/posts/${res.body.id}`, { media: [stored] });
  check("re-saving with our own link copies nothing again", proxied.length === before);
}

section("Links that aren't another app's are left as they are");
{
  const h = await boot({ token: true, uploads: bucket() });
  const before = proxied.length;
  const other = "https://cdn.example.com/photo.jpg";
  const res = await h.post("/api/posts", { content: "x", media: [other] });
  check("an outside link is kept", h.row("SELECT url FROM media WHERE post_id = ?", res.body.id).url === other);
  check("and nothing is fetched", proxied.length === before);
}

section("A file that can't be copied fails the save, and nothing is written");
{
  answer = () => new Response("not found", { status: 404 });
  const h = await boot({ token: true, uploads: bucket() });
  const res = await h.post("/api/posts", { content: "clip", media: [{ url: CLIP, type: "video" }] });
  check("422 with the reason", res.status === 422 && /motion-graphics.*404/.test(res.body?.error), JSON.stringify(res.body));
  check("no post was created", h.rows("SELECT id FROM posts").length === 0);

  answer = () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } });
  const html = await h.post("/api/posts", { content: "clip", media: [CLIP] });
  check("a sign-in page or other non-media answer is refused", html.status === 422 && /isn't an image or a video/.test(html.body?.error), JSON.stringify(html.body));

  answer = () => new Response(BYTES, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": String(60 * 1024 * 1024) } });
  const big = await h.post("/api/posts", { content: "clip", media: [CLIP] });
  check("a video over the cap is refused before it is stored", big.status === 422 && /limited to 50 MB/.test(big.body?.error), JSON.stringify(big.body));
}

section("Off Clawnify there is no token, and the save says so");
{
  const h = await boot({ uploads: bucket() });
  const res = await h.post("/api/posts", { content: "clip", media: [CLIP] });
  check("422 telling the user to upload instead", res.status === 422 && /Upload the file instead/.test(res.body?.error), JSON.stringify(res.body));
}

report();

export type PostStatus = "draft" | "scheduled" | "published" | "partial" | "failed";

// Per-channel delivery state on a post's channel (Postiz-style). Present on the
// Channel objects returned inside a Post; absent in the standalone channel list.
export type DeliveryStatus = "pending" | "published" | "failed";
// Platform metadata (limits, colours, labels, the publishable list) lives in
// src/shared/platforms.ts because the server enforces the same tables. Re-exported
// here so client code keeps importing platform facts from one place.
export {
  PUBLISHABLE_PLATFORMS,
  MULTI_ACCOUNT_PLATFORMS,
  PLATFORM_LIMITS,
  PLATFORM_MEDIA_LIMITS,
  PLATFORM_COLORS,
  PLATFORM_LABELS,
  MAX_VIDEO_BYTES,
  mediaError,
  mediaShapeError,
} from "../shared/platforms";
export type { Platform } from "../shared/platforms";
import type { Platform } from "../shared/platforms";
export { mediaTypeFromUrl } from "../shared/media";
export type { MediaType, MediaItem } from "../shared/media";
import type { MediaType } from "../shared/media";

// A Facebook Page the connected account manages (GET /api/platforms/facebook/pages).
export interface FacebookPage {
  id: string;
  name: string;
  username: string | null;
}

export interface LinkedInPage {
  id: string;
  name: string;
  username: string | null;
}

// One of the org's connected accounts a channel can post as (GET /api/accounts).
// `account` goes into the channel's platform_account_id.
export interface ConnectedAccount {
  service: Platform;
  account: string;
  label: string | null;
  isDefault: boolean;
}

export interface Channel {
  id: number;
  name: string;
  platform: Platform;
  handle: string;
  color: string;
  // The account the channel publishes as: a Facebook Page ID, or, on the
  // MULTI_ACCOUNT_PLATFORMS, which connected account. Null = the org's default
  // connection.
  platform_account_id?: string | null;
  // Company destination; platform_account_id still selects the authorizing
  // LinkedIn member's connection. Null = post as that member's own profile.
  linkedin_organization_id?: string | null;
  created_at: string;
  // Cached platform profile (synced from the connected account) for accurate
  // previews — real name, photo, @handle, headline.
  profile_name?: string | null;
  profile_handle?: string | null;
  profile_avatar_url?: string | null;
  profile_headline?: string | null;
  profile_synced_at?: string | null;
  // This channel's own version of the post text, when the author customized it.
  // Null/absent means it publishes the post's shared draft. Only populated on
  // channels nested in a Post.
  content_override?: string | null;
  // Per-channel delivery state — only populated on channels nested in a Post.
  delivery_status?: DeliveryStatus;
  delivery_ref?: string | null;
  delivery_url?: string | null;
  delivery_error?: string | null;
  delivery_published_at?: string | null;
}

export interface Label {
  id: number;
  name: string;
  color: string;
  created_at: string;
}

export interface Media {
  id: number;
  post_id: number;
  url: string;
  type: MediaType;
  created_at: string;
}

export interface Post {
  id: number;
  content: string;
  status: PostStatus;
  scheduled_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  channels: Channel[];
  labels: Label[];
  media: Media[];
  ai_generated: boolean;
}

export interface Stats {
  total: number;
  scheduled: number;
  drafts: number;
  published: number;
  channels: number;
  per_channel: Array<Channel & { post_count: number }>;
  per_label: Array<Label & { post_count: number }>;
  daily: Array<{ day: string; count: number }>;
}

export type View = "dashboard" | "compose" | "calendar" | "queue" | "drafts" | "channels" | "analytics";

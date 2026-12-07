import { createClient } from "jsr:@supabase/supabase-js@2";

export const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
export const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const IG = "https://graph.instagram.com";

export class IgError extends Error {
  transient: boolean;
  constructor(msg: string, transient: boolean) { super(msg); this.transient = transient; }
}

export async function ig(path: string, token: string, params: Record<string, string> = {}, method = "GET") {
  const url = new URL(IG + path);
  let body: URLSearchParams | undefined;
  if (method === "GET") {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set("access_token", token);
  } else {
    body = new URLSearchParams({ ...params, access_token: token });
  }
  const r = await fetch(url, { method, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const msg = j?.error?.error_user_msg || j?.error?.message || `HTTP ${r.status}`;
    throw new IgError(msg, r.status >= 500 || !!j?.error?.is_transient || r.status === 429);
  }
  return j;
}

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
    },
  });

const today = () => new Date().toISOString().slice(0, 10);

// ---------- Accounts ----------
export async function connectAccount(token: string) {
  token = token.trim();
  const me = await ig("/me", token, { fields: "user_id,username,name,profile_picture_url,followers_count,media_count" });
  let accessToken = token;
  let expiresAt = new Date(Date.now() + 59 * 864e5).toISOString();
  try {
    const rf = await ig("/refresh_access_token", token, { grant_type: "ig_refresh_token" });
    if (rf.access_token) {
      accessToken = rf.access_token;
      expiresAt = new Date(Date.now() + (rf.expires_in ?? 5184000) * 1000).toISOString();
    }
  } catch (_) { /* fresh tokens (<24h) cannot be refreshed yet; that's fine */ }
  const row = {
    ig_user_id: String(me.user_id ?? me.id),
    username: me.username, name: me.name ?? null,
    profile_picture_url: me.profile_picture_url ?? null,
    followers_count: me.followers_count ?? null, media_count: me.media_count ?? null,
    access_token: accessToken, token_expires_at: expiresAt, token_refreshed_at: new Date().toISOString(),
  };
  const { data, error } = await admin.from("ig_accounts").upsert(row, { onConflict: "ig_user_id" }).select("id,username").single();
  if (error) throw new Error(error.message);
  await admin.from("account_daily").upsert({ account_id: data.id, day: today(), followers_count: row.followers_count, media_count: row.media_count });
  return data;
}

export async function refreshTokens() {
  const cutoff = new Date(Date.now() - 7 * 864e5).toISOString();
  const { data: accs } = await admin.from("ig_accounts").select("id,access_token").lt("token_refreshed_at", cutoff);
  let n = 0;
  for (const a of accs ?? []) {
    try {
      const rf = await ig("/refresh_access_token", a.access_token, { grant_type: "ig_refresh_token" });
      await admin.from("ig_accounts").update({
        access_token: rf.access_token,
        token_expires_at: new Date(Date.now() + (rf.expires_in ?? 5184000) * 1000).toISOString(),
        token_refreshed_at: new Date().toISOString(),
      }).eq("id", a.id);
      n++;
    } catch (e) { console.error("refresh failed", a.id, (e as Error).message); }
  }
  return { refreshed: n };
}

// ---------- Publishing ----------
const publicUrl = (path: string) => `${SUPABASE_URL}/storage/v1/object/public/videos/${path.split("/").map(encodeURIComponent).join("/")}`;

async function tokenFor(accountId: string) {
  const { data } = await admin.from("ig_accounts").select("access_token,ig_user_id").eq("id", accountId).single();
  if (!data) throw new IgError("Konto nicht gefunden", false);
  return data;
}

export async function runPublisher(onlyId?: string) {
  const log: string[] = [];
  const now = new Date().toISOString();

  // Step 1: create containers for due posts
  let q = admin.from("posts").select("*").eq("status", "scheduled").lte("scheduled_at", now).order("scheduled_at").limit(5);
  if (onlyId) q = admin.from("posts").select("*").eq("id", onlyId).eq("status", "scheduled");
  const { data: due } = await q;
  for (const p of due ?? []) {
    const { data: claimed } = await admin.from("posts")
      .update({ status: "processing", processing_since: new Date().toISOString(), error: null })
      .eq("id", p.id).eq("status", "scheduled").select("id");
    if (!claimed?.length) continue;
    try {
      if (!p.video_path) throw new IgError("Kein Video hochgeladen", false);
      const acc = await tokenFor(p.account_id);
      const params: Record<string, string> = {
        media_type: "REELS",
        video_url: publicUrl(p.video_path),
        caption: p.caption ?? "",
        share_to_feed: p.share_to_feed === false ? "false" : "true",
      };
      if (p.cover_path) params.cover_url = publicUrl(p.cover_path);
      const c = await ig(`/${acc.ig_user_id}/media`, acc.access_token, params, "POST");
      await admin.from("posts").update({ container_id: c.id }).eq("id", p.id);
      log.push(`container ${p.id}`);
    } catch (e) {
      const err = e as IgError;
      const attempts = (p.attempts ?? 0) + 1;
      const retry = err.transient && attempts < 3;
      await admin.from("posts").update({
        status: retry ? "scheduled" : "failed", attempts, error: err.message, processing_since: null,
      }).eq("id", p.id);
      log.push(`fail ${p.id}: ${err.message}`);
    }
  }

  // Step 2: check containers and publish finished ones
  const { data: proc } = await admin.from("posts").select("*").eq("status", "processing").not("container_id", "is", null).limit(10);
  for (const p of proc ?? []) {
    try {
      const acc = await tokenFor(p.account_id);
      const st = await ig(`/${p.container_id}`, acc.access_token, { fields: "status_code,status" });
      if (st.status_code === "FINISHED") {
        const { data: locked } = await admin.from("posts").update({ publish_lock: new Date().toISOString() })
          .eq("id", p.id).is("publish_lock", null).select("id");
        if (!locked?.length) continue;
        const pub = await ig(`/${acc.ig_user_id}/media_publish`, acc.access_token, { creation_id: p.container_id }, "POST");
        let permalink: string | null = null;
        try { permalink = (await ig(`/${pub.id}`, acc.access_token, { fields: "permalink" })).permalink; } catch (_) { /* optional */ }
        await admin.from("posts").update({
          status: "published", media_id: pub.id, permalink, published_at: new Date().toISOString(), error: null,
        }).eq("id", p.id);
        const files = [p.video_path, p.cover_path].filter(Boolean);
        if (files.length) await admin.storage.from("videos").remove(files);
        log.push(`published ${p.id}`);
      } else if (st.status_code === "ERROR" || st.status_code === "EXPIRED") {
        await admin.from("posts").update({ status: "failed", error: `Instagram: ${st.status || st.status_code}` }).eq("id", p.id);
        log.push(`container error ${p.id}`);
      } else if (p.processing_since && Date.now() - Date.parse(p.processing_since) > 60 * 60e3) {
        await admin.from("posts").update({ status: "failed", error: "Instagram hat das Video nach 60 Minuten nicht fertig verarbeitet" }).eq("id", p.id);
      }
    } catch (e) {
      const err = e as IgError;
      if (!err.transient) {
        await admin.from("posts").update({ status: "failed", error: err.message }).eq("id", p.id);
      }
      log.push(`check fail ${p.id}: ${err.message}`);
    }
  }

  // Stuck claims without container (crash between claim and container) -> back to queue
  await admin.from("posts").update({ status: "scheduled", processing_since: null })
    .eq("status", "processing").is("container_id", null)
    .lt("processing_since", new Date(Date.now() - 10 * 60e3).toISOString());

  return log;
}

// ---------- Stats ----------
const METRICS_FULL = "views,reach,likes,comments,shares,saved,total_interactions";
const METRICS_FALLBACK = "reach,likes,comments,shares,saved";

async function insights(mediaId: string, token: string) {
  const out: Record<string, number> = {};
  for (const m of [METRICS_FULL, METRICS_FALLBACK]) {
    try {
      const r = await ig(`/${mediaId}/insights`, token, { metric: m });
      for (const d of r.data ?? []) out[d.name] = d.values?.[0]?.value ?? d.total_value?.value ?? 0;
      return out;
    } catch (_) { /* try smaller metric set */ }
  }
  return out;
}

export async function syncStats(onlyAccount?: string) {
  let q = admin.from("ig_accounts").select("id,access_token,ig_user_id");
  if (onlyAccount) q = q.eq("id", onlyAccount);
  const { data: accs } = await q;
  let media = 0;
  for (const a of accs ?? []) {
    try {
      const me = await ig("/me", a.access_token, { fields: "username,name,profile_picture_url,followers_count,media_count" });
      await admin.from("ig_accounts").update({
        username: me.username, name: me.name ?? null, profile_picture_url: me.profile_picture_url ?? null,
        followers_count: me.followers_count ?? null, media_count: me.media_count ?? null,
      }).eq("id", a.id);
      await admin.from("account_daily").upsert({ account_id: a.id, day: today(), followers_count: me.followers_count, media_count: me.media_count });

      const list = await ig(`/${a.ig_user_id}/media`, a.access_token, {
        fields: "id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,like_count,comments_count",
        limit: "30",
      });
      for (const m of list.data ?? []) {
        const s = await insights(m.id, a.access_token);
        await admin.from("media_stats").upsert({
          media_id: m.id, account_id: a.id, caption: m.caption ?? "", permalink: m.permalink,
          thumbnail_url: m.thumbnail_url ?? (m.media_type === "IMAGE" ? m.media_url : null),
          media_type: m.media_type, media_product_type: m.media_product_type, posted_at: m.timestamp,
          views: s.views ?? null, reach: s.reach ?? null,
          likes: s.likes ?? m.like_count ?? null, comments: s.comments ?? m.comments_count ?? null,
          shares: s.shares ?? null, saved: s.saved ?? null, total_interactions: s.total_interactions ?? null,
          updated_at: new Date().toISOString(),
        });
        media++;
      }
    } catch (e) { console.error("stats failed", a.id, (e as Error).message); }
  }
  return { accounts: accs?.length ?? 0, media };
}

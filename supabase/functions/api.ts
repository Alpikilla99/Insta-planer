import { admin, json, connectAccount, runPublisher, syncStats } from "./ig.ts";

// Called by the web app. Only the app owner (first registered user) may use it.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  try {
    const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
    const { data: u } = await admin.auth.getUser(jwt);
    if (!u?.user) return json({ error: "Nicht angemeldet" }, 401);
    const { data: own } = await admin.from("owners").select("user_id").eq("user_id", u.user.id).maybeSingle();
    if (!own) return json({ error: "Kein Zugriff" }, 403);

    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case "connect": {
        if (!body.token) return json({ error: "Token fehlt" }, 400);
        const acc = await connectAccount(String(body.token));
        await syncStats(acc.id).catch(() => {});
        return json({ account: acc });
      }
      case "sync_stats":
        return json(await syncStats(body.account_id));
      case "publish_now": {
        if (!body.post_id) return json({ error: "post_id fehlt" }, 400);
        await admin.from("posts").update({ status: "scheduled", scheduled_at: new Date().toISOString(), attempts: 0, error: null, container_id: null, publish_lock: null })
          .eq("id", body.post_id).in("status", ["draft", "scheduled", "failed"]);
        return json({ log: await runPublisher(body.post_id) });
      }
      case "retry": {
        await admin.from("posts").update({ status: "scheduled", attempts: 0, error: null, container_id: null, publish_lock: null, processing_since: null })
          .eq("id", body.post_id).eq("status", "failed");
        return json({ ok: true });
      }
      default:
        return json({ error: "Unbekannte Aktion" }, 400);
    }
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});

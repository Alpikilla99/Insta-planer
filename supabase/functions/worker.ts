import { admin, json, runPublisher, refreshTokens, syncStats } from "./ig.ts";

// Called by pg_cron. Protected by a secret stored in public.app_config.
Deno.serve(async (req) => {
  const { data } = await admin.from("app_config").select("value").eq("key", "cron_secret").single();
  if (!data || req.headers.get("x-cron-secret") !== data.value) return json({ error: "forbidden" }, 403);
  const action = new URL(req.url).searchParams.get("action") ?? "publish";
  try {
    if (action === "publish") return json({ log: await runPublisher() });
    if (action === "refresh") return json(await refreshTokens());
    if (action === "stats") return json(await syncStats());
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message }, 500);
  }
});

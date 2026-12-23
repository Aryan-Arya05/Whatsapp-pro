// Connects a business's WhatsApp account to a workspace, and refreshes its numbers and templates.
import { createClient } from "jsr:@supabase/supabase-js@2";

const GRAPH = "https://graph.facebook.com/v24.0";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function graph(path: string, token: string, init: RequestInit = {}) {
  const res = await fetch(path.startsWith("http") ? path : `${GRAPH}/${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message ?? `Meta returned ${res.status}`);
  return body;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: auth } = await db.auth.getUser(jwt);
  const user = auth?.user;
  if (!user) return json({ error: "not signed in" }, 401);

  const input = await req.json().catch(() => ({}));
  const action = input.action ?? "connect";
  let workspaceId: string = input.workspace_id;
  let account: any = null;

  if (action === "sync") {
    const { data } = await db.from("wa_accounts").select("*").eq("id", input.account_id).maybeSingle();
    if (!data) return json({ error: "account not found" }, 404);
    account = data;
    workspaceId = data.workspace_id;
  }
  if (!workspaceId) return json({ error: "workspace_id is required" }, 400);

  const { data: member } = await db.from("workspace_members").select("role")
    .eq("workspace_id", workspaceId).eq("user_id", user.id).maybeSingle();
  if (!member || !["owner", "admin"].includes(member.role)) return json({ error: "admins only" }, 403);

  let token: string;
  let wabaId: string;
  if (action === "sync") {
    const { data: creds } = await db.rpc("get_wa_credentials", { p_account: account.id });
    token = creds?.[0]?.access_token;
    wabaId = account.waba_id;
    if (!token) return json({ error: "no access token saved for this account" }, 400);
  } else {
    token = String(input.access_token ?? "").trim();
    wabaId = String(input.waba_id ?? "").trim();
    if (!token || !/^\d+$/.test(wabaId)) return json({ error: "A numeric WhatsApp Business Account ID and an access token are required" }, 400);
  }

  try {
    // Proves the token works for this account before anything is saved
    const numbers = await graph(`${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating&limit=100`, token);

    if (action !== "sync") {
      const { data: saved, error } = await db.from("wa_accounts")
        .upsert({ workspace_id: workspaceId, waba_id: wabaId, label: input.label || null }, { onConflict: "workspace_id,waba_id" })
        .select().single();
      if (error) throw new Error(error.message);
      account = saved;
      const { error: cErr } = await db.rpc("set_wa_credentials", {
        p_account: account.id, p_token: token, p_app_secret: String(input.app_secret ?? "").trim(),
      });
      if (cErr) throw new Error(cErr.message);
    }

    const skipped: string[] = [];
    for (const n of numbers.data ?? []) {
      const { data: existing } = await db.from("wa_numbers").select("id, workspace_id").eq("phone_number_id", n.id).maybeSingle();
      if (existing && existing.workspace_id !== workspaceId) { skipped.push(n.display_phone_number); continue; }
      const row = {
        workspace_id: workspaceId, wa_account_id: account.id, phone_number_id: n.id,
        display_number: n.display_phone_number, label: n.verified_name ?? null, quality_rating: n.quality_rating ?? null,
      };
      if (existing) await db.from("wa_numbers").update(row).eq("id", existing.id);
      else await db.from("wa_numbers").insert(row);
    }

    // Templates (up to 10 pages)
    let next: string | null = `${wabaId}/message_templates?fields=name,language,status,category,components&limit=100`;
    let templates = 0;
    for (let page = 0; next && page < 10; page++) {
      const t: any = await graph(next, token);
      const rows = (t.data ?? []).map((x: any) => ({
        workspace_id: workspaceId, wa_account_id: account.id, name: x.name, language: x.language,
        category: x.category, status: x.status, components: x.components, synced_at: new Date().toISOString(),
      }));
      if (rows.length) {
        const { error } = await db.from("templates").upsert(rows, { onConflict: "wa_account_id,name,language" });
        if (error) throw new Error(error.message);
        templates += rows.length;
      }
      next = t.paging?.next ?? null;
    }

    // Ask Meta to deliver this account's webhooks to the app that issued the token
    let subscribed = true;
    let subscribeError: string | null = null;
    try { await graph(`${wabaId}/subscribed_apps`, token, { method: "POST" }); }
    catch (e) { subscribed = false; subscribeError = (e as Error).message; }

    return json({
      ok: true, account_id: account.id, numbers: (numbers.data ?? []).length - skipped.length,
      templates, subscribed, subscribe_error: subscribeError, skipped_numbers: skipped,
    });
  } catch (e) {
    return json({ error: "meta_error", message: (e as Error).message }, 400);
  }
});

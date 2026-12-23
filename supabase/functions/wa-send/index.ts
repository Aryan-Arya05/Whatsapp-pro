// Sends an agent's reply inside the 24-hour customer service window.
import { createClient } from "jsr:@supabase/supabase-js@2";

const GRAPH = "https://graph.facebook.com/v24.0";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: auth } = await db.auth.getUser(token);
  const user = auth?.user;
  if (!user) return json({ error: "not signed in" }, 401);

  const { conversation_id, text } = await req.json().catch(() => ({}));
  const body = String(text ?? "").trim();
  if (!conversation_id || !body) return json({ error: "conversation_id and text are required" }, 400);
  if (body.length > 4096) return json({ error: "message is longer than 4096 characters" }, 400);

  const { data: conv } = await db.from("conversations")
    .select("id, workspace_id, last_inbound_at, wa_numbers(phone_number_id, wa_account_id), contacts(wa_id)")
    .eq("id", conversation_id).maybeSingle();
  if (!conv) return json({ error: "conversation not found" }, 404);

  const { data: member } = await db.from("workspace_members").select("role")
    .eq("workspace_id", conv.workspace_id).eq("user_id", user.id).maybeSingle();
  if (!member) return json({ error: "not a member of this workspace" }, 403);

  const lastIn = conv.last_inbound_at ? new Date(conv.last_inbound_at).getTime() : 0;
  if (Date.now() - lastIn > 24 * 60 * 60 * 1000) {
    return json({ error: "window_closed", message: "The customer last wrote more than 24 hours ago. Only an approved template can be sent now." }, 409);
  }

  const number: any = conv.wa_numbers;
  const contact: any = conv.contacts;
  const { data: creds } = await db.rpc("get_wa_credentials", { p_account: number.wa_account_id });
  const accessToken = creds?.[0]?.access_token;
  if (!accessToken) return json({ error: "this number has no access token saved" }, 400);

  const res = await fetch(`${GRAPH}/${number.phone_number_id}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: contact.wa_id, type: "text", text: { body } }),
  });
  const out = await res.json().catch(() => ({}));
  const waId = out?.messages?.[0]?.id ?? null;
  const failed = !res.ok || !waId;
  const errText = failed ? `${out?.error?.code ?? res.status} ${out?.error?.message ?? "send failed"}` : null;

  const { data: msg } = await db.from("messages").insert({
    workspace_id: conv.workspace_id, conversation_id: conv.id, direction: "out",
    wa_message_id: waId, type: "text", body, status: failed ? "failed" : "sent",
    error: errText, sent_by: user.id,
  }).select().single();

  if (failed) return json({ error: "send_failed", message: errText, message_row: msg }, 502);

  await db.from("conversations").update({
    last_message_at: new Date().toISOString(), last_preview: body.slice(0, 120), unread_count: 0,
  }).eq("id", conv.id);
  return json({ ok: true, message_row: msg });
});

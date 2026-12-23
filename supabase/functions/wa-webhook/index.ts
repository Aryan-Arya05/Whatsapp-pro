// Receives Meta's WhatsApp webhooks for every connected business.
// Public endpoint: authenticity is proven by Meta's X-Hub-Signature-256 header.
import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const enc = new TextEncoder();

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function textOf(m: any): string | null {
  return m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ??
    m.interactive?.list_reply?.title ?? m[m.type]?.caption ?? null;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);

  // One-time verification when the webhook is registered in Meta's dashboard
  if (req.method === "GET") {
    const expected = Deno.env.get("WA_VERIFY_TOKEN");
    if (expected && url.searchParams.get("hub.mode") === "subscribe" &&
        url.searchParams.get("hub.verify_token") === expected) {
      return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

  const raw = await req.text();
  let payload: any;
  try { payload = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }

  // Collect every app secret that could have signed this delivery
  const secrets = new Set<string>();
  const envSecret = Deno.env.get("META_APP_SECRET");
  if (envSecret) secrets.add(envSecret);
  for (const entry of payload.entry ?? []) {
    const { data } = await db.rpc("get_app_secret_for_waba", { p_waba_id: String(entry.id) });
    for (const s of data ?? []) if (s) secrets.add(s as string);
  }
  const header = (req.headers.get("x-hub-signature-256") ?? "").replace("sha256=", "");
  let valid = false;
  for (const s of secrets) if (safeEqual(await hmacHex(s, raw), header)) { valid = true; break; }
  if (!valid) return new Response("invalid signature", { status: 401 });

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;
      const v = change.value ?? {};
      const phoneNumberId = v.metadata?.phone_number_id;
      const names = new Map<string, string>();
      for (const c of v.contacts ?? []) names.set(c.wa_id, c.profile?.name ?? "");

      for (const m of v.messages ?? []) {
        const { error } = await db.rpc("ingest_inbound", {
          p_phone_number_id: phoneNumberId,
          p_wa_id: m.from,
          p_name: names.get(m.from) ?? "",
          p_wa_message_id: m.id,
          p_type: m.type ?? "unknown",
          p_body: textOf(m),
          p_payload: m,
          p_ts: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : null,
        });
        if (error) console.error("ingest_inbound", error.message);
      }
      for (const s of v.statuses ?? []) {
        const e = s.errors?.[0];
        const { error } = await db.rpc("apply_status", {
          p_wa_message_id: s.id,
          p_status: s.status,
          p_error: e ? `${e.code ?? ""} ${e.title ?? e.message ?? ""}`.trim() : null,
        });
        if (error) console.error("apply_status", error.message);
      }
    }
  }
  // Always acknowledge quickly so Meta does not retry
  return new Response("ok", { status: 200 });
});

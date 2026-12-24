// Sends queued broadcast messages. Woken every minute by the database scheduler.
// Not callable by the public: requires the scheduler's key.
import { createClient } from "jsr:@supabase/supabase-js@2";

const GRAPH = "https://graph.facebook.com/v24.0";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const RUN_BUDGET_MS = 50_000;   // stay inside one scheduler tick
const CHUNK = 40;               // parallel sends per round (Meta allows 80 per second per number)

// Errors that mean "stop this campaign now" rather than "this one customer failed"
const PAUSE_CODES: Record<number, string> = {
  131048: "Meta flagged the sending rate as spam-like",
  131031: "Meta has locked this WhatsApp account",
  368: "Meta temporarily blocked this account for a policy violation",
  190: "The access token has expired or was revoked",
  131042: "Meta reports a payment problem on this account",
  132001: "The template does not exist in this language",
  132015: "Meta paused this template for low quality",
  132016: "Meta disabled this template for low quality",
  132000: "The number of template variables does not match the template",
  131008: "A required template variable is missing",
  131009: "A template variable has an invalid value",
};
// Errors that mean "slow down": end this run, try again next minute
const BACKOFF_CODES = new Set([130429, 80007, 131056, 4]);

function resolve(p: any, contact: any): string {
  let v = "";
  if (p?.type === "field") v = p.value === "name" ? (contact.name ?? "") : String(contact.attributes?.[p.value] ?? "");
  else v = String(p?.value ?? "");
  v = v.trim() || String(p?.fallback ?? "").trim();
  return v || "-";
}

function buildComponents(params: any, contact: any) {
  const out: any[] = [];
  const hd = params?.header;
  if (hd?.type === "text") out.push({ type: "header", parameters: [{ type: "text", text: resolve(hd, contact) }] });
  else if (hd && ["image", "video", "document"].includes(hd.type) && hd.link) {
    out.push({ type: "header", parameters: [{ type: hd.type, [hd.type]: { link: hd.link } }] });
  }
  const body = params?.body ?? [];
  if (body.length) out.push({ type: "body", parameters: body.map((p: any) => ({ type: "text", text: resolve(p, contact) })) });
  if (params?.button_url) out.push({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: String(params.button_url) }] });
  return out;
}

async function sendOne(b: any, token: string, r: any) {
  try {
    const res = await fetch(`${GRAPH}/${b.phone_number_id}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp", to: r.wa_id, type: "template",
        template: { name: b.template_name, language: { code: b.template_language }, components: buildComponents(b.template_params, r) },
      }),
    });
    const out = await res.json().catch(() => ({}));
    const id = out?.messages?.[0]?.id;
    if (res.ok && id) return { id: r.recipient_id, wa_message_id: id, error: null, code: 0 };
    const code = Number(out?.error?.code ?? res.status);
    return { id: r.recipient_id, wa_message_id: null, error: `${code} ${out?.error?.message ?? "send failed"}`.slice(0, 300), code };
  } catch (e) {
    return { id: r.recipient_id, wa_message_id: null, error: `network ${(e as Error).message}`.slice(0, 300), code: -1 };
  }
}

Deno.serve(async (req) => {
  const { data: allowed } = await db.rpc("check_worker_key", { p_key: req.headers.get("x-worker-key") ?? "" });
  if (!allowed) return new Response("forbidden", { status: 403 });

  const started = Date.now();
  const { data: due, error } = await db.rpc("due_broadcasts");
  if (error) return new Response(error.message, { status: 500 });
  const summary: any[] = [];

  for (const b of due ?? []) {
    if (Date.now() - started > RUN_BUDGET_MS) break;
    const { data: creds } = await db.rpc("get_wa_credentials", { p_account: b.wa_account_id });
    const token = creds?.[0]?.access_token;
    if (!token) { await db.rpc("pause_broadcast", { p_broadcast: b.id, p_reason: "No access token saved for this account" }); continue; }

    // Quality guard 1: never push a campaign through a number Meta has rated RED
    try {
      const q = await (await fetch(`${GRAPH}/${b.phone_number_id}?fields=quality_rating`, { headers: { Authorization: `Bearer ${token}` } })).json();
      if (q?.quality_rating) {
        await db.from("wa_numbers").update({ quality_rating: q.quality_rating }).eq("id", b.number_id);
        if (q.quality_rating === "RED") {
          await db.rpc("pause_broadcast", { p_broadcast: b.id, p_reason: "Paused: Meta rates this number's quality as RED. Sending more now risks a restriction." });
          continue;
        }
      }
    } catch (_) { /* quality check is best-effort */ }

    let budget = b.rate_per_minute, ok = 0, bad = 0, stop: string | null = null, backoff = false;
    while (budget > 0 && !stop && !backoff && Date.now() - started < RUN_BUDGET_MS) {
      const { data: batch } = await db.rpc("claim_broadcast_batch", { p_broadcast: b.id, p_limit: Math.min(CHUNK, budget) });
      if (!batch?.length) break;
      const roundStart = Date.now();
      const results = await Promise.all(batch.map((r: any) => sendOne(b, token, r)));
      await db.rpc("record_broadcast_results", { p_broadcast: b.id, p_results: results.map(({ id, wa_message_id, error }) => ({ id, wa_message_id, error })) });
      for (const r of results) {
        if (r.wa_message_id) ok++; else bad++;
        if (PAUSE_CODES[r.code]) stop = PAUSE_CODES[r.code];
        else if (BACKOFF_CODES.has(r.code)) backoff = true;
      }
      budget -= batch.length;
      // spread the minute's quota evenly instead of bursting
      const pace = (60_000 / b.rate_per_minute) * batch.length;
      const wait = pace - (Date.now() - roundStart);
      if (wait > 0 && budget > 0) await new Promise((res) => setTimeout(res, Math.min(wait, 5000)));
    }

    // Quality guard 2: a campaign where a quarter of sends are refused is a bad list or a bad template
    const attempts = b.sent + b.failed + ok + bad;
    const failures = b.failed + bad;
    if (!stop && attempts >= 200 && failures / attempts > 0.25) {
      stop = `More than 25% of sends were refused (${failures} of ${attempts})`;
    }
    if (stop) await db.rpc("pause_broadcast", { p_broadcast: b.id, p_reason: `Paused automatically: ${stop}.` });
    summary.push({ broadcast: b.id, sent: ok, failed: bad, paused: stop, backoff });
  }

  await db.rpc("due_broadcasts"); // marks finished campaigns as done
  return new Response(JSON.stringify({ ok: true, summary }), { headers: { "Content-Type": "application/json" } });
});


// Creates a message template on Meta and submits it for review.
import { createClient } from "jsr:@supabase/supabase-js@2";

const GRAPH = "https://graph.facebook.com/v24.0";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const bad = (message: string) => json({ error: "invalid", message }, 400);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: auth } = await db.auth.getUser(jwt);
  const user = auth?.user;
  if (!user) return json({ error: "not signed in" }, 401);

  const input = await req.json().catch(() => ({}));
  const { data: account } = await db.from("wa_accounts").select("*").eq("id", input.account_id).maybeSingle();
  if (!account) return json({ error: "account not found" }, 404);
  const { data: member } = await db.from("workspace_members").select("role")
    .eq("workspace_id", account.workspace_id).eq("user_id", user.id).maybeSingle();
  if (!member || !["owner", "admin"].includes(member.role)) return json({ error: "admins only" }, 403);

  const name = String(input.name ?? "").trim();
  const language = String(input.language ?? "en").trim();
  const category = String(input.category ?? "").toUpperCase();
  const body = String(input.body ?? "").trim();
  const header = String(input.header_text ?? "").trim();
  const footer = String(input.footer ?? "").trim();
  const examples: string[] = (input.examples ?? []).map((x: unknown) => String(x ?? "").trim());
  const buttons: any[] = Array.isArray(input.buttons) ? input.buttons : [];

  if (!/^[a-z0-9_]{1,512}$/.test(name)) return bad("The name can use only lowercase letters, numbers and underscores.");
  if (!["MARKETING", "UTILITY"].includes(category)) return bad("Category must be Marketing or Utility.");
  if (!body || body.length > 1024) return bad("The message text is required and can be up to 1024 characters.");
  if (header.length > 60) return bad("The header can be up to 60 characters.");
  if (/\{\{/.test(header)) return bad("Variables in the header are not supported here yet.");
  if (footer.length > 60) return bad("The footer can be up to 60 characters.");

  const found = body.match(/\{\{\s*[^}]*\}\}/g) ?? [];
  const nums = [...new Set(found.map((m) => m.replace(/[{}\s]/g, "")))];
  if (nums.some((n) => !/^\d+$/.test(n))) return bad("Use numbered variables like {{1}}, {{2}}.");
  const sorted = nums.map(Number).sort((a, b) => a - b);
  if (sorted.some((n, i) => n !== i + 1)) return bad("Variables must be numbered in order starting from {{1}}.");
  if (examples.length !== sorted.length || examples.some((e) => !e)) return bad("Give a sample value for every variable. Meta requires them for review.");
  if (/^\s*\{\{|\}\}\s*$/.test(body)) return bad("Meta rejects text that starts or ends with a variable. Add words before and after.");

  const components: any[] = [];
  if (header) components.push({ type: "HEADER", format: "TEXT", text: header });
  const bodyComp: any = { type: "BODY", text: body };
  if (sorted.length) bodyComp.example = { body_text: [examples] };
  components.push(bodyComp);
  if (footer) components.push({ type: "FOOTER", text: footer });

  const btns: any[] = [];
  for (const b of buttons.slice(0, 3)) {
    const text = String(b?.text ?? "").trim();
    if (!text) continue;
    if (text.length > 25) return bad("Button text can be up to 25 characters.");
    if (b.type === "URL") {
      const url = String(b.url ?? "").trim();
      if (!/^https:\/\/\S+$/.test(url) || /\{\{/.test(url)) return bad("Button links must be a full https address without variables.");
      btns.push({ type: "URL", text, url });
    } else btns.push({ type: "QUICK_REPLY", text });
  }
  if (btns.length) components.push({ type: "BUTTONS", buttons: btns });

  const { data: creds } = await db.rpc("get_wa_credentials", { p_account: account.id });
  const token = creds?.[0]?.access_token;
  if (!token) return json({ error: "no access token saved for this account" }, 400);

  const res = await fetch(`${GRAPH}/${account.waba_id}/message_templates`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name, language, category, components }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    return json({ error: "meta_error", message: out?.error?.error_user_msg ?? out?.error?.message ?? `Meta returned ${res.status}` }, 400);
  }

  await db.from("templates").upsert({
    workspace_id: account.workspace_id, wa_account_id: account.id, name, language,
    category: out.category ?? category, status: out.status ?? "PENDING", components,
    synced_at: new Date().toISOString(),
  }, { onConflict: "wa_account_id,name,language" });

  return json({ ok: true, status: out.status ?? "PENDING", category: out.category ?? category });
});


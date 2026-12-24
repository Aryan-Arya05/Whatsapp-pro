/* WA Pro — team inbox and broadcast console on the official WhatsApp Cloud API. */
(() => {
  const cfg = window.APP_CONFIG;
  const sb = supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey);
  const root = document.getElementById("app");

  const S = {
    user: null, workspaces: [], ws: null, role: null, view: "inbox",
    numbers: [], team: [], convs: [], activeConv: null, msgs: [], notes: [],
    filter: { who: "all", status: "open", number: "" }, channel: null,
  };

  // ---------- tiny DOM helper (text is always set as text, never as HTML) ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "value") el.value = v;
      else if (v === true) el.setAttribute(k, "");
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const mount = (node) => { root.replaceChildren(node); };

  let toastTimer;
  function toast(text, bad) {
    const t = document.getElementById("toast");
    t.textContent = text; t.className = "show" + (bad ? " bad" : "");
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ""), bad ? 6000 : 3000);
  }
  const fail = (e) => toast(e?.message || String(e), true);

  const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  function fmtDay(iso) {
    const d = new Date(iso), now = new Date();
    if (d.toDateString() === now.toDateString()) return "Today";
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
  }
  const fmtListTime = (iso) => !iso ? "" : (new Date(iso).toDateString() === new Date().toDateString() ? fmtTime(iso) : new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" }));
  const isAdmin = () => S.role === "owner" || S.role === "admin";
  const memberName = (id) => { const m = S.team.find((t) => t.user_id === id); return m ? (m.display_name || m.email) : "Unassigned"; };
  const windowOpen = (c) => c?.last_inbound_at && Date.now() - new Date(c.last_inbound_at).getTime() < 24 * 3600 * 1000;

  async function callFn(name, body) {
    const { data: { session } } = await sb.auth.getSession();
    const res = await fetch(`${cfg.supabaseUrl}/functions/v1/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: cfg.supabaseKey, Authorization: `Bearer ${session?.access_token}` },
      body: JSON.stringify(body),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.message || out.error || `Request failed (${res.status})`);
    return out;
  }

  // ---------- auth ----------
  function renderAuth(mode = "in") {
    const email = h("input", { class: "input", type: "email", autocomplete: "email", required: true });
    const pass = h("input", { class: "input", type: "password", autocomplete: mode === "in" ? "current-password" : "new-password", required: true, minlength: 8 });
    const btn = h("button", { class: "btn primary", type: "submit", style: "width:100%" }, mode === "in" ? "Sign in" : "Create account");
    const form = h("form", { onsubmit: async (e) => {
      e.preventDefault(); btn.disabled = true;
      try {
        if (mode === "in") {
          const { error } = await sb.auth.signInWithPassword({ email: email.value.trim(), password: pass.value });
          if (error) throw error;
        } else {
          const { data, error } = await sb.auth.signUp({ email: email.value.trim(), password: pass.value, options: { emailRedirectTo: location.origin + location.pathname } });
          if (error) throw error;
          if (!data.session) toast("Check your email and open the confirmation link, then sign in.");
        }
      } catch (err) { fail(err); } finally { btn.disabled = false; }
    } },
      h("label", { class: "field" }, h("span", {}, "Email"), email),
      h("label", { class: "field" }, h("span", {}, "Password"), pass, mode === "up" ? h("em", {}, "At least 8 characters.") : null),
      btn);
    mount(h("div", { class: "auth" }, h("div", { class: "card" },
      h("div", { class: "brand" }, cfg.name),
      h("div", { class: "muted small" }, "Team inbox and broadcasts on the official WhatsApp API"),
      h("div", { class: "tabs" },
        h("button", { class: mode === "in" ? "on" : "", onclick: () => renderAuth("in") }, "Sign in"),
        h("button", { class: mode === "up" ? "on" : "", onclick: () => renderAuth("up") }, "Create account")),
      form)));
  }

  function renderNoWorkspace() {
    const name = h("input", { class: "input", placeholder: "e.g. your brand name", required: true });
    mount(h("div", { class: "auth" }, h("div", { class: "card" },
      h("div", { class: "brand" }, "Create your workspace"),
      h("p", { class: "muted small" }, "A workspace holds one business: its WhatsApp numbers, team and customers. If a colleague already has one, ask them to add ", S.user.email, " from Team instead."),
      h("form", { onsubmit: async (e) => {
        e.preventDefault();
        const { error } = await sb.rpc("create_workspace", { ws_name: name.value });
        if (error) return fail(error);
        await loadWorkspaces(); await enterWorkspace(S.workspaces[0]);
      } },
        h("label", { class: "field" }, h("span", {}, "Workspace name"), name),
        h("div", { class: "row" }, h("button", { class: "btn primary grow" }, "Create workspace"), h("button", { class: "btn", type: "button", onclick: () => sb.auth.signOut() }, "Sign out"))))));
  }

  // ---------- data ----------
  async function loadWorkspaces() {
    const { data, error } = await sb.from("workspace_members").select("role, workspaces(id, name)").eq("user_id", S.user.id);
    if (error) return fail(error);
    S.workspaces = (data || []).filter((r) => r.workspaces).map((r) => ({ id: r.workspaces.id, name: r.workspaces.name, role: r.role }));
  }

  async function enterWorkspace(ws) {
    S.ws = ws; S.role = ws.role; S.activeConv = null; S.msgs = [];
    localStorage.setItem("wa_ws", ws.id);
    const [nums, team] = await Promise.all([
      sb.from("wa_numbers").select("*").eq("workspace_id", ws.id).order("created_at"),
      sb.rpc("workspace_team", { ws: ws.id }),
    ]);
    S.numbers = nums.data || []; S.team = team.data || [];
    await loadConvs();
    subscribe();
    render();
  }

  async function loadConvs() {
    const { data, error } = await sb.from("conversations")
      .select("*, contacts(id, wa_id, name, opted_in, opted_out_at, tags)")
      .eq("workspace_id", S.ws.id).order("last_message_at", { ascending: false, nullsFirst: false }).limit(300);
    if (error) return fail(error);
    S.convs = data || [];
    if (S.activeConv) S.activeConv = S.convs.find((c) => c.id === S.activeConv.id) || S.activeConv;
  }

  function subscribe() {
    if (S.channel) sb.removeChannel(S.channel);
    S.channel = sb.channel("ws-" + S.ws.id)
      .on("postgres_changes", { event: "*", schema: "public", table: "conversations", filter: `workspace_id=eq.${S.ws.id}` }, async () => {
        await loadConvs(); if (S.view === "inbox") { paintList(); paintDetail(); } paintNavCount();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "messages", filter: `workspace_id=eq.${S.ws.id}` }, (p) => {
        const row = p.new; if (!row || !S.activeConv || row.conversation_id !== S.activeConv.id) return;
        const i = S.msgs.findIndex((m) => m.id === row.id);
        if (i >= 0) S.msgs[i] = row; else S.msgs.push(row);
        if (S.view === "inbox") paintMsgs(true);
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "broadcasts", filter: `workspace_id=eq.${S.ws.id}` }, () => { if (S.view === "broadcasts" && paintBroadcasts) paintBroadcasts(); })
      .subscribe();
  }

  // ---------- shell ----------
  const NAV = [["inbox", "Inbox", "💬"], ["contacts", "Contacts", "👥"], ["broadcasts", "Broadcasts", "📣"], ["templates", "Templates", "🧩"], ["connection", "Connection", "🔌"], ["team", "Team", "⚙️"]];
  let navCountEl;
  function paintNavCount() {
    if (!navCountEl) return;
    const n = S.convs.filter((c) => c.status === "open" && c.unread_count > 0).length;
    navCountEl.textContent = n; navCountEl.style.display = n ? "" : "none";
  }

  function render() {
    const wsSel = h("select", { "aria-label": "Workspace", onchange: (e) => enterWorkspace(S.workspaces.find((w) => w.id === e.target.value)) },
      S.workspaces.map((w) => h("option", { value: w.id, selected: w.id === S.ws.id }, w.name)));
    navCountEl = h("span", { class: "count" });
    const side = h("nav", { class: "side" },
      h("div", { class: "brand" }, cfg.name), wsSel,
      NAV.map(([id, label, icon]) => h("button", { class: "nav" + (S.view === id ? " on" : ""), onclick: () => { S.view = id; render(); } },
        h("span", { "aria-hidden": "true" }, icon), label, id === "inbox" ? navCountEl : null)),
      h("div", { class: "foot" }, h("div", { class: "muted" }, S.user.email), h("button", { class: "btn sm", onclick: () => sb.auth.signOut() }, "Sign out")));
    const main = h("main", { class: "main" });
    mount(h("div", { class: "shell" }, side, main));
    paintNavCount();
    ({ inbox: viewInbox, contacts: viewContacts, broadcasts: viewBroadcasts, templates: viewTemplates, connection: viewConnection, team: viewTeam })[S.view](main);
  }

  // ---------- inbox ----------
  let listEl, msgsEl, detailEl, threadHeadEl, composerEl, inboxEl;

  function viewInbox(main) {
    listEl = h("div", { class: "list" }); msgsEl = h("div", { class: "msgs" }); detailEl = h("div", { class: "detail" });
    threadHeadEl = h("div", { class: "colhead" }); composerEl = h("div", {});
    const chips = (key, opts) => opts.map(([val, label]) => h("button", { class: "chip" + (S.filter[key] === val ? " on" : ""), onclick: () => { S.filter[key] = val; render(); } }, label));
    const numSel = S.numbers.length > 1 ? h("select", { class: "input", style: "margin-top:.6rem", onchange: (e) => { S.filter.number = e.target.value; paintList(); } },
      h("option", { value: "" }, "All numbers"), S.numbers.map((n) => h("option", { value: n.id, selected: S.filter.number === n.id }, `${n.label || "Number"} · ${n.display_number || ""}`))) : null;
    inboxEl = h("div", { class: "inbox" + (S.activeConv ? " open" : "") },
      h("div", { class: "col listcol" },
        h("div", { class: "colhead" }, h("h1", {}, "Inbox"),
          h("div", { class: "filters" }, chips("who", [["all", "All"], ["mine", "Mine"], ["none", "Unassigned"]])),
          h("div", { class: "filters" }, chips("status", [["open", "Open"], ["closed", "Closed"]])), numSel),
        listEl),
      h("div", { class: "col thread" }, threadHeadEl, msgsEl, composerEl),
      h("div", { class: "col detailcol" }, detailEl));
    main.append(inboxEl);
    paintList(); paintThread();
  }

  function filteredConvs() {
    return S.convs.filter((c) => c.status === S.filter.status
      && (!S.filter.number || c.number_id === S.filter.number)
      && (S.filter.who === "all" || (S.filter.who === "mine" ? c.assigned_to === S.user.id : !c.assigned_to)));
  }

  function paintList() {
    if (!listEl) return;
    const rows = filteredConvs();
    if (!S.numbers.length) {
      listEl.replaceChildren(h("div", { class: "empty" }, "No WhatsApp number connected yet.", h("br"), isAdmin() ? h("button", { class: "btn primary sm", style: "margin-top:.7rem", onclick: () => { S.view = "connection"; render(); } }, "Connect a number") : "Ask an admin to connect one."));
      return;
    }
    if (!rows.length) { listEl.replaceChildren(h("div", { class: "empty" }, "No conversations here.")); return; }
    listEl.replaceChildren(...rows.map((c) => h("button", { class: "conv" + (S.activeConv?.id === c.id ? " on" : ""), onclick: () => openConv(c) },
      h("div", { class: "top" }, h("span", { class: "name" }, c.contacts?.name || "+" + c.contacts?.wa_id),
        c.unread_count > 0 ? h("span", { class: "badge" }, c.unread_count) : null, h("span", { class: "time" }, fmtListTime(c.last_message_at))),
      h("div", { class: "prev" }, c.last_preview || "—"),
      h("div", { class: "small muted", style: "margin-top:.2rem" }, c.assigned_to ? memberName(c.assigned_to) : "Unassigned", (c.labels || []).map((l) => h("span", { class: "pill", style: "margin-left:.3rem" }, l))))));
  }

  async function openConv(c) {
    S.activeConv = c; inboxEl?.classList.add("open");
    paintList(); paintThread();
    const [m, n] = await Promise.all([
      sb.from("messages").select("*").eq("conversation_id", c.id).order("created_at").limit(500),
      sb.from("conversation_notes").select("*").eq("conversation_id", c.id).order("created_at"),
    ]);
    if (S.activeConv?.id !== c.id) return;
    S.msgs = m.data || []; S.notes = n.data || [];
    paintMsgs(true); paintDetail();
    if (c.unread_count > 0) await sb.from("conversations").update({ unread_count: 0 }).eq("id", c.id);
  }

  function paintThread() {
    const c = S.activeConv;
    if (!c) {
      threadHeadEl.replaceChildren(h("span", { class: "muted" }, "Select a conversation"));
      msgsEl.replaceChildren(); composerEl.replaceChildren(); detailEl.replaceChildren(); return;
    }
    const num = S.numbers.find((n) => n.id === c.number_id);
    threadHeadEl.replaceChildren(h("div", { class: "row" },
      h("button", { class: "btn sm back", onclick: () => { S.activeConv = null; inboxEl.classList.remove("open"); paintList(); paintThread(); } }, "←"),
      h("div", { class: "grow" }, h("h2", {}, c.contacts?.name || "+" + c.contacts?.wa_id), h("div", { class: "small muted" }, "+" + c.contacts?.wa_id, num ? ` · via ${num.label || num.display_number}` : "")),
      h("button", { class: "btn sm", onclick: () => inboxEl.classList.toggle("showdetail") }, "Details"),
      h("button", { class: "btn sm", onclick: () => setConv({ status: c.status === "open" ? "closed" : "open" }) }, c.status === "open" ? "Close" : "Reopen")));
    paintMsgs(true); paintComposer(); paintDetail();
  }

  function paintMsgs(stick) {
    if (!msgsEl) return;
    const out = []; let lastDay = "";
    for (const m of S.msgs) {
      const day = fmtDay(m.created_at);
      if (day !== lastDay) { out.push(h("div", { class: "day" }, day)); lastDay = day; }
      const tick = m.direction === "out" ? ({ queued: "…", sent: "✓", delivered: "✓✓", read: "✓✓ read", failed: "not sent" })[m.status] || "" : "";
      out.push(h("div", { class: "msg " + (m.direction === "out" ? "out" : "in") + (m.status === "failed" ? " failed" : "") },
        m.body || `[${m.type}]`,
        h("div", { class: "meta" }, m.direction === "out" && m.sent_by ? memberName(m.sent_by) + " · " : "", fmtTime(m.created_at), tick ? " · " + tick : "",
          m.status === "failed" && m.error ? h("div", {}, m.error) : null)));
    }
    msgsEl.replaceChildren(...out);
    if (stick) msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  function paintComposer() {
    const c = S.activeConv; if (!c) return;
    if (!windowOpen(c)) {
      composerEl.replaceChildren(h("div", { class: "composer" }, h("div", { class: "note grow" }, "The customer last wrote more than 24 hours ago, so WhatsApp only allows an approved template now. Template sending arrives with broadcasts.")));
      return;
    }
    const ta = h("textarea", { class: "input", rows: 1, placeholder: "Type a reply…", oninput: (e) => { e.target.style.height = "auto"; e.target.style.height = Math.min(e.target.scrollHeight, 140) + "px"; },
      onkeydown: (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } } });
    const btn = h("button", { class: "btn primary", onclick: () => send() }, "Send");
    async function send() {
      const text = ta.value.trim(); if (!text) return;
      btn.disabled = true;
      try {
        const out = await callFn("wa-send", { conversation_id: c.id, text });
        ta.value = ""; ta.style.height = "auto";
        if (out.message_row && !S.msgs.some((m) => m.id === out.message_row.id)) { S.msgs.push(out.message_row); paintMsgs(true); }
        if (!c.assigned_to) setConv({ assigned_to: S.user.id }, true);
      } catch (e) { fail(e); } finally { btn.disabled = false; ta.focus(); }
    }
    composerEl.replaceChildren(h("div", { class: "composer" }, ta, btn));
  }

  async function setConv(patch, quiet) {
    const c = S.activeConv; if (!c) return;
    const { error } = await sb.from("conversations").update(patch).eq("id", c.id);
    if (error) return fail(error);
    Object.assign(c, patch);
    if (!quiet) { paintList(); paintThread(); } else paintDetail();
  }

  function paintDetail() {
    const c = S.activeConv; if (!c || !detailEl) return;
    const k = c.contacts || {};
    const assign = h("select", { class: "input", onchange: (e) => setConv({ assigned_to: e.target.value || null }, true) },
      h("option", { value: "" }, "Unassigned"), S.team.map((t) => h("option", { value: t.user_id, selected: c.assigned_to === t.user_id }, t.display_name || t.email)));
    const labelIn = h("input", { class: "input", placeholder: "Add a label and press Enter", onkeydown: (e) => {
      if (e.key !== "Enter") return; const v = e.target.value.trim(); if (!v) return;
      setConv({ labels: [...new Set([...(c.labels || []), v])] }, true);
    } });
    const noteIn = h("textarea", { class: "input", rows: 2, placeholder: "Internal note (the customer never sees this)" });
    detailEl.replaceChildren(
      h("button", { class: "btn sm ghost", style: "float:right", onclick: () => inboxEl.classList.remove("showdetail") }, "✕"),
      h("section", {}, h("h3", {}, "Customer"), h("div", { style: "font-weight:600" }, k.name || "No name"), h("div", { class: "muted small" }, "+" + k.wa_id),
        h("div", { style: "margin-top:.4rem" }, k.opted_out_at ? h("span", { class: "pill bad" }, "Opted out of broadcasts") : k.opted_in ? h("span", { class: "pill ok" }, "Opted in") : h("span", { class: "pill" }, "No opt-in recorded"))),
      h("section", {}, h("h3", {}, "Assigned to"), assign),
      h("section", {}, h("h3", {}, "Labels"),
        h("div", { class: "row wrap", style: "margin-bottom:.4rem" }, (c.labels || []).map((l) => h("button", { class: "pill", title: "Remove", style: "border:0;cursor:pointer", onclick: () => setConv({ labels: c.labels.filter((x) => x !== l) }, true) }, l + " ✕"))), labelIn),
      h("section", { class: "notes" }, h("h3", {}, "Notes"),
        S.notes.map((n) => h("div", { class: "n" }, n.body, h("div", { class: "small muted" }, memberName(n.author), " · ", fmtDay(n.created_at)))),
        noteIn, h("button", { class: "btn sm", style: "margin-top:.4rem", onclick: async () => {
          const body = noteIn.value.trim(); if (!body) return;
          const { data, error } = await sb.from("conversation_notes").insert({ workspace_id: S.ws.id, conversation_id: c.id, author: S.user.id, body }).select().single();
          if (error) return fail(error); S.notes.push(data); paintDetail();
        } }, "Save note")));
  }

  // ---------- contacts ----------
  function normPhone(raw) { const d = String(raw || "").replace(/\D/g, ""); return d.length === 10 ? "91" + d : d; }

  async function viewContacts(main) {
    const search = h("input", { class: "input", placeholder: "Search name or number", style: "max-width:260px" });
    const body = h("tbody", {}); const count = h("span", { class: "muted small" });
    async function load() {
      let q = sb.from("contacts").select("*", { count: "exact" }).eq("workspace_id", S.ws.id).order("created_at", { ascending: false }).limit(200);
      const term = search.value.trim().replace(/[%,()]/g, "");
      if (term) q = q.or(`name.ilike.%${term}%,wa_id.ilike.%${term}%`);
      const { data, error, count: total } = await q; if (error) return fail(error);
      count.textContent = `${total ?? 0} contacts` + ((total ?? 0) > 200 ? " (showing the newest 200)" : "");
      body.replaceChildren(...(data || []).map((k) => h("tr", {}, h("td", {}, k.name || "—"), h("td", {}, "+" + k.wa_id),
        h("td", {}, k.opted_out_at ? h("span", { class: "pill bad" }, "Opted out") : k.opted_in ? h("span", { class: "pill ok" }, "Opted in") : h("span", { class: "pill" }, "None")),
        h("td", {}, (k.tags || []).map((t) => h("span", { class: "pill", style: "margin-right:.25rem" }, t))))));
      if (!data?.length) body.replaceChildren(h("tr", {}, h("td", { colspan: 4, class: "empty" }, "No contacts yet.")));
    }
    let timer; search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(load, 250); });

    const file = h("input", { type: "file", accept: ".csv,text/csv", style: "display:none", onchange: async (e) => {
      const f = e.target.files[0]; e.target.value = ""; if (!f) return;
      const lines = (await f.text()).split(/\r?\n/).map((l) => l.split(",").map((c) => c.trim().replace(/^"|"$/g, ""))).filter((r) => r.some(Boolean));
      if (!lines.length) return toast("That file is empty.", true);
      const head = lines[0].map((c) => c.toLowerCase());
      const hasHead = head.some((c) => /phone|number|mobile|name/.test(c));
      const pi = hasHead ? head.findIndex((c) => /phone|number|mobile/.test(c)) : 0;
      const ni = hasHead ? head.findIndex((c) => /name/.test(c)) : 1;
      const ti = hasHead ? head.findIndex((c) => /tag/.test(c)) : -1;
      const seen = new Map();
      for (const r of lines.slice(hasHead ? 1 : 0)) {
        const wa = normPhone(r[pi]); if (wa.length < 8 || wa.length > 15) continue;
        seen.set(wa, { workspace_id: S.ws.id, wa_id: wa, name: (ni >= 0 && r[ni]) || null, tags: ti >= 0 && r[ti] ? r[ti].split(/[;|]/).map((t) => t.trim()).filter(Boolean) : [] });
      }
      const rows = [...seen.values()];
      if (!rows.length) return toast("No valid phone numbers found. Use a column named phone.", true);
      const optIn = confirm(`${rows.length} contacts found.\n\nPress OK only if these people have agreed to receive WhatsApp messages from this business. They will be marked as opted in.\n\nPress Cancel to import them without opt-in (they can be replied to, but not broadcast to).`);
      for (const r of rows) { r.opted_in = optIn; r.opted_in_source = optIn ? "csv import" : null; }
      let done = 0;
      for (let i = 0; i < rows.length; i += 500) {
        const { error } = await sb.from("contacts").upsert(rows.slice(i, i + 500), { onConflict: "workspace_id,wa_id", ignoreDuplicates: !optIn });
        if (error) return fail(error); done += Math.min(500, rows.length - i);
      }
      toast(`Imported ${done} contacts.`); load();
    } });

    main.append(h("div", { class: "page" },
      h("header", {}, h("h1", { class: "grow" }, "Contacts"), count, search, file, h("button", { class: "btn primary", onclick: () => file.click() }, "Import CSV")),
      h("p", { class: "muted small" }, "CSV columns: phone, name, tags (tags separated by ;). Ten-digit numbers are treated as Indian (+91). Customers who reply STOP are opted out automatically."),
      h("div", { class: "card tablewrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Number"), h("th", {}, "Broadcast consent"), h("th", {}, "Tags"))), body))));
    load();
  }

  // ---------- broadcasts ----------
  const META_IN_MARKETING_RATE = 0.8631; // Meta's India list rate per delivered marketing message, before GST
  let paintBroadcasts = null;

  async function viewBroadcasts(main) {
    const listEl = h("div", { class: "stack" });
    const page = h("div", { class: "page stack" });
    const newBtn = isAdmin() ? h("button", { class: "btn primary", onclick: () => showForm() }, "New broadcast") : null;
    const formHost = h("div", {});
    page.append(h("header", {}, h("h1", { class: "grow" }, "Broadcasts"), newBtn), formHost, listEl);
    main.append(page);

    const pillFor = (s) => ({ sending: "ok", done: "ok", paused: "warn", stopped: "bad", scheduled: "", draft: "" })[s] || "";
    async function setStatus(b, status) {
      const patch = { status }; if (status === "sending") patch.stop_reason = null; if (status === "stopped") patch.finished_at = new Date().toISOString();
      const { error } = await sb.from("broadcasts").update(patch).eq("id", b.id); if (error) return fail(error); load();
    }
    async function load() {
      const { data, error } = await sb.from("broadcasts").select("*").eq("workspace_id", S.ws.id).order("created_at", { ascending: false }).limit(50);
      if (error) return fail(error);
      if (!data.length) { listEl.replaceChildren(h("div", { class: "card empty" }, "No broadcasts yet.")); return; }
      listEl.replaceChildren(...data.map((b) => {
        const num = S.numbers.find((n) => n.id === b.number_id);
        const done = b.sent + b.failed + b.skipped, pct = b.total ? Math.round((done / b.total) * 100) : 0;
        const stat = (label, v) => h("div", {}, h("div", { style: "font-weight:600;font-size:1.1rem" }, v.toLocaleString("en-IN")), h("div", { class: "small muted" }, label));
        return h("div", { class: "card" },
          h("div", { class: "row wrap" }, h("h2", { class: "grow" }, b.name), h("span", { class: "pill " + pillFor(b.status) }, b.status),
            isAdmin() && b.status === "sending" ? h("button", { class: "btn sm", onclick: () => setStatus(b, "paused") }, "Pause") : null,
            isAdmin() && b.status === "paused" ? h("button", { class: "btn sm", onclick: () => confirm("Resume sending? Check the pause reason first.") && setStatus(b, "sending") }, "Resume") : null,
            isAdmin() && ["sending", "paused", "scheduled"].includes(b.status) ? h("button", { class: "btn sm", onclick: () => confirm("Stop this broadcast for good? Unsent customers will not receive it.") && setStatus(b, "stopped") }, "Stop") : null),
          h("div", { class: "small muted" }, `Template ${b.template_name} · ${num ? (num.label || num.display_number) : "number"}`, b.audience_tag ? ` · tag “${b.audience_tag}”` : " · all opted-in contacts",
            b.status === "scheduled" ? ` · scheduled for ${new Date(b.scheduled_at).toLocaleString()}` : ""),
          b.stop_reason ? h("div", { class: "note", style: "margin-top:.6rem" }, b.stop_reason) : null,
          h("div", { style: "height:6px;background:#e7ece9;border-radius:99px;margin:.8rem 0;overflow:hidden" }, h("div", { style: `height:100%;width:${pct}%;background:var(--brand)` })),
          h("div", { class: "row wrap", style: "gap:1.6rem" }, stat("Audience", b.total), stat("Sent", b.sent), stat("Delivered", b.delivered), stat("Read", b.read), stat("Failed", b.failed), stat("Skipped", b.skipped)));
      }));
    }
    paintBroadcasts = load;

    async function showForm() {
      if (!S.numbers.length) return toast("Connect a WhatsApp number first.", true);
      const { data: tpls } = await sb.from("templates").select("*").eq("workspace_id", S.ws.id).eq("status", "APPROVED").order("name");
      if (!tpls?.length) return toast("No approved templates. Create one in Meta's WhatsApp Manager, then sync from Connection.", true);

      const name = h("input", { class: "input", required: true, placeholder: "e.g. New collection launch" });
      const number = h("select", { class: "input" }, S.numbers.map((n) => h("option", { value: n.id }, `${n.label || "Number"} · ${n.display_number || ""}`)));
      const tplSel = h("select", { class: "input" });
      const tag = h("input", { class: "input", placeholder: "Leave empty for all opted-in contacts" });
      const when = h("input", { class: "input", type: "datetime-local" });
      const rate = h("select", { class: "input" }, [[300, "Gentle: up to 300 a minute"], [600, "Standard: up to 600 a minute"], [1200, "Fast: up to 1,200 a minute"], [2400, "Very fast: up to 2,400 a minute"]].map(([v, l]) => h("option", { value: v, selected: v === 600 }, l)));
      const varsHost = h("div", {}); const preview = h("div", { class: "note", style: "background:#f0f3f1;color:var(--ink);white-space:pre-wrap" });
      const audience = h("div", { class: "small", style: "margin:-.4rem 0 .8rem" });
      let count = 0, collect = () => ({}), blocked = "";

      function fillTemplates() {
        const acc = S.numbers.find((n) => n.id === number.value)?.wa_account_id;
        const list = tpls.filter((t) => t.wa_account_id === acc);
        tplSel.replaceChildren(...list.map((t) => h("option", { value: t.id }, `${t.name} (${t.language}) · ${(t.category || "").toLowerCase()}`)));
        paintVars();
      }
      function paintVars() {
        const t = tpls.find((x) => x.id === tplSel.value); varsHost.replaceChildren(); blocked = "";
        if (!t) { preview.textContent = "No approved template on this number's account."; collect = () => null; return; }
        const comps = t.components || [], body = comps.find((c) => c.type === "BODY"), head = comps.find((c) => c.type === "HEADER");
        const urlBtn = (comps.find((c) => c.type === "BUTTONS")?.buttons || []).find((x) => x.type === "URL" && /\{\{/.test(x.url || ""));
        preview.textContent = body?.text || "";
        const all = (body?.text || "").match(/\{\{\s*[^}]+\s*\}\}/g) || [];
        if (all.some((m) => !/^\{\{\s*\d+\s*\}\}$/.test(m))) blocked = "This template uses named variables, which are not supported yet. Use a template with numbered variables like {{1}}.";
        const n = new Set(all.map((m) => m.replace(/\D/g, ""))).size;
        const rows = [];
        for (let i = 1; i <= n; i++) {
          const kind = h("select", { class: "input", style: "max-width:170px" }, h("option", { value: "name" }, "Customer's name"), h("option", { value: "text" }, "Same text for all"));
          const val = h("input", { class: "input", placeholder: "Fallback if the name is missing, e.g. there" });
          kind.addEventListener("change", () => (val.placeholder = kind.value === "name" ? "Fallback if the name is missing, e.g. there" : "Text"));
          if (i > 1) { kind.value = "text"; val.placeholder = "Text"; }
          rows.push({ kind, val });
          varsHost.append(h("label", { class: "field" }, h("span", {}, `Variable {{${i}}}`), h("div", { class: "row" }, kind, val)));
        }
        let headIn = null, headType = null, btnIn = null;
        if (head && ["IMAGE", "VIDEO", "DOCUMENT"].includes(head.format)) {
          headType = head.format.toLowerCase(); headIn = h("input", { class: "input", type: "url", required: true, placeholder: "https://…" });
          varsHost.append(h("label", { class: "field" }, h("span", {}, `Header ${headType} link`), headIn, h("em", {}, "A public https link to the file Meta should attach.")));
        } else if (head?.format === "TEXT" && /\{\{/.test(head.text || "")) {
          headType = "text"; headIn = h("input", { class: "input", required: true });
          varsHost.append(h("label", { class: "field" }, h("span", {}, "Header variable"), headIn));
        }
        if (urlBtn) { btnIn = h("input", { class: "input", required: true, placeholder: "The part that replaces {{1}} in the button link" }); varsHost.append(h("label", { class: "field" }, h("span", {}, "Button link ending"), btnIn)); }
        if (blocked) varsHost.append(h("div", { class: "note" }, blocked));
        collect = () => {
          const p = { body: rows.map((r) => r.kind.value === "name" ? { type: "field", value: "name", fallback: r.val.value.trim() || "there" } : { type: "text", value: r.val.value.trim() }) };
          if (rows.some((r) => r.kind.value === "text" && !r.val.value.trim())) return null;
          if (headIn) p.header = headType === "text" ? { type: "text", value: headIn.value.trim() } : { type: headType, link: headIn.value.trim() };
          if (btnIn) p.button_url = btnIn.value.trim();
          return { params: p, template: t };
        };
        paintAudience();
      }
      async function paintAudience() {
        const { data } = await sb.rpc("audience_count", { ws: S.ws.id, tag: tag.value.trim() || null });
        count = data || 0;
        const t = tpls.find((x) => x.id === tplSel.value);
        const cost = t?.category === "MARKETING" ? ` Meta's charge at its India marketing rate would be about ₹${Math.round(count * META_IN_MARKETING_RATE).toLocaleString("en-IN")} before GST if every message is delivered.` : "";
        audience.textContent = `${count.toLocaleString("en-IN")} opted-in contacts will receive this.` + cost;
      }
      number.addEventListener("change", fillTemplates); tplSel.addEventListener("change", paintVars);
      let tt; tag.addEventListener("input", () => { clearTimeout(tt); tt = setTimeout(paintAudience, 300); });

      const go = h("button", { class: "btn primary" }, "Review and send");
      formHost.replaceChildren(h("div", { class: "card" }, h("h2", { style: "margin-bottom:.8rem" }, "New broadcast"),
        h("form", { onsubmit: async (e) => {
          e.preventDefault();
          if (blocked) return toast(blocked, true);
          const c = collect(); if (!c) return toast("Fill in every template variable.", true);
          if (!count) return toast("No opted-in contacts match this audience.", true);
          const at = when.value ? new Date(when.value) : null;
          if (at && at < new Date()) return toast("The scheduled time is in the past.", true);
          const num = S.numbers.find((n) => n.id === number.value);
          if (!confirm(`Send “${c.template.name}” to ${count.toLocaleString("en-IN")} customers from ${num.display_number || num.label}${at ? " at " + at.toLocaleString() : " now"}?\n\nMeta bills each delivered message. This cannot be unsent.`)) return;
          go.disabled = true;
          const { data: b, error } = await sb.from("broadcasts").insert({
            workspace_id: S.ws.id, number_id: number.value, name: name.value.trim(), template_name: c.template.name, template_language: c.template.language,
            template_category: c.template.category, template_params: c.params, audience_tag: tag.value.trim() || null,
            scheduled_at: at ? at.toISOString() : null, rate_per_minute: Number(rate.value), created_by: S.user.id,
          }).select().single();
          if (error) { go.disabled = false; return fail(error); }
          const { data: n, error: qErr } = await sb.rpc("queue_broadcast", { p_broadcast: b.id });
          if (qErr) { await sb.from("broadcasts").update({ status: "stopped", stop_reason: qErr.message }).eq("id", b.id); go.disabled = false; return fail(qErr); }
          toast(`Queued for ${n.toLocaleString("en-IN")} customers. Sending starts within a minute.`);
          formHost.replaceChildren(); load();
        } },
          h("label", { class: "field" }, h("span", {}, "Broadcast name"), name),
          h("label", { class: "field" }, h("span", {}, "Send from"), number),
          h("label", { class: "field" }, h("span", {}, "Template"), tplSel), preview, h("div", { style: "height:.8rem" }), varsHost,
          h("label", { class: "field" }, h("span", {}, "Audience tag"), tag), audience,
          h("label", { class: "field" }, h("span", {}, "Send at"), when, h("em", {}, "Leave empty to start now.")),
          h("label", { class: "field" }, h("span", {}, "Speed"), rate, h("em", {}, "Slower is safer for a new number or a new template.")),
          h("div", { class: "row" }, go, h("button", { class: "btn", type: "button", onclick: () => formHost.replaceChildren() }, "Cancel")))));
      fillTemplates();
    }
    load();
  }

  // ---------- templates ----------
  async function viewTemplates(main) {
    const { data: accounts } = await sb.from("wa_accounts").select("*").eq("workspace_id", S.ws.id).order("created_at");
    const body = h("tbody", {}); const formHost = h("div", {});
    const pill = (s) => h("span", { class: "pill " + (s === "APPROVED" ? "ok" : s === "REJECTED" ? "bad" : "warn") }, s || "—");
    async function load() {
      const { data } = await sb.from("templates").select("*").eq("workspace_id", S.ws.id).order("name");
      body.replaceChildren(...((data || []).length ? data.map((t) => h("tr", {}, h("td", {}, t.name), h("td", {}, t.language), h("td", {}, (t.category || "—").toLowerCase()), h("td", {}, pill(t.status)),
        h("td", { class: "small muted" }, ((t.components || []).find((c) => c.type === "BODY")?.text || "").slice(0, 140))))
        : [h("tr", {}, h("td", { colspan: 5, class: "empty" }, (accounts || []).length ? "No templates yet. Create one, or refresh to pull existing ones from Meta." : "Connect a WhatsApp account first, then templates appear here."))]));
    }
    const refreshBtn = h("button", { class: "btn", onclick: async () => {
      refreshBtn.disabled = true;
      try { let n = 0; for (const a of accounts || []) n += (await callFn("wa-connect", { action: "sync", account_id: a.id })).templates; toast(`Refreshed ${n} templates from Meta.`); await load(); }
      catch (e) { fail(e); } finally { refreshBtn.disabled = false; }
    } }, "Refresh from Meta");

    function showForm() {
      const acc = h("select", { class: "input" }, accounts.map((a) => h("option", { value: a.id }, a.label || "Account " + a.waba_id)));
      const name = h("input", { class: "input", required: true, placeholder: "e.g. new_collection_launch", oninput: (e) => { e.target.value = e.target.value.toLowerCase().replace(/[^a-z0-9_]+/g, "_"); } });
      const cat = h("select", { class: "input" }, h("option", { value: "MARKETING" }, "Marketing: offers, launches, promotions"), h("option", { value: "UTILITY" }, "Utility: order and account updates"));
      const lang = h("select", { class: "input" }, [["en", "English"], ["en_US", "English (US)"], ["hi", "Hindi"], ["mr", "Marathi"], ["gu", "Gujarati"], ["ta", "Tamil"], ["te", "Telugu"], ["bn", "Bengali"], ["ar", "Arabic"]].map(([v, l]) => h("option", { value: v }, l)));
      const header = h("input", { class: "input", maxlength: 60, placeholder: "Optional short title" });
      const text = h("textarea", { class: "input", rows: 5, required: true, maxlength: 1024, placeholder: "Hi {{1}}, our new collection is live…" });
      const footer = h("input", { class: "input", maxlength: 60, placeholder: "Optional, e.g. Reply STOP to unsubscribe" });
      const exHost = h("div", {}); let exInputs = [];
      function paintExamples() {
        const n = new Set((text.value.match(/\{\{\s*\d+\s*\}\}/g) || []).map((m) => m.replace(/\D/g, ""))).size;
        const old = exInputs.map((i) => i.value);
        exInputs = Array.from({ length: n }, (_, i) => h("input", { class: "input", required: true, value: old[i] || "", placeholder: i === 0 ? "e.g. Priya" : "Sample value" }));
        exHost.replaceChildren(...exInputs.map((inp, i) => h("label", { class: "field" }, h("span", {}, `Sample for {{${i + 1}}}`), inp)), n ? h("div", { class: "small muted", style: "margin:-.4rem 0 .8rem" }, "Meta's reviewers see these samples; customers never do.") : "");
      }
      text.addEventListener("input", paintExamples);
      const btnRows = [0, 1].map(() => ({ type: h("select", { class: "input", style: "max-width:150px" }, h("option", { value: "" }, "No button"), h("option", { value: "URL" }, "Link"), h("option", { value: "QUICK_REPLY" }, "Quick reply")),
        text: h("input", { class: "input", maxlength: 25, placeholder: "Button text" }), url: h("input", { class: "input", type: "url", placeholder: "https://… (links only)" }) }));
      const go = h("button", { class: "btn primary" }, "Submit to Meta for review");
      formHost.replaceChildren(h("div", { class: "card" }, h("h2", { style: "margin-bottom:.8rem" }, "New template"),
        h("form", { onsubmit: async (e) => {
          e.preventDefault(); go.disabled = true;
          try {
            const r = await callFn("wa-template", { account_id: acc.value, name: name.value.trim(), category: cat.value, language: lang.value, header_text: header.value, body: text.value, footer: footer.value,
              examples: exInputs.map((i) => i.value), buttons: btnRows.filter((b) => b.type.value && b.text.value.trim()).map((b) => ({ type: b.type.value, text: b.text.value, url: b.url.value })) });
            toast(r.status === "APPROVED" ? "Approved by Meta. Ready to use." : `Submitted. Meta's status: ${r.status}.` + (r.category !== cat.value ? ` Meta filed it as ${String(r.category).toLowerCase()}.` : ""));
            formHost.replaceChildren(); load();
          } catch (err) { fail(err); go.disabled = false; }
        } },
          accounts.length > 1 ? h("label", { class: "field" }, h("span", {}, "WhatsApp account"), acc) : null,
          h("label", { class: "field" }, h("span", {}, "Template name"), name, h("em", {}, "Lowercase letters, numbers and underscores. Customers never see it.")),
          h("div", { class: "row wrap" }, h("label", { class: "field grow" }, h("span", {}, "Category"), cat), h("label", { class: "field grow" }, h("span", {}, "Language"), lang)),
          h("label", { class: "field" }, h("span", {}, "Header"), header),
          h("label", { class: "field" }, h("span", {}, "Message"), text, h("em", {}, "Use {{1}}, {{2}} for parts that change per customer. Don't start or end the message with one.")),
          exHost,
          h("label", { class: "field" }, h("span", {}, "Footer"), footer),
          h("div", { class: "field" }, h("span", { style: "display:block;font-size:.85rem;font-weight:500;margin-bottom:.3rem" }, "Buttons"), btnRows.map((b) => h("div", { class: "row wrap", style: "margin-bottom:.4rem" }, b.type, h("div", { class: "grow", style: "min-width:140px" }, b.text), h("div", { class: "grow", style: "min-width:180px" }, b.url)))),
          h("div", { class: "row" }, go, h("button", { class: "btn", type: "button", onclick: () => formHost.replaceChildren() }, "Cancel")))));
      paintExamples();
    }

    const canAdd = isAdmin() && (accounts || []).length;
    main.append(h("div", { class: "page stack" },
      h("header", {}, h("h1", { class: "grow" }, "Templates"), canAdd ? refreshBtn : null, canAdd ? h("button", { class: "btn primary", onclick: showForm }, "New template") : null),
      formHost,
      h("div", { class: "card tablewrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Language"), h("th", {}, "Category"), h("th", {}, "Status"), h("th", {}, "Text"))), body)),
      h("p", { class: "muted small" }, "Meta reviews every template before it can be sent. Templates with an image, video or document header are created in Meta's WhatsApp Manager for now; refresh to bring them in.")));
    load();
  }

  // ---------- connection ----------
  async function viewConnection(main) {
    const { data: accounts } = await sb.from("wa_accounts").select("*").eq("workspace_id", S.ws.id).order("created_at");
    const webhook = `${cfg.supabaseUrl}/functions/v1/wa-webhook`;
    const page = h("div", { class: "page stack" }, h("header", {}, h("h1", {}, "WhatsApp connection")));
    if (!isAdmin()) { page.append(h("div", { class: "card muted" }, "Only workspace admins can manage the connection.")); main.append(page); return; }

    for (const a of accounts || []) {
      const nums = S.numbers.filter((n) => n.wa_account_id === a.id);
      const syncBtn = h("button", { class: "btn sm", onclick: async () => {
        syncBtn.disabled = true;
        try { const r = await callFn("wa-connect", { action: "sync", account_id: a.id }); toast(`Synced ${r.numbers} numbers and ${r.templates} templates.`); await enterWorkspace(S.ws); }
        catch (e) { fail(e); syncBtn.disabled = false; }
      } }, "Sync numbers and templates");
      page.append(h("div", { class: "card" },
        h("div", { class: "row" }, h("h2", { class: "grow" }, a.label || "WhatsApp account"), h("span", { class: "muted small" }, "Account ID " + a.waba_id), syncBtn),
        h("table", { style: "margin-top:.6rem" }, h("tbody", {}, nums.length ? nums.map((n) => h("tr", {}, h("td", {}, n.label || "—"), h("td", {}, n.display_number || ""),
          h("td", {}, h("span", { class: "pill " + (n.quality_rating === "GREEN" ? "ok" : n.quality_rating === "RED" ? "bad" : n.quality_rating === "YELLOW" ? "warn" : "") }, "Quality: " + (n.quality_rating || "unknown")))))
          : h("tr", {}, h("td", { class: "muted" }, "No numbers found on this account."))))));
    }

    const f = { label: h("input", { class: "input", placeholder: "e.g. Main brand account" }), waba: h("input", { class: "input", name: "wa-account-id", inputmode: "numeric", pattern: "[0-9]{6,20}", title: "Digits only", autocomplete: "off", placeholder: "Digits only, e.g. 102290129340398", required: true }),
      token: h("input", { class: "input", name: "wa-api-token", type: "text", autocomplete: "off", spellcheck: "false", "data-lpignore": "true", "data-1p-ignore": "true", style: "-webkit-text-security:disc", placeholder: "Starts with EAA…", required: true }),
      secret: h("input", { class: "input", name: "wa-app-secret", type: "text", autocomplete: "off", spellcheck: "false", "data-lpignore": "true", "data-1p-ignore": "true", style: "-webkit-text-security:disc", placeholder: "32 characters" }) };
    const btn = h("button", { class: "btn primary" }, "Connect account");
    page.append(h("div", { class: "card" }, h("h2", {}, (accounts || []).length ? "Connect another account" : "Connect a WhatsApp account"),
      h("p", { class: "muted small" }, "Uses Meta's official Cloud API. The token is checked against Meta, then stored where only the server can read it."),
      h("form", { autocomplete: "off", onsubmit: async (e) => {
        e.preventDefault(); btn.disabled = true;
        try {
          const r = await callFn("wa-connect", { workspace_id: S.ws.id, label: f.label.value.trim(), waba_id: f.waba.value.trim(), access_token: f.token.value.trim(), app_secret: f.secret.value.trim() });
          toast(`Connected: ${r.numbers} numbers, ${r.templates} templates.` + (r.subscribed ? "" : " Webhook subscription failed: " + r.subscribe_error), !r.subscribed);
          if (r.skipped_numbers?.length) toast("Skipped numbers already used in another workspace: " + r.skipped_numbers.join(", "), true);
          await enterWorkspace(S.ws);
        } catch (err) { fail(err); btn.disabled = false; }
      } },
        h("label", { class: "field" }, h("span", {}, "Name for this account"), f.label),
        h("label", { class: "field" }, h("span", {}, "WhatsApp Business Account ID"), f.waba, h("em", {}, "Meta Business Suite → WhatsApp Manager → Account tools → Phone numbers.")),
        h("label", { class: "field" }, h("span", {}, "Permanent access token"), f.token, h("em", {}, "A system-user token with whatsapp_business_messaging and whatsapp_business_management permissions.")),
        h("label", { class: "field" }, h("span", {}, "Meta app secret"), f.secret, h("em", {}, "From the Meta app that issued the token (App settings → Basic). Needed to verify incoming messages.")),
        btn)));

    page.append(h("div", { class: "card" }, h("h2", {}, "Webhook for incoming messages"),
      h("p", { class: "muted small" }, "In the Meta app: WhatsApp → Configuration → Webhook. Paste this callback URL, enter the verify token saved as the WA_VERIFY_TOKEN secret, then subscribe to the messages field."),
      h("code", { class: "copy" }, webhook)));
    main.append(page);
  }

  // ---------- team ----------
  async function viewTeam(main) {
    const email = h("input", { class: "input", type: "email", placeholder: "colleague@company.com", required: true });
    const role = h("select", { class: "input", style: "max-width:140px" }, h("option", { value: "agent" }, "Agent"), h("option", { value: "admin" }, "Admin"));
    const page = h("div", { class: "page stack" }, h("header", {}, h("h1", {}, "Team")),
      h("div", { class: "card tablewrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Person"), h("th", {}, "Role"), h("th", {}))),
        h("tbody", {}, S.team.map((t) => h("tr", {}, h("td", {}, t.email, t.user_id === S.user.id ? " (you)" : ""), h("td", {}, h("span", { class: "pill" + (t.role !== "agent" ? " ok" : "") }, t.role)),
          h("td", { style: "text-align:right" }, isAdmin() && t.role !== "owner" && t.user_id !== S.user.id ? h("button", { class: "btn sm", onclick: async () => {
            if (!confirm(`Remove ${t.email} from this workspace?`)) return;
            const { error } = await sb.from("workspace_members").delete().eq("workspace_id", S.ws.id).eq("user_id", t.user_id);
            if (error) return fail(error); await enterWorkspace(S.ws);
          } }, "Remove") : null)))))));
    if (isAdmin()) page.append(h("div", { class: "card" }, h("h2", {}, "Add a team member"),
      h("p", { class: "muted small" }, "There is no limit on agents. The person first creates an account on this page with their email, then you add them here."),
      h("form", { class: "row wrap", onsubmit: async (e) => {
        e.preventDefault();
        const { data, error } = await sb.rpc("add_member_by_email", { ws: S.ws.id, member_email: email.value, member_role: role.value });
        if (error) return fail(error);
        if (data === "not_signed_up") return toast("No account with that email yet. Ask them to create one first.", true);
        toast("Added."); await enterWorkspace(S.ws);
      } }, h("div", { class: "grow", style: "min-width:220px" }, email), role, h("button", { class: "btn primary" }, "Add"))));
    page.append(h("div", { class: "card" }, h("h2", {}, "Account"), h("p", { class: "muted small" }, "Signed in as ", S.user.email),
      h("div", { class: "row wrap" },
        S.workspaces.length > 1 ? h("select", { class: "input", style: "max-width:240px", onchange: (e) => enterWorkspace(S.workspaces.find((w) => w.id === e.target.value)) }, S.workspaces.map((w) => h("option", { value: w.id, selected: w.id === S.ws.id }, w.name))) : null,
        h("button", { class: "btn", onclick: () => sb.auth.signOut() }, "Sign out"))));
    main.append(page);
  }

  // ---------- boot ----------
  let booted;
  async function onSession(session) {
    const uid = session?.user?.id || null;
    if (uid === booted) return; booted = uid;
    if (!uid) { S.user = null; if (S.channel) sb.removeChannel(S.channel); return renderAuth(); }
    S.user = session.user;
    await loadWorkspaces();
    if (!S.workspaces.length) return renderNoWorkspace();
    await enterWorkspace(S.workspaces.find((w) => w.id === localStorage.getItem("wa_ws")) || S.workspaces[0]);
  }
  sb.auth.onAuthStateChange((_e, session) => { setTimeout(() => onSession(session), 0); });
  sb.auth.getSession().then(({ data }) => onSession(data.session));
})();

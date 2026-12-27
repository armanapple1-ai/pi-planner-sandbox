(function () {
  "use strict";

  const I18N = {
    en: {
      nav_dashboard: "Dashboard",
      nav_conversations: "Conversations",
      nav_objectives: "Objectives",
      nav_memory: "Memory",
      nav_agents: "Agents",
      nav_approvals: "Approvals",
      nav_activity: "Activity",
      nav_settings: "Settings",
      action_forward: "Forward to Jarvis",
      action_diagnostics: "Diagnostics",
      action_refresh: "Refresh",
      action_pause: "Pause",
      action_resume: "Resume",
      action_search: "Search",
      action_ask: "Ask",
      action_create: "Create",
      action_add_memory: "Add Memory",
      action_daily_briefing: "Daily Briefing",
      action_weekly_briefing: "Weekly Briefing",
      action_save_settings: "Save Settings",
      action_open_wizard: "Setup Wizard",
      kpi_objectives: "Active Objectives",
      kpi_reminders: "Upcoming Reminders",
      kpi_approvals: "Pending Approvals",
      kpi_inbox: "Unread Inbox",
      health_outlook: "Outlook Adapter",
      health_hermes: "Hermes Coordinator (Isolated)",
      health_litellm: "LiteLLM Provider",
      health_pi_planner: "PI Planner Bridge",
      briefings_qa_title: "Briefings & Personal Knowledge QA",
      upcoming_reminders_title: "Upcoming Reminders & Background Operations",
      bg_ops_label: "Recent Background Operations",
      recent_activity_title: "Recent Activity",
      tab_inbox: "Local Inbox",
      tab_threads: "Threads",
      local_inbox_title: "Local Assistant Inbox",
      select_conversation: "Select a conversation to view captured messages, Jarvis replies, and linked records.",
      memory_search_title: "Hybrid Memory Explorer",
      agents_roles_title: "Specialist Roles & Execution Telemetry",
      agents_identities_title: "Virtual Assistant Identities",
      approvals_title: "Approval Center",
      activity_title: "Activity & Security Audit Log",
      settings_general: "General, Appearance & Operating Mode",
    },
    fa: {
      nav_dashboard: "داشبورد",
      nav_conversations: "گفتگوها",
      nav_objectives: "اهداف",
      nav_memory: "حافظه",
      nav_agents: "عامل‌ها",
      nav_approvals: "تأییدیه‌ها",
      nav_activity: "فعالیت‌ها",
      nav_settings: "تنظیمات",
      action_forward: "ارسال به جرویس",
      action_diagnostics: "عیب‌یابی",
      action_refresh: "به‌روزرسانی",
      action_pause: "توقف موقت",
      action_resume: "ادامه",
      action_search: "جستجو",
      action_ask: "پرسش",
      action_create: "ایجاد",
      action_add_memory: "افزودن حافظه",
      action_daily_briefing: "گزارش روزانه",
      action_weekly_briefing: "گزارش هفتگی",
      action_save_settings: "ذخیره تنظیمات",
      action_open_wizard: "راهنمای راه‌اندازی",
      kpi_objectives: "اهداف فعال",
      kpi_reminders: "یادآورهای پیش‌رو",
      kpi_approvals: "تأییدیه‌های در انتظار",
      kpi_inbox: "پیام‌های خوانده‌نشده",
      health_outlook: "اتصال Outlook",
      health_hermes: "هماهنگ‌کننده ایزوله Hermes",
      health_litellm: "درگاه LiteLLM",
      health_pi_planner: "پل PI Planner",
      briefings_qa_title: "گزارش‌ها و پرسش از حافظه شخصی",
      upcoming_reminders_title: "یادآورهای پیش‌رو و عملیات پس‌زمینه",
      bg_ops_label: "عملیات اخیر پس‌زمینه",
      recent_activity_title: "فعالیت‌های اخیر",
      tab_inbox: "صندوق محلی",
      tab_threads: "رشته‌گفتگوها",
      local_inbox_title: "صندوق محلی دستیار",
      select_conversation: "یک گفتگو را برای مشاهده پیام‌ها، پاسخ‌های جرویس و سوابق مرتبط انتخاب کنید.",
      memory_search_title: "کاوشگر حافظه ترکیبی",
      agents_roles_title: "نقش‌های تخصصی و آمار اجرا",
      agents_identities_title: "هویت‌های مجازی دستیار",
      approvals_title: "مرکز تأییدیه‌ها",
      activity_title: "گزارش فعالیت و ممیزی امنیتی",
      settings_general: "تنظیمات عمومی، ظاهر و حالت اجرا",
    },
  };

  const state = {
    view: "dashboard",
    lang: "en",
    selectedConvId: null,
    overview: null,
    activeQcRequestId: null,
    activeQcStream: null,
    activeReplyRequestId: null,
    activeReplyStream: null,
  };

  const RTL_RE = /[\u0621-\u064A\u066E-\u06D5\u06EE-\u06EF\u06FA-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g;
  const LATIN_RE = /[A-Za-z]/g;
  const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
  const JIRA_KEY_LINK_RE = /^[A-Z][A-Z0-9]{1,15}-\d{1,9}$/;
  const ORDERED_LIST_ITEM_RE = /^[ \t]*(?:[0-9]+|[۰-۹]+)[.)][ \t]+(.*)$/;
  const PERSIAN_LATIN_TOKEN_RE = /https?:\/\/[^\s<>"'«»؛،؟)]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?|(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9_]*(?:[-_./][A-Za-z0-9_]+)+(?![A-Za-z0-9_])|(?<![A-Za-z0-9_.])\d+(?:\.\d+)+(?![A-Za-z0-9_.])/g;

  function detectTextDirection(text) {
    if (!text) return "ltr";
    const rtlMatches = text.match(RTL_RE);
    if (!rtlMatches || rtlMatches.length === 0) return "ltr";
    const latinMatches = text.match(LATIN_RE);
    const total = rtlMatches.length + (latinMatches ? latinMatches.length : 0);
    return total > 0 && rtlMatches.length / total >= 0.25 ? "rtl" : "ltr";
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toPersianDigits(text) {
    return String(text).replace(/[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*|[0-9]/g, function (match) {
      return match.length === 1 && match >= "0" && match <= "9"
        ? PERSIAN_DIGITS[match.charCodeAt(0) - 48]
        : match;
    });
  }

  function renderPersianInline(text) {
    const raw = String(text == null ? "" : text);
    let out = "";
    let pos = 0;
    PERSIAN_LATIN_TOKEN_RE.lastIndex = 0;
    let match;
    while ((match = PERSIAN_LATIN_TOKEN_RE.exec(raw)) !== null) {
      let token = match[0];
      if (/^https?:\/\//i.test(token)) {
        token = token.replace(/[.,;:!?]+$/, "");
      }
      if (!token) continue;
      out += escapeHtml(toPersianDigits(raw.slice(pos, match.index)));
      const escaped = escapeHtml(token);
      if (JIRA_KEY_LINK_RE.test(token)) {
        out += '<bdi dir="ltr"><a class="jira-key-link" href="pi-planner://story/' + escaped + '">' + escaped + "</a></bdi>";
      } else {
        out += '<bdi dir="ltr">' + escaped + "</bdi>";
      }
      pos = match.index + token.length;
      PERSIAN_LATIN_TOKEN_RE.lastIndex = pos;
    }
    out += escapeHtml(toPersianDigits(raw.slice(pos)));
    return out;
  }

  function renderBidiText(text) {
    const raw = String(text == null ? "" : text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const dir = detectTextDirection(raw);
    if (dir === "rtl") {
      const lines = raw.split("\n");
      const hasOrderedList = lines.some(function (line) {
        return ORDERED_LIST_ITEM_RE.test(line);
      });
      if (!hasOrderedList) {
        return '<div dir="rtl" lang="fa" class="persian-block">' + lines.map(renderPersianInline).join("<br>") + "</div>";
      }
      const parts = [];
      let paraLines = [];
      let listItems = [];
      function flushPara() {
        if (!paraLines.length) return;
        parts.push('<p dir="rtl" lang="fa">' + paraLines.map(renderPersianInline).join("<br>") + "</p>");
        paraLines = [];
      }
      function flushList() {
        if (!listItems.length) return;
        parts.push(
          '<ol dir="rtl" lang="fa" class="persian-list">' +
            listItems.map(function (item) {
              return '<li dir="rtl" lang="fa">' + renderPersianInline(item) + "</li>";
            }).join("") +
          "</ol>"
        );
        listItems = [];
      }
      lines.forEach(function (line) {
        const listMatch = ORDERED_LIST_ITEM_RE.exec(line);
        if (listMatch) {
          flushPara();
          listItems.push(listMatch[1]);
        } else if (line.trim() === "") {
          flushPara();
          flushList();
        } else {
          flushList();
          paraLines.push(line);
        }
      });
      flushPara();
      flushList();
      return '<div dir="rtl" lang="fa" class="persian-block">' + parts.join("") + "</div>";
    }
    return '<div dir="ltr" lang="en">' + escapeHtml(raw).replace(/\n/g, "<br>") + "</div>";
  }

  function getSessionToken() {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get("token");
    if (fromUrl) {
      try {
        sessionStorage.setItem("jarvis_token", fromUrl);
      } catch (_) {}
      try {
        window.history.replaceState(null, "", window.location.pathname + window.location.hash);
      } catch (_) {}
      return fromUrl;
    }
    if (params.has("code")) {
      try {
        window.history.replaceState(null, "", window.location.pathname + window.location.hash);
      } catch (_) {}
    }
    try {
      return sessionStorage.getItem("jarvis_token") || "";
    } catch (_) {
      return "";
    }
  }

  async function apiFetch(path, options) {
    const opts = Object.assign({ method: "GET", headers: {} }, options || {});
    const token = getSessionToken();
    const headers = Object.assign({}, opts.headers);
    if (token) {
      headers["Authorization"] = "Bearer " + token;
    }
    if (opts.body && typeof opts.body !== "string") {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(opts.body);
    }
    opts.headers = headers;
    const resp = await fetch(path, opts);
    const contentType = resp.headers.get("Content-Type") || "";
    const data = contentType.includes("application/json") ? await resp.json() : await resp.text();
    if (!resp.ok) {
      const err = new Error(
        (data && data.error && (data.error.user_message || data.error.message)) ||
          "HTTP " + resp.status
      );
      err.status = resp.status;
      err.payload = data;
      throw err;
    }
    return data;
  }

  function showToast(msg) {
    const region = document.getElementById("toast-region");
    if (!region) return;
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    region.appendChild(el);
    setTimeout(function () {
      el.remove();
    }, 4000);
  }

  function pillClassForState(val) {
    const s = String(val || "").toLowerCase();
    if (["ok", "real", "ready", "connected", "completed", "approved", "active", "simulated"].includes(s)) {
      return "pill pill-ok";
    }
    if (["warning", "degraded", "paused", "pending", "queued", "running", "awaiting_approval", "untested", "configured"].includes(s)) {
      return "pill pill-warn";
    }
    if (["error", "failed", "rejected", "disconnected", "isolation_failed", "unavailable", "voided"].includes(s)) {
      return "pill pill-err";
    }
    return "pill";
  }

  /* ---- Color Scheme (Modern Web Guidance 3-State Settings Control) ---- */
  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

  function updateSystemThemeLabel() {
    const opt = document.getElementById("opt-theme-system");
    if (!opt) return;
    const resolved = darkMedia.matches ? "dark" : "light";
    opt.textContent = "System (Currently " + resolved + ")";
  }

  function applyColorScheme(pref) {
    const meta = document.querySelector('meta[name="color-scheme"]');
    const select = document.getElementById("set-theme");
    if (pref === "light" || pref === "dark") {
      if (meta) meta.content = pref;
      if (select) select.value = pref;
      try {
        localStorage.setItem("color-scheme", pref);
      } catch (_) {}
    } else {
      if (meta) meta.content = "light dark";
      if (select) select.value = "system";
      try {
        localStorage.removeItem("color-scheme");
      } catch (_) {}
    }
    updateSystemThemeLabel();
  }

  function initColorSchemeSync() {
    let stored = null;
    try {
      stored = localStorage.getItem("color-scheme");
    } catch (_) {}
    applyColorScheme(stored === "light" || stored === "dark" ? stored : "system");

    darkMedia.addEventListener("change", function () {
      // Never delete a pinned stored value when OS preference changes.
      updateSystemThemeLabel();
    });

    window.addEventListener("storage", function (ev) {
      if (ev.key === "color-scheme") {
        const val = ev.newValue;
        const meta = document.querySelector('meta[name="color-scheme"]');
        const select = document.getElementById("set-theme");
        if (val === "light" || val === "dark") {
          if (meta) meta.content = val;
          if (select) select.value = val;
        } else {
          if (meta) meta.content = "light dark";
          if (select) select.value = "system";
        }
      }
    });
  }

  /* ---- Language & RTL Switcher ---- */
  function applyLanguage(lang) {
    const normalized = lang === "fa" ? "fa" : "en";
    state.lang = normalized;
    document.documentElement.lang = normalized;
    document.documentElement.dir = normalized === "fa" ? "rtl" : "ltr";
    const dict = I18N[normalized];
    document.querySelectorAll("[data-i18n]").forEach(function (el) {
      const key = el.getAttribute("data-i18n");
      if (key && dict[key]) {
        el.textContent = dict[key];
      }
    });
    const titleEl = document.getElementById("page-title");
    if (titleEl && dict["nav_" + state.view]) {
      titleEl.textContent = dict["nav_" + state.view];
    }
    const langSel = document.getElementById("set-language");
    if (langSel) langSel.value = normalized;
  }

  /* ---- Native <dialog> Helper ---- */
  function initDialogs() {
    document.querySelectorAll("dialog").forEach(function (dlg) {
      dlg.addEventListener("close", function () {
        dlg.returnValue = "";
      });
    });
  }

  /* ---- Navigation ---- */
  function switchView(viewName) {
    state.view = viewName;
    document.querySelectorAll(".view-panel").forEach(function (sec) {
      sec.classList.toggle("active", sec.id === "view-" + viewName);
    });
    document.querySelectorAll("#main-nav .nav-item").forEach(function (btn) {
      const isCurrent = btn.getAttribute("data-view") === viewName;
      btn.classList.toggle("active", isCurrent);
      if (isCurrent) {
        btn.setAttribute("aria-current", "page");
      } else {
        btn.removeAttribute("aria-current");
      }
    });
    const dict = I18N[state.lang] || I18N.en;
    const titleEl = document.getElementById("page-title");
    if (titleEl) {
      titleEl.textContent = dict["nav_" + viewName] || viewName;
    }
    loadCurrentView();
  }

  async function loadCurrentView() {
    try {
      await loadOverview();
      if (state.view === "conversations") await loadConversations();
      else if (state.view === "objectives") await loadObjectives();
      else if (state.view === "memory") await loadMemory();
      else if (state.view === "agents") await loadAgents();
      else if (state.view === "approvals") await loadApprovals();
      else if (state.view === "activity") await loadActivity();
      else if (state.view === "settings") await loadSettings();
    } catch (err) {
      showToast("Error: " + err.message);
    }
  }

  /* ---- View 1: Dashboard ---- */
  async function loadOverview() {
    const data = await apiFetch("/api/overview");
    state.overview = data;

    document.getElementById("app-version-label").textContent =
      "v" + data.app_version + " · Local-First";

    const modeBadge = document.getElementById("mode-badge");
    modeBadge.textContent = String(data.mode || "simulation").toUpperCase();
    modeBadge.className = data.mode === "production" ? "pill pill-ok" : "pill pill-warn";

    const paused = Boolean(data.automation_paused);
    const dot = document.getElementById("automation-dot");
    dot.classList.toggle("paused", paused);
    document.getElementById("automation-label").textContent = paused
      ? "Automation Paused"
      : "Automation Active";
    const toggleBtn = document.getElementById("btn-toggle-automation");
    toggleBtn.textContent = paused ? I18N[state.lang].action_resume : I18N[state.lang].action_pause;

    // KPIs & badges
    const c = data.counts || {};
    document.getElementById("kpi-objectives").textContent = String(c.active_objectives || 0);
    document.getElementById("kpi-reminders").textContent = String(c.upcoming_reminders || 0);
    document.getElementById("kpi-approvals").textContent = String(c.pending_approvals || 0);
    document.getElementById("kpi-inbox").textContent = String(c.unread_inbox || 0);

    setBadge("badge-inbox", c.unread_inbox || 0);
    setBadge("badge-objectives", c.active_objectives || 0);
    setBadge("badge-approvals", c.pending_approvals || 0);

    // Health cards (Hermes & LiteLLM strictly separate)
    const outlook = data.outlook || {};
    document.getElementById("health-outlook-pill").className = pillClassForState(outlook.state);
    document.getElementById("health-outlook-pill").textContent = outlook.state || "unknown";
    document.getElementById("health-outlook-msg").textContent = outlook.message || "";

    const hermes = data.hermes || {};
    document.getElementById("health-hermes-pill").className = pillClassForState(hermes.state);
    document.getElementById("health-hermes-pill").textContent = hermes.state || "stopped";
    document.getElementById("health-hermes-msg").textContent =
      "Isolation verified: " + Boolean(hermes.isolation_verified) +
      " · Tools attached: " + (hermes.attached_tools_count || 0) +
      (hermes.last_error ? " · " + hermes.last_error : "");

    const litellm = data.litellm || {};
    document.getElementById("health-litellm-pill").className = pillClassForState(litellm.state);
    document.getElementById("health-litellm-pill").textContent = litellm.state || "untested";
    document.getElementById("health-litellm-msg").textContent =
      (litellm.base_url || "") +
      " · Model: " + (litellm.default_model || "") +
      " · Key: " + (litellm.api_key_configured ? "DPAPI stored" : "not set");

    const piPlanner = data.pi_planner || (data.adapters && data.adapters.pi_planner) || {};
    const piDetails = piPlanner.details || {};
    const piPill = document.getElementById("health-pi-planner-pill");
    const piMsg = document.getElementById("health-pi-planner-msg");
    if (piPill && piMsg) {
      const piRawState = piPlanner.state || "unattached";
      const piIsStale = piRawState === "real" && piDetails.fresh === false;
      piPill.className = pillClassForState(piIsStale ? "warning" : piRawState);
      piPill.textContent = piIsStale ? "stale" : piRawState;
      const piParts = [];
      if (piPlanner.message) piParts.push(piPlanner.message);
      if (piDetails.activeBasket) piParts.push("Basket: " + piDetails.activeBasket);
      if (piDetails.storyCount != null) piParts.push("Stories: " + piDetails.storyCount);
      if (piDetails.latency_ms != null) piParts.push(piDetails.latency_ms + " ms");
      piMsg.textContent = piParts.join(" · ");
    }

    // Warnings
    const warnBox = document.getElementById("dashboard-warnings");
    warnBox.innerHTML = "";
    (data.warnings || []).forEach(function (w) {
      const div = document.createElement("div");
      div.className = "warning-banner";
      div.textContent = w;
      warnBox.appendChild(div);
    });

    // Reminders
    const remList = document.getElementById("dashboard-reminders-list");
    remList.innerHTML = "";
    const reminders = data.upcoming_reminders || [];
    if (!reminders.length) {
      remList.innerHTML = '<div class="muted-xs">No scheduled reminders.</div>';
    } else {
      reminders.slice(0, 6).forEach(function (rem) {
        const row = document.createElement("div");
        row.className = "compact-item";
        row.innerHTML =
          "<div>" + renderBidiText(rem.title) + "</div>" +
          '<div class="muted-xs"><bdi dir="ltr">' + escapeHtml(rem.due_at_utc) + "</bdi></div>";
        remList.appendChild(row);
      });
    }

    // Background operations
    const opsList = document.getElementById("dashboard-bg-ops");
    opsList.innerHTML = "";
    const ops = data.background_operations || [];
    if (!ops.length) {
      opsList.innerHTML = '<div class="muted-xs">No active background requests.</div>';
    } else {
      ops.slice(-5).reverse().forEach(function (op) {
        const row = document.createElement("div");
        row.className = "compact-item";
        row.innerHTML =
          '<span><bdi dir="ltr">' + escapeHtml(op.request_id) + "</bdi> — " + escapeHtml(op.step) + "</span>" +
          '<span class="' + pillClassForState(op.state) + '">' + escapeHtml(op.state) + "</span>";
        opsList.appendChild(row);
      });
    }

    // Recent Activity
    const tbody = document.getElementById("dashboard-activity-tbody");
    tbody.innerHTML = "";
    (data.recent_activity || []).slice(0, 10).forEach(function (ev) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row"><bdi dir="ltr">' + escapeHtml(ev.created_at) + "</bdi></th>" +
        '<td data-label="Component">' + escapeHtml(ev.component) + "</td>" +
        '<td data-label="Summary">' + escapeHtml(ev.summary) + "</td>" +
        '<td data-label="Model">' + escapeHtml(ev.model_used || "—") + "</td>" +
        '<td data-label="Status"><span class="' + pillClassForState(ev.status) + '">' + escapeHtml(ev.status) + "</span></td>";
      tbody.appendChild(tr);
    });
  }

  function setBadge(id, count) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = String(count);
    el.hidden = count <= 0;
  }

  /* ---- View 2: Conversations & Inbox ---- */
  async function loadConversations() {
    const q = (document.getElementById("conv-search-input").value || "").trim();
    const url = q ? "/api/conversations?q=" + encodeURIComponent(q) : "/api/conversations";
    const data = await apiFetch(url);
    const listEl = document.getElementById("conversations-list");
    listEl.innerHTML = "";
    const convs = data.conversations || [];
    if (!convs.length) {
      listEl.innerHTML = '<div class="empty-state">No conversations yet. Click "Forward to Jarvis" to start.</div>';
    } else {
      convs.forEach(function (conv) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "conv-card" + (state.selectedConvId === conv.id ? " active" : "");
        btn.innerHTML =
          '<div class="conv-subject">' + renderBidiText(conv.subject || conv.id) + "</div>" +
          '<div class="conv-preview">' + renderBidiText(conv.preview || conv.virtual_identity) + "</div>" +
          '<div class="muted-xs"><bdi dir="ltr">' + escapeHtml(conv.updated_at) + "</bdi></div>";
        btn.addEventListener("click", async function () {
          state.selectedConvId = conv.id;
          listEl.querySelectorAll(".conv-card").forEach(function (c) { c.classList.remove("active"); });
          btn.classList.add("active");
          try {
            await loadConversationDetail(conv.id);
          } catch (err) {
            showToast("Failed to load conversation: " + err.message);
          }
        });
        listEl.appendChild(btn);
      });
    }
    if (state.selectedConvId) {
      await loadConversationDetail(state.selectedConvId);
    }
    await loadInbox();
  }

  async function loadConversationDetail(convId) {
    const detail = await apiFetch("/api/conversations/" + encodeURIComponent(convId));
    const pane = document.getElementById("conversation-detail");
    const conv = detail.conversation;
    let html =
      '<div class="panel-header"><h2>' + renderBidiText(conv.subject || conv.id) + "</h2>" +
      '<span class="pill"><bdi dir="ltr">' + escapeHtml(conv.virtual_identity) + "</bdi></span></div>";

    (detail.captured_messages || []).forEach(function (m) {
      html +=
        '<div class="msg-bubble">' +
        '<div class="msg-meta"><span>You (' + escapeHtml(m.direction) + ')</span><bdi dir="ltr">' + escapeHtml(m.created_at) + "</bdi></div>" +
        renderBidiText(m.user_instruction) +
        (m.quoted_content ? '<details><summary class="muted-xs">Quoted Email (Untrusted)</summary>' + renderBidiText(m.quoted_content) + "</details>" : "") +
        "</div>";
    });

    (detail.assistant_messages || []).forEach(function (m) {
      html +=
        '<div class="msg-bubble assistant">' +
        '<div class="msg-meta"><span>' + escapeHtml(m.display_name) + ' (<bdi dir="ltr">' + escapeHtml(m.sender_address) + '</bdi>)</span><bdi dir="ltr">' + escapeHtml(m.created_at) + "</bdi></div>" +
        renderBidiText(m.body_text) +
        "</div>";
    });

    if ((detail.reminders || []).length) {
      html += '<div class="muted-xs">Linked Reminders: ' +
        detail.reminders.map(function (r) {
          return '<bdi dir="ltr">' + escapeHtml(r.id) + "</bdi> (" + escapeHtml(r.status) + " · " + escapeHtml(r.due_at_utc) + ")";
        }).join(" | ") + "</div>";
    }

    html +=
      '<form id="conv-reply-form" class="inline-form">' +
      '<input type="text" id="conv-reply-input" placeholder="Reply to Jarvis in this thread (e.g., Postpone this until next Monday)..." required>' +
      '<button type="submit" class="btn btn-primary btn-sm">Reply</button>' +
      '<button type="button" class="btn btn-danger btn-xs" id="btn-reply-cancel" hidden>Cancel</button>' +
      "</form>" +
      '<div id="conv-reply-progress" class="muted-xs" hidden></div>';

    pane.innerHTML = html;

    const replyForm = document.getElementById("conv-reply-form");
    const replyInput = document.getElementById("conv-reply-input");
    const replyCancel = document.getElementById("btn-reply-cancel");
    const replyProg = document.getElementById("conv-reply-progress");

    replyCancel.addEventListener("click", async function () {
      if (!state.activeReplyRequestId) return;
      try {
        await apiFetch("/api/requests/" + encodeURIComponent(state.activeReplyRequestId) + "/cancel", { method: "POST" });
      } catch (err) {
        showToast("Cancel failed: " + err.message);
      }
    });

    replyForm.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      const text = replyInput.value;
      if (!text.trim()) return;
      replyProg.hidden = false;
      replyProg.textContent = "capturing -> queued...";
      try {
        const res = await apiFetch("/api/capture/reply", {
          method: "POST",
          body: { conversation_id: convId, user_instruction: text, async: true },
        });
        state.activeReplyRequestId = res.request_id;
        replyCancel.hidden = false;
        if (state.activeReplyStream) state.activeReplyStream.close();
        state.activeReplyStream = subscribeRequestStream(res.request_id, {
          onStep: function (d) { replyProg.textContent = d.state + ": " + d.step; },
          onDelta: function (d) { replyProg.textContent = "Streaming: " + d.text; },
          onDone: async function () {
            replyInput.value = "";
            replyCancel.hidden = true;
            state.activeReplyRequestId = null;
            state.activeReplyStream = null;
            await loadConversationDetail(convId);
            await loadOverview();
          },
          onError: async function (recovered, fetchErr) {
            state.activeReplyStream = null;
            if (recovered) {
              if (recovered.done) {
                replyCancel.hidden = true;
                state.activeReplyRequestId = null;
                replyProg.textContent = "Recovered state (" + recovered.state + "): " + (recovered.step || "");
                if (recovered.state === "completed" || recovered.state === "awaiting_approval" || recovered.state === "clarification") {
                  replyInput.value = "";
                }
                await loadConversationDetail(convId);
                await loadOverview();
              } else {
                replyProg.textContent =
                  "Stream interrupted — actual task state: " + recovered.state +
                  " (" + (recovered.step || "") + ") [ID: " + recovered.request_id + "]";
              }
            } else {
              replyCancel.hidden = true;
              state.activeReplyRequestId = null;
              replyProg.textContent =
                "Stream interrupted and state recovery failed" +
                (fetchErr ? ": " + fetchErr.message : ".");
              showToast("Reply stream interrupted.");
            }
          },
        });
      } catch (err) {
        // Preserve textarea/input text if submission fails
        replyProg.textContent = "Failed (input preserved): " + err.message;
        showToast(err.message);
      }
    });
  }

  async function loadInbox() {
    const q = (document.getElementById("conv-search-input").value || "").trim();
    const url = q ? "/api/inbox?q=" + encodeURIComponent(q) : "/api/inbox";
    const data = await apiFetch(url);
    const tbody = document.getElementById("inbox-tbody");
    tbody.innerHTML = "";
    (data.messages || []).forEach(function (m) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row">' + renderBidiText(m.subject) + "</th>" +
        '<td data-label="From"><bdi dir="ltr">' + escapeHtml(m.sender_address) + "</bdi></td>" +
        '<td data-label="Message">' + renderBidiText(m.body_text) + "</td>" +
        '<td data-label="Status"><span class="' + (m.unread ? "pill pill-warn" : "pill") + '">' + (m.unread ? "Unread" : "Read") + "</span></td>" +
        '<td data-label="Action"></td>';
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-secondary btn-xs";
      btn.textContent = m.unread ? "Mark Read" : "Mark Unread";
      btn.addEventListener("click", async function () {
        try {
          await apiFetch("/api/inbox/" + encodeURIComponent(m.id) + "/read", {
            method: "POST",
            body: { read: m.unread },
          });
          await loadInbox();
          await loadOverview();
        } catch (err) {
          showToast("Failed to update read status: " + err.message);
        }
      });
      tr.lastElementChild.appendChild(btn);
      tbody.appendChild(tr);
    });
  }

  /* ---- View 3: Objectives ---- */
  async function loadObjectives() {
    const data = await apiFetch("/api/objectives");
    const tbody = document.getElementById("objectives-tbody");
    tbody.innerHTML = "";
    const objs = data.objectives || [];
    if (!objs.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted-xs">No objectives recorded.</td></tr>';
      return;
    }
    objs.forEach(function (obj) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row">' + renderBidiText(obj.title) + "</th>" +
        '<td data-label="State"><span class="' + pillClassForState(obj.state) + '">' + escapeHtml(obj.state) + "</span></td>" +
        '<td data-label="Deadline"><bdi dir="ltr">' + escapeHtml(obj.deadline_utc || "—") + "</bdi></td>" +
        '<td data-label="Last Outcome">' + escapeHtml(obj.last_evaluation_outcome || "—") + "</td>" +
        '<td data-label="Actions"><div class="btn-row"></div></td>';
      const actions = tr.lastElementChild.firstElementChild;
      const terminal = ["completed", "failed", "cancelled"].includes(obj.state);
      if (!terminal) {
        if (obj.state === "paused") {
          actions.appendChild(makeActionBtn("Resume", "btn-secondary", async function () {
            await apiFetch("/api/objectives/" + encodeURIComponent(obj.id) + "/resume", { method: "POST", body: {} });
            await loadObjectives();
          }));
        } else {
          actions.appendChild(makeActionBtn("Pause", "btn-secondary", async function () {
            await apiFetch("/api/objectives/" + encodeURIComponent(obj.id) + "/pause", { method: "POST", body: {} });
            await loadObjectives();
          }));
          actions.appendChild(makeActionBtn("Evaluate", "btn-primary", async function () {
            const res = await apiFetch("/api/objectives/" + encodeURIComponent(obj.id) + "/evaluate", { method: "POST", body: {} });
            showToast("Evaluated: " + (res.summary || "ok"));
            await loadObjectives();
          }));
        }
        actions.appendChild(makeActionBtn("Edit", "btn-secondary", function () {
          document.getElementById("edit-obj-id").value = obj.id;
          document.getElementById("edit-obj-deadline").value = obj.deadline_utc || "";
          document.getElementById("edit-obj-next-eval").value = obj.next_evaluation_utc || "";
          document.getElementById("edit-objective-dialog").showModal();
        }));
        actions.appendChild(makeActionBtn("Cancel", "btn-danger", async function () {
          await apiFetch("/api/objectives/" + encodeURIComponent(obj.id) + "/cancel", { method: "POST", body: {} });
          await loadObjectives();
        }));
      }
      tbody.appendChild(tr);
    });
  }

  /* ---- View 4: Memory ---- */
  async function loadMemory() {
    const q = (document.getElementById("memory-search-input").value || "").trim();
    const cat = document.getElementById("memory-category-filter").value;
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (cat) params.set("category", cat);
    const data = await apiFetch("/api/memory?" + params.toString());
    const tbody = document.getElementById("memory-tbody");
    tbody.innerHTML = "";
    const items = data.items || [];
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted-xs">No matching memories.</td></tr>';
      return;
    }
    items.forEach(function (mem) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row">' + renderBidiText(mem.title) + (mem.pinned ? ' <span class="pill pill-ok">Pinned</span>' : "") + "</th>" +
        '<td data-label="Category">' + escapeHtml(mem.category) + "</td>" +
        '<td data-label="Content">' + renderBidiText(mem.content) + "</td>" +
        '<td data-label="Provenance">' + escapeHtml(mem.provenance) + "</td>" +
        '<td data-label="Actions"><div class="btn-row"></div></td>';
      const actions = tr.lastElementChild.firstElementChild;
      actions.appendChild(makeActionBtn("Edit", "btn-secondary", function () {
        document.getElementById("edit-mem-id").value = mem.id;
        document.getElementById("edit-mem-title").value = mem.title || "";
        document.getElementById("edit-mem-content").value = mem.content || "";
        document.getElementById("edit-memory-dialog").showModal();
      }));
      actions.appendChild(makeActionBtn(mem.pinned ? "Unpin" : "Pin", "btn-secondary", async function () {
        await apiFetch("/api/memory/" + encodeURIComponent(mem.id), {
          method: "PATCH",
          body: { pinned: !mem.pinned },
        });
        await loadMemory();
      }));
      actions.appendChild(makeActionBtn("Invalidate", "btn-secondary", async function () {
        await apiFetch("/api/memory/" + encodeURIComponent(mem.id), {
          method: "PATCH",
          body: { invalidate: true, reason: "Invalidated from dashboard" },
        });
        await loadMemory();
      }));
      actions.appendChild(makeActionBtn("Delete", "btn-danger", async function () {
        await apiFetch("/api/memory/" + encodeURIComponent(mem.id), { method: "DELETE" });
        await loadMemory();
      }));
      tbody.appendChild(tr);
    });
  }

  /* ---- View 5: Agents ---- */
  async function loadAgents() {
    const data = await apiFetch("/api/agents");
    const roleTbody = document.getElementById("agents-roles-tbody");
    roleTbody.innerHTML = "";
    (data.roles || []).forEach(function (r) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row">' + escapeHtml(r.role) + "</th>" +
        '<td data-label="Description">' + escapeHtml(r.description) + "</td>" +
        '<td data-label="Allowed Actions">' + escapeHtml((r.allowed_actions || []).join(", ") || "read-only") + "</td>" +
        '<td data-label="Runs / Errors">' + escapeHtml(r.stats.runs + " / " + r.stats.errors) + "</td>" +
        '<td data-label="Avg Latency">' + escapeHtml(r.stats.avg_duration_ms + " ms") + "</td>";
      roleTbody.appendChild(tr);
    });

    const idTbody = document.getElementById("agents-identities-tbody");
    idTbody.innerHTML = "";
    (data.virtual_identities || []).forEach(function (ident) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row"><bdi dir="ltr">' + escapeHtml(ident.email) + "</bdi></th>" +
        '<td data-label="Display Name">' + escapeHtml(ident.display_name) + "</td>" +
        '<td data-label="Role">' + escapeHtml(ident.role) + "</td>" +
        '<td data-label="Status"><span class="' + (ident.enabled ? "pill pill-ok" : "pill") + '">' + (ident.enabled ? "Enabled" : "Disabled") + "</span></td>" +
        '<td data-label="Action"></td>';
      if (!ident.primary) {
        tr.lastElementChild.appendChild(makeActionBtn(ident.enabled ? "Disable" : "Enable", "btn-secondary", async function () {
          await apiFetch("/api/agents/config", {
            method: "POST",
            body: { virtual_identities: [{ email: ident.email, enabled: !ident.enabled }] },
          });
          await loadAgents();
        }));
      } else {
        tr.lastElementChild.textContent = "Primary";
      }
      idTbody.appendChild(tr);
    });
  }

  /* ---- View 6: Approvals ---- */
  async function loadApprovals() {
    const status = document.getElementById("approvals-status-filter").value;
    const url = status ? "/api/approvals?status=" + encodeURIComponent(status) : "/api/approvals";
    const data = await apiFetch(url);
    const tbody = document.getElementById("approvals-tbody");
    tbody.innerHTML = "";
    const items = data.approvals || [];
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted-xs">No approval records matching filter.</td></tr>';
      return;
    }
    items.forEach(function (apr) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row"><bdi dir="ltr">' + escapeHtml(apr.id) + "</bdi></th>" +
        '<td data-label="Action">' + escapeHtml(apr.action_type) + "</td>" +
        '<td data-label="Target"><bdi dir="ltr">' + escapeHtml(apr.target_id) + "</bdi></td>" +
        '<td data-label="Status"><span class="' + pillClassForState(apr.status) + '">' + escapeHtml(apr.status) + "</span></td>" +
        '<td data-label="Expires"><bdi dir="ltr">' + escapeHtml(apr.expires_at_utc) + "</bdi></td>" +
        '<td data-label="Actions"><div class="btn-row"></div></td>';
      const actions = tr.lastElementChild.firstElementChild;
      if (apr.status === "pending") {
        actions.appendChild(makeActionBtn("Approve", "btn-primary", async function () {
          await apiFetch("/api/approvals/" + encodeURIComponent(apr.id) + "/approve", {
            method: "POST",
            body: { reason: "Approved in dashboard" },
          });
          await loadApprovals();
          await loadOverview();
        }));
        actions.appendChild(makeActionBtn("Edit", "btn-secondary", function () {
          openEditApprovalDialog(apr);
        }));
        actions.appendChild(makeActionBtn("Reject", "btn-danger", async function () {
          await apiFetch("/api/approvals/" + encodeURIComponent(apr.id) + "/reject", {
            method: "POST",
            body: { reason: "Rejected in dashboard" },
          });
          await loadApprovals();
          await loadOverview();
        }));
      }
      tbody.appendChild(tr);
    });
  }

  function openEditApprovalDialog(apr) {
    document.getElementById("edit-apr-id").value = apr.id;
    document.getElementById("edit-apr-target").value = apr.target_id || "";
    document.getElementById("edit-apr-payload").value = JSON.stringify(apr.payload || {}, null, 2);
    document.getElementById("edit-approval-dialog").showModal();
  }

  /* ---- View 7: Activity ---- */
  async function loadActivity() {
    const data = await apiFetch("/api/activity?limit=100");
    const totals = data.totals || {};
    document.getElementById("activity-totals").textContent =
      "Events: " + (totals.events || 0) +
      " · Tokens In/Out: " + (totals.total_tokens_in || 0) + "/" + (totals.total_tokens_out || 0) +
      " · Errors: " + (totals.error_count || 0);

    const tbody = document.getElementById("activity-tbody");
    tbody.innerHTML = "";
    (data.activity || []).forEach(function (ev) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row"><bdi dir="ltr">' + escapeHtml(ev.created_at) + "</bdi></th>" +
        '<td data-label="Component">' + escapeHtml(ev.component) + "</td>" +
        '<td data-label="Event">' + escapeHtml(ev.event_type) + "</td>" +
        '<td data-label="Summary">' + escapeHtml(ev.summary) + "</td>" +
        '<td data-label="Model / Tokens">' + escapeHtml((ev.model_used || "—") + " (" + ev.tokens_in + "/" + ev.tokens_out + ")") + "</td>" +
        '<td data-label="Duration">' + escapeHtml(ev.duration_ms + " ms") + "</td>" +
        '<td data-label="Status"><span class="' + pillClassForState(ev.status) + '">' + escapeHtml(ev.status) + "</span></td>";
      tbody.appendChild(tr);
    });
  }

  /* ---- View 8: Settings ---- */
  async function loadSettings() {
    const data = await apiFetch("/api/settings");
    const cfg = data.config || {};
    document.getElementById("set-mode").value = cfg.mode || "simulation";
    document.getElementById("set-coordinator-backend").value = cfg.coordinator_backend || "auto";
    document.getElementById("set-language").value = (cfg.ui && cfg.ui.language) || "en";
    document.getElementById("set-timezone").value = (cfg.calendar && cfg.calendar.timezone) || "Asia/Tehran";
    document.getElementById("set-autonomy").value = String((cfg.security && cfg.security.autonomy_level) ?? 3);
    document.getElementById("set-litellm-url").value = (cfg.litellm && cfg.litellm.base_url) || "";
    document.getElementById("set-litellm-model").value = (cfg.litellm && cfg.litellm.default_model) || "";
    document.getElementById("set-litellm-key").value = "";
    document.getElementById("set-hermes-enabled").checked = Boolean(cfg.hermes && cfg.hermes.enabled);
    document.getElementById("set-litellm-fallback").checked = Boolean(cfg.litellm && cfg.litellm.allow_direct_fallback);
    document.getElementById("set-verify-tls").checked = cfg.litellm ? Boolean(cfg.litellm.verify_tls) : true;
    const olCfg = cfg.outlook || {};
    document.getElementById("set-outlook-delivery-target").value = "local_pst";
    document.getElementById("set-outlook-send").checked = olCfg.allow_itemsend_interception === true;
    document.getElementById("set-outlook-msg-format").checked =
      olCfg.use_received_email_msg_format !== undefined ? Boolean(olCfg.use_received_email_msg_format) : true;
    document.getElementById("set-outlook-auto-reply").checked =
      olCfg.auto_reply_unanswered_emails !== undefined ? Boolean(olCfg.auto_reply_unanswered_emails) : true;
    document.getElementById("set-outlook-followup-hours").value =
      String(olCfg.unanswered_followup_business_hours ?? 48);

    const secStatus = data.secrets_status || {};
    document.getElementById("litellm-key-status").textContent = secStatus.litellm_api_key
      ? "Stored securely in Windows DPAPI (write-only)"
      : "Not configured";
  }

  /* ---- SSE Request Stream Helper (with Section 15.2 Request-ID Recovery) ---- */
  function subscribeRequestStream(requestId, handlers) {
    const token = getSessionToken();
    const url = "/api/requests/" + encodeURIComponent(requestId) + "/stream" +
      (token ? "?token=" + encodeURIComponent(token) : "");
    const es = new EventSource(url);
    let settled = false;

    function parseEventData(raw) {
      try {
        return JSON.parse(raw);
      } catch (_) {
        return {};
      }
    }

    es.addEventListener("state", function (ev) {
      if (handlers.onStep) handlers.onStep(parseEventData(ev.data));
    });
    es.addEventListener("step", function (ev) {
      if (handlers.onStep) handlers.onStep(parseEventData(ev.data));
    });
    es.addEventListener("delta", function (ev) {
      if (handlers.onDelta) handlers.onDelta(parseEventData(ev.data));
    });
    es.addEventListener("done", function (ev) {
      if (settled) return;
      settled = true;
      es.close();
      if (handlers.onDone) {
        Promise.resolve(handlers.onDone(parseEventData(ev.data))).catch(function (err) {
          showToast("Error handling completion: " + err.message);
        });
      }
    });
    es.onerror = function () {
      if (settled) return;
      settled = true;
      es.close();
      apiFetch("/api/requests/" + encodeURIComponent(requestId))
        .then(function (recovered) {
          if (handlers.onError) {
            return Promise.resolve(handlers.onError(recovered, null));
          }
        })
        .catch(function (fetchErr) {
          if (handlers.onError) {
            return Promise.resolve(handlers.onError(null, fetchErr));
          }
          showToast("Stream interrupted: " + fetchErr.message);
        })
        .catch(function (cbErr) {
          showToast("Stream recovery handler error: " + cbErr.message);
        });
    };
    return es;
  }

  function makeActionBtn(label, cls, handler) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-xs " + cls;
    btn.textContent = label;
    btn.addEventListener("click", function () {
      Promise.resolve(handler()).catch(function (err) {
        showToast("Action failed: " + err.message);
      });
    });
    return btn;
  }

  /* ---- Diagnostics Dialog ---- */
  async function runDiagnosticsInDialog() {
    const data = await apiFetch("/api/diagnostics/run");
    const pill = document.getElementById("diag-overall-pill");
    pill.textContent = String(data.overall_status || "ok").toUpperCase();
    pill.className = pillClassForState(data.overall_status);

    const tbody = document.getElementById("diag-checks-tbody");
    tbody.innerHTML = "";
    (data.checks || []).forEach(function (chk) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<th scope="row">' + escapeHtml(chk.name) + "</th>" +
        '<td data-label="Category">' + escapeHtml(chk.category) + "</td>" +
        '<td data-label="Status"><span class="' + pillClassForState(chk.status) + '">' + escapeHtml(chk.status) + "</span></td>" +
        '<td data-label="Summary">' + escapeHtml(chk.summary) + "</td>";
      tbody.appendChild(tr);
    });
  }

  /* ---- Wire All Event Listeners ---- */
  function bindEvents() {
    document.querySelectorAll("#main-nav .nav-item").forEach(function (btn) {
      btn.addEventListener("click", function () {
        switchView(btn.getAttribute("data-view"));
      });
    });

    document.getElementById("btn-refresh-all").addEventListener("click", loadCurrentView);

    document.getElementById("btn-lang-switch").addEventListener("click", async function () {
      const next = state.lang === "fa" ? "en" : "fa";
      applyLanguage(next);
      try {
        await apiFetch("/api/settings", { method: "PUT", body: { ui: { language: next } } });
      } catch (_) {}
    });

    document.getElementById("btn-toggle-automation").addEventListener("click", async function () {
      try {
        const paused = state.overview && state.overview.automation_paused;
        await apiFetch(paused ? "/api/automation/resume" : "/api/automation/pause", { method: "POST" });
        await loadOverview();
      } catch (err) {
        showToast("Automation toggle failed: " + err.message);
      }
    });

    document.getElementById("btn-daily-briefing").addEventListener("click", async function () {
      try {
        const res = await apiFetch("/api/briefings/daily", {
          method: "POST",
          body: { deliver_to_inbox: true, language: state.lang },
        });
        const box = document.getElementById("qa-result-box");
        box.hidden = false;
        box.innerHTML = '<pre dir="ltr" lang="en" class="json-pre">' + escapeHtml(JSON.stringify(res.briefing.summary, null, 2)) + "</pre>";
        showToast("Daily briefing generated and delivered to Local Inbox.");
        await loadOverview();
      } catch (err) {
        showToast("Daily briefing failed: " + err.message);
      }
    });

    document.getElementById("btn-weekly-briefing").addEventListener("click", async function () {
      try {
        const res = await apiFetch("/api/briefings/weekly", {
          method: "POST",
          body: { deliver_to_inbox: true, language: state.lang },
        });
        const box = document.getElementById("qa-result-box");
        box.hidden = false;
        box.innerHTML = '<pre dir="ltr" lang="en" class="json-pre">' + escapeHtml(JSON.stringify(res.briefing.summary, null, 2)) + "</pre>";
        showToast("Weekly briefing generated and delivered to Local Inbox.");
        await loadOverview();
      } catch (err) {
        showToast("Weekly briefing failed: " + err.message);
      }
    });

    document.getElementById("knowledge-qa-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      const q = document.getElementById("qa-question-input").value.trim();
      if (!q) return;
      try {
        const res = await apiFetch("/api/knowledge/ask", { method: "POST", body: { question: q } });
        const box = document.getElementById("qa-result-box");
        box.hidden = false;
        box.innerHTML = renderBidiText(res.answer_text || "");
      } catch (err) {
        showToast("Knowledge query failed: " + err.message);
      }
    });

    // Conversations tabs & search
    document.getElementById("conv-search-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      try {
        await loadConversations();
      } catch (err) {
        showToast("Conversation search failed: " + err.message);
      }
    });
    document.getElementById("btn-show-inbox-tab").addEventListener("click", async function () {
      document.getElementById("threads-pane").hidden = true;
      document.getElementById("inbox-pane").hidden = false;
      try {
        await loadInbox();
      } catch (err) {
        showToast("Failed to load Local Inbox: " + err.message);
      }
    });
    document.getElementById("btn-show-threads-tab").addEventListener("click", function () {
      document.getElementById("threads-pane").hidden = false;
      document.getElementById("inbox-pane").hidden = true;
    });

    // Objectives create
    document.getElementById("new-objective-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      const input = document.getElementById("new-obj-title");
      const title = input.value.trim();
      if (!title) return;
      try {
        await apiFetch("/api/objectives", { method: "POST", body: { title: title, original_instruction: title } });
        input.value = "";
        await loadObjectives();
        await loadOverview();
      } catch (err) {
        showToast("Create objective failed: " + err.message);
      }
    });

    // Memory search & add
    document.getElementById("memory-search-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      try {
        await loadMemory();
      } catch (err) {
        showToast("Memory search failed: " + err.message);
      }
    });
    document.getElementById("memory-category-filter").addEventListener("change", async function () {
      try {
        await loadMemory();
      } catch (err) {
        showToast("Memory filter failed: " + err.message);
      }
    });
    document.getElementById("memory-add-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      try {
        await apiFetch("/api/memory", {
          method: "POST",
          body: {
            category: document.getElementById("memory-add-category").value,
            title: document.getElementById("memory-add-title").value.trim(),
            content: document.getElementById("memory-add-content").value.trim(),
          },
        });
        document.getElementById("memory-add-title").value = "";
        document.getElementById("memory-add-content").value = "";
        await loadMemory();
      } catch (err) {
        showToast("Add memory failed: " + err.message);
      }
    });

    // Approvals filter & edit modal
    document.getElementById("approvals-status-filter").addEventListener("change", async function () {
      try {
        await loadApprovals();
      } catch (err) {
        showToast("Failed to load approvals: " + err.message);
      }
    });
    document.getElementById("btn-edit-apr-cancel").addEventListener("click", function () {
      document.getElementById("edit-approval-dialog").close("cancel");
    });
    document.getElementById("edit-approval-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      try {
        const aprId = document.getElementById("edit-apr-id").value;
        const targetId = document.getElementById("edit-apr-target").value.trim();
        let payload;
        try {
          payload = JSON.parse(document.getElementById("edit-apr-payload").value);
        } catch (parseErr) {
          showToast("Invalid JSON payload: " + parseErr.message);
          return;
        }
        await apiFetch("/api/approvals/" + encodeURIComponent(aprId) + "/edit", {
          method: "POST",
          body: { target_id: targetId, payload: payload },
        });
        document.getElementById("edit-approval-dialog").close("saved");
        showToast("Prior approval voided and new pending approval created.");
        await loadApprovals();
        await loadOverview();
      } catch (err) {
        showToast("Edit approval failed: " + err.message);
      }
    });

    // Settings form, theme 3-state selector, tests, backup/restore
    document.getElementById("set-theme").addEventListener("change", function (ev) {
      applyColorScheme(ev.target.value);
    });
    document.getElementById("settings-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      const body = {
        mode: document.getElementById("set-mode").value,
        coordinator_backend: document.getElementById("set-coordinator-backend").value,
        ui: {
          theme: document.getElementById("set-theme").value,
          language: document.getElementById("set-language").value,
        },
        calendar: { timezone: document.getElementById("set-timezone").value.trim() || "Asia/Tehran" },
        security: { autonomy_level: Number(document.getElementById("set-autonomy").value) },
        litellm: {
          base_url: document.getElementById("set-litellm-url").value.trim(),
          default_model: document.getElementById("set-litellm-model").value.trim(),
          allow_direct_fallback: document.getElementById("set-litellm-fallback").checked,
          verify_tls: document.getElementById("set-verify-tls").checked,
        },
        hermes: { enabled: document.getElementById("set-hermes-enabled").checked },
        outlook: {
          allow_itemsend_interception: document.getElementById("set-outlook-send").checked,
          delivery_target: document.getElementById("set-outlook-delivery-target").value,
          use_received_email_msg_format: document.getElementById("set-outlook-msg-format").checked,
          auto_reply_unanswered_emails: document.getElementById("set-outlook-auto-reply").checked,
          unanswered_followup_business_hours: Number(
            document.getElementById("set-outlook-followup-hours").value || 48
          ),
        },
      };
      const apiKey = document.getElementById("set-litellm-key").value.trim();
      if (apiKey) body.litellm_api_key = apiKey;
      try {
        await apiFetch("/api/settings", { method: "PUT", body: body });
        applyColorScheme(body.ui.theme);
        applyLanguage(body.ui.language);
        showToast("Settings saved safely.");
        await loadSettings();
        await loadOverview();
      } catch (err) {
        showToast("Save failed: " + err.message);
      }
    });

    document.getElementById("btn-test-ai").addEventListener("click", async function () {
      const out = document.getElementById("settings-test-output");
      out.hidden = false;
      out.textContent = "Testing LiteLLM gateway...";
      try {
        const res = await apiFetch("/api/settings/test-ai", { method: "POST", body: {} });
        out.textContent = JSON.stringify(res, null, 2);
      } catch (err) {
        out.textContent = "LiteLLM test error: " + err.message;
        showToast("LiteLLM test failed: " + err.message);
      }
    });
    document.getElementById("btn-test-hermes").addEventListener("click", async function () {
      const out = document.getElementById("settings-test-output");
      out.hidden = false;
      out.textContent = "Checking isolated Hermes worker...";
      try {
        const res = await apiFetch("/api/settings/test-hermes", { method: "POST", body: {} });
        out.textContent = JSON.stringify(res, null, 2);
      } catch (err) {
        out.textContent = "Hermes test error: " + err.message;
        showToast("Hermes check failed: " + err.message);
      }
    });
    document.getElementById("btn-test-outlook").addEventListener("click", async function () {
      const out = document.getElementById("settings-test-output");
      out.hidden = false;
      out.textContent = "Checking Outlook adapter...";
      try {
        const res = await apiFetch("/api/settings/test-outlook", { method: "POST", body: {} });
        out.textContent = JSON.stringify(res, null, 2);
      } catch (err) {
        out.textContent = "Outlook test error: " + err.message;
        showToast("Outlook check failed: " + err.message);
      }
    });

    document.getElementById("btn-create-backup").addEventListener("click", async function () {
      const out = document.getElementById("backup-status-output");
      out.hidden = false;
      try {
        const res = await apiFetch("/api/backup", { method: "POST", body: { label: "ui" } });
        out.textContent = "Backup created: " + res.backup_path;
        document.getElementById("restore-backup-path").value = res.backup_path;
      } catch (err) {
        out.textContent = "Backup failed: " + err.message;
        showToast("Backup failed: " + err.message);
      }
    });
    document.getElementById("btn-restore-backup").addEventListener("click", async function () {
      const p = document.getElementById("restore-backup-path").value.trim();
      if (!p) return;
      const out = document.getElementById("backup-status-output");
      out.hidden = false;
      try {
        const res = await apiFetch("/api/restore", { method: "POST", body: { backup_file: p } });
        out.textContent = "Database restored from: " + res.restored_from;
        await loadOverview();
      } catch (err) {
        out.textContent = "Restore failed: " + err.message;
        showToast("Restore failed: " + err.message);
      }
    });

    // Quick Forward-to-Jarvis Dialog
    const qcDialog = document.getElementById("quick-capture-dialog");
    document.getElementById("btn-open-quick-capture").addEventListener("click", function () {
      qcDialog.showModal();
    });
    document.getElementById("btn-qc-close").addEventListener("click", function () {
      qcDialog.close("close");
    });
    document.getElementById("btn-qc-cancel").addEventListener("click", async function () {
      if (!state.activeQcRequestId) return;
      try {
        await apiFetch("/api/requests/" + encodeURIComponent(state.activeQcRequestId) + "/cancel", { method: "POST" });
      } catch (err) {
        showToast("Cancel failed: " + err.message);
      }
    });
    document.getElementById("quick-capture-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      const instructionEl = document.getElementById("qc-instruction");
      const subjectEl = document.getElementById("qc-subject");
      const quotedEl = document.getElementById("qc-quoted");
      const progressBox = document.getElementById("qc-progress-box");
      const statePill = document.getElementById("qc-state-pill");
      const stepLabel = document.getElementById("qc-step-label");
      const provBox = document.getElementById("qc-provisional");
      const finalBox = document.getElementById("qc-final");
      const cancelBtn = document.getElementById("btn-qc-cancel");

      progressBox.hidden = false;
      statePill.textContent = "capturing";
      statePill.className = pillClassForState("queued");
      stepLabel.textContent = "Saving locally...";
      provBox.hidden = true;
      provBox.textContent = "";
      finalBox.hidden = true;
      finalBox.innerHTML = "";

      const body = {
        target_identity: document.getElementById("qc-identity").value,
        user_instruction: instructionEl.value,
        async: true,
      };
      if (subjectEl.value.trim() || quotedEl.value.trim()) {
        body.original_email = {
          subject: subjectEl.value.trim(),
          body_text: quotedEl.value,
        };
      }

      try {
        const res = await apiFetch("/api/capture/forward", { method: "POST", body: body });
        state.activeQcRequestId = res.request_id;
        statePill.textContent = res.status;
        stepLabel.textContent = "Queued locally (" + res.request_id + ")";
        cancelBtn.hidden = false;

        if (state.activeQcStream) state.activeQcStream.close();
        state.activeQcStream = subscribeRequestStream(res.request_id, {
          onStep: function (d) {
            statePill.textContent = d.state || "running";
            statePill.className = pillClassForState(d.state);
            stepLabel.textContent = d.step || "";
          },
          onDelta: function (d) {
            provBox.hidden = false;
            provBox.textContent += d.text || "";
          },
          onDone: async function (d) {
            cancelBtn.hidden = true;
            state.activeQcRequestId = null;
            state.activeQcStream = null;
            statePill.textContent = d.state || "completed";
            statePill.className = pillClassForState(d.state);
            stepLabel.textContent = "Finished";
            finalBox.hidden = false;
            const msg = d.result && d.result.assistant_message ? d.result.assistant_message.body_text : "";
            finalBox.innerHTML = renderBidiText(msg || (d.error ? d.error.message || d.error.user_message : d.state));
            if (d.state === "completed" || d.state === "awaiting_approval" || d.state === "clarification") {
              instructionEl.value = "";
              subjectEl.value = "";
              quotedEl.value = "";
            }
            await loadOverview();
          },
          onError: async function (recovered, fetchErr) {
            state.activeQcStream = null;
            if (recovered) {
              statePill.textContent = recovered.state || "unknown";
              statePill.className = pillClassForState(recovered.state);
              if (recovered.done) {
                cancelBtn.hidden = true;
                state.activeQcRequestId = null;
                stepLabel.textContent = "Recovered final state (" + recovered.request_id + ")";
                finalBox.hidden = false;
                const msg = recovered.result && recovered.result.assistant_message
                  ? recovered.result.assistant_message.body_text
                  : "";
                finalBox.innerHTML = renderBidiText(
                  msg || (recovered.error ? recovered.error.message || recovered.error.user_message : recovered.state)
                );
                if (recovered.state === "completed" || recovered.state === "awaiting_approval" || recovered.state === "clarification") {
                  instructionEl.value = "";
                  subjectEl.value = "";
                  quotedEl.value = "";
                }
                await loadOverview();
              } else {
                stepLabel.textContent =
                  "Stream interrupted — actual state: " + recovered.state +
                  " (" + (recovered.step || "") + ") [ID: " + recovered.request_id + "]";
              }
            } else {
              cancelBtn.hidden = true;
              state.activeQcRequestId = null;
              statePill.textContent = "disconnected";
              statePill.className = pillClassForState("error");
              stepLabel.textContent = "Stream interrupted and recovery failed.";
              finalBox.hidden = false;
              finalBox.textContent = fetchErr ? fetchErr.message : "Unable to reach local server.";
              showToast("Request stream interrupted.");
            }
          },
        });
      } catch (err) {
        // Strictly preserve user input on failure!
        cancelBtn.hidden = true;
        state.activeQcRequestId = null;
        statePill.textContent = "failed";
        statePill.className = pillClassForState("failed");
        stepLabel.textContent = "Submission failed — your draft text has been preserved.";
        finalBox.hidden = false;
        finalBox.textContent = err.message;
      }
    });

    // Diagnostics Dialog
    const diagDialog = document.getElementById("diagnostics-dialog");
    document.getElementById("btn-open-diagnostics").addEventListener("click", async function () {
      diagDialog.showModal();
      try {
        await runDiagnosticsInDialog();
      } catch (err) {
        showToast("Diagnostics run failed: " + err.message);
      }
    });
    document.getElementById("btn-diag-run").addEventListener("click", async function () {
      try {
        await runDiagnosticsInDialog();
      } catch (err) {
        showToast("Diagnostics run failed: " + err.message);
      }
    });
    document.getElementById("btn-diag-preview").addEventListener("click", async function () {
      const pane = document.getElementById("diag-preview-pane");
      pane.hidden = false;
      try {
        const res = await apiFetch("/api/diagnostics/preview");
        pane.textContent = (res.filenames || []).join("\n") + "\n\n" +
          (res.files && res.files["environment_summary.json"] ? res.files["environment_summary.json"] : "");
      } catch (err) {
        pane.textContent = "Preview failed: " + err.message;
        showToast("Diagnostics preview failed: " + err.message);
      }
    });
    document.getElementById("btn-diag-export").addEventListener("click", async function () {
      const notice = document.getElementById("diag-export-notice");
      notice.hidden = false;
      try {
        const res = await apiFetch("/api/diagnostics/export", { method: "POST", body: { probe_ai_network: false } });
        notice.innerHTML =
          "Sanitized ZIP exported to: <bdi dir=\"ltr\">" + escapeHtml(res.zip_path) + "</bdi> (" +
          escapeHtml(res.size_bytes) + " bytes) · " +
          '<a href="' + escapeHtml(res.download_url) + '" download="' + escapeHtml(res.filename) + '">Download ZIP</a>';
      } catch (err) {
        notice.textContent = "Export failed: " + err.message;
        showToast("Diagnostics export failed: " + err.message);
      }
    });

    // Edit Memory Dialog
    document.getElementById("btn-edit-mem-cancel").addEventListener("click", function () {
      document.getElementById("edit-memory-dialog").close("cancel");
    });
    document.getElementById("edit-memory-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      try {
        const id = document.getElementById("edit-mem-id").value;
        await apiFetch("/api/memory/" + encodeURIComponent(id), {
          method: "PATCH",
          body: {
            title: document.getElementById("edit-mem-title").value.trim(),
            content: document.getElementById("edit-mem-content").value.trim(),
          },
        });
        document.getElementById("edit-memory-dialog").close("saved");
        showToast("Memory updated.");
        await loadMemory();
      } catch (err) {
        showToast("Memory update failed: " + err.message);
      }
    });

    // Edit Objective Dialog
    document.getElementById("btn-edit-obj-cancel").addEventListener("click", function () {
      document.getElementById("edit-objective-dialog").close("cancel");
    });
    document.getElementById("edit-objective-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      try {
        const id = document.getElementById("edit-obj-id").value;
        const body = {};
        const dl = document.getElementById("edit-obj-deadline").value.trim();
        const ne = document.getElementById("edit-obj-next-eval").value.trim();
        if (dl) body.deadline_utc = dl;
        if (ne) body.next_evaluation_utc = ne;
        await apiFetch("/api/objectives/" + encodeURIComponent(id), {
          method: "PATCH",
          body: body,
        });
        document.getElementById("edit-objective-dialog").close("saved");
        showToast("Objective schedule updated.");
        await loadObjectives();
      } catch (err) {
        showToast("Objective update failed: " + err.message);
      }
    });

    // Setup Wizard Dialog
    const wizDialog = document.getElementById("wizard-dialog");
    async function openWizardDialog() {
      try {
        const s = await apiFetch("/api/settings");
        const cfg = (s && s.config) || {};
        document.getElementById("wiz-mode").value = cfg.mode || "simulation";
        document.getElementById("wiz-language").value = (cfg.ui && cfg.ui.language) || "en";
        document.getElementById("wiz-litellm-url").value = (cfg.litellm && cfg.litellm.base_url) || "";
        document.getElementById("wiz-litellm-key").value = "";
      } catch (_) {}
      wizDialog.showModal();
    }
    document.getElementById("btn-reopen-wizard").addEventListener("click", openWizardDialog);
    document.getElementById("btn-wiz-skip").addEventListener("click", async function () {
      try {
        await apiFetch("/api/settings/complete-wizard", { method: "POST", body: {} });
        wizDialog.close("skip");
      } catch (err) {
        showToast("Wizard skip failed: " + err.message);
      }
    });
    document.getElementById("wizard-form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      try {
        const body = {
          mode: document.getElementById("wiz-mode").value,
          ui: { language: document.getElementById("wiz-language").value },
          litellm: { base_url: document.getElementById("wiz-litellm-url").value.trim() },
        };
        const key = document.getElementById("wiz-litellm-key").value.trim();
        if (key) body.litellm_api_key = key;
        await apiFetch("/api/settings/complete-wizard", { method: "POST", body: body });
        applyLanguage(body.ui.language);
        wizDialog.close("complete");
        showToast("Setup completed.");
        await loadCurrentView();
      } catch (err) {
        showToast("Setup failed: " + err.message);
      }
    });
  }

  function handleInitialHash() {
    const hash = (window.location.hash || "").replace(/^#/, "").trim().toLowerCase();
    if (hash === "quick-capture") {
      document.getElementById("quick-capture-dialog").showModal();
    } else if (hash === "diagnostics") {
      document.getElementById("diagnostics-dialog").showModal();
      runDiagnosticsInDialog().catch(function (err) {
        showToast("Diagnostics run failed: " + err.message);
      });
    } else if (["dashboard", "conversations", "objectives", "memory", "agents", "approvals", "activity", "settings"].includes(hash)) {
      switchView(hash);
    }
  }

  async function init() {
    initColorSchemeSync();
    initDialogs();
    bindEvents();
    try {
      const settings = await apiFetch("/api/settings");
      const cfg = settings.config || {};
      const ui = cfg.ui || {};
      applyLanguage(ui.language || "en");
      await loadOverview();
      if (!ui.first_run_completed) {
        document.getElementById("wiz-mode").value = cfg.mode || "simulation";
        document.getElementById("wiz-language").value = ui.language || "en";
        document.getElementById("wiz-litellm-url").value = (cfg.litellm && cfg.litellm.base_url) || "";
        document.getElementById("wizard-dialog").showModal();
      }
      handleInitialHash();
    } catch (err) {
      showToast("Initialization warning: " + err.message);
    }
  }

  window.addEventListener("DOMContentLoaded", init);
})();

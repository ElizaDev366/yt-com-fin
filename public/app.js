const $ = (selector) => document.querySelector(selector);

const ACTIVE_TERM_SET_STORAGE_KEY = "ytcs.activeTermSetId";

let browserStorageEnabled = true;
let browserStorageWarningLogged = false;
let activeJobId = "";
let activeBackfillJobId = "";
let pollTimer = null;
let backfillPollTimer = null;
let currentUser = null;
let hasUsers = false;
let localAuthEnabled = true;
let registrationAllowed = true;
let ssoProviders = [];
let termSets = [];
let activeTermSetId = readUiPreference(ACTIVE_TERM_SET_STORAGE_KEY);
let lastSavedChannelText = "";

function optionalBrowserStorage(callback, fallback = "") {
  if (!browserStorageEnabled) return fallback;
  try {
    const storage = window.localStorage;
    if (!storage) return fallback;
    return callback(storage);
  } catch (error) {
    browserStorageEnabled = false;
    if (!browserStorageWarningLogged) {
      browserStorageWarningLogged = true;
      console.info("Browser storage is unavailable; continuing with server state only.", error);
    }
    return fallback;
  }
}

function readUiPreference(key) {
  return optionalBrowserStorage((storage) => storage.getItem(key) || "", "");
}

function writeUiPreference(key, value) {
  optionalBrowserStorage((storage) => {
    const cleanValue = String(value || "");
    if (cleanValue) {
      storage.setItem(key, cleanValue);
    } else {
      storage.removeItem(key);
    }
    return "";
  });
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { error: text || `HTTP ${response.status}` };
  }
  if (!response.ok) throw new Error(payload.error || "Request failed");
  return payload;
}

function lines(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function channelSyncInput(channel) {
  return channel.sync_input || channel.input || "";
}

function channelDisplayLabel(channel) {
  const syncInput = channelSyncInput(channel);
  const name = channel.label || channel.channel_title || "";
  return name && name !== syncInput ? `${name} · ${syncInput}` : syncInput;
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString();
}

function metricText(value, singular, plural = `${singular}s`) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return "";
  return `${formatNumber(number)} ${number === 1 ? singular : plural}`;
}

function formatDate(value) {
  if (!value) return "";
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function setStatus(message) {
  $("#status-line").textContent = message;
}

function activeTermSet() {
  return termSets.find((set) => set.id === activeTermSetId) || termSets[0] || null;
}

function activeTerms() {
  return (activeTermSet()?.terms || []).map((term) => term.term);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightInto(element, text, terms = [], prefix = "") {
  const cleanText = String(text || "");
  const cleanTerms = [
    ...new Set(
      terms
        .map((term) => String(term || "").trim())
        .filter(Boolean)
        .sort((left, right) => right.length - left.length),
    ),
  ];
  element.replaceChildren();
  if (prefix) element.append(document.createTextNode(prefix));
  if (!cleanText || !cleanTerms.length) {
    element.append(document.createTextNode(cleanText));
    return;
  }

  const pattern = new RegExp(`(${cleanTerms.map(escapeRegExp).join("|")})`, "giu");
  let lastIndex = 0;
  for (const match of cleanText.matchAll(pattern)) {
    if (match.index > lastIndex) {
      element.append(document.createTextNode(cleanText.slice(lastIndex, match.index)));
    }
    const mark = document.createElement("mark");
    mark.textContent = match[0];
    element.append(mark);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < cleanText.length) element.append(document.createTextNode(cleanText.slice(lastIndex)));
}

function renderOptionalTerms(terms) {
  const list = $("#term-list");
  const chipList = $("#optional-match-list");
  list.replaceChildren();
  chipList.replaceChildren();

  for (const term of terms) {
    const value = term.term || term;
    const item = document.createElement("li");
    item.append(
      termButton(value),
      removeButton(`Remove ${value}`, async () => {
        if (currentUser) {
          const set = activeTermSet();
          if (!set) return;
          await fetchJson(`/api/term-sets/${encodeURIComponent(set.id)}/terms?term=${encodeURIComponent(value)}`, {
            method: "DELETE",
          });
          await refreshTermSets();
        } else {
          await fetchJson(`/api/terms?term=${encodeURIComponent(value)}`, { method: "DELETE" });
          await refreshAll();
        }
      }),
    );
    list.appendChild(item);
    chipList.appendChild(termButton(value, "match-chip"));
  }
  chipList.hidden = !terms.length;
}

async function refreshConfig() {
  const config = await fetchJson("/api/config");
  localAuthEnabled = config.localAuthEnabled !== false;
  ssoProviders = config.ssoProviders || ssoProviders;
  const state = $("#api-key-state");
  state.textContent = config.hasApiKey ? "API key ready" : "API key missing";
  state.dataset.state = config.hasApiKey ? "ready" : "missing";
  renderAuth();
}

function renderAuth() {
  $("#auth-form").hidden = Boolean(currentUser) || !localAuthEnabled;
  $("#user-panel").hidden = !currentUser;
  $("#term-set-controls").hidden = !currentUser;
  $("#backfill-section").hidden = !currentUser;
  $("#register-button").hidden = !localAuthEnabled || !registrationAllowed;
  $("#app-layout").hidden = hasUsers && !currentUser;
  const providerIds = new Set(ssoProviders.map((provider) => provider.id));
  $("#sso-buttons").hidden = Boolean(currentUser) || providerIds.size === 0;
  $("#google-signin").hidden = !providerIds.has("google");
  $("#apple-signin").hidden = !providerIds.has("apple");
  if (currentUser) $("#user-name").textContent = currentUser.username;
}

function setActiveTermSet(setId) {
  const requestedId = String(setId || "");
  activeTermSetId = termSets.some((set) => set.id === requestedId)
    ? requestedId
    : termSets[0]?.id || "";
  writeUiPreference(ACTIVE_TERM_SET_STORAGE_KEY, activeTermSetId);
}

function syncTermSetForm() {
  const set = activeTermSet();
  $("#term-set-controls").hidden = !currentUser;
  if (!set) return;
  $("#term-set-name").value = set.name || "";
  $("#term-set-mode").value = set.match_mode || "any";
  $("#scan-regex").checked = Boolean(set.regex_mode);
  $("#term-text").value = (set.terms || []).map((term) => term.term).join("\n");
  renderOptionalTerms(set.terms || []);
}

function renderTermSets() {
  const select = $("#term-set-select");
  select.replaceChildren();
  for (const set of termSets) {
    const option = document.createElement("option");
    option.value = set.id;
    option.textContent = set.name;
    select.appendChild(option);
  }
  setActiveTermSet(activeTermSetId);
  select.value = activeTermSetId;
  syncTermSetForm();
}

async function refreshAuth() {
  const payload = await fetchJson("/api/auth/me");
  currentUser = payload.user || null;
  hasUsers = Boolean(payload.hasUsers);
  localAuthEnabled = payload.localAuthEnabled !== false;
  registrationAllowed = Boolean(payload.registrationAllowed);
  ssoProviders = payload.ssoProviders || [];
  termSets = payload.termSets || [];
  if (currentUser && !activeTermSet() && termSets.length) setActiveTermSet(termSets[0].id);
  renderAuth();
  renderTermSets();
}

function showAuthCallbackError() {
  const url = new URL(window.location.href);
  const error = url.searchParams.get("auth_error");
  if (!error) return;
  setStatus(error);
  url.searchParams.delete("auth_error");
  window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}

async function refreshTermSets() {
  if (!currentUser) return refreshTerms();
  const payload = await fetchJson("/api/term-sets");
  termSets = payload.termSets || [];
  if (!activeTermSet() && termSets.length) setActiveTermSet(termSets[0].id);
  renderTermSets();
  return undefined;
}

function nextTermSetName() {
  const names = new Set(termSets.map((set) => set.name));
  let index = 1;
  while (names.has(index === 1 ? "New match set" : `New match set ${index}`)) index += 1;
  return index === 1 ? "New match set" : `New match set ${index}`;
}

async function saveActiveTermSet() {
  const set = activeTermSet();
  if (!currentUser || !set) return null;
  const payload = await fetchJson(`/api/term-sets/${encodeURIComponent(set.id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: $("#term-set-name").value,
      matchMode: $("#term-set-mode").value,
      regexMode: $("#scan-regex").checked,
      terms: lines($("#term-text").value),
    }),
  });
  termSets = payload.termSets || [];
  setActiveTermSet(payload.termSet?.id || set.id);
  renderTermSets();
  return payload.termSet;
}

async function refreshStats() {
  const stats = await fetchJson("/api/stats");
  $("#stat-channels").textContent = formatNumber(stats.watched_channels);
  $("#stat-videos").textContent = formatNumber(stats.videos);
  $("#stat-comments").textContent = formatNumber(stats.comments);
  $("#stat-matches").textContent = formatNumber(stats.matches);
  setStatus(`${formatNumber(stats.comments)} cached comments`);
}

function quotaState(percentUsed) {
  if (percentUsed >= 95) return "missing";
  if (percentUsed >= 80) return "warning";
  return "ready";
}

function renderQuota(quota = {}) {
  const limit = Number(quota.dailyLimitUnits || 0);
  const used = Number(quota.usedUnits || 0);
  const remaining = Number(quota.remainingUnits || 0);
  const percent = Math.max(0, Math.min(Number(quota.percentUsed || 0), 100));
  const state = quotaState(percent);
  $("#quota-used").textContent = `${formatNumber(used)} / ${formatNumber(limit)}`;
  $("#quota-remaining").textContent = formatNumber(remaining);
  $("#quota-state").textContent = `${percent.toFixed(percent % 1 ? 1 : 0)}% used`;
  $("#quota-state").dataset.state = state;
  $("#quota-bar-fill").style.width = `${percent}%`;
  $("#quota-bar-fill").dataset.state = state;
  $("#quota-window").textContent = [
    quota.quotaDate ? `${quota.quotaDate} PT day` : "",
    quota.windowEnd ? `resets ${formatDate(quota.windowEnd)}` : "",
    "local estimate",
  ].filter(Boolean).join(" · ");
}

async function refreshQuota() {
  renderQuota(await fetchJson("/api/quota"));
}

function shortLogValue(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function logLine(entry) {
  const parts = [
    entry.phase,
    entry.statusCode ? `status ${entry.statusCode}` : "",
    entry.durationMs !== undefined ? `${entry.durationMs}ms` : "",
    entry.message,
    entry.resource ? `resource ${entry.resource}` : "",
    entry.quotaUnits !== undefined ? `quota ${entry.quotaUnits}` : "",
    entry.totals
      ? `totals v:${entry.totals.videosScanned || 0} c:${entry.totals.commentsScanned || 0} q:${entry.totals.quotaUnits || 0}`
      : "",
    entry.channel ? `channel ${entry.channel}` : "",
    entry.video ? `video ${entry.video}` : "",
  ]
    .map(shortLogValue)
    .filter(Boolean);
  return `[${formatDate(entry.at)}] ${entry.event}${parts.length ? ` - ${parts.join(" | ")}` : ""}`;
}

function renderLogs(logs = []) {
  const element = $("#log-list");
  if (!logs.length) {
    element.textContent = "No logs yet.";
    return;
  }
  element.textContent = logs.map(logLine).join("\n");
  element.scrollTop = element.scrollHeight;
}

async function refreshLogs() {
  const payload = await fetchJson("/api/logs?limit=250");
  renderLogs(payload.logs || []);
}

function backfillPayloadFromForm() {
  const quotaFallback = Number($("#backfill-quota").max || 10000);
  return {
    enabled: $("#backfill-enabled").checked,
    timeUtc: $("#backfill-time").value || "09:00",
    maxQuotaUnits: Number($("#backfill-quota").value || quotaFallback),
    requestDelayMs: Number($("#backfill-delay").value || 250),
    maxVideosPerChannel: Number($("#backfill-videos").value || 0),
    maxCommentsPerVideo: Number($("#backfill-comments").value || 0),
  };
}

function renderBackfillSettings(settings = {}, quota = {}) {
  const quotaLimit = Number(quota.dailyLimitUnits || 10000);
  const quotaInput = $("#backfill-quota");
  quotaInput.max = String(quotaLimit);
  $("#backfill-enabled").checked = Boolean(settings.enabled);
  $("#backfill-time").value = settings.timeUtc || "09:00";
  quotaInput.value = Number(settings.maxQuotaUnits || quotaLimit);
  $("#backfill-delay").value = Number(settings.requestDelayMs ?? 250);
  $("#backfill-videos").value = Number(settings.maxVideosPerChannel || 0);
  $("#backfill-comments").value = Number(settings.maxCommentsPerVideo || 0);
  const state = $("#backfill-state");
  state.textContent = settings.enabled ? "Daily on" : "Daily off";
  state.dataset.state = settings.enabled ? "ready" : "";
  if (settings.lastMessage) setStatus(settings.lastMessage);
}

async function refreshBackfill() {
  const payload = await fetchJson("/api/backfill");
  renderBackfillSettings(payload.settings || {}, payload.quota || {});
  if (payload.activeJob?.id) {
    activeBackfillJobId = payload.activeJob.id;
    setBackfillJob(payload.activeJob);
    clearTimeout(backfillPollTimer);
    backfillPollTimer = setTimeout(pollBackfillJob, 1200);
  }
}

function removeButton(label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-button";
  button.textContent = "x";
  button.setAttribute("aria-label", label);
  button.addEventListener("click", onClick);
  return button;
}

function termButton(term, className = "term-filter") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = term;
  button.setAttribute("aria-label", `Show all matches for ${term}`);
  button.addEventListener("click", () => showTermMatches(term).catch((error) => setStatus(error.message)));
  return button;
}

function termPill(term, { isTitleMatch = false } = {}) {
  const pill = document.createElement("span");
  pill.className = "term";
  pill.textContent = term ? `${term}${isTitleMatch ? " · title" : ""}` : isTitleMatch ? "title" : "comment";
  if (term) {
    pill.classList.add("clickable");
    pill.tabIndex = 0;
    pill.setAttribute("role", "button");
    pill.setAttribute("aria-label", `Show all matches for ${term}`);
    pill.addEventListener("click", () => showTermMatches(term).catch((error) => setStatus(error.message)));
    pill.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        showTermMatches(term).catch((error) => setStatus(error.message));
      }
    });
  }
  return pill;
}

function groupResultsByVideo(results) {
  const groups = new Map();
  for (const result of results) {
    const key = result.video_id || result.result_url || JSON.stringify(result);
    if (!groups.has(key)) {
      groups.set(key, {
        videoId: result.video_id,
        title: result.video_title || result.video_id,
        channelTitle: result.channel_title || "YouTube",
        resultUrl: result.result_url,
        first: result,
        results: [],
      });
    }
    groups.get(key).results.push(result);
  }
  return [...groups.values()];
}

function termsForResult(result, highlightTerms) {
  return highlightTerms.length
    ? highlightTerms
    : result.term
      ? [result.term]
      : activeTerms();
}

function resultMetrics(result) {
  const metrics = [];
  if (Number(result.like_count || 0) > 0) metrics.push(metricText(result.like_count, "like"));
  if (result.view_count !== undefined && result.view_count !== null) {
    metrics.push(metricText(result.view_count, "view"));
  }
  return metrics.filter(Boolean);
}

function resultByline(result, base) {
  const metrics = resultMetrics(result);
  return metrics.length ? `${base} · ${metrics.join(" · ")}` : base;
}

function appendMatchLine(container, result, highlightTerms = []) {
  const isTitleMatch = result.match_scope === "title";
  const item = document.createElement("div");
  item.className = "match-line";

  const meta = document.createElement("div");
  meta.className = "match-line-meta";
  meta.append(termPill(result.term, { isTitleMatch }));
  const date = document.createElement("span");
  date.className = "date";
  date.textContent = formatDate(result.published_at);
  meta.append(date);

  const text = document.createElement("p");
  text.className = "comment";
  highlightInto(
    text,
    result.excerpt || result.text,
    termsForResult(result, highlightTerms),
    isTitleMatch ? "Title: " : "",
  );

  const byline = document.createElement("p");
  byline.className = "byline";
  byline.textContent = resultByline(
    result,
    isTitleMatch
      ? `${result.channel_title || "YouTube"} · title match`
      : `${result.channel_title || "YouTube"} · ${result.author || "Unknown author"}`,
  );

  item.append(meta, text, byline);
  container.append(item);
}

async function refreshChannels() {
  const payload = await fetchJson("/api/channels");
  const list = $("#channel-list");
  list.replaceChildren();
  const channels = payload.channels || [];
  $("#archive-channel-count").textContent = `${formatNumber(channels.length)} saved`;
  for (const channel of channels) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.className = "channel-label";
    label.textContent = channelDisplayLabel(channel);
    item.append(
      label,
      removeButton(`Remove ${channel.input}`, async () => {
        try {
          await fetchJson(`/api/channels?input=${encodeURIComponent(channel.input)}`, { method: "DELETE" });
          setStatus(`Removed ${channel.label || channel.input}`);
          await refreshAll();
        } catch (error) {
          setStatus(error.message);
        }
      }),
    );
    list.appendChild(item);
  }
  const textarea = $("#channel-text");
  const savedChannelText = channels.map(channelSyncInput).join("\n");
  if (!textarea.value.trim() || textarea.value.trim() === lastSavedChannelText.trim()) {
    textarea.value = savedChannelText;
  }
  lastSavedChannelText = savedChannelText;
}

async function refreshTerms() {
  if (currentUser) {
    const set = activeTermSet();
    renderOptionalTerms(set?.terms || []);
    return;
  }
  const payload = await fetchJson("/api/terms");
  const terms = payload.terms || [];
  renderOptionalTerms(terms);
  const textarea = $("#term-text");
  if (!textarea.value.trim() && terms.length) {
    textarea.value = terms.map((term) => term.term).join("\n");
  }
}

function renderResults(results, title = "Recent Matches", highlightTerms = []) {
  $("#results-title").textContent = title;
  const groups = groupResultsByVideo(results);
  $("#result-count").textContent = groups.length === results.length
    ? `${formatNumber(results.length)} shown`
    : `${formatNumber(groups.length)} videos · ${formatNumber(results.length)} matches`;
  const container = $("#results");
  container.replaceChildren();

  if (!results.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "No matches found.";
    container.appendChild(empty);
    return;
  }

  for (const group of groups) {
    const result = group.first;
    const node = $("#result-template").content.cloneNode(true);
    const termNode = node.querySelector(".term");
    const isTitleMatch = result.match_scope === "title";
    termNode.replaceWith(termPill(result.term, { isTitleMatch }));
    node.querySelector(".date").textContent = formatDate(result.published_at);
    const titleNode = node.querySelector(".result-title");
    titleNode.textContent = group.title;
    titleNode.href = group.resultUrl;
    highlightInto(
      node.querySelector(".comment"),
      result.excerpt || result.text,
      termsForResult(result, highlightTerms),
      isTitleMatch ? "Title: " : "",
    );
    const byline = node.querySelector(".byline");
    byline.textContent = group.results.length === 1
      ? resultByline(
          result,
          isTitleMatch
            ? `${result.channel_title || "YouTube"} · title match`
            : `${result.channel_title || "YouTube"} · ${result.author || "Unknown author"}`,
        )
      : `${group.channelTitle} · ${formatNumber(group.results.length)} matches in this video`;

    if (group.results.length > 1) {
      const article = node.querySelector(".result");
      const details = document.createElement("details");
      details.className = "match-details";
      const remainingMatches = group.results.slice(1);
      const summary = document.createElement("summary");
      summary.textContent = `Show ${formatNumber(remainingMatches.length)} more match${remainingMatches.length === 1 ? "" : "es"}`;
      details.append(summary);
      const list = document.createElement("div");
      list.className = "match-lines";
      for (const item of remainingMatches) appendMatchLine(list, item, highlightTerms);
      details.append(list);
      article.append(details);
    }

    container.appendChild(node);
  }
}

async function showTermMatches(term) {
  const cleanTerm = String(term || "").trim();
  if (!cleanTerm) return;
  const payload = await fetchJson(`/api/matches?term=${encodeURIComponent(cleanTerm)}&limit=0&unique=true`);
  const matches = payload.matches || [];
  renderResults(matches, `Matches: ${cleanTerm}`, [cleanTerm]);
  setStatus(`${formatNumber(matches.length)} cached match${matches.length === 1 ? "" : "es"} for "${cleanTerm}"`);
}

async function showActiveTermSetMatches() {
  const set = activeTermSet();
  if (!set) return;
  const payload = await fetchJson(`/api/match-set-results?set_id=${encodeURIComponent(set.id)}&limit=500`);
  const results = payload.results || [];
  renderResults(results, `Set: ${set.name}`, activeTerms());
  setStatus(`${formatNumber(results.length)} cached result${results.length === 1 ? "" : "s"} for "${set.name}"`);
}

async function refreshMatches() {
  const payload = await fetchJson("/api/matches?limit=50");
  renderResults(payload.matches || [], "Recent Matches");
}

async function refreshRuns() {
  const payload = await fetchJson("/api/runs?limit=12");
  const list = $("#run-list");
  list.replaceChildren();
  for (const run of payload.runs || []) {
    const item = document.createElement("li");
    const status = document.createElement("b");
    status.textContent = run.status;
    const detail = document.createElement("span");
    const runKind = run.terms?.length ? `${formatNumber(run.matches_found)} matches` : "archive sync";
    detail.textContent = `${formatDate(run.started_at)} · ${runKind} · ${formatNumber(run.comments_scanned)} comments`;
    item.append(status, detail);
    item.addEventListener("click", async () => {
      const matches = await fetchJson(`/api/matches?run_id=${encodeURIComponent(run.id)}&limit=100`);
      renderResults(matches.matches || [], `Run Matches`);
    });
    list.appendChild(item);
  }
}

async function refreshAll() {
  await refreshAuth();
  await refreshConfig();
  if (hasUsers && !currentUser) {
    setStatus("Sign in to access the archive.");
    return;
  }
  const refreshTasks = [
    refreshStats(),
    refreshQuota(),
    refreshChannels(),
    refreshRuns(),
    refreshLogs(),
  ];
  if (currentUser) refreshTasks.push(refreshBackfill());
  await Promise.all(refreshTasks);
  await refreshTerms();
  await refreshMatches();
}

function setJob(job) {
  const panel = $("#job-panel");
  panel.hidden = false;
  panel.dataset.status = job.status;
  $("#job-state").textContent = job.status;
  $("#job-message").textContent = job.message || "";
  $("#scan-button").disabled = job.status === "running";
  $("#backfill-button").disabled = job.status === "running";
}

function setBackfillJob(job) {
  const panel = $("#backfill-panel");
  panel.hidden = false;
  panel.dataset.status = job.status;
  $("#backfill-job-state").textContent = job.status;
  $("#backfill-message").textContent = job.message || "";
  $("#backfill-button").disabled = job.status === "running";
  $("#scan-button").disabled = job.status === "running";
}

async function pollJob() {
  if (!activeJobId) return;
  try {
    const job = await fetchJson(`/api/jobs/${activeJobId}`);
    setJob(job);
    await refreshLogs();
    await refreshQuota();
    if (job.status === "running") {
      pollTimer = setTimeout(pollJob, 1200);
      return;
    }
    activeJobId = "";
    pollTimer = null;
    $("#scan-button").disabled = false;
    $("#backfill-button").disabled = false;
    await refreshAll();
  } catch (error) {
    activeJobId = "";
    pollTimer = null;
    $("#scan-button").disabled = false;
    $("#backfill-button").disabled = false;
    setJob({ status: "failed", message: `Job polling failed: ${error.message}` });
    setStatus(`Job polling failed: ${error.message}`);
    await refreshLogs().catch(() => {});
  }
}

async function pollBackfillJob() {
  if (!activeBackfillJobId) return;
  try {
    const job = await fetchJson(`/api/jobs/${activeBackfillJobId}`);
    setBackfillJob(job);
    await refreshLogs();
    await refreshQuota();
    if (job.status === "running") {
      backfillPollTimer = setTimeout(pollBackfillJob, 1200);
      return;
    }
    activeBackfillJobId = "";
    backfillPollTimer = null;
    $("#backfill-button").disabled = false;
    $("#scan-button").disabled = false;
    await refreshAll();
  } catch (error) {
    activeBackfillJobId = "";
    backfillPollTimer = null;
    $("#backfill-button").disabled = false;
    $("#scan-button").disabled = false;
    setBackfillJob({ status: "failed", message: `Backfill polling failed: ${error.message}` });
    setStatus(`Backfill polling failed: ${error.message}`);
    await refreshLogs().catch(() => {});
  }
}

$("#scan-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  clearTimeout(pollTimer);
  try {
    const form = new FormData(event.currentTarget);
    const savedSet = currentUser ? await saveActiveTermSet() : null;
    const payload = {
      channelText: $("#channel-text").value,
      termText: $("#term-text").value,
      channels: lines($("#channel-text").value),
      terms: lines($("#term-text").value),
      maxVideosPerChannel: Number(form.get("maxVideosPerChannel")),
      maxCommentsPerVideo: Number(form.get("maxCommentsPerVideo")),
      regexMode: form.get("regexMode") === "on",
      termSetId: savedSet?.id || activeTermSet()?.id || "",
      matchMode: savedSet?.match_mode || $("#term-set-mode").value || "any",
    };
    $("#scan-button").disabled = true;
    const job = await fetchJson("/api/scan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    activeJobId = job.id;
    setJob(job);
    pollJob();
  } catch (error) {
    $("#scan-button").disabled = false;
    setJob({ status: "failed", message: error.message });
  }
});

$("#search-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = $("#search-query").value.trim();
  if (!query) return;
  try {
    const sort = $("#search-sort").value || "relevance";
    const payload = await fetchJson(
      `/api/search?q=${encodeURIComponent(query)}&regex_mode=${$("#search-regex").checked}&sort=${encodeURIComponent(sort)}&limit=100`,
    );
    renderResults(payload.results || [], "Search Results", [query]);
  } catch (error) {
    renderResults([], "Search Error");
    setStatus(error.message);
  }
});

$("#channel-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = new FormData(event.currentTarget).get("input");
  try {
    const addedCount = lines(input).length;
    await fetchJson("/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input }),
    });
    event.currentTarget.reset();
    setStatus(`Added ${formatNumber(addedCount)} archive channel${addedCount === 1 ? "" : "s"}`);
    await refreshAll();
  } catch (error) {
    setStatus(error.message);
  }
});

$("#term-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const term = new FormData(event.currentTarget).get("term");
  if (currentUser) {
    const set = activeTermSet();
    if (!set) return;
    await fetchJson(`/api/term-sets/${encodeURIComponent(set.id)}/terms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ term }),
    });
    event.currentTarget.reset();
    await refreshTermSets();
    return;
  }
  await fetchJson("/api/terms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ term }),
  });
  event.currentTarget.reset();
  await refreshAll();
});

$("#backfill-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const payload = await fetchJson("/api/backfill", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(backfillPayloadFromForm()),
    });
    renderBackfillSettings(payload.settings || {});
    setStatus("Daily backfill settings saved.");
  } catch (error) {
    setStatus(error.message);
  }
});

$("#backfill-button").addEventListener("click", async () => {
  try {
    clearTimeout(backfillPollTimer);
    await fetchJson("/api/backfill", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(backfillPayloadFromForm()),
    });
    $("#backfill-button").disabled = true;
    const job = await fetchJson("/api/backfill/run", { method: "POST" });
    activeBackfillJobId = job.id;
    setBackfillJob(job);
    pollBackfillJob();
  } catch (error) {
    $("#backfill-button").disabled = false;
    setBackfillJob({ status: "failed", message: error.message });
  }
});

$("#reset-backfill-button").addEventListener("click", async () => {
  try {
    clearTimeout(backfillPollTimer);
    const payload = await fetchJson("/api/backfill/reset", { method: "POST" });
    activeBackfillJobId = "";
    backfillPollTimer = null;
    renderBackfillSettings(payload.settings || {});
    setBackfillJob({ status: "complete", message: "Backfill scheduler state reset. Recorded quota usage is unchanged." });
    await refreshLogs();
  } catch (error) {
    setBackfillJob({ status: "failed", message: error.message });
  }
});

$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const form = new FormData(event.currentTarget);
    const payload = {
      username: form.get("username"),
      password: form.get("password"),
    };
    const response = await fetchJson("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    currentUser = response.user;
    termSets = response.termSets || [];
    if (termSets[0]) setActiveTermSet(termSets[0].id);
    $("#auth-password").value = "";
    renderAuth();
    renderTermSets();
    await refreshAll();
  } catch (error) {
    setStatus(error.message);
  }
});

$("#register-button").addEventListener("click", async () => {
  try {
    const payload = {
      username: $("#auth-username").value,
      password: $("#auth-password").value,
    };
    const response = await fetchJson("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    currentUser = response.user;
    termSets = response.termSets || [];
    if (termSets[0]) setActiveTermSet(termSets[0].id);
    $("#auth-password").value = "";
    renderAuth();
    renderTermSets();
    await refreshAll();
  } catch (error) {
    setStatus(error.message);
  }
});

$("#logout-button").addEventListener("click", async () => {
  await fetchJson("/api/auth/logout", { method: "POST" });
  currentUser = null;
  termSets = [];
  activeTermSetId = "";
  writeUiPreference(ACTIVE_TERM_SET_STORAGE_KEY, "");
  renderAuth();
  renderTermSets();
  await refreshAll();
});

$("#term-set-select").addEventListener("change", (event) => {
  setActiveTermSet(event.currentTarget.value);
  renderTermSets();
});

$("#save-term-set-button").addEventListener("click", async () => {
  try {
    await saveActiveTermSet();
    setStatus(`Saved "${activeTermSet()?.name || "match set"}"`);
  } catch (error) {
    setStatus(error.message);
  }
});

$("#show-term-set-button").addEventListener("click", async () => {
  try {
    await saveActiveTermSet();
    await showActiveTermSetMatches();
  } catch (error) {
    setStatus(error.message);
  }
});

$("#new-term-set-button").addEventListener("click", async () => {
  try {
    const response = await fetchJson("/api/term-sets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: nextTermSetName(),
        matchMode: "any",
        regexMode: $("#scan-regex").checked,
        terms: lines($("#term-text").value),
      }),
    });
    termSets = response.termSets || [];
    setActiveTermSet(response.termSet?.id || termSets[0]?.id || "");
    renderTermSets();
    setStatus(`Created "${activeTermSet()?.name || "match set"}"`);
  } catch (error) {
    setStatus(error.message);
  }
});

$("#refresh-button").addEventListener("click", () => refreshAll().catch((error) => setStatus(error.message)));
$("#refresh-logs-button").addEventListener("click", () => refreshLogs().catch((error) => setStatus(error.message)));

showAuthCallbackError();
refreshAll().catch((error) => setStatus(error.message));

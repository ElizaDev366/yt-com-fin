const $ = (selector) => document.querySelector(selector);

const ACTIVE_TERM_SET_STORAGE_KEY = "ytcs.activeTermSetId";

let browserStorageEnabled = true;
let browserStorageWarningLogged = false;
let activeJobId = "";
let pollTimer = null;
let currentUser = null;
let hasUsers = false;
let localAuthEnabled = true;
let registrationAllowed = true;
let ssoProviders = [];
let termSets = [];
let activeTermSetId = readUiPreference(ACTIVE_TERM_SET_STORAGE_KEY);
let lastSavedChannelText = "";
let activeReviewFilter = "all";
let activeResultsRequest = { path: "/api/matches?limit=50", title: "Recent Matches" };
let currentResultsState = {
  results: [],
  title: "Recent Matches",
  highlightTerms: [],
  options: {},
};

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
          setStatus("Sign in to remove saved matches.");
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
  $("#saved-matches-section").hidden = !currentUser;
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
  if (!set) {
    $("#term-set-name").value = "";
    $("#term-text").value = "";
    renderOptionalTerms([]);
    return;
  }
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
  if (!currentUser) {
    renderOptionalTerms([]);
    return undefined;
  }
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
  const lastUpdated = $("#last-updated");
  if (stats.last_synced_at) {
    lastUpdated.dateTime = stats.last_synced_at;
    lastUpdated.textContent = formatDate(stats.last_synced_at);
  } else {
    lastUpdated.removeAttribute("datetime");
    lastUpdated.textContent = "Never synced";
  }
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

function feedbackValue(result) {
  const value = String(result.search_feedback || "").trim().toLowerCase();
  return ["related", "unrelated", "comment_relevant_video_not"].includes(value) ? value : "";
}

function feedbackLabel(value) {
  if (value === "related") return "Marked related";
  if (value === "unrelated") return "Marked unrelated";
  if (value === "comment_relevant_video_not") return "Marked relevant comment, unrelated video";
  return "Not marked";
}

function reviewFilterLabel(value) {
  if (value === "unmarked") return "Needs review";
  if (value === "related") return "Related";
  if (value === "unrelated") return "Unrelated";
  if (value === "comment_relevant_video_not") return "Comment-only";
  return "All results";
}

function resultReviewState(result) {
  return feedbackValue(result) || "unmarked";
}

function applyReviewFilter(results = []) {
  if (activeReviewFilter === "all") return results;
  return results.filter((result) => resultReviewState(result) === activeReviewFilter);
}

function updateReviewQueues(results = []) {
  const counts = {
    all: results.length,
    unmarked: 0,
    related: 0,
    comment_relevant_video_not: 0,
    unrelated: 0,
  };
  for (const result of results) {
    counts[resultReviewState(result)] += 1;
  }

  const countElements = {
    all: $("#queue-all"),
    unmarked: $("#queue-unmarked"),
    related: $("#queue-related"),
    comment_relevant_video_not: $("#queue-comment-only"),
    unrelated: $("#queue-unrelated"),
  };
  for (const [key, element] of Object.entries(countElements)) {
    if (element) element.textContent = formatNumber(counts[key] || 0);
  }

  for (const button of document.querySelectorAll("[data-review-filter]")) {
    const isActive = button.dataset.reviewFilter === activeReviewFilter;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", isActive ? "true" : "false");
  }
}

function feedbackTarget(result) {
  const matchScope = result.match_scope === "title" ? "title" : "comment";
  const targetId = matchScope === "title" ? result.video_id : result.comment_id;
  if (!targetId) return null;
  return {
    matchScope,
    commentId: result.comment_id || "",
    videoId: result.video_id || "",
  };
}

function applyFeedbackState(container, result) {
  const value = feedbackValue(result);
  container.dataset.feedback = value;
  const badge = container.querySelector(".feedback-state");
  if (badge) {
    badge.textContent = feedbackLabel(value);
    badge.dataset.feedback = value;
  }
  for (const button of container.querySelectorAll(".feedback-button")) {
    button.dataset.active = button.dataset.feedbackValue === value ? "true" : "false";
    button.setAttribute("aria-pressed", button.dataset.active);
  }
}

async function saveFeedback(result, feedbackQuery, feedback) {
  const target = feedbackTarget(result);
  if (!currentUser || !target || !feedbackQuery) return "";
  const currentValue = feedbackValue(result);
  if (currentValue === feedback) {
    const params = new URLSearchParams({
      q: feedbackQuery,
      match_scope: target.matchScope,
      comment_id: target.commentId,
      video_id: target.videoId,
    });
    await fetchJson(`/api/search-feedback?${params.toString()}`, { method: "DELETE" });
    return "";
  }
  await fetchJson("/api/search-feedback", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query: feedbackQuery,
      matchScope: target.matchScope,
      commentId: target.commentId,
      videoId: target.videoId,
      feedback,
    }),
  });
  return feedback;
}

function appendFeedbackControls(container, result, feedbackQuery = "") {
  if (!currentUser || !feedbackQuery || !feedbackTarget(result)) return;
  const controls = document.createElement("div");
  controls.className = "result-feedback";
  const state = document.createElement("span");
  state.className = "feedback-state";
  controls.append(state);

  const feedbackOptions = [
    ["related", "Related"],
    ["unrelated", "Unrelated"],
    ["comment_relevant_video_not", "Relevant comment, unrelated video"],
  ];
  for (const [value, label] of feedbackOptions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "feedback-button";
    button.dataset.feedbackValue = value;
    button.textContent = label;
    button.addEventListener("click", async () => {
      try {
        button.disabled = true;
        const nextFeedback = await saveFeedback(result, feedbackQuery, value);
        result.search_feedback = nextFeedback;
        setStatus(nextFeedback
          ? `${feedbackLabel(nextFeedback)} for "${feedbackQuery}".`
          : `Cleared result feedback for "${feedbackQuery}".`);
        renderResults(
          currentResultsState.results,
          currentResultsState.title,
          currentResultsState.highlightTerms,
          currentResultsState.options,
        );
      } catch (error) {
        setStatus(error.message);
      } finally {
        button.disabled = false;
      }
    });
    controls.append(button);
  }

  container.append(controls);
  applyFeedbackState(container, result);
}

function appendMatchLine(container, result, highlightTerms = [], feedbackQuery = "") {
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
  appendFeedbackControls(item, result, feedbackQuery);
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
  $("#term-text").value = "";
  renderOptionalTerms([]);
}

function renderResults(results, title = "Recent Matches", highlightTerms = [], { feedbackQuery = "" } = {}) {
  const options = { feedbackQuery };
  currentResultsState = { results, title, highlightTerms, options };
  updateReviewQueues(results);

  const visibleResults = applyReviewFilter(results);
  const groups = groupResultsByVideo(visibleResults);
  $("#results-title").textContent = activeReviewFilter === "all"
    ? title
    : `${title} · ${reviewFilterLabel(activeReviewFilter)}`;
  const shownText = groups.length === visibleResults.length
    ? `${formatNumber(visibleResults.length)} shown`
    : `${formatNumber(groups.length)} videos · ${formatNumber(visibleResults.length)} matches`;
  $("#result-count").textContent = activeReviewFilter === "all"
    ? shownText
    : `${shownText} of ${formatNumber(results.length)}`;
  const container = $("#results");
  container.replaceChildren();

  if (!visibleResults.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = results.length
      ? `No ${reviewFilterLabel(activeReviewFilter).toLowerCase()} items in this result set.`
      : "No matches found.";
    container.appendChild(empty);
    return;
  }

  for (const group of groups) {
    const result = group.first;
    const node = $("#result-template").content.cloneNode(true);
    const article = node.querySelector(".result");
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
    appendFeedbackControls(article, result, feedbackQuery);

    if (group.results.length > 1) {
      const details = document.createElement("details");
      details.className = "match-details";
      const remainingMatches = group.results.slice(1);
      const summary = document.createElement("summary");
      summary.textContent = `Show ${formatNumber(remainingMatches.length)} more match${remainingMatches.length === 1 ? "" : "es"}`;
      details.append(summary);
      const list = document.createElement("div");
      list.className = "match-lines";
      for (const item of remainingMatches) appendMatchLine(list, item, highlightTerms, feedbackQuery);
      details.append(list);
      article.append(details);
    }

    container.appendChild(node);
  }
}

async function showTermMatches(term) {
  const cleanTerm = String(term || "").trim();
  if (!cleanTerm) return;
  const matches = await loadResults({
    path: `/api/matches?term=${encodeURIComponent(cleanTerm)}&limit=0&unique=true`,
    title: `Matches: ${cleanTerm}`, highlightTerms: [cleanTerm], feedbackQuery: cleanTerm,
  });
  setStatus(`${formatNumber(matches.length)} cached match${matches.length === 1 ? "" : "es"} for "${cleanTerm}"`);
}

async function showActiveTermSetMatches() {
  const set = activeTermSet();
  if (!set) return;
  const results = await loadResults({
    path: `/api/match-set-results?set_id=${encodeURIComponent(set.id)}&limit=500`,
    title: `Set: ${set.name}`, highlightTerms: activeTerms(),
  });
  setStatus(`${formatNumber(results.length)} cached result${results.length === 1 ? "" : "s"} for "${set.name}"`);
}

async function refreshMatches() {
  await loadResults({ path: "/api/matches?limit=50", title: "Recent Matches" });
}

async function loadResults(request = activeResultsRequest) {
  const { path, title, highlightTerms = [], feedbackQuery = "" } = request;
  const payload = await fetchJson(`${path}&period=${encodeURIComponent($("#search-period").value)}`);
  const results = payload.results || payload.matches || [];
  activeResultsRequest = request;
  renderResults(results, title, highlightTerms, { feedbackQuery });
  return results;
}

async function refreshIgnoredPhrases() {
  const payload = await fetchJson("/api/ignored-phrases");
  $("#ignored-phrases").value = payload.phrases.join("\n");
  $("#ignored-phrase-count").textContent = `(${payload.phrases.length})`;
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
      try {
        await loadResults({ path: `/api/matches?run_id=${encodeURIComponent(run.id)}&limit=100`, title: "Run Matches" });
      } catch (error) {
        setStatus(error.message);
      }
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
    refreshIgnoredPhrases(),
    refreshQuota(),
    refreshChannels(),
    refreshRuns(),
    refreshLogs(),
  ];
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
    await refreshAll();
  } catch (error) {
    activeJobId = "";
    pollTimer = null;
    $("#scan-button").disabled = false;
    setJob({ status: "failed", message: `Job polling failed: ${error.message}` });
    setStatus(`Job polling failed: ${error.message}`);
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
    const sort = $("#search-sort").value || "date_desc";
    await loadResults({
      path: `/api/search?q=${encodeURIComponent(query)}&regex_mode=${$("#search-regex").checked}&sort=${encodeURIComponent(sort)}&limit=100`,
      title: "Search Results", highlightTerms: [query], feedbackQuery: query,
    });
  } catch (error) {
    renderResults([], "Search Error");
    setStatus(error.message);
  }
});

$("#search-period").addEventListener("change", () => {
  loadResults().catch((error) => setStatus(error.message));
});

$("#ignored-phrases-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  const status = $("#ignored-phrases-status");
  status.textContent = "Saving…";
  try {
    const payload = await fetchJson("/api/ignored-phrases", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phrases: lines($("#ignored-phrases").value) }),
    });
    $("#ignored-phrases").value = payload.phrases.join("\n");
    $("#ignored-phrase-count").textContent = `(${payload.phrases.length})`;
    status.textContent = "Saved. Updating results…";
    await loadResults();
    status.textContent = "Saved and applied to all searches.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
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
  if (!currentUser) {
    setStatus("Sign in to save matches.");
    return;
  }
  const set = activeTermSet();
  if (!set) return;
  await fetchJson(`/api/term-sets/${encodeURIComponent(set.id)}/terms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ term }),
  });
  event.currentTarget.reset();
  await refreshTermSets();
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
for (const button of document.querySelectorAll("[data-review-filter]")) {
  button.addEventListener("click", () => {
    activeReviewFilter = button.dataset.reviewFilter || "all";
    renderResults(
      currentResultsState.results,
      currentResultsState.title,
      currentResultsState.highlightTerms,
      currentResultsState.options,
    );
  });
}

showAuthCallbackError();
refreshAll().catch((error) => setStatus(error.message));

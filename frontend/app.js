"use strict";

const STATUS_LABELS = {
  scheduled: "Scheduled",
  processing: "Publishing",
  published: "Published",
  failed: "Failed",
  cancelled: "Cancelled",
};
const POLL_MS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REMIND_DAYS = 7;
const MB = 1024 * 1024;
const MAX_PHOTOS = 20;
const MAX_TOTAL = 50 * MB;
const MEDIA_RULES = {
  "image/jpeg": { kind: "photo", max: 8 * MB },
  "image/png": { kind: "photo", max: 8 * MB },
  "image/gif": { kind: "photo", max: 8 * MB },
  "video/mp4": { kind: "video", max: 50 * MB },
};

const $ = (id) => document.getElementById(id);
const els = {
  accountArea: $("account-area"),
  tokenBanner: $("token-banner"),
  tokenBannerText: $("token-banner-text"),
  notice: $("notice"),
  connectHint: $("connect-hint"),
  composeHeading: $("compose-heading"),
  editHint: $("edit-hint"),
  form: $("post-form"),
  accountField: $("account-field"),
  account: $("account"),
  content: $("content"),
  charCount: $("char-count"),
  contentError: $("content-error"),
  time: $("scheduled-at"),
  timeError: $("time-error"),
  tz: $("tz"),
  media: $("media"),
  mediaGrid: $("media-grid"),
  mediaError: $("media-error"),
  currentMedia: $("current-media"),
  currentMediaText: $("current-media-text"),
  currentMediaRemove: $("current-media-remove"),
  aiToggle: $("ai-toggle"),
  aiPanel: $("ai-panel"),
  aiMessage: $("ai-message"),
  aiActions: $("ai-actions"),
  aiStatus: $("ai-status"),
  aiResults: $("ai-results"),
  submit: $("submit-btn"),
  cancelEdit: $("cancel-edit-btn"),
  refresh: $("refresh-btn"),
  clearFailed: $("clear-failed-btn"),
  list: $("post-list"),
  empty: $("posts-empty"),
};

const state = {
  accounts: [],
  posts: [],
  lastPostsJson: "",
  openDetails: new Set(),
  // Sent as Idempotency-Key. Stays the same until the form changes,
  // so a double click or a retry after a network error can't create two posts.
  idempotencyKey: newKey(),
  submitting: false,
  /** New files picked in the form: { file, url, kind }. */
  files: [],
  /** The post being edited, or null when scheduling a new one. */
  editing: null,
  /** While editing: the user removed the post's current photos/video. */
  removeCurrentMedia: false,
  /** Likes/comments per post id, so polling doesn't wipe them. */
  stats: new Map(),
  aiConfigured: null,
  aiBusy: false,
};

/* ---------- helpers ---------- */

function newKey() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "className") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of [].concat(children)) {
    if (child) node.append(child);
  }
  return node;
}

function button(text, className, onClick) {
  const b = el("button", { type: "button", className: `btn ${className}`, text });
  b.addEventListener("click", () => onClick(b));
  return b;
}

function formatDate(value) {
  const date = new Date(value);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: sameYear ? undefined : "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/** Date -> "YYYY-MM-DDTHH:mm" in local time, for <input type="datetime-local">. */
function toLocalInputValue(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatSize(bytes) {
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / MB).toFixed(1)} MB`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** "Video: demo.mp4 (4.2 MB)" or "3 photos (2.1 MB): a.png, b.png, c.png". */
function describeMedia(media) {
  if (!media || media.length === 0) return "";
  const total = media.reduce((sum, m) => sum + m.sizeBytes, 0);
  if (media.length === 1) {
    const kind = media[0].mediaType === "video" ? "Video" : "Photo";
    return `${kind}: ${media[0].fileName} (${formatSize(total)})`;
  }
  return `${plural(media.length, "photo", "photos")} (${formatSize(total)}): ${media.map((m) => m.fileName).join(", ")}`;
}

async function api(path, options = {}) {
  let res;
  // FormData sets its own multipart Content-Type; JSON bodies need ours.
  const isForm = options.body instanceof FormData;
  try {
    res = await fetch(path, {
      ...options,
      headers: { ...(isForm ? {} : { "Content-Type": "application/json" }), ...(options.headers || {}) },
    });
  } catch {
    const err = new Error("Can't reach the server. Check your connection and try again.");
    err.network = true;
    throw err;
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = body.error?.code;
    err.details = body.error?.details;
    throw err;
  }
  return { status: res.status, body };
}

function showNotice(message, { error = false } = {}) {
  els.notice.textContent = message;
  els.notice.classList.toggle("is-error", error);
  els.notice.hidden = false;
}

function hideNotice() {
  els.notice.hidden = true;
}

function setFieldError(input, errorEl, message) {
  if (message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
    input.setAttribute("aria-invalid", "true");
  } else {
    errorEl.hidden = true;
    input.removeAttribute("aria-invalid");
  }
}

function formChanged() {
  state.idempotencyKey = newKey();
}

/* ---------- accounts & token reminder ---------- */

function usableAccounts() {
  return state.accounts.filter((a) => !a.tokenExpired);
}

function renderAccounts() {
  const area = els.accountArea;
  area.replaceChildren();

  const connectBtn = (label) => el("a", { className: "btn btn-outline", href: "/auth/linkedin", text: label });

  if (state.accounts.length === 0) {
    area.append(connectBtn("Connect LinkedIn"));
  } else {
    const primary = state.accounts[0];
    const name = primary.displayName || "LinkedIn member";
    if (primary.tokenExpired) {
      area.append(el("span", { text: `${name}: connection expired` }), connectBtn("Reconnect"));
    } else {
      area.append(
        el("span", {}, [el("span", { className: "muted", text: "Connected as " }), el("strong", { text: name })]),
        el("a", { className: "btn-text btn", href: "/auth/linkedin", text: "Reconnect" }),
      );
    }
  }

  const usable = usableAccounts();
  els.account.replaceChildren(
    ...usable.map((a) => el("option", { value: String(a.id), text: a.displayName || `Account ${a.id}` })),
  );
  els.accountField.hidden = usable.length < 2 || Boolean(state.editing);

  const canPost = usable.length > 0;
  els.connectHint.hidden = canPost;
  for (const input of [els.content, els.time, els.account, els.media]) input.disabled = !canPost;
  els.submit.disabled = !canPost || state.submitting;
  renderTokenBanner();
}

/**
 * LinkedIn connections last about 60 days. Warn a week before, and say how
 * many scheduled posts would fail if the user doesn't reconnect in time.
 */
function renderTokenBanner() {
  const now = Date.now();
  const messages = [];
  for (const account of state.accounts) {
    const expiresAt = new Date(account.tokenExpiresAt);
    const left = expiresAt.getTime() - now;
    if (left > REMIND_DAYS * DAY_MS) continue;

    const name = state.accounts.length > 1 ? `${account.displayName || "LinkedIn"}: ` : "";
    const waiting = state.posts.filter((p) => p.accountId === account.id && p.status === "scheduled");
    if (left <= 0) {
      const tail = waiting.length
        ? ` ${plural(waiting.length, "scheduled post", "scheduled posts")} won't publish until you reconnect.`
        : " Reconnect to schedule new posts.";
      messages.push(`${name}Your LinkedIn connection has expired.${tail}`);
      continue;
    }
    const after = waiting.filter((p) => new Date(p.scheduledAt).getTime() >= expiresAt.getTime());
    const days = Math.ceil(left / DAY_MS);
    const when = days <= 1 ? "within a day" : `in ${days} days`;
    let text = `${name}Your LinkedIn connection expires ${when} (${formatDate(expiresAt)}).`;
    text += after.length
      ? ` ${plural(after.length, "scheduled post is", "scheduled posts are")} set after that and will fail unless you reconnect.`
      : " Reconnect to keep posting without a gap.";
    messages.push(text);
  }
  els.tokenBanner.hidden = messages.length === 0;
  els.tokenBannerText.textContent = messages.join(" ");
}

async function loadAccounts() {
  try {
    const { body } = await api("/api/accounts");
    state.accounts = body.accounts;
  } catch (err) {
    state.accounts = [];
    showNotice(err.message, { error: true });
  }
  renderAccounts();
}

/* ---------- posts ---------- */

function describeTime(post) {
  if (post.status === "published" && post.publishedAt) return `Published ${formatDate(post.publishedAt)}`;
  if (post.status === "scheduled" && post.attempts > 0 && post.nextAttemptAt) {
    return `Retry ${post.attempts + 1} of ${post.maxAttempts} at ${formatDate(post.nextAttemptAt)}`;
  }
  if (post.status === "processing") return "Sending to LinkedIn now";
  if (post.status === "cancelled") return `Was set for ${formatDate(post.scheduledAt)}`;
  return `For ${formatDate(post.scheduledAt)}`;
}

function renderAttempts(container, attempts) {
  if (attempts.length === 0) {
    container.replaceChildren(el("p", { className: "muted", text: "No attempts yet." }));
    return;
  }
  const outcomeText = { published: "Published", retry: "Temporary error, retried", failed: "Failed" };
  container.replaceChildren(
    el(
      "ol",
      { className: "attempts" },
      attempts.map((a) =>
        el("li", {
          text:
            `${formatDate(a.startedAt)}: ${outcomeText[a.outcome] || a.outcome}` +
            (a.httpStatus ? ` (HTTP ${a.httpStatus})` : "") +
            (a.errorMessage && a.outcome !== "published" ? ` - ${a.errorMessage}` : ""),
        }),
      ),
    ),
  );
}

function renderStats(post) {
  const data = state.stats.get(post.id);
  if (!data) return null;
  if (data.loading) return el("p", { className: "post-stats muted", text: "Loading likes and comments…" });
  if (data.error) return el("p", { className: "post-stats", text: data.error });
  if (!data.available) return el("p", { className: "post-stats", text: data.reason });

  const s = data.stats;
  const parts = [plural(s.reactions, "reaction", "reactions"), plural(s.comments, "comment", "comments")];
  if (s.reshares !== null) parts.push(plural(s.reshares, "repost", "reposts"));
  return el("p", { className: "post-stats" }, [el("strong", { text: parts.join(", ") })]);
}

function postActions(post) {
  const actions = [];
  if (post.status === "scheduled") {
    actions.push(
      button("Edit", "btn-outline", () => startEditing(post)),
      button("Cancel post", "btn-text", (b) => cancelPost(post, b)),
      button("Delete", "btn-text", (b) => deletePost(post, b)),
    );
  } else if (post.status === "cancelled") {
    actions.push(
      button("Edit and reschedule", "btn-outline", () => startEditing(post)),
      button("Delete", "btn-text", (b) => deletePost(post, b)),
    );
  } else if (post.status === "failed") {
    actions.push(
      button("Try again", "btn-outline", (b) => retryPost(post, b)),
      button("Delete", "btn-text", (b) => deletePost(post, b)),
    );
  } else if (post.status === "published" && post.linkedinPostUrn) {
    const statsShown = state.stats.has(post.id) && !state.stats.get(post.id).loading;
    actions.push(
      el("a", {
        className: "btn btn-outline",
        href: `https://www.linkedin.com/feed/update/${encodeURIComponent(post.linkedinPostUrn)}/`,
        target: "_blank",
        rel: "noopener",
        text: "View on LinkedIn",
      }),
      button(statsShown ? "Refresh likes and comments" : "Show likes and comments", "btn-text", () => loadStats(post)),
    );
  }
  return actions.length ? el("div", { className: "post-actions" }, actions) : null;
}

function renderPost(post) {
  const item = el("li", { className: "post" });
  if (state.editing && state.editing.id === post.id) item.classList.add("is-editing");

  item.append(
    el("div", { className: "post-top" }, [
      el("span", { className: `mark mark-${post.status}`, "aria-hidden": "true" }),
      el("span", { className: "post-status", text: STATUS_LABELS[post.status] || post.status }),
      el("span", { className: "post-time", text: describeTime(post) }),
    ]),
    el("p", { className: "post-text", text: post.content }),
  );

  if (post.media && post.media.length) {
    item.append(el("p", { className: "post-media", text: describeMedia(post.media) }));
  }

  if (post.lastError && (post.status === "failed" || post.status === "scheduled")) {
    const prefix = post.status === "failed" ? "" : "Last attempt: ";
    item.append(el("p", { className: "post-error", text: prefix + post.lastError }));
  }

  const stats = post.status === "published" ? renderStats(post) : null;
  if (stats) item.append(stats);

  const actions = postActions(post);
  if (actions) item.append(actions);

  if (post.attempts > 0) {
    const body = el("div", {}, [el("p", { className: "muted", text: "Loading…" })]);
    const details = el("details", {}, [el("summary", { text: `Attempt history (${post.attempts})` }), body]);
    details.addEventListener("toggle", async () => {
      if (!details.open) {
        state.openDetails.delete(post.id);
        return;
      }
      state.openDetails.add(post.id);
      try {
        const { body: data } = await api(`/api/posts/${post.id}`);
        renderAttempts(body, data.attempts);
      } catch (err) {
        body.replaceChildren(el("p", { text: err.message }));
      }
    });
    if (state.openDetails.has(post.id)) details.open = true;
    item.append(details);
  }

  return item;
}

async function afterChange(message) {
  if (message) showNotice(message);
  state.lastPostsJson = "";
  await loadPosts();
}

async function retryPost(post, btn) {
  if (
    post.outcomeUnknown &&
    !window.confirm(
      "LinkedIn may already have published this post.\n\n" +
        "Check your LinkedIn feed first. If it's not there, press OK to try again.",
    )
  ) {
    return;
  }
  hideNotice();
  btn.disabled = true;
  btn.textContent = "Trying again…";
  try {
    await api(`/api/posts/${post.id}/retry`, {
      method: "POST",
      body: JSON.stringify({ confirmOutcomeUnknown: post.outcomeUnknown }),
    });
    await afterChange("Trying again now. The status below will update in a few seconds.");
  } catch (err) {
    showNotice(err.message, { error: true });
    btn.disabled = false;
    btn.textContent = "Try again";
  }
}

async function cancelPost(post, btn) {
  if (!window.confirm("Cancel this post? It won't be published. You can edit and reschedule it later.")) return;
  hideNotice();
  btn.disabled = true;
  try {
    await api(`/api/posts/${post.id}/cancel`, { method: "POST" });
    if (state.editing && state.editing.id === post.id) stopEditing();
    await afterChange("Post cancelled. It won't be published.");
  } catch (err) {
    showNotice(err.message, { error: true });
    btn.disabled = false;
    state.lastPostsJson = "";
    await loadPosts({ quiet: true });
  }
}

async function deletePost(post, btn) {
  const what = { scheduled: "scheduled post", cancelled: "cancelled post", failed: "failed post" }[post.status] || "post";
  const extra = post.status === "scheduled" ? " It won't be published." : "";
  if (!window.confirm(`Delete this ${what}?${extra} This can't be undone.`)) return;
  hideNotice();
  btn.disabled = true;
  try {
    await api(`/api/posts/${post.id}`, { method: "DELETE" });
    if (state.editing && state.editing.id === post.id) stopEditing();
    state.stats.delete(post.id);
    await afterChange("Post deleted.");
  } catch (err) {
    showNotice(err.message, { error: true });
    btn.disabled = false;
    state.lastPostsJson = "";
    await loadPosts({ quiet: true });
  }
}

async function clearFailedPosts() {
  const count = state.posts.filter((p) => p.status === "failed").length;
  if (count === 0) return;
  if (!window.confirm(`Delete ${plural(count, "failed post", "failed posts")}? This can't be undone.`)) return;
  hideNotice();
  els.clearFailed.disabled = true;
  try {
    const { body } = await api("/api/posts?status=failed", { method: "DELETE" });
    await afterChange(`Deleted ${plural(body.deleted, "failed post", "failed posts")}.`);
  } catch (err) {
    showNotice(err.message, { error: true });
  } finally {
    els.clearFailed.disabled = false;
  }
}

async function loadStats(post) {
  state.stats.set(post.id, { loading: true });
  renderPosts();
  try {
    const { body } = await api(`/api/posts/${post.id}/stats`);
    state.stats.set(post.id, body);
  } catch (err) {
    state.stats.set(post.id, { error: err.message });
  }
  renderPosts();
}

function renderPosts() {
  els.list.replaceChildren(...state.posts.map(renderPost));
  const failedCount = state.posts.filter((p) => p.status === "failed").length;
  els.clearFailed.hidden = failedCount === 0;
  els.clearFailed.textContent = `Clear failed (${failedCount})`;
  els.empty.hidden = state.posts.length > 0;
  els.list.hidden = state.posts.length === 0;
  renderTokenBanner();
}

async function loadPosts({ quiet = false } = {}) {
  try {
    const { body } = await api("/api/posts");
    const json = JSON.stringify(body.posts);
    if (json === state.lastPostsJson) return; // nothing changed; keep the DOM as is
    state.lastPostsJson = json;
    state.posts = body.posts;

    // The post being edited was picked up by the worker (or removed): stop editing it.
    if (state.editing) {
      const current = state.posts.find((p) => p.id === state.editing.id);
      if (!current || (current.status !== "scheduled" && current.status !== "cancelled")) {
        stopEditing();
        showNotice("That post can't be edited any more: it's being published or was removed.", { error: true });
      }
    }
    renderPosts();
  } catch (err) {
    if (!quiet) showNotice(err.message, { error: true });
  }
}

/* ---------- photos / video ---------- */

/** Returns an error message for the picked set of files, or "". Same rules as the server. */
function checkFiles(files) {
  if (files.length === 0) return "";
  const videos = files.filter((f) => f.kind === "video").length;
  if (videos > 0 && files.length > 1) return "A post can have one video, or up to 20 photos, but not both.";
  if (files.length > MAX_PHOTOS) return `A post can have at most ${MAX_PHOTOS} photos.`;
  const total = files.reduce((sum, f) => sum + f.file.size, 0);
  if (total > MAX_TOTAL) return `These files add up to ${formatSize(total)}. The limit is 50 MB in total.`;
  return "";
}

function renderFiles() {
  els.mediaGrid.replaceChildren(
    ...state.files.map((entry, index) => {
      const preview =
        entry.kind === "video"
          ? el("video", { src: entry.url, controls: true, muted: true, preload: "metadata" })
          : el("img", { src: entry.url, alt: `Photo ${index + 1}: ${entry.file.name}` });
      const remove = button("Remove", "btn-text", () => removeFile(index));
      remove.setAttribute("aria-label", `Remove ${entry.file.name}`);
      return el("li", { className: entry.kind === "video" ? "media-item is-video" : "media-item" }, [
        el("div", { className: "media-thumb" }, [preview]),
        el("div", { className: "media-info" }, [el("span", { text: formatSize(entry.file.size) }), remove]),
      ]);
    }),
  );
  els.mediaGrid.hidden = state.files.length === 0;
  renderCurrentMedia();
}

function removeFile(index) {
  const [gone] = state.files.splice(index, 1);
  if (gone) URL.revokeObjectURL(gone.url);
  setFieldError(els.media, els.mediaError, checkFiles(state.files));
  formChanged();
  renderFiles();
  els.media.focus();
}

function clearFiles() {
  for (const entry of state.files) URL.revokeObjectURL(entry.url);
  state.files = [];
  els.media.value = "";
  setFieldError(els.media, els.mediaError, "");
  renderFiles();
}

/** Adds the picked files to the ones already chosen, so photos can be picked in several goes. */
function onMediaChange() {
  formChanged();
  setFieldError(els.media, els.mediaError, "");
  const picked = Array.from(els.media.files);
  els.media.value = ""; // so picking the same file again still fires "change"

  for (const file of picked) {
    const rule = MEDIA_RULES[file.type];
    if (!rule) {
      setFieldError(els.media, els.mediaError, `${file.name}: use JPG, PNG or GIF photos, or an MP4 video.`);
      continue;
    }
    if (file.size > rule.max) {
      setFieldError(
        els.media,
        els.mediaError,
        `${file.name} is ${formatSize(file.size)}. The limit for a ${rule.kind} is ${formatSize(rule.max)}.`,
      );
      continue;
    }
    const next = [...state.files, { file, kind: rule.kind, url: "" }];
    const problem = checkFiles(next);
    if (problem) {
      setFieldError(els.media, els.mediaError, problem);
      continue;
    }
    next[next.length - 1].url = URL.createObjectURL(file);
    state.files = next;
  }
  renderFiles();
}

/** While editing: the files the post already has (kept unless replaced or removed). */
function renderCurrentMedia() {
  const media = state.editing ? state.editing.media || [] : [];
  const show = media.length > 0 && !state.removeCurrentMedia && state.files.length === 0;
  els.currentMedia.hidden = !show;
  if (show) els.currentMediaText.textContent = `Keeping ${describeMedia(media)}. Pick new files to replace them.`;
}

/* ---------- editing ---------- */

function startEditing(post) {
  hideNotice();
  clearFiles();
  state.editing = post;
  state.removeCurrentMedia = false;
  els.content.value = post.content;
  const when = new Date(post.scheduledAt);
  els.time.value = toLocalInputValue(when.getTime() > Date.now() ? when : new Date(Date.now() + 60 * 60 * 1000));
  updateCharCount();
  setFieldError(els.content, els.contentError, "");
  setFieldError(els.time, els.timeError, "");

  const rescheduling = post.status === "cancelled";
  els.composeHeading.textContent = rescheduling ? "Edit and reschedule" : "Edit scheduled post";
  els.editHint.textContent = rescheduling
    ? "This post was cancelled. Saving puts it back in the queue."
    : `Editing the post set for ${formatDate(post.scheduledAt)}.`;
  els.editHint.hidden = false;
  els.cancelEdit.hidden = false;
  els.accountField.hidden = true;
  setSubmitting(false);
  renderCurrentMedia();
  renderPosts();
  els.form.scrollIntoView({ behavior: "smooth", block: "start" });
  els.content.focus({ preventScroll: true });
}

function stopEditing() {
  state.editing = null;
  state.removeCurrentMedia = false;
  els.composeHeading.textContent = "Schedule a LinkedIn post";
  els.editHint.hidden = true;
  els.cancelEdit.hidden = true;
  els.content.value = "";
  els.time.value = "";
  clearFiles();
  updateCharCount();
  resetTimeInput();
  formChanged();
  setSubmitting(false);
  renderAccounts();
  renderPosts();
}

/* ---------- AI writing help ---------- */

async function toggleAi() {
  const open = els.aiPanel.hidden;
  els.aiPanel.hidden = !open;
  els.aiToggle.setAttribute("aria-expanded", String(open));
  if (!open || state.aiConfigured !== null) return;

  try {
    const { body } = await api("/api/ai/status");
    state.aiConfigured = body.configured;
  } catch {
    state.aiConfigured = null;
  }
  renderAiSetup();
}

function renderAiSetup() {
  const off = state.aiConfigured === false;
  els.aiMessage.hidden = !off;
  if (off) {
    els.aiMessage.textContent =
      "AI writing isn't set up yet: no API key has been added. To turn it on, add ANTHROPIC_API_KEY " +
      "to the server's environment variables (on Render: Environment), then restart the server.";
  }
  for (const b of els.aiActions.querySelectorAll("button")) b.disabled = off || state.aiBusy;
}

async function runAi(action, btn) {
  const text = els.content.value.trim();
  if (!text) {
    els.aiStatus.textContent = "Write a draft first, then pick what to improve.";
    els.content.focus();
    return;
  }
  state.aiBusy = true;
  renderAiSetup();
  els.aiResults.replaceChildren();
  els.aiStatus.textContent = `Working on it: ${btn.textContent.toLowerCase()}…`;
  try {
    const { body } = await api("/api/ai/assist", { method: "POST", body: JSON.stringify({ action, text }) });
    els.aiStatus.textContent =
      body.suggestions.length === 1 ? "Suggestion:" : `${body.suggestions.length} suggestions. Pick one to use it:`;
    els.aiResults.replaceChildren(
      ...body.suggestions.map((s) =>
        el("li", { className: "ai-result" }, [
          el("p", { className: "ai-text", text: s }),
          button("Use this", "btn-outline", () => useSuggestion(s)),
        ]),
      ),
    );
  } catch (err) {
    if (err.code === "ai_not_configured") state.aiConfigured = false;
    els.aiStatus.textContent = err.code === "ai_not_configured" ? "" : err.message;
  } finally {
    state.aiBusy = false;
    renderAiSetup();
  }
}

function useSuggestion(text) {
  els.content.value = text.slice(0, 3000);
  updateCharCount();
  formChanged();
  els.aiResults.replaceChildren();
  els.aiStatus.textContent = "Added to the post. You can still edit it.";
  els.content.focus();
}

/* ---------- form ---------- */

function updateCharCount() {
  els.charCount.textContent = `${els.content.value.length} / 3000`;
}

function resetTimeInput() {
  const now = new Date();
  els.time.min = toLocalInputValue(now);
  if (!els.time.value) {
    const inAnHour = new Date(now.getTime() + 60 * 60 * 1000);
    inAnHour.setMinutes(Math.ceil(inAnHour.getMinutes() / 5) * 5, 0, 0);
    els.time.value = toLocalInputValue(inAnHour);
  }
}

function validate() {
  let ok = true;
  const content = els.content.value.trim();
  if (!content) {
    setFieldError(els.content, els.contentError, "Write something to post.");
    ok = false;
  } else {
    setFieldError(els.content, els.contentError, "");
  }

  const when = els.time.value ? new Date(els.time.value) : null;
  if (!when || Number.isNaN(when.getTime())) {
    setFieldError(els.time, els.timeError, "Pick a date and time.");
    ok = false;
  } else if (when.getTime() <= Date.now()) {
    setFieldError(els.time, els.timeError, "Pick a time in the future.");
    ok = false;
  } else {
    setFieldError(els.time, els.timeError, "");
  }

  const fileProblem = checkFiles(state.files);
  if (fileProblem) {
    setFieldError(els.media, els.mediaError, fileProblem);
    ok = false;
  }
  return ok ? { content, when } : null;
}

function submitLabel() {
  if (!state.editing) return "Schedule post";
  return state.editing.status === "cancelled" ? "Reschedule post" : "Save changes";
}

function setSubmitting(on) {
  state.submitting = on;
  els.submit.disabled = on || usableAccounts().length === 0;
  els.submit.textContent = on ? (state.files.length ? "Uploading…" : "Saving…") : submitLabel();
}

async function onSubmit(event) {
  event.preventDefault();
  if (state.submitting) return;
  hideNotice();
  const values = validate();
  if (!values) return;

  setSubmitting(true);
  try {
    const form = new FormData();
    form.append("content", values.content);
    form.append("scheduledAt", values.when.toISOString());
    for (const entry of state.files) form.append("media", entry.file);

    if (state.editing) {
      if (state.removeCurrentMedia && state.files.length === 0) form.append("removeMedia", "true");
      const { body } = await api(`/api/posts/${state.editing.id}`, { method: "PATCH", body: form });
      stopEditing();
      await afterChange(`Saved. The post will publish ${formatDate(body.post.scheduledAt)}.`);
      return;
    }

    form.append("accountId", els.account.value);
    const { body } = await api("/api/posts", {
      method: "POST",
      headers: { "Idempotency-Key": state.idempotencyKey },
      body: form,
    });
    els.content.value = "";
    els.time.value = "";
    clearFiles();
    updateCharCount();
    resetTimeInput();
    state.idempotencyKey = newKey();
    await afterChange(
      body.duplicate
        ? "This post was already scheduled. Nothing new was added."
        : `Post scheduled for ${formatDate(body.post.scheduledAt)}.`,
    );
  } catch (err) {
    if (err.details) {
      setFieldError(els.content, els.contentError, err.details.content?.[0] || "");
      setFieldError(els.time, els.timeError, err.details.scheduledAt?.[0] || "");
      if (err.details.media) setFieldError(els.media, els.mediaError, err.message);
    }
    showNotice(err.message, { error: true });
    // Keep the same key: retrying the same post must not create a second one.
  } finally {
    setSubmitting(false);
  }
}

/* ---------- OAuth return ---------- */

function readOAuthResult() {
  const params = new URLSearchParams(window.location.search);
  if (params.has("connected")) {
    showNotice("LinkedIn account connected. You can schedule a post now.");
  } else if (params.has("oauth_error")) {
    showNotice(`LinkedIn connection failed: ${params.get("oauth_error")}`, { error: true });
  }
  if (params.has("connected") || params.has("oauth_error")) {
    history.replaceState(null, "", window.location.pathname);
  }
}

/* ---------- start ---------- */

function init() {
  els.tz.textContent = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  resetTimeInput();
  updateCharCount();
  readOAuthResult();

  els.form.addEventListener("submit", onSubmit);
  els.content.addEventListener("input", () => {
    updateCharCount();
    formChanged();
  });
  els.time.addEventListener("input", formChanged);
  els.account.addEventListener("change", formChanged);
  els.media.addEventListener("change", onMediaChange);
  els.currentMediaRemove.addEventListener("click", () => {
    state.removeCurrentMedia = true;
    renderCurrentMedia();
    els.media.focus();
  });
  els.cancelEdit.addEventListener("click", () => {
    stopEditing();
    hideNotice();
  });
  els.aiToggle.addEventListener("click", toggleAi);
  for (const b of els.aiActions.querySelectorAll("button")) {
    b.addEventListener("click", () => runAi(b.dataset.action, b));
  }
  els.clearFailed.addEventListener("click", clearFailedPosts);
  els.refresh.addEventListener("click", () => afterChange());

  loadAccounts();
  loadPosts();

  // Keep statuses live while the tab is open.
  setInterval(() => {
    if (!document.hidden) loadPosts({ quiet: true });
  }, POLL_MS);
}

init();

"use strict";

const STATUS_LABELS = {
  scheduled: "Scheduled",
  processing: "Publishing",
  published: "Published",
  failed: "Failed",
};
const POLL_MS = 5000;
const MEDIA_RULES = {
  "image/jpeg": { kind: "photo", max: 8 * 1024 * 1024 },
  "image/png": { kind: "photo", max: 8 * 1024 * 1024 },
  "image/gif": { kind: "photo", max: 8 * 1024 * 1024 },
  "video/mp4": { kind: "video", max: 50 * 1024 * 1024 },
};

const $ = (id) => document.getElementById(id);
const els = {
  accountArea: $("account-area"),
  notice: $("notice"),
  connectHint: $("connect-hint"),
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
  mediaPreview: $("media-preview"),
  mediaPreviewBox: $("media-preview-box"),
  mediaName: $("media-name"),
  mediaRemove: $("media-remove"),
  mediaError: $("media-error"),
  submit: $("submit-btn"),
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
  mediaFile: null,
  mediaUrl: null,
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
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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

/* ---------- accounts ---------- */

function usableAccounts() {
  return state.accounts.filter((a) => !a.tokenExpired);
}

function renderAccounts() {
  const area = els.accountArea;
  area.replaceChildren();

  const connectBtn = (label) =>
    el("a", { className: "btn btn-outline", href: "/auth/linkedin", text: label });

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
  els.accountField.hidden = usable.length < 2;

  const canPost = usable.length > 0;
  els.connectHint.hidden = canPost;
  for (const input of [els.content, els.time, els.account, els.media]) input.disabled = !canPost;
  els.submit.disabled = !canPost || state.submitting;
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

function renderPost(post) {
  const item = el("li", { className: "post" });

  item.append(
    el("div", { className: "post-top" }, [
      el("span", { className: `mark mark-${post.status}`, "aria-hidden": "true" }),
      el("span", { className: "post-status", text: STATUS_LABELS[post.status] || post.status }),
      el("span", { className: "post-time", text: describeTime(post) }),
    ]),
    el("p", { className: "post-text", text: post.content }),
  );

  if (post.media) {
    const kind = post.media.mediaType === "video" ? "Video" : "Photo";
    item.append(
      el("p", {
        className: "post-media",
        text: `${kind}: ${post.media.fileName} (${formatSize(post.media.sizeBytes)})`,
      }),
    );
  }

  if (post.lastError && (post.status === "failed" || post.status === "scheduled")) {
    const prefix = post.status === "failed" ? "" : "Last attempt: ";
    item.append(el("p", { className: "post-error", text: prefix + post.lastError }));
  }

  if (post.status === "failed") {
    const retryBtn = el("button", { type: "button", className: "btn btn-outline post-retry", text: "Try again" });
    retryBtn.addEventListener("click", () => retryPost(post, retryBtn));
    const deleteBtn = el("button", { type: "button", className: "btn btn-text", text: "Delete" });
    deleteBtn.addEventListener("click", () => deletePost(post, deleteBtn));
    item.append(el("div", { className: "post-actions" }, [retryBtn, deleteBtn]));
  }

  if (post.status === "published" && post.linkedinPostUrn) {
    item.append(
      el("p", { className: "post-meta" }, [
        el("a", {
          href: `https://www.linkedin.com/feed/update/${encodeURIComponent(post.linkedinPostUrn)}/`,
          target: "_blank",
          rel: "noopener",
          text: "View on LinkedIn",
        }),
      ]),
    );
  }

  if (post.attempts > 0) {
    const body = el("div", {}, [el("p", { className: "muted", text: "Loading…" })]);
    const details = el("details", {}, [
      el("summary", { text: `Attempt history (${post.attempts})` }),
      body,
    ]);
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

async function retryPost(post, button) {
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
  button.disabled = true;
  button.textContent = "Trying again…";
  try {
    await api(`/api/posts/${post.id}/retry`, {
      method: "POST",
      body: JSON.stringify({ confirmOutcomeUnknown: post.outcomeUnknown }),
    });
    showNotice("Trying again now. The status below will update in a few seconds.");
    state.lastPostsJson = "";
    await loadPosts();
  } catch (err) {
    showNotice(err.message, { error: true });
    button.disabled = false;
    button.textContent = "Try again";
  }
}

async function deletePost(post, button) {
  if (!window.confirm("Delete this failed post? This can't be undone.")) return;
  hideNotice();
  button.disabled = true;
  try {
    await api(`/api/posts/${post.id}`, { method: "DELETE" });
    showNotice("Post deleted.");
    state.lastPostsJson = "";
    await loadPosts();
  } catch (err) {
    showNotice(err.message, { error: true });
    button.disabled = false;
  }
}

async function clearFailedPosts() {
  const count = state.posts.filter((p) => p.status === "failed").length;
  if (count === 0) return;
  const noun = count === 1 ? "failed post" : "failed posts";
  if (!window.confirm(`Delete ${count} ${noun}? This can't be undone.`)) return;
  hideNotice();
  els.clearFailed.disabled = true;
  try {
    const { body } = await api("/api/posts?status=failed", { method: "DELETE" });
    showNotice(`Deleted ${body.deleted} ${body.deleted === 1 ? "failed post" : "failed posts"}.`);
    state.lastPostsJson = "";
    await loadPosts();
  } catch (err) {
    showNotice(err.message, { error: true });
  } finally {
    els.clearFailed.disabled = false;
  }
}

function renderPosts() {
  els.list.replaceChildren(...state.posts.map(renderPost));
  const failedCount = state.posts.filter((p) => p.status === "failed").length;
  els.clearFailed.hidden = failedCount === 0;
  els.clearFailed.textContent = `Clear failed (${failedCount})`;
  els.empty.hidden = state.posts.length > 0;
  els.list.hidden = state.posts.length === 0;
}

async function loadPosts({ quiet = false } = {}) {
  try {
    const { body } = await api("/api/posts");
    const json = JSON.stringify(body.posts);
    if (json === state.lastPostsJson) return; // nothing changed; keep the DOM as is
    state.lastPostsJson = json;
    state.posts = body.posts;
    renderPosts();
  } catch (err) {
    if (!quiet) showNotice(err.message, { error: true });
  }
}

/* ---------- photo / video ---------- */

function clearMedia() {
  if (state.mediaUrl) URL.revokeObjectURL(state.mediaUrl);
  state.mediaFile = null;
  state.mediaUrl = null;
  els.media.value = "";
  els.mediaPreviewBox.replaceChildren();
  els.mediaPreview.hidden = true;
}

function onMediaChange() {
  state.idempotencyKey = newKey();
  setFieldError(els.media, els.mediaError, "");
  const file = els.media.files[0];
  if (!file) {
    clearMedia();
    return;
  }
  const rule = MEDIA_RULES[file.type];
  if (!rule) {
    clearMedia();
    setFieldError(els.media, els.mediaError, "Use a JPG, PNG or GIF photo, or an MP4 video.");
    return;
  }
  if (file.size > rule.max) {
    clearMedia();
    setFieldError(
      els.media,
      els.mediaError,
      `This ${rule.kind} is ${formatSize(file.size)}. The limit is ${formatSize(rule.max)}.`,
    );
    return;
  }

  if (state.mediaUrl) URL.revokeObjectURL(state.mediaUrl);
  state.mediaFile = file;
  state.mediaUrl = URL.createObjectURL(file);
  const preview =
    rule.kind === "video"
      ? el("video", { src: state.mediaUrl, controls: true, muted: true, preload: "metadata" })
      : el("img", { src: state.mediaUrl, alt: "Preview of the photo to post" });
  els.mediaPreviewBox.replaceChildren(preview);
  els.mediaName.textContent = `${file.name} (${formatSize(file.size)})`;
  els.mediaPreview.hidden = false;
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
  return ok ? { content, when } : null;
}

function setSubmitting(on) {
  state.submitting = on;
  els.submit.disabled = on || usableAccounts().length === 0;
  els.submit.textContent = on ? (state.mediaFile ? "Uploading…" : "Scheduling…") : "Schedule post";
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
    form.append("accountId", els.account.value);
    form.append("content", values.content);
    form.append("scheduledAt", values.when.toISOString());
    if (state.mediaFile) form.append("media", state.mediaFile);

    const { body } = await api("/api/posts", {
      method: "POST",
      headers: { "Idempotency-Key": state.idempotencyKey },
      body: form,
    });
    showNotice(
      body.duplicate
        ? "This post was already scheduled. Nothing new was added."
        : `Post scheduled for ${formatDate(body.post.scheduledAt)}.`,
    );
    els.content.value = "";
    els.time.value = "";
    clearMedia();
    updateCharCount();
    resetTimeInput();
    state.idempotencyKey = newKey();
    await loadPosts();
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
    state.idempotencyKey = newKey();
  });
  els.time.addEventListener("input", () => {
    state.idempotencyKey = newKey();
  });
  els.media.addEventListener("change", onMediaChange);
  els.mediaRemove.addEventListener("click", () => {
    clearMedia();
    state.idempotencyKey = newKey();
    els.media.focus();
  });
  els.account.addEventListener("change", () => {
    state.idempotencyKey = newKey();
  });
  els.clearFailed.addEventListener("click", clearFailedPosts);
  els.refresh.addEventListener("click", () => {
    state.lastPostsJson = "";
    loadPosts();
  });

  loadAccounts();
  loadPosts();

  // Keep statuses live while the tab is open.
  setInterval(() => {
    if (!document.hidden) loadPosts({ quiet: true });
  }, POLL_MS);
}

init();

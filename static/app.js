const $ = (id) => document.getElementById(id);
const channels = [];
let current = "general";
let name =
  localStorage.getItem("baud-name") ||
  `guest${Math.floor(100 + Math.random() * 900)}`;
let senderId = localStorage.getItem("baud-sender-id");
if (!senderId) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  senderId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  localStorage.setItem("baud-sender-id", senderId);
}
let latestNames = {};
let histories = {};
// Invalidates history requests after reconnecting.
let generation = 0;
let replyingTo = null;
let selectedMessage = null;
const unread = {};
let newBelow = 0;
function addChannel(channel) {
  if (channels.includes(channel)) return;
  channels.push(channel);
  unread[channel] = 0;
  const button = document.createElement("button");
  button.className = "channel";
  button.dataset.channel = channel;
  button.textContent = `# ${channel}`;
  button.classList.toggle("active", channel === current);
  if (channel === current) button.setAttribute("aria-current", "true");
  button.addEventListener("click", () => selectChannel(channel));
  $("channels").append(button);
}
async function refreshChannels() {
  try {
    const response = await fetch("/channels");
    if (!response.ok) throw new Error();
    for (const channel of await response.json()) addChannel(channel);
  } catch (_) { feedback("Could not load channels. Reconnecting…"); }
}
$("create-channel").addEventListener("click", () => {
  $("channel-error").hidden = true;
  $("channel-form").reset();
  $("channel-dialog").showModal();
  $("new-channel-name").focus();
});
$("channel-dialog").addEventListener("close", () => { $("admin-password").value = ""; });
$("cancel-channel").addEventListener("click", () => $("channel-dialog").close());
$("channel-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const button = e.submitter;
  button.disabled = true;
  try {
    const response = await fetch("/channels", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: $("new-channel-name").value, password: $("admin-password").value }) });
    if (!response.ok) {
      const messages = { 400: "Use 1–32 lowercase letters, numbers, or hyphens; start and end with a letter or number.", 401: "Incorrect administrator password.", 503: "Channel creation is disabled. Restart the server with BAUD_ADMIN_PASSWORD set.", 409: "That channel already exists." };
      throw new Error(messages[response.status] || "Could not create channel. Try again.");
    }
    const channel = $("new-channel-name").value.trim();
    addChannel(channel);
    $("channel-dialog").close();
    $("admin-password").value = "";
    selectChannel(channel);
    $("message-input").focus();
  } catch (err) { $("channel-error").textContent = err.message; $("channel-error").hidden = false; }
  finally { button.disabled = false; }
});
function atLatest() {
  const box = $("messages");
  return box.scrollHeight - box.scrollTop - box.clientHeight < 80;
}
function updateUnread() {
  document.querySelectorAll(".channel").forEach((el) => {
    const count = unread[el.dataset.channel];
    let badge = el.querySelector(".unread-count");
    if (count) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "unread-count";
        badge.setAttribute("aria-hidden", "true");
        el.append(badge);
      }
      badge.textContent = count > 99 ? "99+" : count;
      el.setAttribute(
        "aria-label",
        `# ${el.dataset.channel}, ${count} unread ${count === 1 ? "message" : "messages"}`,
      );
    } else {
      badge?.remove();
      el.removeAttribute("aria-label");
    }
  });
}
function updateLatest() {
  const button = $("jump-latest");
  const bottom = atLatest();
  if (bottom) newBelow = 0;
  button.hidden = bottom;
  button.textContent = newBelow
    ? `↓ ${newBelow} NEW ${newBelow === 1 ? "MESSAGE" : "MESSAGES"}`
    : "↓ LATEST";
}
function jumpToLatest() {
  $("messages").scrollTop = $("messages").scrollHeight;
  updateLatest();
}
$("jump-latest").addEventListener("click", jumpToLatest);
function history(channel) {
  return (histories[channel] ||= {
    messages: [],
    cursor: null,
    hasMore: true,
    loading: false,
    loaded: false,
    error: false,
  });
}
function compareMessages(a, b) {
  return a.time - b.time || a.id - b.id;
}
let socket;
let reconnectTimer;
$("my-name").textContent = name;
const shortcutModifier = /Mac|iPhone|iPad|iPod/.test(navigator.platform)
  ? "Option"
  : "Alt";
document.querySelectorAll("[data-shortcut]").forEach((el) => {
  el.textContent = `${shortcutModifier}+${el.dataset.shortcut}`;
});
function connect() {
  feedback("Connecting…");
  socket = new WebSocket(
    `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
  );
  socket.addEventListener("open", () => {
    refreshChannels();
    generation++;
    histories = {};
    latestNames = {};
    renderMessages();
    loadOlder(current, true);
    socket.send(JSON.stringify({ kind: "nick", sender_id: senderId, name }));
    feedback("");
  });
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(data);
    if (event.kind === "channel") addChannel(event.channel);
    if (event.kind === "nick") {
      latestNames[event.sender_id] = event.name;
      for (const h of Object.values(histories))
        for (const msg of h.messages) {
          if (msg.sender_id === event.sender_id) msg.name = event.name;
          if (msg.reply?.sender_id === event.sender_id)
            msg.reply.name = event.name;
        }
      if (event.sender_id === senderId) {
        name = event.name;
        localStorage.setItem("baud-name", name);
        $("my-name").textContent = name;
      }
      renderMessages();
    }
    if (event.kind === "presence") $("online-count").textContent = event.online;
    if (
      (event.kind === "presence" || event.kind === "nick") &&
      $("users-dialog").open
    )
      refreshUsers();
    if (event.kind === "message") {
      const h = history(event.channel);
      if (h.messages.some((m) => m.id === event.id)) return;
      const atBottom = atLatest();
      h.messages.push(event);
      h.messages.sort(compareMessages);
      if (event.channel === current) {
        if (!atBottom && event.sender_id !== senderId) newBelow++;
        renderMessages(atBottom ? "bottom" : "keep");
      } else if (
        event.sender_id !== senderId &&
        channels.includes(event.channel)
      ) {
        unread[event.channel]++;
        updateUnread();
      }
    }
  });
  socket.addEventListener("close", () => {
    feedback("Connection lost. Reconnecting…");
    $("online-count").textContent = "—";
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 2000);
  });
}
async function loadOlder(channel, initial = false) {
  const h = history(channel);
  if (h.loading || !h.hasMore) return;
  h.loading = true;
  h.error = false;
  const token = generation;
  const before = h.cursor === null ? "" : `&before=${h.cursor}`;
  try {
    const response = await fetch(
      `/messages?channel=${encodeURIComponent(channel)}${before}`,
    );
    if (!response.ok) throw new Error("History request failed");
    const batch = await response.json();
    if (token !== generation) return;
    for (const msg of batch) {
      if (latestNames[msg.sender_id]) msg.name = latestNames[msg.sender_id];
      if (msg.reply && latestNames[msg.reply.sender_id])
        msg.reply.name = latestNames[msg.reply.sender_id];
    }
    // Live messages may overlap the fetched page.
    const ids = new Set(h.messages.map((m) => m.id));
    h.messages = [...batch.filter((m) => !ids.has(m.id)), ...h.messages].sort(
      compareMessages,
    );
    if (batch.length) h.cursor = batch[0].id;
    h.hasMore = batch.length === 50;
    h.loaded = true;
    if (current === channel) renderMessages(initial ? "bottom" : "prepend");
  } catch (_) {
    if (token === generation) {
      h.error = true;
      if (current === channel) renderMessages("keep");
    }
  } finally {
    h.loading = false;
    if (
      !jumping &&
      token === generation &&
      current === channel &&
      h.loaded &&
      h.hasMore &&
      !h.error &&
      $("messages").scrollHeight <= $("messages").clientHeight
    )
      loadOlder(channel);
  }
}
function renderMessages(mode = "keep") {
  const box = $("messages");
  const oldHeight = box.scrollHeight;
  const oldTop = box.scrollTop;
  const focusedRow = document.activeElement.closest?.(".message");
  const focusedId = focusedRow?.dataset.messageId;
  const focusedClass = focusedRow && document.activeElement.className;
  box.replaceChildren();
  const h = history(current);
  const visible = h.messages;
  if (h.error) {
    const retry = document.createElement("button");
    retry.className = "history-retry";
    retry.textContent = "Could not load messages. Retry";
    retry.onclick = () => loadOlder(current, !h.loaded);
    box.append(retry);
  }
  if (!visible.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No messages yet.";
    if (!h.error && h.loaded) box.append(empty);
    updateLatest();
    return;
  }
  let previousDay = "";
  for (const msg of visible) {
    const date = new Date(msg.time * 1000);
    const day = date.toDateString();
    if (day !== previousDay) {
      const divider = document.createElement("div");
      divider.className = "date-divider";
      divider.textContent = date
        .toLocaleDateString(undefined, {
          weekday: "long",
          day: "numeric",
          month: "long",
          year: "numeric",
        })
        .toUpperCase();
      box.append(divider);
      previousDay = day;
    }
    const row = document.createElement("div");
    row.className = "message";
    row.dataset.messageId = msg.id;
    row.tabIndex = -1;
    row.setAttribute("role", "group");
    row.setAttribute(
      "aria-label",
      `${msg.name}: ${msg.text}. ${msg.reply ? "Reply available. " : ""}Press R to reply${msg.sender_id ? ", P for profile" : ""}.`,
    );
    const author = document.createElement(msg.sender_id ? "button" : "div");
    author.className = "message-name";
    author.textContent = msg.name;
    if (msg.sender_id) {
      author.type = "button";
      author.tabIndex = -1;
      author.setAttribute("aria-label", `View ${msg.name}'s profile`);
      author.onclick = () => openUsers(msg.sender_id);
    }
    const content = document.createElement("div");
    content.className = "message-content";
    if (msg.reply) {
      const quote = document.createElement("button");
      quote.type = "button";
      quote.tabIndex = -1;
      quote.className = "reply-quote";
      quote.textContent = `↳ ${msg.reply.name}: ${msg.reply.text}`;
      quote.setAttribute("aria-label", `Go to message from ${msg.reply.name}`);
      quote.onclick = () => jumpToMessage(msg.reply.id);
      content.append(quote);
    }
    const text = document.createElement("span");
    text.className = "message-text";
    renderMarkdown(text, msg.text);
    const time = document.createElement("time");
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString(undefined, {
      dateStyle: "full",
      timeStyle: "short",
    });
    time.textContent = ` [${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}]`;
    const reply = document.createElement("button");
    reply.type = "button";
    reply.tabIndex = -1;
    reply.className = "reply-action";
    reply.textContent = "REPLY";
    reply.setAttribute("aria-label", `Reply to ${msg.name}`);
    reply.onclick = () => startReply(msg);
    content.append(text, time, reply);
    row.append(author, content);
    box.append(row);
  }
  if (focusedId) {
    const restored = box.querySelector(`[data-message-id="${focusedId}"]`);
    if (restored) {
      const control =
        focusedClass &&
        restored.querySelector(`.${focusedClass.split(" ")[0]}`);
      (control || restored).focus({ preventScroll: true });
    }
  }
  if (mode === "bottom") box.scrollTop = box.scrollHeight;
  // Keep the same messages in view when older history arrives.
  else if (mode === "prepend")
    box.scrollTop = box.scrollHeight - oldHeight + oldTop;
  else box.scrollTop = oldTop;
  updateLatest();
}

// Render the small inline Markdown subset used in chat without interpreting
// user content as HTML. Unsupported syntax remains ordinary text.
function renderMarkdown(container, source) {
  const token = /\[([^\]\n]+)\]\(([^\s)]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|`([^`\n]+)`|\*([^*\n]+)\*|_([^_\n]+)_|\n/g;
  let cursor = 0;
  for (const match of source.matchAll(token)) {
    const index = match.index;
    if (index > cursor) container.append(document.createTextNode(source.slice(cursor, index)));
    if (match[0] === "\n") {
      container.append(document.createElement("br"));
    } else if (match[1] !== undefined) {
      const link = document.createElement("a");
      link.textContent = match[1];
      try {
        const url = new URL(match[2], window.location.href);
        if (["http:", "https:", "mailto:"].includes(url.protocol)) {
          link.href = url.href;
          if (url.protocol !== "mailto:") {
            link.target = "_blank";
            link.rel = "noopener noreferrer";
          }
          container.append(link);
        } else {
          container.append(document.createTextNode(match[0]));
        }
      } catch {
        container.append(document.createTextNode(match[0]));
      }
    } else {
      const element = document.createElement(
        match[3] !== undefined || match[4] !== undefined ? "strong" :
          match[5] !== undefined ? "code" : "em",
      );
      element.textContent = match[3] ?? match[4] ?? match[5] ?? match[6] ?? match[7];
      container.append(element);
    }
    cursor = index + match[0].length;
  }
  if (cursor < source.length) container.append(document.createTextNode(source.slice(cursor)));
}
function selectChannel(channel) {
  if (channel !== current) {
    cancelReply();
    selectedMessage = null;
  }
  current = channel;
  unread[channel] = 0;
  newBelow = 0;
  updateUnread();
  document.querySelectorAll(".channel").forEach((el) => {
    const active = el.dataset.channel === channel;
    el.classList.toggle("active", active);
    if (active) el.setAttribute("aria-current", "true");
    else el.removeAttribute("aria-current");
  });
  $("channel-name").textContent = channel;
  renderMessages("bottom");
  if (!history(channel).loaded) loadOlder(channel, true);
}
$("messages").addEventListener("scroll", () => {
  updateLatest();
  if (
    !jumping &&
    $("messages").scrollTop < 80 &&
    history(current).loaded &&
    !history(current).error
  )
    loadOlder(current);
});
function focusMessage(id) {
  const row = $("messages").querySelector(`[data-message-id="${id}"]`);
  if (!row) return;
  selectedMessage = id;
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: "nearest" });
}
$("messages").addEventListener("keydown", async (e) => {
  if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
  const h = history(current);
  const messages = h.messages;
  if (!messages.length) return;
  const row = e.target.closest(".message");
  const id = row ? Number(row.dataset.messageId) : selectedMessage;
  let index = messages.findIndex((m) => m.id === id);
  if (
    e.key === "ArrowUp" ||
    e.key === "ArrowDown" ||
    e.key === "Home" ||
    e.key === "End"
  ) {
    e.preventDefault();
    if (e.key === "Home") index = 0;
    else if (e.key === "End") index = messages.length - 1;
    else if (index < 0) index = e.key === "ArrowUp" ? messages.length - 1 : 0;
    else if (e.key === "ArrowUp" && index === 0 && h.hasMore && !h.loading) {
      const previousId = messages[0].id;
      const channel = current;
      await loadOlder(channel);
      if (channel !== current) return;
      index =
        history(channel).messages.findIndex((m) => m.id === previousId) - 1;
    } else index += e.key === "ArrowUp" ? -1 : 1;
    const list = history(current).messages;
    focusMessage(list[Math.max(0, Math.min(index, list.length - 1))].id);
    return;
  }
  if (index < 0 || !row) return;
  const message = messages[index];
  if (e.key.toLowerCase() === "r") {
    e.preventDefault();
    startReply(message);
  } else if (e.key.toLowerCase() === "p" && message.sender_id) {
    e.preventDefault();
    openUsers(message.sender_id);
  } else if (e.key === "Enter" && message.reply) {
    e.preventDefault();
    jumpToMessage(message.reply.id);
  }
});
const commands = [
  { value: "/help", detail: "Show commands" },
  { value: "/users", detail: "Browse user profiles" },
  { value: "/nick", detail: "Change handle" },
  { value: "/join", detail: "Switch channel" },
  { value: "/top", detail: "Jump to the first message" },
  { value: "/bottom", detail: "Scroll to newest message" },
];
let suggestions = [];
let selectedSuggestion = 0;
let jumping = false;
function feedback(text) {
  const box = $("command-feedback");
  box.textContent = text;
  box.hidden = !text;
}
function closeMenu() {
  $("command-menu").hidden = true;
  $("message-input").setAttribute("aria-expanded", "false");
  $("message-input").removeAttribute("aria-activedescendant");
  suggestions = [];
}
function updateSuggestions() {
  const input = $("message-input");
  const value = input.value;
  feedback("");
  if (!value.startsWith("/")) {
    closeMenu();
    return;
  }
  const match = value.match(/^\/([^\s]*)(?:\s+(.*))?$/);
  if (!match) {
    closeMenu();
    return;
  }
  const command = match[1].toLowerCase();
  if (match[2] !== undefined) {
    if (command === "join")
      suggestions = channels
        .filter((c) => c.startsWith(match[2].replace(/^#/, "").toLowerCase()))
        .map((c) => ({ value: `/join ${c}`, detail: "Channel" }));
    else if (
      command === "nick" &&
      name.toLowerCase().startsWith(match[2].toLowerCase())
    )
      suggestions = [{ value: `/nick ${name}`, detail: "Current handle" }];
    else suggestions = [];
  } else
    suggestions = commands.filter((c) => c.value.startsWith(`/${command}`));
  selectedSuggestion = 0;
  renderSuggestions();
}
function renderSuggestions() {
  const menu = $("command-menu");
  const input = $("message-input");
  menu.replaceChildren();
  if (!suggestions.length) {
    closeMenu();
    return;
  }
  suggestions.forEach((item, index) => {
    const option = document.createElement("div");
    option.id = `command-option-${index}`;
    option.className = "command-option";
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", String(index === selectedSuggestion));
    const label = document.createElement("span");
    label.textContent = item.value;
    const detail = document.createElement("span");
    detail.className = "command-detail";
    detail.textContent = item.detail;
    option.append(label, detail);
    option.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      chooseSuggestion(index);
    });
    menu.append(option);
  });
  menu.hidden = false;
  input.setAttribute("aria-expanded", "true");
  input.setAttribute(
    "aria-activedescendant",
    `command-option-${selectedSuggestion}`,
  );
}
function chooseSuggestion(index) {
  const item = suggestions[index];
  if (!item) return;
  const input = $("message-input");
  input.value = item.value;
  if (item.value === "/users") {
    input.value = "";
    closeMenu();
    openUsers();
    return;
  }
  if (item.value === "/help") {
    input.value = "";
    closeMenu();
    $("help-dialog").showModal();
    return;
  }
  if (item.value === "/join" || item.value === "/nick") {
    input.value += " ";
    updateSuggestions();
  } else closeMenu();
  input.focus();
}
$("message-input").addEventListener("input", updateSuggestions);
$("message-input").addEventListener("keydown", (e) => {
  if ($("command-menu").hidden || e.isComposing) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    selectedSuggestion =
      (selectedSuggestion +
        (e.key === "ArrowDown" ? 1 : -1) +
        suggestions.length) %
      suggestions.length;
    renderSuggestions();
  } else if (e.key === "Tab" && e.shiftKey) {
    closeMenu();
  } else if (e.key === "Tab" || e.key === "Enter") {
    e.preventDefault();
    chooseSuggestion(selectedSuggestion);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
  }
});
async function jumpToTop() {
  if (jumping) return;
  const channel = current;
  const token = generation;
  const h = history(channel);
  if (h.loading) {
    feedback("Messages are loading. Try /top again shortly.");
    return;
  }
  jumping = true;
  feedback("Loading older messages…");
  try {
    while (current === channel && generation === token && h.hasMore && !h.error)
      await loadOlder(channel);
    if (current === channel && generation === token) {
      if (h.error) feedback("Could not load older messages. Retry /top.");
      else {
        $("messages").scrollTop = 0;
        feedback("");
      }
    }
  } finally {
    jumping = false;
  }
}
function runCommand(text) {
  const [raw, ...args] = text.slice(1).trim().split(/\s+/);
  const command = raw.toLowerCase();
  const value = args.join(" ");
  if (command === "help" && !value) {
    closeMenu();
    $("help-dialog").showModal();
    return true;
  }
  if (command === "users" && !value) {
    openUsers();
    return true;
  }
  if (command === "nick") {
    if (!value) {
      editName();
      return true;
    }
    if (Array.from(value).length > 14) {
      feedback("Handle must be 14 characters or fewer.");
      return false;
    }
    setName(value);
    feedback("");
    return true;
  }
  if (command === "join") {
    const channel = value.replace(/^#/, "").toLowerCase();
    if (!channels.includes(channel)) {
      feedback("Choose a valid channel.");
      return false;
    }
    selectChannel(channel);
    feedback("");
    return true;
  }
  if (command === "top" && !value) {
    jumpToTop();
    return true;
  }
  if (command === "bottom" && !value) {
    jumpToLatest();
    feedback("");
    return true;
  }
  feedback("Unknown command. Type / to see commands.");
  return false;
}
$("compose").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("message-input");
  const text = input.value.trim();
  if (!text) return;
  if (text.startsWith("/")) {
    if (runCommand(text)) {
      input.value = "";
      closeMenu();
    }
    if (
      !$("name-dialog").open &&
      !$("help-dialog").open &&
      !$("users-dialog").open
    )
      input.focus();
    return;
  }
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    feedback("Connection lost. Reconnecting…");
    return;
  }
  socket.send(
    JSON.stringify({
      channel: current,
      name,
      text,
      sender_id: senderId,
      reply_to: replyingTo?.id ?? null,
    }),
  );
  input.value = "";
  cancelReply();
  input.focus();
});
function startReply(message) {
  replyingTo = message;
  $("reply-preview-text").textContent =
    `REPLYING TO ${message.name}: ${message.text}`;
  $("reply-preview").hidden = false;
  $("message-input").focus();
}
function cancelReply() {
  replyingTo = null;
  $("reply-preview").hidden = true;
}
$("cancel-reply").addEventListener("click", () => {
  cancelReply();
  $("message-input").focus();
});
async function jumpToMessage(id) {
  if (jumping) return;
  const channel = current;
  const token = generation;
  const h = history(channel);
  if (h.loading) {
    feedback("Messages are loading. Try again shortly.");
    return;
  }
  jumping = true;
  try {
    while (
      current === channel &&
      generation === token &&
      !h.messages.some((m) => m.id === id) &&
      h.hasMore &&
      !h.error
    ) {
      feedback("Loading older messages…");
      await loadOlder(channel);
    }
    if (current !== channel || generation !== token) return;
    const target = $("messages").querySelector(`[data-message-id="${id}"]`);
    if (target) {
      feedback("");
      focusMessage(id);
      target.scrollIntoView({ block: "center" });
      target.classList.add("reply-target");
      setTimeout(() => target.classList.remove("reply-target"), 2000);
    } else
      feedback(
        h.error
          ? "Could not load the original message. Try again."
          : "Original message not found.",
      );
  } finally {
    jumping = false;
  }
}
let profileId = null;
let usersRequest = 0;
function openUsers(id = null) {
  profileId = id;
  if (!$("users-dialog").open) $("users-dialog").showModal();
  refreshUsers();
}
async function refreshUsers() {
  // Ignore older responses when the view changes.
  const request = ++usersRequest;
  try {
    const response = await fetch("/users");
    if (!response.ok) throw new Error("Failed");
    const users = await response.json();
    if (request !== usersRequest || !$("users-dialog").open) return;
    const content = $("users-content");
    const focusedUser = document.activeElement.dataset?.userId;
    const focusedBack = document.activeElement.classList.contains("users-back");
    content.replaceChildren();
    $("users-dialog").querySelector(".users-back")?.remove();
    const profile = users.find((user) => user.id === profileId);
    $("users-dialog").classList.toggle("showing-profile", Boolean(profile));
    $("users-title").textContent = profile ? "PROFILE" : "USERS";
    const status = $("profile-status");
    status.textContent = profile ? (profile.online ? "ONLINE" : "OFFLINE") : "";
    status.className = profile ? (profile.online ? "user-online" : "user-offline") : "";
    if (profile) {
      const back = document.createElement("button");
      back.type = "button";
      back.className = "users-back";
      back.textContent = "← USERS";
      back.onclick = () => {
        profileId = null;
        refreshUsers();
      };
      $("users-dialog").querySelector(".dialog-actions").prepend(back);
      if (focusedUser || focusedBack) back.focus({ preventScroll: true });
      const identity = document.createElement("div");
      identity.className = "profile-identity";
      const heading = document.createElement("h2");
      heading.textContent = profile.name;
      identity.append(heading);
      content.append(identity);
      if (profile.bio) {
        const bio = document.createElement("p");
        bio.className = "profile-bio";
        bio.textContent = profile.bio;
        content.append(bio);
      }
      const details = document.createElement("div");
      details.className = "profile-details";
      const count = document.createElement("p");
      count.textContent = `${profile.messages} ${profile.messages === 1 ? "message" : "messages"}`;
      details.append(count);
      content.append(details);
    } else {
      if (!users.length) {
        content.textContent = "No users yet.";
        return;
      }
      for (const user of users) {
        const button = document.createElement("button");
        button.className = "user-row";
        button.dataset.userId = user.id;
        const label = document.createElement("span");
        label.textContent = user.name;
        const status = document.createElement("span");
        status.className = user.online ? "user-online" : "user-offline";
        status.textContent = user.online ? "ONLINE" : "OFFLINE";
        button.append(label, status);
        button.onclick = () => {
          profileId = user.id;
          refreshUsers();
        };
        content.append(button);
      }
      if (focusedUser)
        [...content.querySelectorAll(".user-row")]
          .find((el) => el.dataset.userId === focusedUser)
          ?.focus({ preventScroll: true });
      else if (focusedBack)
        content.querySelector(".user-row")?.focus({ preventScroll: true });
    }
  } catch (_) {
    if (request === usersRequest && $("users-dialog").open)
      $("users-content").textContent =
        "Could not load users. Close and try again.";
  }
}
function setName(value, bio) {
  name = value;
  localStorage.setItem("baud-name", name);
  $("my-name").textContent = name;
  if (socket && socket.readyState === WebSocket.OPEN) {
    const update = { kind: "nick", sender_id: senderId, name };
    if (bio !== undefined) update.bio = bio;
    socket.send(JSON.stringify(update));
  }
}
async function editName() {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    feedback("Connect to edit your profile.");
    return;
  }
  try {
    const response = await fetch("/users");
    if (!response.ok) throw new Error("Failed");
    const users = await response.json();
    const profile = users.find((user) => user.id === senderId);
    if (!profile) throw new Error("Profile not ready");
    $("name-input").value = name;
    $("bio-input").value = profile.bio || "";
    $("name-dialog").showModal();
    $("name-input").select();
  } catch (_) {
    feedback("Could not load your profile. Try again.");
  }
}
$("edit-name").addEventListener("click", editName);
$("name-dialog").addEventListener("close", () => {
  if ($("name-dialog").returnValue === "save" && $("name-input").value.trim()) {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      feedback("Connection lost. Profile was not saved.");
      return;
    }
    setName(
      Array.from($("name-input").value.trim()).slice(0, 14).join(""),
      $("bio-input").value.trim(),
    );
  }
});
document.addEventListener("keydown", (e) => {
  if (
    $("channel-dialog").open ||
    $("name-dialog").open ||
    $("help-dialog").open ||
    $("users-dialog").open ||
    e.isComposing
  )
    return;
  const target = e.target;
  if (
    (e.key === "ArrowDown" || e.key === "ArrowUp") &&
    target.classList.contains("channel")
  ) {
    e.preventDefault();
    const index = channels.indexOf(target.dataset.channel);
    const next =
      channels[
        (index + (e.key === "ArrowDown" ? 1 : -1) + channels.length) %
          channels.length
      ];
    selectChannel(next);
    document.querySelector(`[data-channel="${next}"]`).focus();
    return;
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (e.code === "KeyM") {
      e.preventDefault();
      const messages = history(current).messages;
      if (messages.length) focusMessage(messages[messages.length - 1].id);
      else $("messages").focus();
      return;
    }
    if (e.code === "KeyU") {
      e.preventDefault();
      openUsers();
      return;
    }
    const channelIndex = ["Digit1", "Digit2", "Digit3"].indexOf(e.code);
    if (channelIndex !== -1 && channels[channelIndex]) {
      e.preventDefault();
      selectChannel(channels[channelIndex]);
      $("message-input").focus();
      return;
    }
  }
  if (e.key === "F1") {
    e.preventDefault();
    editName();
    return;
  }
  if (e.key === "F2") {
    e.preventDefault();
    if (channels.length) selectChannel(channels[(channels.indexOf(current) + 1) % channels.length]);
    return;
  }
  if (e.key === "Escape") {
    closeMenu();
    if (replyingTo) cancelReply();
    feedback("");
    $("message-input").focus();
    return;
  }
  if (
    e.key === "/" &&
    !e.altKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !["INPUT", "TEXTAREA"].includes(target.tagName) &&
    !target.isContentEditable
  ) {
    e.preventDefault();
    $("message-input").focus();
    $("message-input").value = "/";
    updateSuggestions();
  }
});
connect();

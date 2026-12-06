const $ = (id) => document.getElementById(id);
const authView = $("authView"), chatView = $("chatView");
let authMode = "register";
let currentUser = null;
let socket = null;
let seenMessageIds = new Set();
let toastTimer;

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2800);
}
async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    credentials: "same-origin"
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "حصل خطأ غير متوقع.");
  return data;
}
function setAuthMode(mode) {
  authMode = mode;
  const register = mode === "register";
  $("authTitle").textContent = register ? "اعمل حساب جديد" : "نورتنا تاني";
  $("authSubtitle").textContent = register ? "ابدأ باسم مستخدم وكلمة مرور." : "سجّل دخولك وكمل دردشة.";
  $("authSubmit").innerHTML = register ? 'إنشاء الحساب <span>←</span>' : 'تسجيل الدخول <span>←</span>';
  $("switchText").textContent = register ? "عندك حساب بالفعل؟" : "لسه معندكش حساب؟";
  $("switchMode").textContent = register ? "سجّل دخول" : "اعمل حساب";
  $("password").autocomplete = register ? "new-password" : "current-password";
  $("authNotice").textContent = "";
}
$("switchMode").addEventListener("click", () => setAuthMode(authMode === "register" ? "login" : "register"));
$("authForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("authSubmit");
  button.disabled = true;
  $("authNotice").textContent = "لحظة واحدة...";
  try {
    const data = await api(`/api/${authMode}`, {
      method: "POST",
      body: JSON.stringify({ username: $("username").value, password: $("password").value })
    });
    currentUser = data.user;
    enterChat();
  } catch (error) {
    $("authNotice").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
function enterChat() {
  authView.classList.add("hidden");
  chatView.classList.remove("hidden");
  $("myName").textContent = currentUser.username;
  $("myAvatar").textContent = currentUser.username.slice(0, 1).toUpperCase();
  loadMessages();
  loadUsers();
  connectSocket();
}
function escapeText(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}
function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });
}
function addMessage(message) {
  if (seenMessageIds.has(message.id)) return;
  seenMessageIds.add(message.id);
  const mine = currentUser && message.user_id === currentUser.id;
  const row = document.createElement("article");
  row.className = `message ${mine ? "mine" : ""}`;
  const initial = escapeText((message.username || "?").slice(0, 1).toUpperCase());
  row.innerHTML = `
    <div class="avatar">${initial}</div>
    <div class="message-content">
      <div class="message-meta"><strong>${escapeText(message.username)}</strong><time>${formatTime(message.created_at)}</time></div>
      <div class="bubble">${escapeText(message.body)}</div>
    </div>`;
  $("messages").appendChild(row);
  $("messages").scrollTop = $("messages").scrollHeight;
}
async function loadMessages() {
  try {
    const data = await api("/api/messages");
    $("messages").innerHTML = "";
    seenMessageIds.clear();
    data.messages.forEach(addMessage);
  } catch (error) { toast(error.message); }
}
async function loadUsers() {
  try {
    const data = await api("/api/users");
    $("memberCount").textContent = data.users.length;
    $("userList").innerHTML = data.users.length ? data.users.map(user => `
      <div class="user-item">
        <div class="avatar">${escapeText(user.username.slice(0,1).toUpperCase())}</div>
        <div><strong>${escapeText(user.username)}</strong><small>عضو في الشات</small></div>
      </div>`).join("") : '<div class="empty-users">أنت أول واحد هنا! ادعُ أصحابك 💜</div>';
  } catch (error) { console.warn(error); }
}
function connectSocket() {
  if (socket) socket.disconnect();
  socket = io();
  socket.on("connect", () => {
    $("connectionState").innerHTML = '<i class="online-dot"></i> متصل';
  });
  socket.on("disconnect", () => {
    $("connectionState").textContent = "انقطع الاتصال";
  });
  socket.on("connect_error", () => {
    $("connectionState").textContent = "مشكلة في الاتصال";
  });
  socket.on("chat:new", addMessage);
  socket.on("presence", data => {
    $("memberCount").dataset.online = data.online;
  });
}
$("messageForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("messageInput");
  const body = input.value.trim();
  if (!body || !socket?.connected) return;
  socket.emit("chat:send", { body }, (result) => {
    if (result?.error) toast(result.error);
    else input.value = "";
  });
});
$("logoutBtn").addEventListener("click", async () => {
  try {
    await api("/api/logout", { method: "POST" });
    if (socket) socket.disconnect();
    currentUser = null;
    seenMessageIds.clear();
    chatView.classList.add("hidden");
    authView.classList.remove("hidden");
    $("password").value = "";
    setAuthMode("login");
  } catch (error) { toast(error.message); }
});
$("refreshBtn").addEventListener("click", loadUsers);

(async function boot() {
  try {
    const data = await api("/api/me");
    if (data.user) {
      currentUser = data.user;
      enterChat();
    }
  } catch (_) {}
})();

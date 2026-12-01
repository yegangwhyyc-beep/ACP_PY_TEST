"use strict";

// ===== 配置 =====
const ENV_DEFAULTS = {
  local: location.protocol === "file:" ? "http://127.0.0.1:8300" : "",
  sandbox: ""
};
const apiBaseInput = document.getElementById("api-base");
const envDropdown  = document.getElementById("env-dropdown");
const envTrigger   = document.getElementById("env-trigger");
const envMenu      = document.getElementById("env-menu");
const envNameEl    = document.getElementById("env-name");
const messagesEl   = document.getElementById("messages");
const inputEl      = document.getElementById("input");
const sendBtn      = document.getElementById("send-btn");
const resetBtn     = document.getElementById("reset-btn");
const statusEl     = document.getElementById("status");
const dotEl        = document.getElementById("dot");
const taskListEl   = document.getElementById("task-list");
const taskEmptyEl  = document.getElementById("task-empty");

let API_BASE = "";
let currentEnv = "local";

// API 地址按「环境」分别持久化到 localStorage，切换环境互不干扰
const ENV_META = { local: { name: "本地" }, sandbox: { name: "云端沙箱" } };

function readBase(e) {
  const key = `trae_api_base_${e}`;
  const v = localStorage.getItem(key);
  if (v !== null) return v;
  if (e === "local") { // 迁移旧 key：历史单一地址视作本地地址
    const legacy = localStorage.getItem("trae_api_base");
    if (legacy) return legacy;
  }
  return ENV_DEFAULTS[e];
}
function openEnvMenu() {
  envMenu.hidden = false;
  envDropdown.classList.add("open");
  envTrigger.setAttribute("aria-expanded", "true");
}
function closeEnvMenu() {
  envMenu.hidden = true;
  envDropdown.classList.remove("open");
  envTrigger.setAttribute("aria-expanded", "false");
}
function applyEnv(e) {
  currentEnv = e;
  localStorage.setItem("trae_env", currentEnv);
  envNameEl.textContent = ENV_META[currentEnv].name;
  envDropdown.className = "env-dropdown " + currentEnv;
  envMenu.querySelectorAll("[data-env]").forEach(li => {
    const on = li.dataset.env === currentEnv;
    li.classList.toggle("active", on);
    li.setAttribute("aria-selected", String(on));
  });
  closeEnvMenu();
  const base = readBase(currentEnv).trim().replace(/\/+$/, "");
  API_BASE = base;
  apiBaseInput.value = base;
  apiBaseInput.placeholder = base ? "" : "留空 = 同源相对路径 /api";
  checkHealth();
}

envTrigger.addEventListener("click", () => {
  if (envMenu.hidden) openEnvMenu(); else closeEnvMenu();
});
envMenu.addEventListener("click", ev => {
  const li = ev.target.closest("[data-env]");
  if (li) applyEnv(li.dataset.env);
});
document.addEventListener("click", ev => {
  if (!envDropdown.contains(ev.target)) closeEnvMenu();
});
document.addEventListener("keydown", ev => {
  if (ev.key === "Escape") closeEnvMenu();
});
apiBaseInput.addEventListener("change", () => {
  const v = apiBaseInput.value.trim().replace(/\/+$/, "");
  localStorage.setItem(`trae_api_base_${currentEnv}`, v);
  API_BASE = v;
  checkHealth();
});

applyEnv(localStorage.getItem("trae_env") || "local");

// ===== 健康检查：GET /api/health =====
async function checkHealth() {
  try {
    const res = await fetch(`${API_BASE}/api/health`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const h = await res.json();
    dotEl.className = "dot " + (h.connected ? "online" : "offline");
    statusEl.innerHTML = h.connected
      ? `已连接 traecli · 协议 v${h.protocol_version}<br/><code>会话 ${short(h.session_id)}</code>`
      : `服务在线，但 traecli 未连接`;
  } catch {
    dotEl.className = "dot offline";
    statusEl.textContent = "服务不可达（先启动 trae_http.py）";
  }
}
function short(id) { return id ? id.slice(0, 13) + "…" : "-"; }
checkHealth();
setInterval(checkHealth, 15000);

// ===== Markdown 渲染（助手回复） =====
if (typeof marked !== "undefined") {
  marked.use({ gfm: true, breaks: true });
}
function renderMarkdown(text) {
  const tpl = document.createElement("template");
  if (typeof marked !== "undefined") {
    tpl.innerHTML = marked.parse(text);
  } else {
    // CDN 不可用时的降级：转义 HTML 并保留换行
    const esc = document.createElement("div");
    esc.textContent = text;
    tpl.innerHTML = esc.innerHTML;
  }
  // 剥离可执行内容，防止回复中的脚本/事件处理器注入页面
  tpl.content.querySelectorAll("script, style, iframe, object, embed").forEach(el => el.remove());
  tpl.content.querySelectorAll("*").forEach(el => {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name) || (attr.name === "href" && /^\s*javascript:/i.test(attr.value))) {
        el.removeAttribute(attr.name);
      }
    }
  });
  return tpl.innerHTML;
}
function fillMarkdown(bubble, text) {
  bubble.classList.add("md");
  bubble.innerHTML = renderMarkdown(text);
  if (typeof hljs !== "undefined") {
    bubble.querySelectorAll("pre code").forEach(el => { try { hljs.highlightElement(el); } catch {} });
  }
}

// ===== 渲染 =====
function addBubble(text, role, cls) {
  const wrap = document.createElement("div");
  wrap.className = `msg ${role}`;
  const bubble = document.createElement("div");
  bubble.className = `bubble${cls ? " " + cls : ""}`;
  bubble.textContent = text;
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return bubble;
}

// ===== 实时事件区（思考/工具调用），流式期间持续追加 =====
function createExtras(bubble) {
  const details = document.createElement("details");
  details.className = "extra";
  details.style.display = "none";
  const summary = document.createElement("summary");
  const box = document.createElement("div");
  box.className = "items";
  details.appendChild(summary);
  details.appendChild(box);
  bubble.appendChild(details);
  bubble.style.whiteSpace = "normal";
  const counts = { thought: 0, tool: 0 };
  return {
    add(kind, text) {
      details.style.display = "";
      counts[kind]++;
      const parts = [];
      if (counts.thought) parts.push(`思考过程 (${counts.thought})`);
      if (counts.tool) parts.push(`工具调用 (${counts.tool})`);
      summary.textContent = parts.join(" · ");
      const d = document.createElement("div");
      d.textContent = (kind === "thought" ? "💭 " : "🔧 ") + text;
      box.appendChild(d);
      box.scrollTop = box.scrollHeight;
    },
  };
}

// ===== 历史任务列表（localStorage 持久化） =====
// 「新会话」会立即建一个空任务；空任务在首条消息后补上标题。点击任一任务即切回继续对话
const TASKS_KEY = "trae_tasks";
const MAX_TASKS = 50;
const CONTEXT_MAX_CHARS = 6000; // 续聊时重放历史上下文的上限，避免首条消息过大
let tasks = loadTasks();     // 按创建时间升序
let currentTask = null;      // 当前对话的任务（null = 尚未开始）
let viewId = null;           // 消息区正在展示的任务 id；null = 欢迎页
let syncedTaskId = null;     // 服务端 ACP 会话当前承载的任务 id（服务端只保留一个会话）；null = 未知

function loadTasks() {
  try { return JSON.parse(localStorage.getItem(TASKS_KEY)) || []; } catch { return []; }
}
function saveTasks() {
  if (tasks.length > MAX_TASKS) tasks = tasks.slice(-MAX_TASKS);
  try { localStorage.setItem(TASKS_KEY, JSON.stringify(tasks)); } catch {}
}
function fmtTime(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function taskTitle(text) {
  const line = text.trim().split("\n")[0];
  return line.length > 30 ? line.slice(0, 30) + "…" : line;
}
// 服务端只有一个 ACP 会话，切回旧任务时把该任务的历史对话重放给 agent，才能接着聊
const FAILED_REPLY_RE = /^(请求失败：|新会话创建失败：|⏹ 已取消)/;
function buildTaskContext(task) {
  const lines = [];
  let total = 0;
  for (let i = task.messages.length - 1; i >= 0; i--) { // 从最近往回取，超出预算即停
    const m = task.messages[i];
    if (!m.text || (m.role === "assistant" && FAILED_REPLY_RE.test(m.text))) continue;
    const line = `${m.role === "user" ? "用户" : "助手"}：${m.text}`;
    if (total + line.length > CONTEXT_MAX_CHARS) break;
    total += line.length;
    lines.unshift(line);
  }
  if (!lines.length) return "";
  return `（以下是本任务此前的对话记录，请据此衔接，无需复述）\n${lines.join("\n")}\n（历史记录结束，下面是新消息）\n\n`;
}
function renderSidebar() {
  taskListEl.innerHTML = "";
  taskEmptyEl.hidden = tasks.length > 0;
  [...tasks].reverse().forEach(t => {
    const li = document.createElement("li");
    li.dataset.id = t.id;
    if (t.id === viewId) li.classList.add("active");

    const info = document.createElement("div");
    info.className = "task-info";
    const title = document.createElement("span");
    title.className = "task-title";
    title.textContent = t.title || "新任务";
    title.title = t.title || "新任务";
    const meta = document.createElement("div");
    meta.className = "task-meta";
    const time = document.createElement("span");
    time.textContent = fmtTime(t.updatedAt);
    const turns = document.createElement("span");
    turns.textContent = `${t.messages.filter(m => m.role === "user").length} 轮`;
    meta.append(time, turns);
    if (currentTask && t.id === currentTask.id) {
      const badge = document.createElement("span");
      badge.className = "task-badge";
      badge.textContent = "当前";
      meta.append(badge);
    }
    info.append(title, meta);

    const del = document.createElement("button");
    del.className = "task-del";
    del.title = "删除该任务";
    del.textContent = "×";
    li.append(info, del);
    taskListEl.appendChild(li);
  });
}
function renderTask(task) {
  messagesEl.innerHTML = "";
  if (!task.messages.length) { // 新会话刚建的空任务
    addBubble("新任务已创建，说说你想做什么吧。", "assistant");
    return;
  }
  task.messages.forEach(m => {
    const bubble = addBubble(m.text || "(空回复)", m.role);
    if (m.role === "assistant" && m.text) fillMarkdown(bubble, m.text);
  });
}
function showWelcome(text) {
  viewId = null;
  messagesEl.innerHTML = "";
  addBubble(text, "assistant");
  renderSidebar();
}
function removeTask(id) {
  const idx = tasks.findIndex(t => t.id === id);
  if (idx < 0) return;
  tasks.splice(idx, 1);
  if (currentTask && currentTask.id === id) { currentTask = null; syncedTaskId = null; }
  if (viewId === id) showWelcome("任务已删除。随便聊点什么开始新的对话吧。");
  saveTasks();
  renderSidebar();
}
// 点击任务 = 切回该任务继续对话（服务端只有一个会话，续聊时重放该任务历史）
// 任务运行中也可以切换查看：流式输出绑在发起时的任务上，切走不影响它继续跑
taskListEl.addEventListener("click", ev => {
  const li = ev.target.closest("li[data-id]");
  if (!li) return;
  const id = Number(li.dataset.id);
  if (ev.target.closest(".task-del")) { removeTask(id); return; }
  const task = tasks.find(t => t.id === id);
  if (!task) return;
  currentTask = task;
  viewId = id;
  renderTask(task);
  // 回到正在跑的任务：把仍在接收增量的流式气泡接回页面，避免看起来像中断
  if (busy && liveView && liveView.taskId === id) {
    messagesEl.appendChild(liveView.wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  renderSidebar();
  syncComposer();
  inputEl.focus();
});

// ===== 侧栏宽度：拖动分隔线调整，持久化到 localStorage =====
const SIDEBAR_W_KEY = "trae_sidebar_w";
const SIDEBAR_MIN = 160, CHAT_MIN = 360, SIDEBAR_DEFAULT = 230;
const bodyEl     = document.querySelector(".body");
const sidebarEl  = document.getElementById("sidebar");
const resizerEl  = document.getElementById("resizer");
const narrowMQ   = window.matchMedia("(max-width: 640px)");
// 会话栏至少保留 CHAT_MIN：需扣除分隔线自身宽度
const clampSidebarW = w => Math.min(Math.max(w, SIDEBAR_MIN), Math.max(SIDEBAR_MIN, bodyEl.clientWidth - CHAT_MIN - resizerEl.offsetWidth));
// 窄屏交给媒体查询的固定宽度，不应用拖动宽度
function applySidebarW() {
  if (narrowMQ.matches) { bodyEl.style.removeProperty("--sidebar-w"); return; }
  const cur = parseFloat(bodyEl.style.getPropertyValue("--sidebar-w"));
  const w = cur || Number(localStorage.getItem(SIDEBAR_W_KEY)) || SIDEBAR_DEFAULT;
  bodyEl.style.setProperty("--sidebar-w", `${clampSidebarW(w)}px`);
}
applySidebarW();
window.addEventListener("resize", applySidebarW); // 窗口变窄时重新夹取宽度

resizerEl.addEventListener("pointerdown", ev => {
  ev.preventDefault();
  resizerEl.setPointerCapture(ev.pointerId);
  const startX = ev.clientX;
  const startW = sidebarEl.getBoundingClientRect().width;
  bodyEl.classList.add("resizing");
  const move = e => bodyEl.style.setProperty("--sidebar-w", `${clampSidebarW(startW + e.clientX - startX)}px`);
  const up = () => {
    resizerEl.removeEventListener("pointermove", move);
    resizerEl.removeEventListener("pointerup", up);
    resizerEl.removeEventListener("pointercancel", up);
    bodyEl.classList.remove("resizing");
    localStorage.setItem(SIDEBAR_W_KEY, String(Math.round(sidebarEl.getBoundingClientRect().width)));
  };
  resizerEl.addEventListener("pointermove", move);
  resizerEl.addEventListener("pointerup", up);
  resizerEl.addEventListener("pointercancel", up);
});

// ===== 发送：POST /api/chat（SSE 流式） =====
let busy = false;
let abortController = null; // 任务中非空；abort() 断开 SSE，后端断连即取消 prompt
let liveView = null;        // 运行中的流式气泡：{ taskId, wrap }，切走再切回时接回页面
// 按钮跟随当前查看的任务：只有正看着在跑的那个任务才是「取消」，历史任务是「发送」
function runningHere() {
  return busy && !!liveView && liveView.taskId === viewId;
}
function syncComposer() {
  const canceling = runningHere();
  sendBtn.textContent = canceling ? "取消" : "发送";
  sendBtn.classList.toggle("canceling", canceling);
}
async function sendMessage() {
  const text = inputEl.value.trim();
  if (!text) return;
  if (busy) {
    if (runningHere()) return; // 当前任务正在跑，等它结束再发
    // 别的任务在跑：单会话后端没法并发，先中断它再在该任务里发送
    abortController && abortController.abort();
    await waitIdle();
    if (busy) return; // 期间已有别的发送接管
  }
  busy = true;
  abortController = new AbortController();
  inputEl.value = "";

  if (!currentTask) { // 首条消息开启新任务，清掉欢迎语
    messagesEl.innerHTML = "";
    currentTask = { id: Date.now(), title: taskTitle(text), createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    tasks.push(currentTask);
    viewId = currentTask.id;
  }
  // 服务端只有一个 ACP 会话：切到未同步的任务时重置会话，并重放该任务历史作为上下文
  if (!currentTask.title) currentTask.title = taskTitle(text);
  const needReset = currentTask.id !== syncedTaskId;
  const context = needReset ? buildTaskContext(currentTask) : "";
  const task = currentTask;

  task.messages.push({ role: "user", text });
  task.updatedAt = Date.now();
  saveTasks();
  renderSidebar();
  addBubble(text, "user");

  const bubble = addBubble("思考中…", "assistant", "typing");
  liveView = { taskId: task.id, wrap: bubble.parentElement };
  syncComposer(); // liveView 就绪后才能判定「正在看的这个任务是否在跑」
  const placeholder = bubble.firstChild; // “思考中…” 文本节点
  const content = document.createElement("div"); // markdown 渲染目标，与事件区隔离
  bubble.appendChild(content);
  const extras = createExtras(bubble);
  let replyText = "";
  let failure = "";
  let rendered = false;

  const render = () => {
    if (!replyText) return;
    rendered = true;
    if (placeholder) placeholder.remove();
    bubble.classList.add("md");
    fillMarkdown(content, replyText);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  };

  const handleEvent = ev => {
    if (ev.type === "chunk") {
      replyText += ev.text;
      render();
    } else if (ev.type === "thought" || ev.type === "tool") {
      extras.add(ev.type, ev.text);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    } else if (ev.type === "done") {
      replyText = ev.reply || replyText;
      render();
    } else if (ev.type === "error") {
      throw new Error(ev.detail || "unknown error");
    }
  };

  try {
    if (needReset) { // 重置后 agent 的上下文才与所选任务一致（失败不阻断发送）
      try { await fetch(`${API_BASE}/api/session/reset`, { method: "POST" }); } catch {}
      checkHealth();
    }
    syncedTaskId = task.id;
    const res = await fetch(`${API_BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // SSE 长连接：关闭服务端超时（0）；点「取消」abort 断连，后端会取消 prompt
      body: JSON.stringify({ message: context + text, timeout: 0 }),
      signal: abortController.signal,
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try { const e = await res.json(); if (e.detail) detail = e.detail; } catch {}
      throw new Error(detail);
    }
    if (!res.body) throw new Error("当前浏览器不支持流式读取");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const dataLine = frame.split("\n").find(l => l.startsWith("data:"));
        if (!dataLine) continue;
        handleEvent(JSON.parse(dataLine.slice(5).trim()));
      }
    }
    if (!rendered) {
      if (placeholder) placeholder.remove();
      content.textContent = replyText || "(空回复)";
    }
  } catch (err) {
    if (!rendered && placeholder) placeholder.remove();
    if (err.name === "AbortError") {
      // 用户主动取消：已收到的部分回复保留，无内容则标注取消
      if (!rendered) content.textContent = replyText || "⏹ 已取消";
      if (!replyText) failure = "⏹ 已取消";
    } else {
      failure = "请求失败：" + (err.message || "未知错误");
      bubble.classList.add("error");
      const d = document.createElement("div");
      d.textContent = failure;
      bubble.appendChild(d);
    }
  } finally {
    // 回复落盘到发起消息时所属的任务（失败/取消也记录，便于回看）
    task.messages.push({ role: "assistant", text: replyText || failure });
    task.updatedAt = Date.now();
    saveTasks();
    // 期间切走过且当前没显示流式气泡时，按最终内容重绘，避免停留在半截回复
    if (viewId === task.id && !(liveView && liveView.wrap.isConnected) && tasks.includes(task)) renderTask(task);
    liveView = null;
    renderSidebar();
    bubble.classList.remove("typing");
    busy = false;
    abortController = null;
    syncComposer();
    inputEl.focus();
    messagesEl.scrollTop = messagesEl.scrollHeight;
    checkHealth();
  }
}

// ===== 新会话：POST /api/session/reset =====
// 后端只有一个 ACP 会话，跑任务时开不了第二个会话：先中断当前 prompt，等它收尾后再重置
function waitIdle() {
  return new Promise(resolve => {
    const timer = setInterval(() => {
      if (!busy) { clearInterval(timer); resolve(); }
    }, 50);
  });
}
resetBtn.addEventListener("click", async () => {
  if (busy) {
    abortController && abortController.abort();
    await waitIdle();
  }
  try {
    const res = await fetch(`${API_BASE}/api/session/reset`, { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // 已有空任务就复用它，避免连点产生多个空任务
    if (!currentTask || currentTask.messages.length > 0) {
      currentTask = { id: Date.now(), title: "", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
      tasks.push(currentTask);
      saveTasks();
    }
    viewId = currentTask.id;
    syncedTaskId = currentTask.id; // 服务端刚重置，会话即对应这个新任务
    messagesEl.innerHTML = "";
    addBubble("已开启新会话，上下文已清空。随便聊点什么吧。", "assistant");
    renderSidebar();
    checkHealth();
  } catch (err) {
    addBubble("新会话创建失败：" + err.message, "assistant", "error");
  }
});

// 任务中点按钮 = 取消；其它情况（空闲 / 查看别的任务）= 发送
sendBtn.addEventListener("click", () => {
  if (runningHere()) abortController && abortController.abort();
  else sendMessage();
});
inputEl.addEventListener("keydown", e => { if (e.key === "Enter") sendMessage(); });

showWelcome("你好，我是 TRAE Agent（通过 traecli ACP 接入）。确保 trae_http.py 已在运行，然后随便聊点什么吧。");
syncComposer();

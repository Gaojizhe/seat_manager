// ========== DOM 引用 ==========
const sidebar = document.getElementById('sidebar');
const sidebarToggle = document.getElementById('sidebarToggle');
const sidebarToggleMobile = document.getElementById('sidebarToggleMobile');
const chatMessages = document.getElementById('chatMessages');
const welcomeScreen = document.getElementById('welcomeScreen');
const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const uploadBtn = document.getElementById('uploadBtn');
const fileInput = document.getElementById('fileInput');
const filePreviewBar = document.getElementById('filePreviewBar');
const filePreviewList = document.getElementById('filePreviewList');
const newChatBtn = document.getElementById('newChatBtn');
const chatHistory = document.getElementById('chatHistory');
const chatTitle = document.getElementById('chatTitle');

// ========== 状态 ==========
let messages = [];
let pendingFiles = [];
let currentChatId = Date.now().toString();
let chatSessions = {}; // { chatId: { title, messages: [] } }

// 多轮对话标记：上一轮是否在等待用户补充信息
let isWaitingInput = false;

// 初始化首个会话
chatSessions[currentChatId] = { title: '考场座位智能排布', messages: [] };

// ========== 侧边栏 ==========
function toggleSidebar() {
  sidebar.classList.toggle('collapsed');
}

sidebarToggle.addEventListener('click', toggleSidebar);
sidebarToggleMobile.addEventListener('click', toggleSidebar);

// 新建对话
newChatBtn.addEventListener('click', createNewChat);

function createNewChat() {
  saveCurrentChat();
  currentChatId = Date.now().toString();
  chatSessions[currentChatId] = { title: '考场座位智能排布', messages: [] };
  messages = [];
  pendingFiles = [];
  isWaitingInput = false;
  masterAgent.resetSession();
  renderMessages();
  renderChatHistory();
  chatTitle.textContent = '考场座位智能排布';
  chatInput.value = '';
  filePreviewList.innerHTML = '';
  filePreviewBar.classList.remove('visible');
}

function saveCurrentChat() {
  if (messages.length > 0) {
    const firstUserMsg = messages.find(m => m.role === 'user');
    const title = firstUserMsg
      ? firstUserMsg.content.slice(0, 30) + (firstUserMsg.content.length > 30 ? '...' : '')
      : '考场座位智能排布';
    chatSessions[currentChatId] = { title, messages: [...messages] };
  }
}

function renderChatHistory() {
  chatHistory.innerHTML = '';
  const sessions = Object.entries(chatSessions).reverse();
  sessions.forEach(([id, session]) => {
    const item = document.createElement('div');
    item.className = 'chat-history-item' + (id === currentChatId ? ' active' : '');
    item.textContent = session.title;
    item.addEventListener('click', () => switchChat(id));
    chatHistory.appendChild(item);
  });
}

function switchChat(chatId) {
  if (chatId === currentChatId) return;
  saveCurrentChat();
  currentChatId = chatId;
  const session = chatSessions[chatId];
  messages = session.messages || [];
  chatTitle.textContent = session.title || '考场座位智能排布';
  pendingFiles = [];
  isWaitingInput = false;
  filePreviewList.innerHTML = '';
  filePreviewBar.classList.remove('visible');
  renderMessages();
  renderChatHistory();
  chatInput.value = '';
}

// ========== 消息渲染 ==========
function renderMessages() {
  chatMessages.innerHTML = '';

  if (messages.length === 0) {
    const welcomeEl = createWelcomeScreen();
    chatMessages.appendChild(welcomeEl);
    return;
  }

  messages.forEach((msg, index) => {
    const msgEl = createMessageElement(msg, index);
    chatMessages.appendChild(msgEl);
  });

  scrollToBottom();
}

function createWelcomeScreen() {
  const div = document.createElement('div');
  div.className = 'welcome-screen';
  div.id = 'welcomeScreen';
  div.innerHTML = `
    <div class="welcome-icon">🏫</div>
    <h2>考场座位智能排布系统</h2>
    <p>基于 SA-GA 算法与多 Agent 协作，智能编排考场座位。<br>上传学生 Excel/CSV 表格或直接告诉我需求，AI 会引导你完成排座。</p>
    <div class="welcome-suggestions">
      <button class="suggestion-chip" data-prompt="帮我排座">🚀 帮我排座</button>
      <button class="suggestion-chip" data-prompt="我有120个考生，3个考场，每个6排8列">📋 直接说明需求</button>
      <button class="suggestion-chip" data-prompt="导出最终座位表">📊 导出座位表</button>
    </div>
  `;

  // 建议点击事件
  div.querySelectorAll('.suggestion-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      chatInput.value = chip.dataset.prompt;
      chatInput.focus();
      sendMessage();
    });
  });

  return div;
}

function createMessageElement(msg, index) {
  const tmpl = document.getElementById('messageTemplate');
  const clone = tmpl.content.cloneNode(true);

  const messageDiv = clone.querySelector('.message');
  messageDiv.classList.add(msg.role);
  messageDiv.dataset.index = index;

  const avatar = clone.querySelector('.message-avatar');
  avatar.textContent = msg.role === 'user' ? '👤' : '🤖';

  const roleText = clone.querySelector('.message-role');
  roleText.textContent = msg.role === 'user' ? '你' : '座位管理助手';

  const timeText = clone.querySelector('.message-time');
  timeText.textContent = msg.time || formatTime(new Date());

  const contentEl = clone.querySelector('.message-content');
  contentEl.innerHTML = formatContent(msg.content);

  // 如果有文件
  if (msg.files && msg.files.length > 0) {
    const filesDiv = document.createElement('div');
    filesDiv.className = 'message-files';
    msg.files.forEach(file => {
      const chip = document.createElement('span');
      chip.className = 'message-file-chip';
      chip.textContent = `📎 ${file.name}`;
      filesDiv.appendChild(chip);
    });
    contentEl.appendChild(filesDiv);
  }

  // 操作按钮
  const actionsEl = clone.querySelector('.message-actions');
  if (msg.role === 'ai') {
    actionsEl.innerHTML = `
      <button class="btn-action" onclick="copyMessage(${index})">📋 复制</button>
    `;
  } else if (msg.role === 'user') {
    actionsEl.innerHTML = `
      <button class="btn-action" onclick="retryMessage(${index})">🔄 重新发送</button>
    `;
  }

  return messageDiv;
}

function addMessage(role, content, files = []) {
  const msg = {
    role,
    content,
    files,
    time: formatTime(new Date()),
  };
  messages.push(msg);

  // 移除欢迎页
  const ws = document.getElementById('welcomeScreen');
  if (ws) ws.remove();

  const msgEl = createMessageElement(msg, messages.length - 1);
  chatMessages.appendChild(msgEl);
  scrollToBottom();
  saveCurrentChat();
  renderChatHistory();
}

function formatContent(content) {
  // 先转义 HTML
  let html = content
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // **bold**
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  // *italic*
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  // `code`
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  // 换行
  html = html.replace(/\n/g, '<br>');

  return html;
}

function scrollToBottom() {
  requestAnimationFrame(() => {
    chatMessages.scrollTop = chatMessages.scrollHeight;
  });
}

function formatTime(date) {
  const h = date.getHours().toString().padStart(2, '0');
  const m = date.getMinutes().toString().padStart(2, '0');
  return `${h}:${m}`;
}

// ========== 输入与发送 ==========
chatInput.addEventListener('input', () => {
  // 自动调整高度
  chatInput.style.height = 'auto';
  chatInput.style.height = Math.min(chatInput.scrollHeight, 160) + 'px';

  // 发送按钮状态
  const hasContent = chatInput.value.trim() || pendingFiles.length > 0;
  sendBtn.disabled = !hasContent;
});

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

sendBtn.addEventListener('click', () => sendMessage());

uploadBtn.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', handleFileSelect);

function handleFileSelect(e) {
  const files = Array.from(e.target.files);
  files.forEach(file => addPendingFile(file));
  fileInput.value = '';
  sendBtn.disabled = false;
  updateChatInputState();
}

function addPendingFile(file) {
  // 避免重复
  if (pendingFiles.some(f => f.name === file.name && f.size === file.size)) return;
  pendingFiles.push(file);

  const chip = document.createElement('span');
  chip.className = 'file-preview-chip';
  chip.dataset.name = file.name;
  chip.innerHTML = `
    <span class="file-icon">📄</span>
    <span class="file-name">${file.name}</span>
    <button class="file-remove" onclick="removePendingFile('${file.name}', this.parentElement)">✕</button>
  `;
  filePreviewList.appendChild(chip);
  filePreviewBar.classList.add('visible');
}

function removePendingFile(name, chipEl) {
  pendingFiles = pendingFiles.filter(f => f.name !== name);
  chipEl.remove();

  if (pendingFiles.length === 0) {
    filePreviewBar.classList.remove('visible');
  }
  updateChatInputState();
}

function updateChatInputState() {
  const hasContent = chatInput.value.trim() || pendingFiles.length > 0;
  sendBtn.disabled = !hasContent;
}

function sendMessage() {
  const text = chatInput.value.trim();
  const files = [...pendingFiles];

  if (!text && files.length === 0) return;

  // 用户消息
  const fileDisplay = files.length > 0
    ? (text ? text + '\n' : '') + `[已上传 ${files.length} 个文件: ${files.map(f => f.name).join(', ')}]`
    : text;

  if (!fileDisplay) return;

  addMessage('user', fileDisplay, files);

  // 清除输入
  chatInput.value = '';
  chatInput.style.height = 'auto';
  pendingFiles = [];
  filePreviewList.innerHTML = '';
  filePreviewBar.classList.remove('visible');
  sendBtn.disabled = true;

  // 模拟 AI 回复（流式效果）
  simulateAIReply(files, text);
}

// ========== AI 回复：通过 Agent 总调度 ==========
async function simulateAIReply(files, text) {
  // 添加一个空的 AI 消息
  const aiMsg = {
    role: 'ai',
    content: '',
    time: formatTime(new Date()),
  };
  messages.push(aiMsg);

  const ws = document.getElementById('welcomeScreen');
  if (ws) ws.remove();

  const msgEl = createMessageElement(aiMsg, messages.length - 1);
  chatMessages.appendChild(msgEl);
  const contentEl = msgEl.querySelector('.message-content');
  contentEl.classList.add('typing-cursor');
  scrollToBottom();

  // 判断是否是追问回复
  const isContinue = isWaitingInput;
  isWaitingInput = false;

  const stream = masterAgent.processRequest({
    text: text,
    files: files,
    isContinue: isContinue,
  });

  const fullText = await renderAgentStream(stream, contentEl, scrollToBottom, messages);
  contentEl.classList.remove('typing-cursor');

  // 检查是否需要等待用户输入
  if (fullText.includes('agent-need-input')) {
    isWaitingInput = true;
  }

  // 更新 messages 中的内容
  messages[messages.length - 1].content = fullText;

  saveCurrentChat();
  renderChatHistory();
}

async function typeWriter(el, text, speed = 15) {
  // 先处理 markdown 等标记再输出
  let i = 0;
  let buffer = '';
  const chars = [...text];

  return new Promise(resolve => {
    function tick() {
      if (i < chars.length) {
        buffer += chars[i];
        // 实时渲染
        el.innerHTML = formatContent(buffer);
        scrollToBottom();
        i++;
        setTimeout(tick, speed);
      } else {
        resolve();
      }
    }
    tick();
  });
}

// ========== 消息操作 ==========
function copyMessage(index) {
  const msg = messages[index];
  if (!msg) return;
  navigator.clipboard.writeText(msg.content).then(() => {
    showToast('已复制到剪贴板');
  }).catch(() => {
    showToast('复制失败');
  });
}

function retryMessage(index) {
  const msg = messages[index];
  if (!msg) return;
  chatInput.value = msg.content.split('\n[已上传')[0]; // 去掉文件标注
  sendMessage();
}

// ========== Toast ==========
function showToast(message) {
  let toast = document.querySelector('.toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'toast';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toast._timeout);
  toast._timeout = setTimeout(() => {
    toast.classList.remove('visible');
  }, 2000);
}

// Toast 样式动态注入
const toastStyle = document.createElement('style');
toastStyle.textContent = `
  .toast {
    position: fixed;
    bottom: 80px;
    left: 50%;
    transform: translateX(-50%) translateY(20px);
    background: #333;
    color: #fff;
    padding: 10px 20px;
    border-radius: 20px;
    font-size: 13px;
    z-index: 1000;
    opacity: 0;
    pointer-events: none;
    transition: all 0.3s ease;
  }
  .toast.visible {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }
`;
document.head.appendChild(toastStyle);

// ========== 拖拽上传支持 ==========
const inputArea = document.querySelector('.input-area');

inputArea.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.stopPropagation();
  inputArea.style.background = 'rgba(79, 195, 247, 0.05)';
});

inputArea.addEventListener('dragleave', (e) => {
  e.preventDefault();
  e.stopPropagation();
  inputArea.style.background = '';
});

inputArea.addEventListener('drop', (e) => {
  e.preventDefault();
  e.stopPropagation();
  inputArea.style.background = '';

  const files = Array.from(e.dataTransfer.files);
  files.forEach(file => addPendingFile(file));
  sendBtn.disabled = false;
});

// 整个页面也支持拖拽
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.stopPropagation();
});

document.addEventListener('drop', (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer.files.length > 0) {
    Array.from(e.dataTransfer.files).forEach(file => addPendingFile(file));
    sendBtn.disabled = false;
  }
});

// ========== 工具函数 ==========
function formatFileSize(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// ========== Tab 切换 ==========
const tabNav = document.getElementById('tabNav');
const tabs = tabNav.querySelectorAll('.tab');
const views = {
  chat: document.getElementById('chatView'),
  demo: document.getElementById('demoView'),
};

tabs.forEach(tab => {
  tab.addEventListener('click', () => {
    const tabName = tab.dataset.tab;
    // 激活 tab
    tabs.forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    // 切换视图
    Object.values(views).forEach(v => v.classList.remove('active'));
    views[tabName].classList.add('active');
  });
});

// ========== 初始化 ==========
renderChatHistory();

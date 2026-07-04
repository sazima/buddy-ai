/**
 * Content Script - 注入到每个页面，负责实际的 DOM 操作
 *
 * 工作方式：
 * 1. 监听来自 background.js 的消息
 * 2. 执行 DOM 操作（点击、输入、读取、滚动）
 * 3. 返回操作结果
 *
 * 关键设计：用编号而非 CSS Selector 定位元素，更可靠
 */

// 防止 content script 被重复注入时报"already declared"错误
// manifest 自动注入 + background.js 手动注入会各执行一次
if (window.__aiAssistantLoaded) {
  // 已经初始化过，跳过整个文件
  throw new Error("__aiAssistantLoaded: skip");
}
window.__aiAssistantLoaded = true;

// 存储元素编号 → DOM 元素 的映射（每次 read_page 后重建）
const elementMap = new Map();

// hover_element 强制显示的元素列表（下次 read_page 或 click 时恢复原样）
let hoverRevealedEls = [];

function restoreHoverRevealed() {
  for (const { el, orig } of hoverRevealedEls) {
    el.style.display       = orig.display;
    el.style.opacity       = orig.opacity;
    el.style.visibility    = orig.visibility;
    el.style.pointerEvents = orig.pointerEvents;
    if (orig.ariaLabel === null) el.removeAttribute("aria-label");
    else if (orig.ariaLabel !== undefined) el.setAttribute("aria-label", orig.ariaLabel);
  }
  hoverRevealedEls = [];
}

// ── 覆盖层（Overlay）──────────────────────────────────────────

const OVERLAY_ID = "__ai_overlay__";

/**
 * 清除页面上的所有标注覆盖层
 */
function clearOverlay() {
  document.getElementById(OVERLAY_ID)?.remove();
}

/**
 * 在页面上渲染所有可交互元素的编号标注框
 * 每次 read_page 后调用，让用户直观看到 AI 能操作哪些元素
 */
function renderOverlay(elementEntries) {
  clearOverlay();

  const container = document.createElement("div");
  container.id = OVERLAY_ID;
  // 覆盖层本身不拦截鼠标事件，用户仍可正常操作页面
  container.style.cssText = "position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483646;";
  document.documentElement.appendChild(container);

  const scrollX = window.scrollX;
  const scrollY = window.scrollY;

  elementEntries.forEach(({ el, id, info }) => {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const x = rect.left + scrollX;
    const y = rect.top + scrollY;
    const w = rect.width;
    const h = rect.height;

    // 元素高亮框
    const box = document.createElement("div");
    box.style.cssText = `
      position:absolute;
      left:${x}px; top:${y}px;
      width:${w}px; height:${h}px;
      border:1.5px solid rgba(99,102,241,0.7);
      background:rgba(99,102,241,0.04);
      box-sizing:border-box;
      pointer-events:none;
    `;
    container.appendChild(box);

    // 编号徽章
    const badge = document.createElement("div");
    // 徽章贴在元素左上角，若元素在顶部附近则显示在元素内部
    const badgeTop = y > 18 ? y - 18 : y + 1;
    badge.style.cssText = `
      position:absolute;
      left:${x}px; top:${badgeTop}px;
      background:#6366f1;
      color:#fff;
      font:bold 10px/16px monospace;
      padding:0 3px;
      border-radius:3px;
      white-space:nowrap;
      pointer-events:none;
      opacity:0.9;
    `;
    // 显示编号 + 元素文字摘要（最多8个字）
    const label = info.text ? info.text.slice(0, 8) : info.tag;
    badge.textContent = `#${id} ${label}`;
    container.appendChild(badge);
  });
}

/**
 * 在被点击/操作的元素上显示"已操作"动画
 */
function flashElement(el, color = "#f59e0b", label = null) {
  const prev = el.style.outline;
  const prevBg = el.style.backgroundColor;
  el.style.outline = `3px solid ${color}`;
  el.style.backgroundColor = `${color}22`;
  setTimeout(() => {
    el.style.outline = prev;
    el.style.backgroundColor = prevBg;
  }, 1800);
  // 传入 label 时，在元素中心额外画一个带文字的动作标记
  if (label) {
    const rect = getVisibleRect(el) || el.getBoundingClientRect();
    if (rect && rect.width && rect.height) {
      showActionMarker(rect.left + rect.width / 2, rect.top + rect.height / 2, label, color);
    }
  }
}

// ── 动作标记（让用户清楚看到 AI 在页面上操作了哪里、做了什么）──────
const MARKER_STYLE_ID = "__ai_marker_style__";

function ensureMarkerStyle() {
  if (document.getElementById(MARKER_STYLE_ID)) return;
  const st = document.createElement("style");
  st.id = MARKER_STYLE_ID;
  st.textContent =
    "@keyframes __ai_ripple__{0%{transform:translate(-50%,-50%) scale(0.3);opacity:0.9}100%{transform:translate(-50%,-50%) scale(1);opacity:0}}" +
    "@keyframes __ai_label_fade__{0%{opacity:0}12%{opacity:1}80%{opacity:1}100%{opacity:0}}";
  (document.head || document.documentElement).appendChild(st);
}

/**
 * 在视口坐标 (x,y) 处显示一个动作标记：扩散圆环 + 中心点 + 文字徽章。
 * 坐标为视口 CSS 像素（与 chrome.debugger 注入鼠标事件用的坐标一致），用 position:fixed 直接定位。
 * pointer-events:none 保证不影响页面点击与命中检测；约 1.4s 后自动移除。
 */
function showActionMarker(x, y, label, color = "#f59e0b") {
  try {
    ensureMarkerStyle();
    const ripple = document.createElement("div");
    ripple.className = "__ai_marker__";
    ripple.style.cssText =
      `position:fixed;left:${x}px;top:${y}px;width:46px;height:46px;border:3px solid ${color};` +
      `border-radius:50%;box-sizing:border-box;pointer-events:none;z-index:2147483647;` +
      `animation:__ai_ripple__ 0.7s ease-out forwards;`;
    const dot = document.createElement("div");
    dot.className = "__ai_marker__";
    dot.style.cssText =
      `position:fixed;left:${x}px;top:${y}px;width:10px;height:10px;background:${color};` +
      `border-radius:50%;transform:translate(-50%,-50%);pointer-events:none;z-index:2147483647;` +
      `box-shadow:0 0 0 2px #fff;`;
    const tag = document.createElement("div");
    tag.className = "__ai_marker__";
    tag.textContent = label;
    tag.style.cssText =
      `position:fixed;left:${x}px;top:${y + 16}px;transform:translateX(-50%);background:${color};` +
      `color:#fff;font:bold 12px/1.4 -apple-system,system-ui,sans-serif;padding:2px 8px;border-radius:10px;` +
      `white-space:nowrap;pointer-events:none;z-index:2147483647;box-shadow:0 1px 4px rgba(0,0,0,0.3);` +
      `animation:__ai_label_fade__ 1.4s ease-out forwards;`;
    document.documentElement.append(ripple, dot, tag);
    setTimeout(() => { ripple.remove(); dot.remove(); tag.remove(); }, 1400);
  } catch { /* 标记仅为视觉提示，失败不影响操作 */ }
}

// ── 工具函数 ──────────────────────────────────────────────────

/**
 * 返回元素的第一个可见 ClientRect，null 表示不可见。
 * 参考 Vimium 的 getVisibleClientRect：
 *  - getClientRects() 对行内多段元素比 getBoundingClientRect 更精确
 *  - 过滤 < 3px 的极微小元素（Vimium 阈值）
 *  - computed visibility 检查（继承链，display:none 的后代 getClientRects 返回空）
 */
function getVisibleRect(el) {
  if (!el) return null;
  const rects = el.getClientRects();
  if (!rects.length) return null;
  let style = null; // 懒加载，只在有候选 rect 时才调用 getComputedStyle
  for (const r of rects) {
    if (r.width < 3 || r.height < 3) continue;
    if (!style) style = window.getComputedStyle(el);
    if (style.visibility !== "visible") return null; // 继承链隐藏，所有 rect 均无效
    return r;
  }
  return null;
}

/**
 * 判断元素是否可见（不含视口位置判断）
 */
function isVisible(el) {
  return getVisibleRect(el) !== null;
}

/**
 * 穿透 Shadow DOM 的 elementFromPoint（参考 Vimium）
 * 返回坐标 (x,y) 处最顶层的实际元素，可穿越多层 shadow root
 */
function getElementFromPoint(x, y, root, visited) {
  if (!root) root = document;
  if (!visited) visited = new Set();
  const el = root.elementsFromPoint ? root.elementsFromPoint(x, y)[0] : root.elementFromPoint(x, y);
  if (!el || visited.has(el)) return el;
  visited.add(el);
  if (el.shadowRoot) return getElementFromPoint(x, y, el.shadowRoot, visited) || el;
  return el;
}

/**
 * 获取元素的描述文字
 */
/**
 * 获取元素的描述文字
 */
function getElementText(el) {
  let text = (
      el.innerText?.trim() ||
      (typeof el.value === "string" ? el.value.trim() : "") ||
      el.placeholder?.trim() ||
      el.getAttribute("aria-label")?.trim() ||
      el.getAttribute("title")?.trim() ||
      el.getAttribute("name")?.trim() ||
      el.getAttribute("alt")?.trim() ||
      el.getAttribute("data-testid")?.trim() ||
      ""
  );

  // 【新增核心逻辑】：针对代码 Diff 行、表格行中极短文本的元素（如行号、小图标），补充行级上下文
  if (text.length < 15 && !["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName)) {
    // 寻找最近的行级容器（匹配 table row、列表项或常见的代码行 class）
    const row = el.closest("tr, li, [class*='row'], [class*='line']");
    if (row && row !== el) {
      // 提取整行文本，去除多余换行和空格
      const rowText = (row.innerText || "").replace(/\s+/g, " ").trim();
      // 如果整行文本有实质内容，将代码/行文本追加到该行号的描述中
      if (rowText && rowText.length > text.length) {
        text = text ? `${text} | ${rowText}` : rowText;
      }
    }
  }

  // 截断超长文本，防止单元素占用 Token 过多
  return text.slice(0, 150);
}

/**
 * 获取元素的字段标签（用于告诉 LLM 这个输入框/按钮代表什么）
 * 查找顺序：aria-label → <label for="id"> → 父容器里的 label → placeholder → 前置兄弟文本
 */
function getFieldLabel(el) {
  // 1. aria-label / aria-labelledby
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel) return ariaLabel.trim().slice(0, 50);

  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const labelEl = document.getElementById(labelledBy);
    if (labelEl) return labelEl.innerText?.trim().slice(0, 50);
  }

  // 2. <label for="id">
  if (el.id) {
    const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (label) return label.innerText?.trim().slice(0, 50);
  }

  // 3. 包裹它的 <label>
  const parentLabel = el.closest("label");
  if (parentLabel) {
    const clone = parentLabel.cloneNode(true);
    clone.querySelectorAll("input,select,textarea,button").forEach((c) => c.remove());
    const t = clone.innerText?.trim();
    if (t) return t.slice(0, 50);
  }

  // 4. placeholder
  if (el.placeholder) return el.placeholder.trim().slice(0, 50);

  // 5. 前一个兄弟节点的文本（常见于"出发地 [input]"这种布局）
  let prev = el.previousElementSibling;
  while (prev) {
    const t = prev.innerText?.trim();
    if (t && t.length < 20) return t.slice(0, 50);
    prev = prev.previousElementSibling;
  }

  return "";
}

/**
 * 读取页面内容，返回结构化信息
 * AI 先调用这个，再决定点哪里
 */
/**
 * 检测页面上是否有弹窗/遮罩层覆盖，返回弹窗信息
 * 返回 null 表示无弹窗，否则返回弹窗元素列表（按钮等）
 */
function detectPopupsWithCounter(startId) {
  const popups = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // 只检测明确的弹窗角色或常见弹窗 class/id
  // 不做"备用全局扫描"——那会把导航栏、header 等误判为弹窗
  const candidates = document.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], ' +
    '[class*="cookie"], [class*="consent"], [class*="gdpr"], ' +
    '[id*="cookie"], [id*="consent"], [id*="gdpr"]'
  );

  candidates.forEach((el) => {
    if (!isVisible(el)) return;
    const style = window.getComputedStyle(el);
    const pos = style.position;
    if (pos !== "fixed" && pos !== "absolute") return;

    const rect = el.getBoundingClientRect();
    // 宽度占视口 30%~95%，高度 > 100px，且不贴顶（top > 20px 或者高度不超 80% 说明不是导航栏）
    const isNotNavbar = rect.top > 20 || rect.height < vh * 0.8;
    if (rect.width > vw * 0.3 && rect.height > 100 && isNotNavbar) {
      popups.push(el);
    }
  });

  if (popups.length === 0) return null;

  // 提取弹窗中的可点击元素（关闭/接受按钮等）
  const popupButtons = [];
  let btnCounter = startId;
  popups.forEach((popup) => {
    popup.querySelectorAll('button, [role="button"], a').forEach((btn) => {
      if (!isVisible(btn)) return;
      const text = getElementText(btn);
      if (!text) return;
      elementMap.set(btnCounter, btn);
      btn.setAttribute("data-ai-id", btnCounter);
      popupButtons.push({ id: btnCounter, text });
      btnCounter++;
    });
  });

  return {
    detected: true,
    count: popups.length,
    buttons: popupButtons,
  };
}

function readPage(opts = {}) {
  // maxBodyLength：正文最大字符数。0 / 空 / 非正数 = 不截断（读取完整正文）。
  const maxBodyLength = Number(opts.maxBodyLength) > 0 ? Number(opts.maxBodyLength) : 0;
  const t0 = performance.now();
  const perf = (label) => {
    console.log(`[AI-readPage] ${label}: ${(performance.now() - t0).toFixed(1)}ms`);
  };

  // 若上次 hover_element 强制显示了某些元素，read_page 时保持显示状态，
  // 使 AI 可以在列表中看到并点击它们（点击后 clickElement 会自动恢复）
  // 注意：不在此处调用 restoreHoverRevealed()，让已显示的按钮继续可见

  elementMap.clear();
  let counter = 1;

  // 收集所有可交互元素
  // 参考 Vimium：原生元素 + ARIA role + 事件属性 + tabindex + 框架特有属性
  const selectors = [
    // 原生语义元素
    "a[href]",
    "button",
    'input:not([type="hidden"])',
    "textarea",
    "select",
    "label",
    "details",
    // ARIA 角色（Vimium 完整列表）
    '[role="button"]',
    '[role="link"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="menuitemradio"]',
    '[role="tab"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="option"]',
    '[role="textbox"]',
    '[role="combobox"]',
    '[role="searchbox"]',
    '[role="spinbutton"]',
    '[role="switch"]',
    '[role="slider"]',
    // 内联编辑
    '[contenteditable="true"]',
    // 事件属性（原生 onclick / Angular / Google jsaction）
    "[onclick]",
    "[ng-click]",
    "[data-ng-click]",
    "[jsaction]",
    // 可键盘聚焦的自定义元素（tabindex >= 0，排除 -1 仅程序聚焦）
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");

  // 分两类收集：语义导航区元素 优先，其余普通元素次之
  const navElements = [];
  const otherElements = [];

  // ── 优先扫描富文本编辑器（TinyMCE iframe + ProseMirror/Quill contenteditable）──
  // 这类编辑器在复杂表单页面中往往夹在大量普通元素之间，提前加入 otherElements 保证可见
  function getRichEditorLabel(el) {
    const parent = el.closest('[class*="field"], [class*="editor"], [class*="form"], .control, .field-group, td, li, .description');
    if (!parent) return "";
    const lbl = parent.querySelector('label, .label, legend, th');
    return lbl?.innerText?.trim() || "";
  }

  // 1. TinyMCE iframe
  try {
    const iframeSelectors = [
      'iframe[id$="_ifr"]', 'iframe.mce-content-iframe',
      'iframe[title*="Rich"]', 'iframe[title*="Editor"]', 'iframe[title*="editor"]',
    ].join(",");
    for (const iframe of document.querySelectorAll(iframeSelectors)) {
      try {
        const iframeBody = iframe.contentDocument?.body;
        if (!iframeBody || !iframeBody.isContentEditable) continue;
        const lbl = getRichEditorLabel(iframe);
        otherElements.push({ el: iframe, info: {
          tag: "iframe", type: "richeditor",
          text: lbl || "(rich text editor)", href: "",
          ...(lbl ? { label: lbl } : {}),
        }});
      } catch { /* 跨域 iframe 跳过 */ }
    }
  } catch { /* 忽略 */ }

  // 2. ProseMirror / Quill / Atlassian Editor（contenteditable div）
  // 普通 [contenteditable="true"] 已在主选择器里，但在大型页面中可能排在列表靠后
  // 这里单独扫描「外层编辑区容器」并优先加入列表
  try {
    const ceSelectors = [
      '.ProseMirror[contenteditable]',
      '.ql-editor[contenteditable]',
      '.ak-editor-content-area[contenteditable]',
      '[data-editor][contenteditable]',
      '[class*="editor"][contenteditable="true"]',
      '[class*="Editor"][contenteditable="true"]',
      '[role="textbox"][aria-multiline="true"]',
    ].join(",");
    for (const el of document.querySelectorAll(ceSelectors)) {
      if (!el.isContentEditable) continue;
      if (!isVisible(el)) continue;
      const lbl = getRichEditorLabel(el);
      otherElements.push({ el, info: {
        tag: el.tagName.toLowerCase(), type: "richeditor",
        text: lbl || el.innerText?.trim().slice(0, 40) || "(rich text editor)",
        href: "",
        ...(lbl ? { label: lbl } : {}),
      }});
    }
  } catch { /* 忽略 */ }

  perf(`richEditor pre-scan: ${otherElements.length}`);

  // 通用模态框检测：方案一（z-index最大值）+ 方案二（body overflow:hidden）
  // 不依赖任何框架 class 名，适配 JIRA、Ant Design、Element UI、自定义弹窗等
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  function detectActiveModal() {
    // 方案二：body overflow:hidden 是"有模态框打开"的强信号
    const bodyOverflow = window.getComputedStyle(document.body).overflow;
    const htmlOverflow = window.getComputedStyle(document.documentElement).overflow;
    const hasModalSignal = bodyOverflow === "hidden" || htmlOverflow === "hidden";

    // 方案一：找 z-index 最高的、足够大的、包含交互元素的定位元素
    let best = null;
    let bestZ = 0;
    // 只扫描可能是弹窗容器的元素，避免遍历整个 DOM
    const candidates = document.querySelectorAll(
      'body > *, body > * > *, [style*="z-index"], [class*="modal"], [class*="dialog"], [class*="popup"], [class*="overlay"], [class*="layer"], [role="dialog"]'
    );
    for (const el of candidates) {
      const style = window.getComputedStyle(el);
      if (style.position !== "fixed" && style.position !== "absolute") continue;
      if (style.display === "none" || style.visibility === "hidden") continue;
      const z = parseInt(style.zIndex) || 0;
      if (z <= bestZ) continue;
      const r = el.getBoundingClientRect();
      // 足够大（宽高各超过视口的 25%）才认为是弹窗
      if (r.width < vw * 0.25 || r.height < vh * 0.25) continue;
      // 必须包含至少一个交互元素
      if (!el.querySelector("input, button, textarea, select, a[href]")) continue;
      best = el;
      bestZ = z;
    }

    // 只有满足以下任一条件才返回模态框：
    // 1. body 有 overflow:hidden 且找到了候选元素
    // 2. 候选元素 z-index 极高（>= 1000），即便没有 overflow:hidden 信号
    if (best && (hasModalSignal || bestZ >= 1000)) return best;
    return null;
  }

  let activeModal = null;
  try { activeModal = detectActiveModal(); } catch { /* 忽略 */ }

  // 检测页面中存在的可滚动子容器（DataTables、虚拟列表等固定高度+overflow:auto的区域）
  // 这些容器本身在视口内时，容器内部超出容器可视高度的元素也应纳入识别
  // 只扫描常见的容器标签，避免遍历整个 DOM
  const scrollContainers = [];
  try {
    const scrollCandidates = document.querySelectorAll(
      "div, section, article, main, aside, ul, ol, tbody, table, " +
      '[class*="scroll"], [class*="table-body"], [class*="list-wrap"], [class*="grid-body"]'
    );
    for (const el of scrollCandidates) {
      if (!isVisible(el)) continue;
      const s = window.getComputedStyle(el);
      const overflowY = s.overflowY;
      if (overflowY !== "auto" && overflowY !== "scroll") continue;
      // 容器实际内容超出自身高度（确实可滚动），且容器本身有一定高度
      if (el.scrollHeight <= el.clientHeight + 20) continue;
      if (el.clientHeight < 100) continue;
      // 容器本身须在浏览器视口内
      const r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
      scrollContainers.push(el);
    }
  } catch { /* 忽略 */ }

  function isInViewport(el) {
    // 模态框内的元素：不做视口过滤，全部纳入
    if (activeModal && activeModal.contains(el)) return true;
    // 可滚动子容器（DataTables等）内的元素：只要容器本身在视口内就纳入，
    // 避免容器内超出视口部分的行被误过滤
    for (const sc of scrollContainers) {
      if (sc.contains(el)) return true;
    }
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
  }

  const rawList = Array.from(document.querySelectorAll(selectors));
  perf(`querySelectorAll done (${rawList.length} raw elements, modal=${!!activeModal})`);

  // 整体扫描超时（ms）：防止在超大页面（GitLab MR / 长 diff）上阻塞主线程
  // 超时后停止继续扫描，返回已收集的部分结果，并附 timed_out:true
  const SCAN_TIMEOUT_MS = 6000;
  let timedOut = false;

  // 只对表单控件调用 getFieldLabel（含 cloneNode，开销大）
  const FORM_TAGS = new Set(["input", "textarea", "select"]);
  // 预扫描已加入的元素集合，避免重复
  const preScannedSet = new Set(otherElements.map((e) => e.el));

  for (const el of rawList) {
    if (performance.now() - t0 > SCAN_TIMEOUT_MS) { timedOut = true; break; }
    if (preScannedSet.has(el)) continue; // 富文本编辑器已优先加入，跳过

    // Vimium 式可见性：getClientRects + 3px + computed visibility
    const visRect = getVisibleRect(el);
    if (!visRect) continue;

    // 视口过滤（模态框 / 滚动容器内元素豁免）
    if (!isInViewport(el)) continue;

    // Vimium 式遮挡过滤：中心点处最顶层元素必须是该元素本身或其父/子
    // 仅对视口内普通元素做检测，避免误删模态框/滚动容器内被裁剪的元素
    const isExempt = (activeModal && activeModal.contains(el)) ||
                     scrollContainers.some((sc) => sc.contains(el));
    if (!isExempt) {
      try {
        const cx = visRect.left + visRect.width * 0.5;
        const cy = visRect.top + visRect.height * 0.5;
        const top = getElementFromPoint(cx, cy);
        if (top && !el.contains(top) && !top.contains(el)) continue; // 被其他元素完全遮挡
      } catch { /* 忽略，宁可误报也不漏报 */ }
    }

    const text = getElementText(el);
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute("type") || "";
    const href = el.href || "";

    // label 只在表单控件或 contenteditable 上提取，其他跳过
    let label = "";
    if (FORM_TAGS.has(tag) || el.isContentEditable) {
      try { label = getFieldLabel(el); } catch { /* 忽略 */ }
    }

    // tabindex 元素无文本时跳过（避免大量空 div 进入列表）
    if (!text && el.getAttribute("tabindex") !== null && tag === "div") continue;

    const info = {
      tag, type,
      text: text || `(${tag})`,
      href: href ? href.slice(0, 80) : "",
      ...(label ? { label } : {}),
      ...(tag === "select" ? {
        options: Array.from(el.options).filter((o) => o.value !== "").map((o) => String(o.text).trim()),
      } : {}),
      // combobox textarea：暴露关联隐藏 select 的选项，让 AI 知道可选值
      ...(tag === "textarea" && el.getAttribute("role") === "combobox" ? (() => {
        const sid = (el.id || "").replace(/-textarea$/, "");
        const sel = sid ? document.getElementById(sid) : null;
        if (sel && sel.tagName === "SELECT") {
          return { options: Array.from(sel.options).filter((o) => o.value !== "").map((o) => String(o.text).trim()) };
        }
        return {};
      })() : {}),
    };

    const inNav = el.closest('nav, [role="navigation"], header');
    if (inNav) {
      navElements.push({ el, info });
    } else {
      otherElements.push({ el, info });
    }
  }

  perf(`element loop done (nav=${navElements.length} other=${otherElements.length})`);

  // ── 补充扫描：分两步捕获主选择器漏掉的可点击元素 ──────────────
  const capturedSet = new Set(rawList);
  const suppElements = [];

  // 第一步：优先扫描浮动容器（下拉菜单、弹窗等动态追加到 body 末尾的层）
  // Element UI / Ant Design 等框架的 dropdown 都是 position:fixed/absolute 高层级浮层
  const floatContainers = document.querySelectorAll(
    '[class*="dropdown"], [class*="popper"], [class*="picker__panel"], ' +
    '[class*="select-dropdown"], [role="listbox"], [role="menu"], [role="tooltip"]'
  );
  for (const container of floatContainers) {
    if (!isVisible(container)) continue;
    const cStyle = window.getComputedStyle(container);
    if (cStyle.position !== "fixed" && cStyle.position !== "absolute") continue;
    for (const el of container.querySelectorAll("li, [class*='item'], [class*='option']")) {
      if (capturedSet.has(el)) continue;
      if (!isVisible(el)) continue;
      if (!isInViewport(el)) continue;
      const text = el.innerText?.trim() || "";
      if (!text || text.length > 100) continue;
      suppElements.push({ el, info: {
        tag: el.tagName.toLowerCase(), type: "", text: text.slice(0, 120), href: "",
      }});
    }
  }

  // 第二步：常规 cursor:pointer 扫描（处理 Vue/React JS 绑定事件的普通可点击元素）
  // 注意：getComputedStyle 开销极大，大型页面（GitLab diff 等）可能有数万个节点
  // 用 timedOut 检查 + 节点数上限双重保护，避免长时间阻塞主线程
  // 含 a：主选择器只收 a[href]，Element-UI/Vue 表格里的无 href 锚点（工单号、标题等
  // JS 事件绑定的伪链接）会漏掉，这里靠 cursor:pointer 补回，避免 AI 误点表头/整行
  const capturedSetFull = new Set([...rawList, ...suppElements.map((e) => e.el)]);
  const suppNodeList = timedOut ? [] : document.querySelectorAll("a, span, div, li, td, p");
  for (const el of suppNodeList) {
    if (performance.now() - t0 > SCAN_TIMEOUT_MS) { timedOut = true; break; }
    if (capturedSetFull.has(el)) continue;
    if (!isVisible(el)) continue;
    if (!isInViewport(el)) continue;
    const text = el.innerText?.trim() || "";
    const firstLine = text.split("\n")[0].trim();
    if (firstLine.length > 80) continue;
    if (window.getComputedStyle(el).cursor === "pointer") {
      const displayText = firstLine
        || el.getAttribute("data-placeholder")?.trim()
        || el.getAttribute("placeholder")?.trim()
        || el.getAttribute("aria-label")?.trim()
        || `(${el.tagName.toLowerCase()})`;
      suppElements.push({ el, info: {
        tag: el.tagName.toLowerCase(), type: "", text: displayText.slice(0, 120), href: "",
      }});
    }
  }
  perf(`supp scan done (float=${floatContainers.length} found=${suppElements.length})`);

  // ── 第三步：可见短文字叶子兜底补扫（"框文字"，不依赖标签/role/cursor）──
  // 蓝鲸等自研框架的导航/菜单项常无任何语义标记（非 a/button、无 role/href/onclick，
  // 外层 wrapper 还是 tabindex="-1"），cursor 也可能取不到，前两步会整条漏掉。
  // 这里改用最通用的信号「有可见文字」：遍历文字节点、取其直接父元素（天然是文字叶子），
  // 把短文字项框出来。点击由 CDP 打坐标完成，不要求命中"正确元素"——真实事件会冒泡到
  // 该位置上的处理器。长度上限排除正文段落；视口过滤把量控制在一屏内；与已识别元素去重。
  const TEXT_LEAF_MAX_LEN = 40;  // 超过视为正文，不框
  const TEXT_LEAF_CAP = 400;     // 单次上限，防超大页面撑爆
  const TEXT_LEAF_SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "PATH", "G", "HTML", "BODY", "HEAD", "OPTION",
  ]);
  let textLeafCount = 0;
  try {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.textContent && n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    let tn;
    while ((tn = walker.nextNode())) {
      if (performance.now() - t0 > SCAN_TIMEOUT_MS) { timedOut = true; break; }
      if (textLeafCount >= TEXT_LEAF_CAP) break;
      const el = tn.parentElement;
      if (!el || capturedSetFull.has(el)) continue;
      if (TEXT_LEAF_SKIP_TAGS.has(el.tagName)) continue;
      const firstLine = tn.textContent.trim().split("\n")[0].trim();
      if (!firstLine || firstLine.length > TEXT_LEAF_MAX_LEN) continue;
      // 必须是文字叶子：若有带文字的子元素，应框更小的子元素而非此容器
      let hasTextChild = false;
      for (const c of el.children) { if ((c.innerText || "").trim()) { hasTextChild = true; break; } }
      if (hasTextChild) continue;
      if (!isVisible(el)) continue;
      if (!isInViewport(el)) continue;
      // 祖先已被识别为可交互 → 跳过，避免按钮/链接内文字重复成项（限深 8 层）
      let anc = el.parentElement, dup = false, depth = 0;
      while (anc && depth < 8) { if (capturedSetFull.has(anc)) { dup = true; break; } anc = anc.parentElement; depth++; }
      if (dup) continue;
      capturedSetFull.add(el);
      suppElements.push({ el, info: {
        tag: el.tagName.toLowerCase(), type: "", text: firstLine.slice(0, 60), href: "",
      }});
      textLeafCount++;
    }
  } catch { /* 忽略 DOM 遍历异常 */ }
  perf(`text-leaf scan done (added=${textLeafCount} total supp=${suppElements.length})`);

  // ── Shadow DOM 穿透扫描：Web Component（如 bili-comments）内部的可交互元素 ──
  // document.querySelectorAll 无法穿透 shadow root，需手动遍历所有 open shadowRoot
  const shadowElements = [];
  try {
    const shadowSelectors = [
      "a[href]", "button", 'input:not([type="hidden"])', "textarea", "select",
      '[role="button"]', '[role="textbox"]', '[role="combobox"]', '[contenteditable="true"]',
    ].join(",");
    const capturedAll = new Set([...rawList, ...suppElements.map((e) => e.el)]);

    function collectFromShadow(root, depth) {
      if (depth > 6) return;
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          try {
            for (const inner of el.shadowRoot.querySelectorAll(shadowSelectors)) {
              if (capturedAll.has(inner)) continue;
              if (!isVisible(inner)) continue;
              capturedAll.add(inner);
              const tag = inner.tagName.toLowerCase();
              const text = getElementText(inner) || `(${tag})`;
              shadowElements.push({ el: inner, info: {
                tag, type: inner.getAttribute("type") || "",
                text: text.slice(0, 120), href: inner.href || "",
              }});
            }
          } catch { /* 跨域 shadow root 跳过 */ }
          try { collectFromShadow(el.shadowRoot, depth + 1); } catch { /* 忽略 */ }
        }
      }
    }
    if (!timedOut) collectFromShadow(document, 0);
  } catch { /* 忽略 shadow DOM 错误 */ }
  perf(`shadow scan done (found=${shadowElements.length} timedOut=${timedOut})`);

  // 先放导航区元素，再放其他元素，最后放补充元素，最后是 shadow DOM 元素
  const allEntries = []; // { el, id, info }
  const elements = [];
  for (const { el, info } of [...navElements, ...otherElements, ...suppElements, ...shadowElements]) {
    info.id = counter;
    elementMap.set(counter, el);
    el.setAttribute("data-ai-id", counter);
    elements.push(info);
    allEntries.push({ el, id: counter, info });
    counter++;
  }

  // 渲染覆盖层（异步，不阻塞 readPage 返回）
  setTimeout(() => {
    try { renderOverlay(allEntries); } catch { /* 忽略渲染错误 */ }
  }, 0);

  perf("elementMap built");

  perf("elementMap built");
  // 提取页面主要文本：优先取语义主内容区，避免导航/广告/SVG路径噪音
  const mainEl =
    document.querySelector("main, [role='main'], article, #content, #main") ||
    document.body;
  const textClone = mainEl.cloneNode(true);
  textClone.querySelectorAll("script, style, noscript, svg, nav, header, footer").forEach((el) => el.remove());
  const fullText = (textClone.textContent || "")
    .replace(/\s+/g, " ")
    .trim();
  // 默认不截断（maxBodyLength=0）；设置了上限且超出时才截断，并标记 body_text_truncated
  const bodyTruncated = maxBodyLength > 0 && fullText.length > maxBodyLength;
  const bodyText = bodyTruncated ? fullText.slice(0, maxBodyLength) : fullText;
  perf(`bodyText done (len=${bodyText.length}${bodyTruncated ? `/${fullText.length} 截断` : ""})`);

  perf(`TOTAL elements=${elements.length} modal=${!!activeModal} timedOut=${timedOut}`);
  return {
    url: window.location.href,
    title: document.title,
    body_text: bodyText,
    interactive_elements: elements,
    total_elements: elements.length,
    active_modal: activeModal ? true : false,
    ...(bodyTruncated ? { body_text_truncated: true, body_text_full_length: fullText.length } : {}),
    ...(timedOut ? { timed_out: true, warning: "页面元素过多，扫描已在 6s 后截断，当前屏幕内元素仍完整收录" } : {}),
  };
}

/**
 * 计算元素的真实点击坐标（视口坐标，CSS 像素），供 background 用 chrome.debugger
 * 在该坐标派发真实鼠标事件（isTrusted=true）。本函数【不派发任何合成事件】——
 * 真正的点击由 CDP Input.dispatchMouseEvent 完成，这样才能绕过只认可信事件的反自动化逻辑。
 */
function getClickPoint(id, kind = "click", label = null) {
  const el = elementMap.get(id);
  if (!el) return { success: false, error: `元素 #${id} 不存在，请先调用 read_page` };

  // 恢复之前 hover 强制显示的元素（避免页面 DOM 残留异常样式）
  restoreHoverRevealed();

  // 用 instant 滚动：smooth 是异步的，紧接着读取的坐标会过期；instant 保证坐标已是最终位置
  try {
    el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
  } catch {
    el.scrollIntoView({ block: "center" });
  }

  // 取可见矩形中心（getVisibleRect 对行内/多段元素比 getBoundingClientRect 更准）
  const rect = getVisibleRect(el) || el.getBoundingClientRect();
  if (!rect || rect.width === 0 || rect.height === 0) {
    return { success: false, error: `元素 #${id} 不可见，无法点击` };
  }

  let x = rect.left + rect.width / 2;
  let y = rect.top + rect.height / 2;

  // 命中校验：中心点最顶层元素应是目标本身或其后代/祖先；
  // 若被遮挡（图标、子节点、浮层），在可见矩形内换几个采样点
  const hits = (px, py) => {
    if (px < 0 || py < 0 || px >= window.innerWidth || py >= window.innerHeight) return false;
    const top = getElementFromPoint(px, py);
    if (!top) return false;
    return top === el || el.contains(top) || top.contains(el);
  };

  if (!hits(x, y)) {
    const cand = [
      [rect.left + rect.width * 0.25, rect.top + rect.height * 0.5],
      [rect.left + rect.width * 0.75, rect.top + rect.height * 0.5],
      [rect.left + rect.width * 0.5,  rect.top + rect.height * 0.25],
      [rect.left + rect.width * 0.5,  rect.top + rect.height * 0.75],
      [rect.left + 3, rect.top + 3],
    ];
    const found = cand.find(([px, py]) => hits(px, py));
    if (found) { [x, y] = found; }
    // 没找到也继续：shadow/复杂层级里 elementFromPoint 可能判断不准，仍按中心点点击
  }

  // 元素闪烁 + 动作标记：让用户清楚看到操作了哪里、做了什么
  // 点击=橙色，悬浮=紫色（与 read_page 的蓝色编号标注区分）。文字由 background 按语言传入。
  const isHover = kind === "hover";
  const color = isHover ? "#818cf8" : "#f59e0b";
  flashElement(el, color);
  showActionMarker(x, y, label || (isHover ? "悬浮" : "点击"), color);

  return {
    success: true,
    x: Math.round(x),
    y: Math.round(y),
    text: getElementText(el) || el.tagName,
  };
}

/**
 * 根据编号点击元素
 */
function clickElement(id, label = null) {
  const el = elementMap.get(id);
  if (!el) return { success: false, error: `元素 #${id} 不存在，请先调用 read_page` };

  // 点击后恢复之前 hover 强制显示的元素（避免页面 DOM 残留异常样式）
  restoreHoverRevealed();

  try {
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.focus();

    const rect2 = el.getBoundingClientRect();
    const cx = Math.round(rect2.left + rect2.width / 2);
    const cy = Math.round(rect2.top  + rect2.height / 2);

    // 参考 Vimium simulateClick：加 view/detail 让框架识别为真实用户操作
    // 事件顺序与 Vimium 一致：pointerover → mouseover → pointerdown → mousedown → pointerup → mouseup → click
    const base = { bubbles: true, cancelable: true, composed: true, view: window, detail: 1, clientX: cx, clientY: cy };
    const pbase = { ...base, pointerId: 1, isPrimary: true };

    // 模拟鼠标移动轨迹（让依赖 mousemove 的组件正确响应）
    const startX = Math.round(rect2.left + 2);
    const startY = Math.round(rect2.top  + 2);
    for (let i = 1; i <= 3; i++) {
      const mx = Math.round(startX + (cx - startX) * i / 3);
      const my = Math.round(startY + (cy - startY) * i / 3);
      el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, composed: true, view: window, clientX: mx, clientY: my }));
    }

    el.dispatchEvent(new PointerEvent("pointerover",  { ...pbase }));
    el.dispatchEvent(new MouseEvent("mouseover",      { ...base }));
    el.dispatchEvent(new MouseEvent("mouseenter",     { ...base, bubbles: false }));
    el.dispatchEvent(new PointerEvent("pointerdown",  { ...pbase }));
    el.dispatchEvent(new MouseEvent("mousedown",      { ...base }));
    el.dispatchEvent(new PointerEvent("pointerup",    { ...pbase }));
    el.dispatchEvent(new MouseEvent("mouseup",        { ...base }));
    el.dispatchEvent(new MouseEvent("click",          { ...base }));

    // 橙色闪烁 + 动作标记：区别于 read_page 时的蓝色标注，让用户清楚看到点了哪里
    flashElement(el, "#f59e0b");
    showActionMarker(cx, cy, label || "点击", "#f59e0b");

    return { success: true, message: `点击了: ${getElementText(el) || el.tagName}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/**
 * 根据编号在输入框中输入文字
 */
function typeText(id, text, clearFirst = true, label = null) {
  const el = elementMap.get(id);
  if (!el) return { success: false, error: `元素 #${id} 不存在，请先调用 read_page` };
  const mark = label || "输入";

  try {
    el.scrollIntoView({ behavior: "smooth", block: "center" });

    // 输入前先派发完整点击序列（与 clickElement 一致）
    // 目的：触发输入框 click 时可能出现的弹框/下拉/搜索面板，
    // 使后续输入发生在正确的上下文中
    const r2 = el.getBoundingClientRect();
    const cx2 = Math.round(r2.left + r2.width / 2);
    const cy2 = Math.round(r2.top  + r2.height / 2);
    const base2 = { bubbles: true, cancelable: true, composed: true, view: window, detail: 1, clientX: cx2, clientY: cy2 };
    const pbase2 = { ...base2, pointerId: 1, isPrimary: true };
    el.dispatchEvent(new PointerEvent("pointerover",  { ...pbase2 }));
    el.dispatchEvent(new MouseEvent("mouseover",      { ...base2 }));
    el.dispatchEvent(new PointerEvent("pointerdown",  { ...pbase2 }));
    el.dispatchEvent(new MouseEvent("mousedown",      { ...base2 }));
    el.dispatchEvent(new PointerEvent("pointerup",    { ...pbase2 }));
    el.dispatchEvent(new MouseEvent("mouseup",        { ...base2 }));
    el.dispatchEvent(new MouseEvent("click",          { ...base2 }));

    // 点击后检查焦点是否转移到了新元素（如弹框里的搜索框）
    // 若焦点已落在另一个可输入元素上，优先对该元素输入，而非原始元素
    const focusedEl = document.activeElement;
    const isFocusable = (e) => e && (
      e.tagName === "INPUT" || e.tagName === "TEXTAREA" || e.isContentEditable
    );
    const target = (isFocusable(focusedEl) && focusedEl !== el && focusedEl !== document.body)
      ? focusedEl
      : el;

    target.focus();

    // ── Jira / AUI combobox textarea（role="combobox" + 关联隐藏 select）──
    // 这类组件不能靠 AJAX 候选列表，直接操作隐藏 select 并通知 Jira 更新 UI
    if (target.tagName === "TEXTAREA" && target.getAttribute("role") === "combobox") {
      // 尝试找关联的隐藏 select（命名规律：textarea id 去掉 "-textarea" 后缀）
      const textareaId = target.id || "";
      const selectId = textareaId.replace(/-textarea$/, "");
      const hiddenSelect = selectId ? document.getElementById(selectId) : null;

      if (hiddenSelect && hiddenSelect.tagName === "SELECT") {
        const opts = Array.from(hiddenSelect.options).filter((o) => o.value !== "");
        const norm = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
        const needle = norm(text);
        const match =
          opts.find((o) => norm(o.text) === needle) ||
          opts.find((o) => norm(o.text).includes(needle)) ||
          opts.find((o) => needle.includes(norm(o.text)));
        if (!match) {
          const available = opts.map((o) => String(o.text).trim());
          return { success: false, error: `combobox 关联 select 中没有匹配"${text}"的选项`, options: available };
        }
        // 删除 Jira 动态注入的 free-input option（value 是文字字符串而非数值 ID）
        // 若保留，提交时会用 free-input 的文字 value，导致"ID 不存在"报错
        hiddenSelect.querySelectorAll("option.free-input").forEach((o) => o.remove());
        // 选中对应 option（multi-select 用 option.selected = true）
        match.selected = true;
        hiddenSelect.dispatchEvent(new Event("input",  { bubbles: true }));
        hiddenSelect.dispatchEvent(new Event("change", { bubbles: true }));
        // 清空 textarea，避免 data-submit-input-val="true" 把文字当 ID 提交
        target.value = "";
        target.dispatchEvent(new Event("input", { bubbles: true }));
        flashElement(target, "#10b981", mark);
        return { success: true, message: `已在 combobox 中选择：${String(match.text).trim()}` };
      }
      // 找不到关联 select，继续走普通 textarea 输入流程
    }

    // ── 原生 <select>：直接设置 value + 触发 change ──────────────
    if (target.tagName === "SELECT") {
      const opts = Array.from(target.options).filter((o) => o.value !== "");
      const norm = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
      const needle = norm(text);
      const match =
        opts.find((o) => norm(o.text) === needle) ||
        opts.find((o) => norm(o.text).includes(needle)) ||
        opts.find((o) => needle.includes(norm(o.text)));
      if (!match) {
        const available = opts.map((o) => String(o.text).trim());
        return { success: false, error: `select 中没有匹配"${text}"的选项`, options: available };
      }
      target.value = match.value;
      target.dispatchEvent(new Event("input",  { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      flashElement(target, "#10b981", mark);
      return { success: true, message: `已选择 select 选项：${String(match.text).trim()}` };
    }

    const isContentEditable = target.isContentEditable;
    const isRichEditorIframe = el.tagName.toLowerCase() === "iframe";

    if (isRichEditorIframe) {
      // TinyMCE / 其他富文本编辑器 iframe
      // 直接操作 iframe 的 contentDocument.body（contenteditable 区域）
      const iframeBody = el.contentDocument?.body;
      if (!iframeBody) return { success: false, error: "无法访问 iframe 内容，可能是跨域限制" };
      iframeBody.focus();
      if (clearFirst) {
        iframeBody.ownerDocument.execCommand("selectAll", false, null);
        iframeBody.ownerDocument.execCommand("delete", false, null);
      }
      for (const char of text) {
        iframeBody.dispatchEvent(new KeyboardEvent("keydown",  { key: char, bubbles: true }));
        iframeBody.dispatchEvent(new KeyboardEvent("keypress", { key: char, bubbles: true }));
        iframeBody.ownerDocument.execCommand("insertText", false, char);
        iframeBody.dispatchEvent(new KeyboardEvent("keyup",    { key: char, bubbles: true }));
      }
      iframeBody.dispatchEvent(new Event("input", { bubbles: true }));
      flashElement(el, "#10b981", mark);
      return { success: true, message: `在富文本编辑器(iframe)中输入了: "${text}"` };
    }

    if (clearFirst) {
      if (isContentEditable) {
        target.textContent = "";
      } else {
        target.value = "";
      }
      target.dispatchEvent(new Event("input", { bubbles: true }));
    }

    if (isContentEditable) {
      // contenteditable（YouTube 评论框、Notion、富文本编辑器等）
      target.focus();
      if (clearFirst) {
        document.execCommand("selectAll", false, null);
      }
      for (const char of text) {
        target.dispatchEvent(new KeyboardEvent("keydown",  { key: char, bubbles: true }));
        target.dispatchEvent(new KeyboardEvent("keypress", { key: char, bubbles: true }));
        document.execCommand("insertText", false, char);
        target.dispatchEvent(new KeyboardEvent("keyup",    { key: char, bubbles: true }));
      }
    } else {
      // 普通 input / textarea
      target.value = text;
    }
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    target.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));

    // 绿色闪烁 + 动作标记：表示正在输入
    flashElement(target, "#10b981", mark);

    const redirected = target !== el ? ` (焦点已转移到弹框内的输入框)` : "";
    return { success: true, message: `在输入框输入了: "${text}"${redirected}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/**
 * 模拟按下 Enter 或其他键
 */
function pressKey(key, label = null) {
  const focused = document.activeElement;
  if (!focused) return { success: false, error: "没有聚焦的元素" };

  const eventInit = { key, bubbles: true, cancelable: true };
  focused.dispatchEvent(new KeyboardEvent("keydown", eventInit));
  focused.dispatchEvent(new KeyboardEvent("keyup", eventInit));

  // 如果是 Enter，也尝试提交表单
  if (key === "Enter") {
    const form = focused.closest("form");
    if (form) form.submit();
  }

  // 在聚焦元素上闪烁 + 标记，让用户看到按键作用在哪
  if (focused !== document.body) flashElement(focused, "#a855f7", label || `⌨ ${key}`);
  return { success: true, message: `按下了 ${key}` };
}

/**
 * 在当前聚焦元素上显示动作标记（供 background 用 chrome.debugger 注入真实按键后调用）。
 * 真实按键由 CDP Input.dispatchKeyEvent 完成，这里只负责视觉标注。
 */
function markFocused(label, color = "#a855f7") {
  const el = document.activeElement;
  if (!el || el === document.body) return { success: true, marked: false };
  flashElement(el, color, label);
  return { success: true, marked: true };
}

/**
 * 滚动页面
 */
function scrollPage(direction, pixels = 500) {
  const amount = direction === "down" ? pixels : -pixels;
  window.scrollBy({ top: amount, behavior: "smooth" });
  return {
    success: true,
    message: `向${direction === "down" ? "下" : "上"}滚动了 ${pixels}px`,
  };
}

/**
 * 批量填写表单字段，一次完成所有输入，减少 LLM 调用次数
 */
function fillForm(fields) {
  const results = [];
  let successCount = 0;

  for (const { id, value } of fields) {
    const el = elementMap.get(id);
    if (!el) {
      results.push({ id, success: false, error: `元素 #${id} 不存在` });
      continue;
    }
    try {
      el.scrollIntoView({ behavior: "instant", block: "center" });
      el.focus();
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();

      const norm = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
      const needle = norm(value);

      if (tag === "select") {
        // 修复1：原生 select 增强模糊匹配并补充 input 事件（解决“研发需求类型”问题）
        const opt = Array.from(el.options).find(
            (o) => o.value === String(value) || norm(o.text) === needle || norm(o.text).includes(needle)
        );
        if (opt) {
          el.value = opt.value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
          throw new Error(`下拉框中没有匹配 "${value}" 的选项`);
        }
      } else if (tag === "textarea" && el.getAttribute("role") === "combobox") {
        // 修复2：单独处理 Jira/AUI Combobox 的隐藏 select（解决“模块/修复版本”问题）
        const selectId = (el.id || "").replace(/-textarea$/, "");
        const hiddenSelect = selectId ? document.getElementById(selectId) : null;
        if (hiddenSelect && hiddenSelect.tagName === "SELECT") {
          const opt = Array.from(hiddenSelect.options).find(
              (o) => o.value === String(value) || norm(o.text) === needle || norm(o.text).includes(needle)
          );
          if (opt) {
            // 清除 Jira 动态注入的残留伪造 option，防止提交报错
            hiddenSelect.querySelectorAll("option.free-input").forEach((o) => o.remove());
            opt.selected = true;
            hiddenSelect.dispatchEvent(new Event("input", { bubbles: true }));
            hiddenSelect.dispatchEvent(new Event("change", { bubbles: true }));
            // 清空 textarea，防止文本覆盖已选的 ID
            el.value = "";
            el.dispatchEvent(new Event("input", { bubbles: true }));
          } else {
            throw new Error(`隐藏下拉框中没有匹配 "${value}" 的选项`);
          }
        }

      } else if (type === "checkbox" || type === "radio") {
        // checkbox/radio：按布尔值设置 checked 状态
        const checked = value === true || value === 1 || value === "true" || value === "1";
        if (el.checked !== checked) {
          el.checked = checked;
          el.dispatchEvent(new Event("change", { bubbles: true }));
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } else if (tag === "iframe") {
        // TinyMCE 等富文本编辑器 iframe
        const iframeBody = el.contentDocument?.body;
        if (iframeBody) {
          iframeBody.focus();
          iframeBody.ownerDocument.execCommand("selectAll", false, null);
          iframeBody.ownerDocument.execCommand("delete", false, null);
          for (const char of String(value)) {
            iframeBody.ownerDocument.execCommand("insertText", false, char);
          }
          iframeBody.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } else if (el.isContentEditable) {
        // contenteditable（富文本框）：逐字符模拟输入
        document.execCommand("selectAll", false, null);
        for (const char of String(value)) {
          el.dispatchEvent(new KeyboardEvent("keydown",  { key: char, bubbles: true }));
          document.execCommand("insertText", false, char);
          el.dispatchEvent(new KeyboardEvent("keyup",    { key: char, bubbles: true }));
        }
      } else {
        // 普通 input / textarea
        el.value = "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.value = String(value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
      }

      flashElement(el, "#10b981");
      results.push({ id, success: true, value });
      successCount++;
    } catch (e) {
      results.push({ id, success: false, error: e.message });
    }
  }

  return {
    success: true,
    filled: successCount,
    total: fields.length,
    results,
    message: `批量填写完成：${successCount}/${fields.length} 个字段`,
  };
}

/**
 * 悬浮在元素上（只触发 hover 事件，不点击）
 * 用于展开 hover 触发的下拉菜单，再 read_page 查看子项后点击目标
 *
 * 额外处理：CSS :hover 伪类无法被 JS 事件触发，因此在派发事件后，
 * 主动扫描悬浮目标所在行/容器内被隐藏的交互元素，通过内联 style 强制显示，
 * 使后续 read_page 能检测到这些按钮（如 GitLab 的"添加评论"按钮）。
 */
/**
 * CSS :hover 补偿：强制显示悬浮目标所在行/容器内被隐藏的交互元素。
 * GitLab / GitHub 等平台的"添加评论"按钮通过 CSS tr:hover .btn { display:block } 实现，
 * 真实/合成 hover 之外，这里再主动把隐藏按钮显示出来，确保后续 read_page 能检测到。
 * 返回 { revealed, line_context }。调用前需自行 restoreHoverRevealed()。
 */
function revealHoverButtons(el) {
  const rect = el.getBoundingClientRect();

  // 容器策略：
  // 1. 优先取最近的 <tr> 祖先（表格型 diff 布局，如 GitLab/GitHub）
  //    精确限定到"当前行"，避免 <tbody> 跨多行、reveal 出错行的 + 按钮
  // 2. 降级：沿 DOM 向上找高度 ≤ max(height×5, 100px) 的最大祖先（非表格布局通用）
  let container = el.closest("tr") || null;
  if (!container) {
    const ROW_MAX_H = Math.max(rect.height * 5, 100);
    container = el.parentElement;
    let probe = el.parentElement;
    while (probe && probe !== document.body) {
      const r = probe.getBoundingClientRect();
      if (r.height > 0 && r.height > ROW_MAX_H) break; // 容器太高，停止向上
      if (r.height > 0) container = probe;              // 仍在行级范围，记录为候选
      probe = probe.parentElement;
    }
  }

  // 尝试从容器内提取"行号"信息，用于标注 reveal 出来的按钮，让 AI 知道操作的是哪一行
  // 优先：data-linenumber 属性（GitLab/GitHub diff 行专用）；降级：扫描纯数字文本节点
  let lineLabel = "";
  if (container) {
    const lineNums = Array.from(container.querySelectorAll("[data-linenumber]"))
      .map((e) => parseInt(e.getAttribute("data-linenumber")))
      .filter((n) => n > 0 && n < 100000);
    if (lineNums.length > 0) {
      lineLabel = `line ${Math.max(...lineNums)}`;
    } else {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const t = node.textContent.trim();
        if (/^\d+$/.test(t) && parseInt(t) < 100000) { lineLabel = `line ${t}`; break; }
      }
    }
  }

  if (container) {
    const candidates = container.querySelectorAll(
      "button, a, [role='button'], [onclick], [class*='btn'], [class*='comment'], [class*='note']"
    );
    for (const btn of candidates) {
      if (btn === el) continue;
      const s = window.getComputedStyle(btn);
      const hidden =
        s.display === "none" ||
        s.opacity === "0" ||
        s.visibility === "hidden" ||
        parseFloat(s.opacity) < 0.05;
      if (!hidden) continue;
      // 保存内联样式原始值（只保存内联，不影响 CSS 规则）
      hoverRevealedEls.push({
        el: btn,
        orig: {
          display:       btn.style.display,
          opacity:       btn.style.opacity,
          visibility:    btn.style.visibility,
          pointerEvents: btn.style.pointerEvents,
          ariaLabel:     btn.getAttribute("aria-label"),
        },
      });
      btn.style.display       = "inline-block";
      btn.style.opacity       = "1";
      btn.style.visibility    = "visible";
      btn.style.pointerEvents = "auto";
      // 注入行号上下文：让 AI 在 read_page 时能识别这是哪一行的按钮
      if (lineLabel && !btn.getAttribute("aria-label")) {
        btn.setAttribute("aria-label", `hover-revealed button (${lineLabel})`);
      }
    }
  }

  return { revealed: hoverRevealedEls.length, line_context: lineLabel || null };
}

/**
 * 合成 hover 兜底（chrome.debugger 不可用时使用）：派发合成鼠标事件 + reveal 隐藏按钮。
 * 真实 hover 由 background 用 CDP Input.dispatchMouseEvent 完成，能触发原生 CSS :hover。
 */
function hoverElement(id, label = null) {
  const el = elementMap.get(id);
  if (!el) return { success: false, error: `元素 #${id} 不存在，请先调用 read_page` };

  // 先恢复上次 hover 强制显示的元素
  restoreHoverRevealed();

  try {
    el.scrollIntoView({ behavior: "smooth", block: "center" });

    // 带坐标的鼠标事件（某些框架用 clientX/Y 定位）
    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top  + rect.height / 2);
    const evInit = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
    el.dispatchEvent(new MouseEvent("mouseover",  evInit));
    el.dispatchEvent(new MouseEvent("mouseenter", { ...evInit, bubbles: false }));
    el.dispatchEvent(new MouseEvent("mousemove",  evInit));

    const info = revealHoverButtons(el);

    flashElement(el, "#818cf8"); // 紫色闪烁，区别于点击的橙色
    showActionMarker(cx, cy, label || "悬浮", "#818cf8");
    return {
      success: true,
      message: `悬浮在: ${getElementText(el) || el.tagName}${info.line_context ? ` [${info.line_context}]` : ""}`,
      revealed: info.revealed,
      line_context: info.line_context,
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/**
 * 仅执行 reveal（不派发任何鼠标事件，不闪烁）——供 CDP 真实 hover 之后补一遍隐藏按钮显示。
 */
function revealHoverButtonsById(id) {
  const el = elementMap.get(id);
  if (!el) return { success: false, error: `元素 #${id} 不存在，请先调用 read_page` };
  try {
    return { success: true, ...revealHoverButtons(el) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/**
 * 通过文字模糊匹配元素（read_page 之后使用）
 */
function findByText(text) {
  const lowerText = text.toLowerCase();
  let bestMatch = null;
  let bestScore = 0;

  elementMap.forEach((el, id) => {
    const elText = getElementText(el).toLowerCase();
    if (elText.includes(lowerText) || lowerText.includes(elText)) {
      const score = elText === lowerText ? 2 : 1;
      if (score > bestScore) {
        bestScore = score;
        bestMatch = id;
      }
    }
  });

  return bestMatch
    ? { success: true, element_id: bestMatch }
    : { success: false, error: `未找到包含"${text}"的元素` };
}

// 页面卸载时清除覆盖层（导航跳转后新页面不会保留旧标注）
window.addEventListener("pagehide", clearOverlay);

// ── 消息监听器 ────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const { action, params } = message;

  let result;
  switch (action) {
    case "read_page":
      result = readPage({ maxBodyLength: params?.maxBodyLength });
      break;
    case "get_click_point":
      result = getClickPoint(params.id, params.kind || "click", params.label || null);
      break;
    case "click_element":
      result = clickElement(params.id, params.label || null);
      break;
    case "type_text":
      result = typeText(params.id, params.text, params.clear_first !== false, params.label || null);
      break;
    case "press_key":
      result = pressKey(params.key, params.label || null);
      break;
    case "mark_focused":
      result = markFocused(params.label, params.color);
      break;
    case "reveal_hover_buttons":
      result = revealHoverButtonsById(params.id);
      break;
    case "scroll_page":
      result = scrollPage(params.direction, params.pixels);
      break;
    case "fill_form":
      result = fillForm(params.fields || []);
      break;
    case "hover_element":
      result = hoverElement(params.id, params.label || null);
      break;
    case "find_by_text":
      result = findByText(params.text);
      break;
    case "clear_overlay":
      clearOverlay();
      result = { success: true };
      break;
    default:
      result = { success: false, error: `未知 action: ${action}` };
  }

  // ── 异步动作：call_api（利用当前 session cookie 发 fetch）──────
  if (action === "call_api") {
    const { url, method = "GET", body = null } = params || {};
    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || "";
    const fetchOpts = {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      credentials: "same-origin",
    };
    if (body && method !== "GET") fetchOpts.body = JSON.stringify(body);
    fetch(url, fetchOpts)
      .then(async (r) => {
        const text = await r.text().catch(() => "");
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        sendResponse({ success: r.ok, status: r.status, data });
      })
      .catch((e) => sendResponse({ success: false, error: e.message }));
    return true;
  }

  sendResponse(result);
  return true; // 保持消息通道开放（异步）
});

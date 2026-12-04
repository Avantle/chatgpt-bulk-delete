/* ChatGPT Bulk Delete — Firefox content script (MV2)
 *
 * Adds a floating panel to chatgpt.com that:
 *  - injects a checkbox into every conversation row in the sidebar,
 *  - lets you select all / by age (ChatGPT conversation ids start with the creation
 *    time in Unix seconds as 8 hex chars),
 *  - deletes selected rows one by one: open "..." menu -> Delete item -> confirm dialog,
 *  - waits a configurable delay (with jitter) between deletions.
 *
 * ChatGPT DOM classes are obfuscated, so we rely on stable attributes:
 *   [data-sidebar-archive-chatgpt-id]  — conversation row
 *   button[command="toggle-popover"]   — the "..." actions trigger inside a row
 *   <div popover> holding role="menu"  — the actions menu (lazy populated)
 *   <form> with "Delete chat?" heading — the confirmation dialog
 * Localized button labels are matched via configurable pattern lists.
 */
(() => {
  "use strict";

  if (window.__cxtbdLoaded) return;
  window.__cxtbdLoaded = true;

  const NS = "cxtbd";

  // Shown in the panel header so it is obvious which build is actually loaded.
  let VERSION = "?";
  try {
    VERSION = chrome.runtime.getManifest().version;
  } catch {
    /* non-extension context (tests) */
  }

  // ---------- configuration ----------

  const ROW_SELECTOR = "[data-sidebar-archive-chatgpt-id]";

  const DEFAULT_SETTINGS = {
    delayMs: 2000,
    deleteFiles: true,
    // Exact normalized labels of the "Delete" entry inside the row's "..." menu.
    deleteItemPatterns: [
      "usuń", "usun", "delete", "löschen", "supprimer", "eliminar", "elimina", "删除", "削除",
    ],
    // Substrings identifying the confirmation dialog and its submit button.
    confirmTextPatterns: [
      "delete chat", "usunać czat", "usunac czat", "delete this chat", " удалять чат",
    ],
    confirmButtonPatterns: [
      "delete chat", "usuń czat", "usun czat", "delete", "usuń", "usun",
    ],
  };

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    running: false,
    // Single source of truth for "marked for deletion", shared by sidebar and panel.
    selected: new Set(),
    counters: null,
  };

  // ---------- small helpers ----------

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const normalize = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();

  async function waitFor(condition, { timeout = 4000, interval = 100 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      let result;
      try {
        result = condition();
      } catch {
        result = false;
      }
      if (result) return result;
      if (Date.now() >= deadline) return null;
      await sleep(interval);
    }
  }

  // ChatGPT conversation ids begin with the creation time in Unix seconds (8 hex chars).
  function conversationAgeMs(id) {
    if (!/^[0-9a-f]{8}/i.test(id)) return null;
    const sec = parseInt(id.slice(0, 8), 16);
    if (!Number.isFinite(sec) || sec < 1262300400 || sec * 1000 > Date.now() + 86400000) return null;
    return sec * 1000;
  }

  function jitteredDelay() {
    const base = Math.max(300, Number(state.settings.delayMs) || DEFAULT_SETTINGS.delayMs);
    const spread = base * 0.3;
    return Math.round(base - spread / 2 + Math.random() * spread);
  }

  // ---------- DOM queries ----------

  function findRow(id) {
    return document.querySelector(`${ROW_SELECTOR}[data-sidebar-archive-chatgpt-id="${CSS.escape(id)}"]`);
  }

  function findRows() {
    return [...document.querySelectorAll(ROW_SELECTOR)];
  }

  // The "..." trigger: a native-popover toggle button with aria-haspopup, inside a row.
  // The pin button is also a popover toggle, so aria-haspopup disambiguates.
  function findMenuTrigger(row) {
    return row.querySelector('button[command="toggle-popover"][aria-haspopup], button[commandfor^="--native-popover-"][aria-haspopup]');
  }

  function menuPopoverFor(trigger) {
    const menuId = trigger.getAttribute("commandfor");
    if (!menuId) return null;
    return document.getElementById(menuId);
  }

  function isMenuOpen(popover) {
    return !!popover && (popover.matches(":popover-open") || popover.dataset.state === "open");
  }

  // Fallback: locate any currently open actions menu in the document (the popover
  // element referenced by the trigger may be replaced when React re-renders the row).
  function findAnyOpenMenu() {
    for (const menu of document.querySelectorAll('[role="menu"]')) {
      const pop = menu.closest("[popover]") || menu;
      if (!pop.isConnected) continue;
      if (pop.matches(":popover-open") || menu.dataset.state === "open" || pop.dataset.state === "open") {
        return pop.matches("[popover]") ? pop : menu;
      }
    }
    return null;
  }

  function findDeleteMenuItem(popover) {
    // Primary: ChatGPT marks destructive menu entries with semantic Tailwind hooks
    // (text-(--color-text-menu-danger) / hover:bg-(--color-background-menu-danger-hover)).
    // These class fragments are locale-independent and survive re-renders.
    const danger = popover.querySelector('button[role="menuitem"][class*="menu-danger"]');
    if (danger) return danger;
    // Fallback: localized label patterns.
    const items = popover.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]');
    for (const item of items) {
      const label = normalize(item.getAttribute("aria-label") || item.textContent);
      if (state.settings.deleteItemPatterns.some((p) => normalize(p) === label)) return item;
    }
    return null;
  }

  function isTextMatch(text, patterns) {
    return patterns.some((p) => text.includes(normalize(p)));
  }

  // The delete-confirmation dialog renders as a <form> with an explicit submit button and an
  // sr-only description embedding the exact conversation title. When a title is supplied,
  // title + form-submit alone identify the dialog without any language-specific strings.
  // Without a title we fall back to localized text patterns ("loose" mode additionally
  // accepts structural markers like .heading-dialog).
  function findConfirmDialog({ loose = false, expectedTitle = "" } = {}) {
    const scopes = [
      ...document.querySelectorAll("form"),
      ...document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
    ].filter((el) => el.isConnected);
    for (const scope of scopes) {
      const buttons = [...scope.querySelectorAll("button")];
      const typeSubmit = buttons.find((b) => b.matches('button[type="submit"], button[data-type="submit"]'));
      const submit =
        typeSubmit ||
        buttons.find((b) =>
          isTextMatch(normalize(b.getAttribute("aria-label") || b.textContent), state.settings.confirmButtonPatterns),
        );
      if (!submit) continue;
      const context = normalize(scope.textContent);
      // Safety: when a title is supplied, the dialog must mention this exact chat
      // (the sr-only description always embeds the full conversation title).
      if (expectedTitle && !context.includes(expectedTitle)) continue;
      // Locale-independent: explicit submit + exact title match, no text patterns needed.
      if (expectedTitle && typeSubmit) return { form: scope, submit };
      const submitText = normalize(submit.getAttribute("aria-label") || submit.textContent);
      if (!isTextMatch(submitText, state.settings.confirmButtonPatterns)) continue;
      if (isTextMatch(context, state.settings.confirmTextPatterns)) return { form: scope, submit };
      if (loose && (scope.querySelector(".heading-dialog") || context.includes("czat") || context.includes("chat"))) {
        return { form: scope, submit };
      }
    }
    return null;
  }

  // If a confirmation dialog is still open from a previous (failed) attempt, cancel it
  // before starting a new conversation, otherwise we could confirm the wrong chat.
  async function cancelStrayDialog() {
    const stray = findConfirmDialog();
    if (!stray) return;
    const cancel = [...stray.form.querySelectorAll("button")].find((b) => {
      const t = normalize(b.getAttribute("aria-label") || b.textContent);
      return t === "anuluj" || t === "cancel" || t === "zamknij" || t === "close";
    });
    if (cancel) fullClick(cancel);
    else {
      (document.activeElement || document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
      );
    }
    await waitFor(() => !findConfirmDialog(), { timeout: 3000 });
  }

  // ---------- click mechanics ----------

  // React needs composed pointer+mouse events; plain .click() may not open native popovers.
  function fullClick(el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      button: 0,
    };
    el.dispatchEvent(new PointerEvent("pointerdown", { ...common, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    el.dispatchEvent(new MouseEvent("mousedown", common));
    el.dispatchEvent(new PointerEvent("pointerup", { ...common, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    el.dispatchEvent(new MouseEvent("mouseup", common));
    el.dispatchEvent(new MouseEvent("click", common));
  }

  // ---------- per-conversation deletion ----------

  async function deleteConversation(id, log) {
    if (!state.running) return { status: "stopped" };

    await cancelStrayDialog();

    const row = findRow(id);
    if (!row) return { status: "skipped", reason: "row not in list" };

    const titleEl = row.querySelector("a[aria-label]");
    const title = titleEl ? titleEl.getAttribute("aria-label") : id.slice(0, 8);
    log(`▶ ${title}`);

    // Dialog opening is sometimes slow or the popover element gets re-created by React;
    // retry the whole open-menu -> delete -> confirm sequence once before giving up.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await attemptDelete(id, attempt, log);
      if (result.status !== "confirm-missing") return result;
      log("  confirmation window did not open — retrying");
      await sleep(800);
      await cancelStrayDialog();
    }
    return { status: "skipped", reason: "confirmation dialog not found" };
  }

  async function attemptDelete(id, attempt, log) {
    const row = findRow(id);
    if (!row) return { status: "skipped", reason: "row not in list" };

    const trigger = findMenuTrigger(row);
    if (!trigger) return { status: "skipped", reason: "no … button in row" };

    // First attempt additionally requires the dialog to name this exact conversation;
    // the retry falls back to structural matching only.
    const titleEl = row.querySelector("a[aria-label]");
    const expectedTitle = attempt === 1 && titleEl ? normalize(titleEl.getAttribute("aria-label")) : "";

    const popover = menuPopoverFor(trigger);
    fullClick(trigger);

    // The menu content is populated lazily and the popover node may be replaced on
    // re-render, so also accept any other open menu found in the document.
    const item = await waitFor(
      () => {
        const p = (menuPopoverFor(trigger) && isMenuOpen(menuPopoverFor(trigger)) && menuPopoverFor(trigger)) ||
          (popover && isMenuOpen(popover) && popover) ||
          findAnyOpenMenu();
        return p ? findDeleteMenuItem(p) : null;
      },
      { timeout: 5000 },
    );
    if (!item) {
      // Deterministic close for native popovers; fall back to a synthetic click.
      if (popover && typeof popover.hidePopover === "function") popover.hidePopover();
      else document.body.click();
      return { status: "skipped", reason: "menu without delete option" };
    }
    fullClick(item);

    // Loose mode is safe here: the dialog we just triggered is by definition this chat's
    // delete confirmation, so we only need to locate it, not re-validate its wording.
    const dialog = await waitFor(() => findConfirmDialog({ loose: true, expectedTitle }), {
      timeout: attempt === 1 ? 9000 : 6000,
      interval: 150,
    });
    if (!dialog) {
      // Diagnostic dump: what forms/dialogs exist while the confirm window is "missing".
      const forms = [...document.querySelectorAll('form, [role="dialog"], [role="alertdialog"]')]
        .filter((el) => el.isConnected);
      log(`  debug: dialogs=${forms.length} ${forms.map((f) => normalize(f.textContent).slice(0, 40)).join(" | ")}`);
      (document.activeElement || document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
      );
      return { status: "confirm-missing" };
    }

    // Sync the "also delete files" checkbox to the configured state. The checkbox is
    // located structurally (role=checkbox), so no text matching is needed here.
    const box = dialog.form.querySelector('button[role="checkbox"], [role="checkbox"], input[type="checkbox"]');
    if (box) {
      const isChecked = box.matches('input[type="checkbox"]')
        ? box.checked
        : box.matches('[aria-checked="true"], [data-state="checked"]');
      if (isChecked !== !!state.settings.deleteFiles) {
        fullClick(box);
        await waitFor(
          () =>
            (box.matches('input[type="checkbox"]') ? box.checked : box.matches('[aria-checked="true"], [data-state="checked"]')) ===
            !!state.settings.deleteFiles,
          { timeout: 1500 },
        );
      }
    }

    fullClick(dialog.submit);

    const closed = await waitFor(() => !findConfirmDialog(), { timeout: 12000, interval: 150 });
    if (!closed) return { status: "partial", reason: "dialog did not close — check manually" };

    // Best-effort: the row should disappear from the sidebar shortly after.
    await waitFor(() => !findRow(id), { timeout: 3000, interval: 200 });
    return { status: "ok" };
  }

  // ---------- loading the full conversation list ----------

  function findScrollContainer() {
    let best = null;
    for (const row of findRows()) {
      let el = row.parentElement;
      while (el && el !== document.body) {
        if (el.scrollHeight > el.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(el).overflowY)) {
          if (!best || el.contains(best)) best = el;
          break;
        }
        el = el.parentElement;
      }
    }
    return best;
  }

  async function loadAllConversations(log) {
    const scroller = findScrollContainer();
    if (!scroller) {
      log("No scrollable list found — working on visible rows only.");
      return;
    }
    let stableRounds = 0;
    let rounds = 0;
    let prevCount = findRows().length;
    let lastPanelCount = prevCount;
    while (stableRounds < 3 && rounds < 400 && state.running) {
      scroller.scrollTop = scroller.scrollHeight;
      await sleep(500);
      const count = findRows().length;
      // Progressively refresh the panel list while scrolling so the user sees rows appear.
      if (count !== lastPanelCount) {
        lastPanelCount = count;
        refreshList();
        log(`Loading… ${count} rows`);
      }
      if (count === prevCount) stableRounds += 1;
      else {
        stableRounds = 0;
        prevCount = count;
      }
      rounds += 1;
    }
  }

  // ---------- per-row checkbox injection (manual selection in the sidebar) ----------

  // ChatGPT re-renders sidebar rows, so injection must be idempotent and re-runnable.
  function syncRowVisual(input) {
    const row = input.closest("[data-sidebar-archive-chatgpt-id]");
    if (!row) return;
    if (input.checked) row.dataset.cxtbdSel = "1";
    else delete row.dataset.cxtbdSel;
  }

  function injectRowCheckbox(row) {
    const id = row.getAttribute("data-sidebar-archive-chatgpt-id");
    if (!id) return;
    const trigger = row.querySelector("[data-thread-title-trigger]");
    const flex = trigger && trigger.parentElement;
    if (!flex) return;
    if (flex.querySelector(`:scope > .${NS}-check`)) return;
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = `${NS}-check`;
    input.dataset.cxtbdId = id;
    input.checked = state.selected.has(id);
    if (input.checked) row.dataset.cxtbdSel = "1";
    input.setAttribute("translate", "no");
    input.setAttribute("aria-label", "mark for deletion");
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("change", () => {
      if (input.checked) state.selected.add(id);
      else state.selected.delete(id);
      syncRowVisual(input);
      const panelInput = els.list.querySelector(`[data-id="${CSS.escape(id)}"] input`);
      if (panelInput) panelInput.checked = input.checked;
    });
    flex.insertBefore(input, flex.firstChild);
  }

  function injectAllRowCheckboxes() {
    for (const row of findRows()) injectRowCheckbox(row);
  }

  // ---------- panel UI ----------

  const styles = `
    .${NS}-fab{position:fixed;right:16px;bottom:16px;z-index:2147483600;width:44px;height:44px;border-radius:10px;
      border:1px solid #3a3a3a;background:#16181d;color:#e6e6e6;font-size:20px;cursor:pointer;
      box-shadow:0 4px 16px rgba(0,0,0,.5);line-height:1}
    .${NS}-fab:hover{background:#22252c}
    .${NS}-panel{position:fixed;right:16px;bottom:70px;z-index:2147483600;width:380px;max-height:72vh;
      display:none;flex-direction:column;background:#14161a;color:#dcdcdc;border:1px solid #33363d;
      border-radius:12px;font:13px/1.45 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.55)}
    .${NS}-panel.open{display:flex}
    .${NS}-head{display:flex;justify-content:space-between;align-items:center;padding:10px 12px;
      border-bottom:1px solid #2b2e34;font-weight:600}
    .${NS}-ver{font-weight:400;opacity:.55;font-size:11px;margin-left:4px}
    .${NS}-settings,.${NS}-actions,.${NS}-foot{padding:8px 12px;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
    .${NS}-settings{border-bottom:1px solid #2b2e34;gap:10px}
    .${NS}-list{flex:1;overflow-y:auto;padding:4px 8px;min-height:80px}
    .${NS}-row{display:flex;gap:8px;align-items:center;padding:3px 4px;border-radius:6px}
    .${NS}-row:hover{background:#1d2026}
    .${NS}-row .${NS}-title{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .${NS}-row .${NS}-age{color:#8a8f98;font-size:11px;white-space:nowrap}
    .${NS}-status{padding:8px 12px;border-top:1px solid #2b2e34;color:#9aa0a8;max-height:90px;overflow-y:auto;
      font-family:ui-monospace,monospace;font-size:11px;white-space:pre-wrap}
    .${NS}-panel button{background:#262a31;color:#dcdcdc;border:1px solid #3a3f48;border-radius:7px;
      padding:4px 9px;cursor:pointer;font:inherit}
    .${NS}-panel button:hover{background:#31363f}
    .${NS}-panel button.${NS}-danger{background:#5b1f1f;border-color:#7a2a2a}
    .${NS}-panel input[type=number]{width:70px;background:#1c1f24;color:#dcdcdc;border:1px solid #3a3f48;
      border-radius:6px;padding:3px 6px;font:inherit}
    .${NS}-panel label{display:flex;align-items:center;gap:5px;white-space:nowrap}
    .${NS}-panel .${NS}-hint{color:#8a8f98;font-size:11px}
    /* Fully custom-drawn checkbox: ChatGPT's global CSS resets native inputs, so we
       cannot rely on the browser's checked rendering. */
    input.${NS}-check{appearance:none;-moz-appearance:none;width:15px;height:15px;margin:0;flex:0 0 auto;
      cursor:pointer;border:1.5px solid #9aa0a8;border-radius:4px;background:#1c1f24;
      pointer-events:auto;z-index:20;position:relative;box-shadow:0 0 0 1px rgba(0,0,0,.4)}
    input.${NS}-check:hover{border-color:#e06c5c}
    input.${NS}-check:checked{background:#c94f4f;border-color:#c94f4f}
    input.${NS}-check:checked::after{content:"";position:absolute;left:4px;top:1px;width:4px;height:8px;
      border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}
    [data-sidebar-archive-chatgpt-id][data-cxtbd-sel="1"]{background:rgba(201,79,79,.22)}
    .${NS}-row input:checked ~ .${NS}-title{color:#e8a0a0;font-weight:600}
    .${NS}-row[data-cxtbd-result="ok"] .${NS}-title{color:#5fbf6e;text-decoration:line-through}
    .${NS}-row[data-cxtbd-result="skipped"] .${NS}-title{color:#d7a04a}
    .${NS}-row[data-cxtbd-result="partial"] .${NS}-title{color:#e06c5c}
  `;

  const els = {};

  // Small DOM builder; keeps the panel free of innerHTML (no markup parsing at all).
  function append(parent, tag, className) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    parent.appendChild(e);
    return e;
  }

  function buildPanel() {
    const style = document.createElement("style");
    style.textContent = styles;
    document.documentElement.appendChild(style);

    const fab = document.createElement("button");
    fab.className = `${NS}-fab`;
    fab.textContent = "🧹";
    fab.title = "ChatGPT Bulk Delete";
    fab.setAttribute("translate", "no");

    const panel = document.createElement("div");
    panel.className = `${NS}-panel`;
    panel.setAttribute("translate", "no");
    // Panel is assembled with DOM APIs only; every dynamic string is inserted via textContent.
    const head = append(panel, "div", `${NS}-head`);
    const headTitle = append(head, "span");
    headTitle.textContent = "ChatGPT Bulk Delete ";
    const verEl = append(headTitle, "small", `${NS}-ver`);
    verEl.textContent = `v${VERSION}`;
    const closeBtn = append(head, "button");
    closeBtn.dataset.act = "close";
    closeBtn.title = "Close";
    closeBtn.textContent = "✕";

    const settings = append(panel, "div", `${NS}-settings`);
    const delayLabel = append(settings, "label");
    delayLabel.append("Delay ");
    const delayInput = document.createElement("input");
    delayInput.className = `${NS}-delay`;
    delayInput.type = "number";
    delayInput.min = "300";
    delayInput.step = "100";
    delayLabel.append(delayInput, " ms");
    const filesLabel = append(settings, "label");
    const filesInput = document.createElement("input");
    filesInput.className = `${NS}-files`;
    filesInput.type = "checkbox";
    filesLabel.append(filesInput, " also delete files");

    const actions1 = append(panel, "div", `${NS}-actions`);
    for (const [act, label] of [
      ["load", "Load all"], ["scan", "Refresh list"], ["all", "Select all"],
      ["none", "Deselect"], ["old7", "+7d"], ["old30", "+30d"],
    ]) {
      const b = append(actions1, "button");
      b.dataset.act = act;
      b.textContent = label;
    }

    append(panel, "div", `${NS}-list`);

    const actions2 = append(panel, "div", `${NS}-actions`);
    const startBtn = append(actions2, "button", `${NS}-danger`);
    startBtn.dataset.act = "start";
    startBtn.textContent = "Delete selected";
    const stopBtn = append(actions2, "button");
    stopBtn.dataset.act = "stop";
    stopBtn.textContent = "Stop";
    const hint = append(actions2, "span", `${NS}-hint`);
    hint.textContent = "flow: … → Delete → confirm";

    append(panel, "div", `${NS}-status`);

    document.documentElement.append(fab, panel);

    els.fab = fab;
    els.panel = panel;
    els.list = panel.querySelector(`.${NS}-list`);
    els.status = panel.querySelector(`.${NS}-status`);
    els.delay = panel.querySelector(`.${NS}-delay`);
    els.files = panel.querySelector(`.${NS}-files`);

    els.delay.value = String(state.settings.delayMs);
    els.files.checked = !!state.settings.deleteFiles;
    els.delay.addEventListener("change", () => {
      state.settings.delayMs = Math.max(300, parseInt(els.delay.value, 10) || DEFAULT_SETTINGS.delayMs);
      els.delay.value = String(state.settings.delayMs);
      saveSettings();
    });
    els.files.addEventListener("change", () => {
      state.settings.deleteFiles = els.files.checked;
      saveSettings();
    });

    fab.addEventListener("click", () => panel.classList.toggle("open"));
    panel.addEventListener("click", onPanelClick);
  }

  function logLine(text) {
    els.status.textContent = text;
    els.status.scrollTop = els.status.scrollHeight;
  }

  function ageLabel(id) {
    const ms = conversationAgeMs(id);
    if (ms == null) return "";
    const days = Math.floor((Date.now() - ms) / 86400000);
    return days <= 0 ? "today" : `${days} d`;
  }

  function refreshList() {
    injectAllRowCheckboxes();
    els.list.innerHTML = "";
    for (const row of findRows()) {
      const id = row.getAttribute("data-sidebar-archive-chatgpt-id");
      const titleEl = row.querySelector("a[aria-label]");
      const item = document.createElement("div");
      item.className = `${NS}-row`;
      item.dataset.id = id;
      const input = document.createElement("input");
      input.type = "checkbox";
      const titleSpan = append(item, "span", `${NS}-title`);
      const ageSpan = append(item, "span", `${NS}-age`);
      item.prepend(input);
      titleSpan.textContent = titleEl ? titleEl.getAttribute("aria-label") : id.slice(0, 8);
      ageSpan.textContent = ageLabel(id);
      input.checked = state.selected.has(id);
      input.addEventListener("change", () => {
        if (input.checked) state.selected.add(id);
        else state.selected.delete(id);
        const rowInput = document.querySelector(`.${NS}-check[data-cxtbd-id="${CSS.escape(id)}"]`);
        if (rowInput) {
          rowInput.checked = input.checked;
          syncRowVisual(rowInput);
        }
      });
      els.list.appendChild(item);
    }
    logLine(`Conversations found: ${els.list.children.length}`);
  }

  function markResult(id, status, reason) {
    const item = els.list.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!item) return;
    item.dataset.cxtbdResult = status;
    if (reason) item.querySelector(`.${NS}-age`).textContent = reason;
  }

  function setCheckboxes(checked) {
    if (!checked) state.selected.clear();
    for (const item of els.list.children) {
      const input = item.querySelector('input[type="checkbox"]');
      if (!input) continue;
      input.checked = checked;
      if (checked) state.selected.add(item.dataset.id);
    }
    injectAllRowCheckboxes();
    for (const rowInput of document.querySelectorAll(`.${NS}-check`)) {
      rowInput.checked = state.selected.has(rowInput.dataset.cxtbdId);
      syncRowVisual(rowInput);
    }
  }

  function selectByAge(minDays) {
    const cutoff = Date.now() - minDays * 86400000;
    let count = 0;
    for (const item of els.list.children) {
      const ms = conversationAgeMs(item.dataset.id);
      const hit = ms != null && ms <= cutoff;
      item.querySelector('input[type="checkbox"]').checked = hit;
      if (hit) {
        state.selected.add(item.dataset.id);
        count += 1;
      } else {
        state.selected.delete(item.dataset.id);
      }
    }
    injectAllRowCheckboxes();
    for (const rowInput of document.querySelectorAll(`.${NS}-check`)) {
      rowInput.checked = state.selected.has(rowInput.dataset.cxtbdId);
      syncRowVisual(rowInput);
    }
    logLine(`Selected older than ${minDays} days: ${count}`);
  }

  function checkedIds() {
    // Sidebar order keeps a predictable deletion sequence.
    return findRows()
      .map((row) => row.getAttribute("data-sidebar-archive-chatgpt-id"))
      .filter((id) => state.selected.has(id));
  }

  async function onPanelClick(event) {
    const act = event.target.dataset && event.target.dataset.act;
    if (!act) return;

    if (act === "close") els.panel.classList.remove("open");
    else if (act === "scan") refreshList();
    else if (act === "all") setCheckboxes(true);
    else if (act === "none") setCheckboxes(false);
    else if (act === "old7") selectByAge(7);
    else if (act === "old30") selectByAge(30);
    else if (act === "load") {
      state.running = true; // allow the scroll loop; Stop interrupts it
      logLine("Loading full history… scrolling the list.");
      await loadAllConversations(logLine);
      state.running = false;
      refreshList();
    } else if (act === "stop") state.running = false;
    else if (act === "start") await runDeletion();
  }

  async function runDeletion() {
    if (state.running) return;
    const ids = checkedIds();
    if (!ids.length) {
      logLine("Select something first.");
      return;
    }
    if (!window.confirm(`Delete ${ids.length} conversations? This cannot be undone.`)) return;

    state.running = true;
    const counters = { ok: 0, skipped: 0, partial: 0, stopped: 0 };
    for (const id of ids) {
      if (!state.running) {
        counters.stopped += 1;
        continue;
      }
      const result = await deleteConversation(id, logLine);
      counters[result.status] = (counters[result.status] || 0) + 1;
      markResult(id, result.status, result.reason);
      if (result.status === "ok") state.selected.delete(id);
      if (result.status !== "stopped") {
        logLine(`${logLineHead(counters)} — delay ${Math.round(state.settings.delayMs)} ms (± jitter)`);
        await sleep(jitteredDelay());
      }
    }
    state.running = false;
    logLine(
      `Done: deleted ${counters.ok}, skipped ${counters.skipped}, to check ${counters.partial}, stopped ${counters.stopped}.`,
    );
  }

  function logLineHead(c) {
    return `ok ${c.ok} · skipped ${c.skipped}`;
  }

  // ---------- settings persistence ----------

  async function loadSettings() {
    try {
      const stored = await browser.storage.local.get("settings");
      if (stored && stored.settings) state.settings = { ...DEFAULT_SETTINGS, ...stored.settings };
    } catch {
      // storage unavailable — keep defaults
    }
  }

  async function saveSettings() {
    try {
      await browser.storage.local.set({ settings: state.settings });
    } catch {
      // ignore persistence failures
    }
  }

  // ---------- bootstrap ----------

  (async () => {
    await loadSettings();
    buildPanel();
    injectAllRowCheckboxes();

    // ChatGPT's SPA re-renders the sidebar; re-inject missing checkboxes, rAF-throttled.
    let injectScheduled = false;
    let lastRowCount = findRows().length;
    let autoRefreshTimer = null;
    new MutationObserver(() => {
      if (injectScheduled) return;
      injectScheduled = true;
      requestAnimationFrame(() => {
        injectScheduled = false;
        injectAllRowCheckboxes();
        // Controlled auto-refresh of the panel list when sidebar rows appear/disappear
        // (skip during a running deletion queue; results are rendered by markResult).
        const count = findRows().length;
        if (count !== lastRowCount) {
          lastRowCount = count;
          if (!state.running) {
            clearTimeout(autoRefreshTimer);
            autoRefreshTimer = setTimeout(refreshList, 800);
          }
        }
      });
    }).observe(document.body, { childList: true, subtree: true });
  })();
})();

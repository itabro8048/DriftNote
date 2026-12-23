// DriftNote rich text helpers, shared by the Windows app and the iPhone app.
// Copied into web/ and desktop/src/ by scripts/sync-config.mjs.
//
// Model: a note stores `content` (plain text, always present: used by search and the AI API) and
// `content_html` (formatted body, or null for plain notes). Apps write both; when anything else
// changes only `content` (e.g. ChatGPT), the database clears `content_html` so they never disagree.
//
// Checklists: <ul data-type="checklist"> with <li data-checked="true"> for ticked items. In `content`
// they are "☐ item" / "☑ item" lines, and fromText turns such lines back into a checklist, so the AI
// can read and write them. (Apps older than this show a checklist as a bulleted list.)
(function (root) {
  'use strict';

  const BLOCKS = new Set(['DIV', 'P', 'UL', 'OL', 'LI']);
  const INLINE = { B: 'b', STRONG: 'b', I: 'i', EM: 'i', U: 'u', S: 's', STRIKE: 's', DEL: 's' };
  const ALIGN = new Set(['left', 'right', 'center', 'justify', 'start', 'end']);

  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /** Keep only safe formatting: b i u s, lists, checklists, line blocks, <br>, and text-align. Everything else becomes text. */
  function sanitize(html) {
    const doc = new DOMParser().parseFromString(`<body>${html || ''}</body>`, 'text/html');
    const out = document.createElement('div');

    function copyChildren(from, to) {
      for (const node of Array.from(from.childNodes)) copyNode(node, to);
    }
    function copyNode(node, to) {
      if (node.nodeType === Node.TEXT_NODE) {
        to.appendChild(document.createTextNode(node.nodeValue));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE') return;
      if (tag === 'BR') { to.appendChild(document.createElement('br')); return; }

      let el = null;
      if (INLINE[tag]) {
        el = document.createElement(INLINE[tag]);
      } else if (BLOCKS.has(tag) || /^H[1-6]$/.test(tag) || tag === 'BLOCKQUOTE' || tag === 'PRE') {
        el = document.createElement(BLOCKS.has(tag) ? tag.toLowerCase() : 'div');
        const align = (node.style && node.style.textAlign) || node.getAttribute('align');
        if (align && ALIGN.has(align.toLowerCase())) el.style.textAlign = align.toLowerCase();
        if (tag === 'UL' && node.getAttribute('data-type') === 'checklist') el.setAttribute('data-type', 'checklist');
        if (tag === 'LI' && node.getAttribute('data-checked') === 'true') el.setAttribute('data-checked', 'true');
      } else if (tag === 'SPAN' || tag === 'FONT') {
        // Pasted text often carries bold/italic/etc. as inline styles on spans.
        const st = node.style || {};
        let target = to;
        const wrap = (t) => { const w = document.createElement(t); target.appendChild(w); target = w; };
        if (/^(bold|[6-9]00)$/.test(st.fontWeight || '')) wrap('b');
        if (st.fontStyle === 'italic') wrap('i');
        const deco = `${st.textDecoration || ''} ${st.textDecorationLine || ''}`;
        if (deco.includes('underline')) wrap('u');
        if (deco.includes('line-through')) wrap('s');
        copyChildren(node, target);
        return;
      }
      if (el) {
        to.appendChild(el);
        copyChildren(node, el);
      } else {
        copyChildren(node, to); // unknown element: keep its text only
      }
    }

    copyChildren(doc.body, out);
    return out.innerHTML;
  }

  /** Canonical form, so two copies of the same note compare equal. */
  const scratch = typeof document !== 'undefined' ? document.createElement('div') : null;
  function normalize(html) {
    scratch.innerHTML = sanitize(html);
    return scratch.innerHTML;
  }

  /** Formatted body -> plain text (blocks become lines, list items get "• " or "1. "). */
  function toText(html) {
    scratch.innerHTML = html || '';
    const lines = [];
    let line = '';
    const flush = () => { lines.push(line); line = ''; };

    function walk(node, listInfo) {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) { line += child.nodeValue; continue; }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const tag = child.tagName;
        if (tag === 'BR') { flush(); continue; }
        if (tag === 'UL' || tag === 'OL') {
          if (line) flush();
          walk(child, { ordered: tag === 'OL', check: tag === 'UL' && child.getAttribute('data-type') === 'checklist', n: 0 });
          continue;
        }
        if (tag === 'LI') {
          if (line) flush();
          const n = listInfo ? ++listInfo.n : 1;
          line = !listInfo ? '• '
            : listInfo.check ? (child.getAttribute('data-checked') === 'true' ? '☑ ' : '☐ ')
            : listInfo.ordered ? `${n}. ` : '• ';
          const before = lines.length;
          walk(child, null);
          if (line || lines.length === before) flush(); // a closing <br> is not an extra line
          continue;
        }
        if (tag === 'DIV' || tag === 'P') {
          if (line) flush();
          const before = lines.length;
          walk(child, listInfo);
          if (line || lines.length === before) flush();
          continue;
        }
        walk(child, listInfo);
      }
    }
    walk(scratch, null);
    if (line) flush();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.join('\n');
  }

  // "☐ item", "☑ item", and the Markdown "- [ ] item" / "- [x] item" an AI may write
  const CHECK_LINE = /^\s*(?:([☐☑✅])|-\s*\[([ xX])\])\s?(.*)$/;

  /** Plain text -> formatted body (one block per line; ☐ / ☑ lines become a checklist). */
  function fromText(text) {
    if (!text) return '';
    let out = '';
    let items = '';
    for (const l of text.split('\n')) {
      const m = CHECK_LINE.exec(l);
      if (m) {
        const done = m[1] ? m[1] !== '☐' : m[2] !== ' ';
        items += `<li${done ? ' data-checked="true"' : ''}>${m[3] ? escapeHtml(m[3]) : '<br>'}</li>`;
        continue;
      }
      if (items) { out += `<ul data-type="checklist">${items}</ul>`; items = ''; }
      out += `<div>${l ? escapeHtml(l) : '<br>'}</div>`;
    }
    if (items) out += `<ul data-type="checklist">${items}</ul>`;
    return out;
  }

  /** The formatted body of a note row (falls back to its plain text). */
  function bodyHtml(row) {
    return normalize(row.content_html != null && row.content_html !== '' ? row.content_html : fromText(row.content || ''));
  }

  // ---------- line direction ----------
  // Rule: a line goes right-to-left when it has Hebrew (or Arabic) words and at least as many of them
  // as other words, so "Dropbox: לבדוק את הקבצים" is right-to-left and "דני said he will come" is not.
  // Links and emails don't count. A line with no words left (numbers, emoji, signs, a link) follows
  // the line before it; leading ones follow the first line that has words.
  const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;
  const LINKISH = /(?:https?:\/\/|www\.)\S+|\S+@\S+\.\S+/gi;

  /** 'rtl', 'ltr', or null when the text has no words to go by. */
  function lineDir(text) {
    let rtl = 0;
    let ltr = 0;
    for (const w of String(text || '').replace(LINKISH, ' ').split(/\s+/)) {
      if (RTL_LETTER.test(w)) rtl++;
      else if (/\p{L}/u.test(w)) ltr++;
    }
    if (rtl && rtl >= ltr) return 'rtl';
    return ltr ? 'ltr' : null;
  }

  /** Directions for a sequence of lines: lines without words follow their neighbours. */
  function resolveDirs(texts) {
    const dirs = texts.map(lineDir);
    const first = dirs.find(Boolean) || 'ltr';
    let prev = first;
    return dirs.map((d) => (prev = d || prev));
  }

  const isBlock = (n) => n.nodeType === 1 && BLOCKS.has(n.nodeName);
  const ownText = (el) => Array.from(el.childNodes).filter((n) => !isBlock(n)).map((n) => n.textContent).join('');

  /**
   * Sets `dir` on the body and on each of its lines (div, p, list item) by the rule above,
   * so bullets, numbers and text sit on the right for Hebrew. Display only: sanitize() drops
   * `dir`, so it is never saved. Text right inside the body (often the first typed line) sets
   * the body's own direction.
   */
  function applyDirs(root) {
    const els = [root, ...root.querySelectorAll('div,p,li,ul,ol')];
    const dirs = resolveDirs(els.map(ownText));
    els.forEach((el, i) => { if (el.getAttribute('dir') !== dirs[i]) el.setAttribute('dir', dirs[i]); });
  }

  /** Title direction by the same rule; 'auto' when the title has no words. */
  function applyTitleDir(el, text) {
    const dir = lineDir(text) || 'auto';
    if (el.getAttribute('dir') !== dir) el.setAttribute('dir', dir);
  }

  /**
   * Keeps a + or − that starts a number attached to it ("+972-50-…", "-5") in right-to-left lines.
   * For read-only views (the notes list), not the editor.
   */
  function isolateSignedNumbers(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const re = /(^|[\s([{"'״׳:])([+\-\u2212]\d[\d\-\u2212/.:,]*)/g;
    for (const t of nodes) {
      const s = t.nodeValue;
      if (!re.test(s)) continue;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let at = 0;
      for (const m of s.matchAll(re)) {
        const start = m.index + m[1].length;
        frag.append(s.slice(at, start));
        const span = document.createElement('span');
        span.dir = 'ltr';
        span.style.unicodeBidi = 'isolate';
        span.textContent = m[2];
        frag.append(span);
        at = start + m[2].length;
      }
      frag.append(s.slice(at));
      t.replaceWith(frag);
    }
  }

  // ---------- search ----------
  /**
   * Search form of a text: lowercase, without nikud or accents, with Hebrew ־ ״ ׳ (and curly
   * quotes, dashes) as the plain - " ' you type, so either spelling finds the other.
   */
  function searchKey(s) {
    return String(s || '')
      .normalize('NFKD')
      .replace(/[\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7\u0300-\u036F]/g, '')
      .replace(/[\u05BE\u2010-\u2015\u2212]/g, '-')
      .replace(/[\u05F4\u201C\u201D\u201E]/g, '"')
      .replace(/[\u05F3\u2018\u2019\u201A]/g, "'")
      .toLocaleLowerCase();
  }

  /** Paste as safe formatted text. */
  function handlePaste(e) {
    e.preventDefault();
    const dt = e.clipboardData;
    const html = dt.getData('text/html');
    if (html) document.execCommand('insertHTML', false, sanitize(html));
    else document.execCommand('insertText', false, dt.getData('text/plain'));
  }

  const COMMANDS = {
    bold: 'bold', italic: 'italic', underline: 'underline', strike: 'strikeThrough',
    bullets: 'insertUnorderedList', numbers: 'insertOrderedList',
    alignLeft: 'justifyLeft', alignCenter: 'justifyCenter', alignRight: 'justifyRight',
    clear: 'removeFormat',
  };

  /** The checklist <ul> around the caret, if any. */
  function caretChecklist() {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const n = sel.anchorNode;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return el ? el.closest('ul[data-type="checklist"]') : null;
  }
  function caretItem() {
    const sel = document.getSelection();
    const n = sel && sel.anchorNode;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return el ? el.closest('li') : null;
  }

  /** Turns the current lines into a checklist, or a checklist back into plain lines. */
  function toggleChecklist() {
    const ul = caretChecklist();
    if (ul) {
      // back to plain lines: only the selected items leave; the rest of the list stays a checklist
      document.execCommand('insertUnorderedList');
      return;
    }
    if (!document.queryCommandState('insertUnorderedList')) document.execCommand('insertUnorderedList');
    const list = caretChecklistOrList();
    if (list) list.setAttribute('data-type', 'checklist');
  }
  function caretChecklistOrList() {
    const li = caretItem();
    return li ? li.closest('ul') : null;
  }

  function exec(name) {
    if (name === 'checklist') { toggleChecklist(); return; }
    if (name === 'clear') {
      const ul = caretChecklist();
      if (ul) { ul.removeAttribute('data-type'); for (const li of ul.querySelectorAll('li[data-checked]')) li.removeAttribute('data-checked'); }
      document.execCommand('removeFormat');
      // also undo lists and alignment on the current block
      if (document.queryCommandState('insertUnorderedList')) document.execCommand('insertUnorderedList');
      if (document.queryCommandState('insertOrderedList')) document.execCommand('insertOrderedList');
      clearAlignment();
      return;
    }
    document.execCommand(COMMANDS[name]);
  }

  /** Removes manual alignment from the lines the selection touches (removeFormat leaves it). */
  function clearAlignment() {
    const sel = document.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const start = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    const host = start && start.closest('[contenteditable="true"]');
    if (!host) return;
    const lines = new Set();
    for (let n = start; n && n !== host; n = n.parentElement) lines.add(n);
    for (const el of host.querySelectorAll('[style]')) if (range.intersectsNode(el)) lines.add(el);
    for (const el of lines) {
      if (!el.style || !el.style.textAlign) continue;
      el.style.textAlign = '';
      if (!el.getAttribute('style')) el.removeAttribute('style');
    }
  }

  function isActive(name) {
    if (name === 'clear') return false;
    if (name === 'checklist') return !!caretChecklist();
    if (name === 'bullets' && caretChecklist()) return false;
    try { return document.queryCommandState(COMMANDS[name]); } catch { return false; }
  }

  /** Keyboard shortcuts (Ctrl+B/I/U are built in). Returns true if handled. */
  function handleShortcut(e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
    const k = e.key.toLowerCase();
    let cmd = null;
    if (k === 't' && !e.shiftKey) cmd = 'strike';
    else if (k === 'l' && e.shiftKey) cmd = 'bullets';
    else if (k === 'e' && !e.shiftKey) cmd = 'alignCenter';
    else if (k === 'l' && !e.shiftKey) cmd = 'alignLeft';
    else if (k === 'r' && !e.shiftKey) cmd = 'alignRight';
    if (!cmd) return false;
    e.preventDefault();
    exec(cmd);
    return true;
  }

  /** True when the editor holds no visible text. */
  function isEmpty(el) {
    return !el.textContent.trim() && !el.querySelector('li');
  }

  // Icons: 20x20 line art, stroke = currentColor.
  const svg = (body) =>
    `<svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const TOOLS = [
    { name: 'bold', label: 'Bold (Ctrl+B)', icon: svg('<path d="M6 4h5a3 3 0 010 6H6zM6 10h6a3 3 0 010 6H6z" stroke-width="2.2"/>') },
    { name: 'italic', label: 'Italic (Ctrl+I)', icon: svg('<path d="M12 4H8.5M11.5 16H8M11 4l-2 12"/>') },
    { name: 'underline', label: 'Underline (Ctrl+U)', icon: svg('<path d="M6 4v5a4 4 0 008 0V4M5 17h10"/>') },
    { name: 'strike', label: 'Strikethrough (Ctrl+T)', icon: svg('<path d="M4 10h12M13.5 6.5C13 5 11.7 4 10 4 8 4 6.5 5.2 6.5 6.8c0 1.3.9 2.2 3.5 3.2M7 13.6C7.5 15.1 8.6 16 10.2 16c2.1 0 3.6-1.2 3.6-2.9 0-.6-.2-1.2-.6-1.7"/>') },
    { sep: true },
    { name: 'bullets', label: 'Bulleted list (Ctrl+Shift+L)', icon: svg('<circle cx="4.5" cy="6" r="1" fill="currentColor" stroke="none"/><circle cx="4.5" cy="10" r="1" fill="currentColor" stroke="none"/><circle cx="4.5" cy="14" r="1" fill="currentColor" stroke="none"/><path d="M8 6h8M8 10h8M8 14h8"/>') },
    { name: 'checklist', label: 'Checklist', icon: svg('<rect x="2.8" y="3.6" width="4.4" height="4.4" rx="1"/><path d="M3.6 13.6l1.2 1.2 2.3-2.6M10 5.8h6.5M10 13.6h6.5"/>') },
    { name: 'numbers', label: 'Numbered list', icon: svg('<path d="M3.5 4.5h1v3M3.3 7.5h2.2M3.4 11.6c.2-.5.6-.8 1.1-.8.6 0 1 .4 1 .9 0 .9-2.1 1.5-2.1 2.8h2.2M8 6h8M8 10h8M8 14h8" stroke-width="1.3"/>') },
    { sep: true },
    {
      group: 'align',
      label: 'Alignment',
      items: [
        { name: 'alignLeft', label: 'Align left (Ctrl+L)', icon: svg('<path d="M3 5h14M3 8.5h9M3 12h14M3 15.5h9"/>') },
        { name: 'alignCenter', label: 'Center (Ctrl+E)', icon: svg('<path d="M3 5h14M5.5 8.5h9M3 12h14M5.5 15.5h9"/>') },
        { name: 'alignRight', label: 'Align right (Ctrl+R)', icon: svg('<path d="M3 5h14M8 8.5h9M3 12h14M8 15.5h9"/>') },
      ],
    },
    { name: 'clear', label: 'Clear formatting', icon: svg('<path d="M5 5h10M10 5l-2.5 11M4 16l12-12" />') },
  ];

  /**
   * Builds the text tools into `container` for the contenteditable `editor`.
   * Buttons keep the editor's selection; active states follow the cursor. `onChange` runs after each command.
   */
  function mountToolbar(container, editor, onChange) {
    container.replaceChildren();
    const buttons = [];
    const groups = [];

    function makeButton(t, onClick) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'rt-btn';
      b.title = t.label;
      b.setAttribute('aria-label', t.label);
      b.innerHTML = t.icon;
      // pointerdown + preventDefault keeps the text selection in the editor
      b.addEventListener('pointerdown', (e) => e.preventDefault());
      b.addEventListener('click', onClick);
      return b;
    }
    function run(name) {
      if (!editor.contains(document.getSelection().anchorNode)) {
        editor.focus();
        placeCaretAtEnd(editor);
      }
      exec(name);
      refresh();
      onChange && onChange();
    }
    function closeGroups() {
      for (const g of groups) { g.pop.hidden = true; g.btn.setAttribute('aria-expanded', 'false'); }
    }

    for (const t of TOOLS) {
      if (t.sep) {
        const s = document.createElement('span');
        s.className = 'rt-sep';
        container.appendChild(s);
      } else if (t.group) {
        // One button that opens a small popup with the group's options (e.g. alignment).
        const wrap = document.createElement('span');
        wrap.className = 'rt-group';
        const pop = document.createElement('span');
        pop.className = 'rt-pop';
        pop.hidden = true;
        const btn = makeButton({ label: t.label, icon: t.items[0].icon }, () => {
          const open = pop.hidden;
          closeGroups();
          pop.hidden = !open;
          btn.setAttribute('aria-expanded', String(open));
        });
        btn.setAttribute('aria-haspopup', 'true');
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.add('rt-groupbtn');
        for (const item of t.items) {
          const b = makeButton(item, () => { closeGroups(); run(item.name); });
          b.dataset.cmd = item.name;
          buttons.push(b);
          pop.appendChild(b);
        }
        groups.push({ btn, pop, items: t.items });
        wrap.append(btn, pop);
        container.appendChild(wrap);
      } else {
        const b = makeButton(t, () => { closeGroups(); run(t.name); });
        b.dataset.cmd = t.name;
        buttons.push(b);
        container.appendChild(b);
      }
    }

    function refresh() {
      const inEditor = editor.contains(document.getSelection().anchorNode);
      for (const b of buttons) b.classList.toggle('on', inEditor && isActive(b.dataset.cmd));
      // a group button shows the icon of its active option
      for (const g of groups) {
        const active = inEditor && g.items.find((i) => isActive(i.name));
        g.btn.innerHTML = (active || g.items[0]).icon;
      }
    }
    mountChecklists(editor, () => { refresh(); onChange && onChange(); });
    document.addEventListener('selectionchange', refresh);
    document.addEventListener('pointerdown', (e) => {
      if (!groups.some((g) => g.btn.contains(e.target) || g.pop.contains(e.target))) closeGroups();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeGroups(); });
    return { refresh, closeGroups };
  }

  /** The checklist item whose box is at this point, or null. The box sits at the item's start side. */
  const BOX = 30; // px from the item's start edge
  function boxAt(e) {
    const li = e.target && e.target.closest && e.target.closest('ul[data-type="checklist"] > li');
    if (!li) return null;
    const r = li.getBoundingClientRect();
    const rtl = getComputedStyle(li).direction === 'rtl';
    const x = rtl ? r.right - e.clientX : e.clientX - r.left;
    return x >= -4 && x <= BOX ? li : null;
  }

  /**
   * Tapping a box ticks or unticks it (without moving the caret or opening the keyboard).
   * A new item made with Enter starts unticked. `onChange` runs after a tick.
   */
  function mountChecklists(editor, onChange) {
    const block = (e) => { if (boxAt(e)) e.preventDefault(); };
    editor.addEventListener('mousedown', block);
    editor.addEventListener('touchstart', (e) => {
      const t = e.touches && e.touches[0];
      if (t && boxAt({ target: e.target, clientX: t.clientX })) e.preventDefault();
    }, { passive: false });
    editor.addEventListener('pointerdown', (e) => {
      const li = boxAt(e);
      if (!li) return;
      e.preventDefault();
      if (li.getAttribute('data-checked') === 'true') li.removeAttribute('data-checked');
      else li.setAttribute('data-checked', 'true');
      onChange && onChange();
    });
    editor.addEventListener('input', (e) => {
      if (e.inputType !== 'insertParagraph') return;
      const li = caretItem();
      if (li && li.closest('ul[data-type="checklist"]')) {
        li.removeAttribute('data-checked'); // Enter copies the old item, tick included
      }
    });
  }

  function placeCaretAtEnd(el) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  root.DriftRich = {
    sanitize, normalize, toText, fromText, bodyHtml, handlePaste, exec, isActive, handleShortcut, isEmpty,
    lineDir, resolveDirs, applyDirs, applyTitleDir, isolateSignedNumbers, searchKey,
    mountToolbar, mountChecklists, placeCaretAtEnd,
  };
})(typeof window !== 'undefined' ? window : globalThis);

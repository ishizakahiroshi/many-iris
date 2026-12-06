'use strict';

// The chat page (/chat): the conversations with the AI workers (the server's
// workers and Claude Duet), laid out like a chat app. A list of conversations
// on the left, the open one on the right. Everything is the board's own data: a
// conversation is a piece of work (kind task) and its messages (op chat_send,
// GET /api/board/chat). A new chat puts its first line on the pile and hands it
// to the chosen partner at once.
(() => {
  const $ = (id) => document.getElementById(id);
  const partners = [['vps-claude', 'VPS の claude -p'], ['vps-devin', 'Devin（VPS）'], ['duet', 'Claude Duet'], ['local-claude', '手元 PC の claude -p'], ['pc-antigravity', '手元 PC の Antigravity']];
  // The owner's PC answers while it is on, and only in a project on its list (board.json's repos);
  // a 手元だけ project's work is talked over with it only (2026-12-06).
  const localPc = 'local-claude';
  const localWhen = '手元の PC が動いていれば 1〜数分で届きます（PC が止まっている間は、次に動いたときに届きます）';
  // Claude Duet looks at the board on its own schedule (every few hours), so its
  // answer does not come within minutes like the server's workers' answers.
  const duet = 'duet';
  const duetWhen = 'Claude Duet が次に Iris を見に来たとき（数時間おき）';
  const duetHurry = '急ぐときは Duet のチャンネルで「Iris を見て」と頼んでください。';
  const museDev = 'muse-dev';
  const isMuseChat = (id) => typeof id === 'string' && id.startsWith('chat-muse/');
  const partnerLabel = (who) => who === museDev ? 'MuseDev' : (partners.find(([t]) => t === who) || [null, who])[1];
  const isPartner = (who) => partners.some(([t]) => t === who);
  // A new chat with a worker on the owner's server or PC starts as a conversation: the first
  // message goes whole (with its attachments) and the answer comes in the chat (2026-12-05).
  // Claude Duet and MuseDev are still handed the work, whose title is the first message.
  const isServerPartner = (who) => who === 'vps-claude' || who === 'vps-devin' || who === localPc;
  const START_TITLE_MAX = 200;
  const startLimit = (who) => (isServerPartner(who) ? 20000 : START_TITLE_MAX);
  // The card's title: the first line of the message, kept short.
  // Voice input's fillers and a local folder's path are left out of the title (2026-12-05).
  const FILLER_RE = /(えーっと|えーと|えっと|ええと|うーん)[、,\s]*/g;
  const PATH_RE = /[A-Za-z]:[\\/][^\s]*/g;
  const shortTitle = (text) => {
    const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    const clean = line.replace(PATH_RE, ' ').replace(FILLER_RE, '').replace(/\s+/g, ' ').trim();
    return [...(clean || line.replace(/\s+/g, ' '))].slice(0, 80).join('');
  };
  // How long ago, in the list's words.
  const age = (ms) => {
    const minutes = Math.max(1, Math.round((Date.now() - Number(ms)) / 60000));
    return minutes < 60 ? minutes + ' 分' : minutes < 48 * 60 ? Math.round(minutes / 60) + ' 時間' : Math.round(minutes / 1440) + ' 日';
  };
  const workerLabel = (who) => ({ 'local-claude': '手元の PC の Claude', 'muse-dev': 'MuseDev', dots: 'dots' })[who] || (who ? partnerLabel(who) : '看板が選ぶ担当');
  // A conversation's request may be sent to another worker after it waited this long unaccepted.
  const REROUTE_AFTER_MS = 60 * 60 * 1000;
  const states = { planned: '予定', in_progress: '進行中', waiting: '待ち', done: '完了', stopped: '停止' };
  const errors = {
    HANDOFF_CONFLICT: '前の返事を待っています。返事が来てから送ってください。',
    INVALID: '入力を確かめてください。',
    BOARD_ITEM_LIMIT: '看板の項目が上限に達しています。',
    BOARD_EVENT_LIMIT: '会話が上限に達しています。',
    AUTH: 'ログインが切れています。このページを開き直してください。',
    FORBIDDEN: 'この操作はできません。',
    NOT_FOUND: '見つかりません。読み直してください。',
    NOT_TAKEN: 'この案件は手元の PC の管理リストに入っていないので、手元には回せません。',
  };
  // NOT_TAKEN for work without a project: the PC does not take it (its picker has no work folder, #70).
  const notTakenNoProject = '案件の決まっていない仕事は、手元の PC がまだ受けません。案件（手元の管理リストにあるリポジトリ）を入れてください。';
  const NO_PROJECT = 'chat';
  // What the owner's PC takes, from its patrols (the board's local_takes): the projects on its list
  // (null: every project), and whether it takes work without a project, in a work folder of its own (#70).
  const pcTakes = () => board?.local_takes?.[localPc] || null;
  const pcTakesNoProject = () => pcTakes()?.no_project === true;
  const narrow = window.matchMedia('(max-width: 760px)');
  const touch = window.matchMedia('(pointer: coarse)');

  let board = null;       // the board's page data
  let current = null;     // the open conversation's item id (null = new chat)
  let shown = null;       // the open conversation's data
  let chatTimer = null;
  let busy = false;
  let museSubmission = null;
  let chosenPartner = null; // the partner the owner picked in the open conversation (kept across the 8-second refresh)
  let pending = [];       // attachments uploaded for the next message: {id, itemId, name, bytes, chars}
  let uploading = 0;
  // The new chat has no conversation yet, so its attachments wait here (not uploaded)
  // until the work is made and handed over: {key, name, text, bytes, chars}.
  let startPending = [];
  let startKey = 0;
  let freshId = null;     // the card just added (it pops in once)
  let startNote = '';     // what the first send could not do, shown on the conversation it opens

  // Attachments (see the design: docs/local/design_chat-attachments_2026-11-22.md).
  // A paste longer than this becomes an attachment card instead of text.
  const PASTE_ATTACH_CHARS = 2000;
  const FILE_RE = /\.(txt|md|log)$/i;
  const IMAGE_FILE_RE = /\.(png|jpe?g|webp|gif)$/i;
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  // Images are scaled to this long side before they are sent; a PNG larger than
  // IMAGE_PNG_MAX after that is sent as JPEG.
  const IMAGE_EDGE = 1568;
  const IMAGE_PNG_MAX = 1536 * 1024;
  const attachErrors = {
    TOO_LARGE: '1 ファイルは 1 MB までです。',
    CONTENT_TYPE: 'テキストとして送れませんでした。',
    BOARD_EVENT_LIMIT: 'この会話の添付が上限（20 件・20 MB）に達しています。「＋ 新しいチャット」で始めると、続けて添付できます。',
    FORBIDDEN: 'この会話には添付できません。',
  };
  const limits = () => (shown && shown.attachment_limits) || { max_bytes: 1048576, image_max_bytes: 5242880, per_message: 5 };
  const kb = (n) => (n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB');

  function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined && content !== null) node.textContent = String(content);
    return node;
  }
  function option(value, label) { const o = el('option', null, label); o.value = value; return o; }
  function when(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    const d = new Date(n);
    const today = new Date();
    const time = d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === today.toDateString() ? time : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + time;
  }
  function link(ref) {
    const a = el('a', 'chat-ref', ref);
    a.href = ref;
    a.rel = 'noopener noreferrer';
    a.target = '_blank';
    return a;
  }
  const today = () => {
    const now = new Date();
    return String(now.getFullYear()) + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
  };

  async function write(body) {
    try {
      const response = await fetch('/api/board/item', {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      let answer = null;
      try { answer = await response.json(); } catch { answer = null; }
      if (response.ok && answer && answer.ok === true) return { ok: true, answer };
      const code = answer && answer.code;
      const noProject = code === 'NOT_TAKEN' && /^This work has no project/.test(String(answer.detail || ''));
      return { ok: false, text: (noProject ? notTakenNoProject : errors[code]) || '送れませんでした。もう一度お試しください。' };
    } catch {
      return { ok: false, text: '接続できません。通信を確かめてください。' };
    }
  }

  // --- the list of conversations
  // The conversation's own times: a change of state by someone else (a fold, a freeze) does not move it up.
  const activity = (item) => Math.max(
    Number(item.chat && item.chat.last_at) || 0,
    Number(item.handoff && item.handoff.requested_at) || 0,
    Number(item.created_at) || 0,
  );
  // The owner's own conversations; work other AIs handed over is shown only when asked for.
  const ownConversation = (item) => Boolean(item.chat) || item.handoff?.requested_by === 'page:owner';
  let showOthers = false;
  function conversations() {
    if (!board || !Array.isArray(board.items)) return [];
    return board.items
      .filter((item) => item.kind === 'task' && (item.chat || isMuseChat(item.item_id) || (item.handoff && (isPartner(item.handoff.to) || isPartner(item.handoff.accepted_by) || item.handoff.to === museDev))))
      .filter((item) => showOthers || ownConversation(item) || item.item_id === current)
      .sort((a, b) => activity(b) - activity(a));
  }
  function mark(item) {
    if (item.chat && item.chat.open) return ['wait', '返事待ち'];
    const h = item.handoff;
    if (h?.identity_reply_via) return ['wait', '本人確認待ち'];
    if (h?.state === 'requested' && h.to === museDev && !h.requester_declined_at) return ['wait', 'MuseDev に送信済み・未受理'];
    if (h?.state === 'accepted' && h.accepted_by === museDev) return ['work', 'MuseDev が受理'];
    if (h?.requester_declined_at) return ['wait', '受付条件により見送り'];
    if (item.state === 'stopped') return ['stop', '止めた'];
    if (h?.state === 'requested') return ['wait', '未受理（' + age(h.requested_at) + '）'];
    if (h?.state === 'accepted') return ['work', '作業中'];
    return null;
  }
  function renderList() {
    const list = $('chat-list');
    list.replaceChildren();
    const rows = conversations();
    if (!rows.length) { list.append(el('li', 'chat-list-empty', 'まだ会話はありません。')); return; }
    for (const item of rows) {
      const li = el('li');
      const a = el('a', 'chat-list-item');
      a.href = '#' + encodeURIComponent(item.item_id);
      if (item.item_id === current) a.setAttribute('aria-current', 'true');
      const top = el('span', 'chat-list-title', item.title);
      const sub = el('span', 'chat-list-sub', (item.project === NO_PROJECT ? '' : item.project + '　') + when(activity(item)));
      const m = mark(item);
      if (m) { const badge = el('span', 'chat-dot ' + m[0], m[1]); sub.append(badge); }
      a.append(top, sub);
      li.append(a);
      list.append(li);
    }
  }
  // A new chat belongs to no project unless one is chosen: it goes under
  // NO_PROJECT, which the server's workers run in a plain folder (no repository).
  // With the owner's PC as the partner, only the projects it takes are suggested (#70).
  let projectsShown = null;
  function renderProjects() {
    if (!board) return;
    const who = current ? $('chat-partner').value : $('chat-start-partner').value;
    const takes = who === localPc ? pcTakes() : null;
    const all = [...new Set(board.items.map((i) => i.project))].filter((n) => n !== NO_PROJECT);
    const names = (Array.isArray(takes?.projects) ? all.filter((n) => takes.projects.includes(n)) : all).sort((a, b) => a.localeCompare(b, 'ja'));
    // Not redrawn when nothing changed: the list stays put while the owner picks from it.
    if (names.join('\n') === projectsShown) return;
    projectsShown = names.join('\n');
    $('chat-projects').replaceChildren(...names.map((n) => option(n, n)));
  }
  // When the answer comes depends on the partner: Duet only when it next looks, the PC while it is on.
  function startTimingText(who) {
    if (who === duet) return '返事は、' + duetWhen + 'に届きます。' + duetHurry;
    if (who === localPc) return '返事は、' + localWhen + '。' + (pcTakesNoProject()
      ? '案件を入れないときは、手元の PC の作業用フォルダで動きます。'
      : '手元が受ける案件（管理リストにある案件）を入れてください。');
    return '返事は 1〜数分で届きます。';
  }
  async function loadBoard() {
    try {
      const response = await fetch('/api/board', { cache: 'no-store' });
      if (!response.ok) {
        $('chat-list').replaceChildren(el('li', 'chat-list-empty', response.status === 401 ? 'ログインが切れています。開き直してください。' : '一覧を読めませんでした。'));
        return;
      }
      board = await response.json();
      renderList();
      renderProjects();
      $('chat-start-timing').textContent = startTimingText($('chat-start-partner').value);
      if (current) {
        const item = board.items.find((i) => i.item_id === current);
        if (item) $('chat-title').textContent = item.title;
      }
    } catch {
      $('chat-list').replaceChildren(el('li', 'chat-list-empty', '接続できません。'));
    }
  }

  // --- one conversation
  // A message's text; a part between ``` fences gets a copy button (drafts to hand on, 2026-12-05).
  function textBlock(text) {
    const box = el('div', 'chat-text');
    String(text).split(/```[^\n]*\n?/).forEach((part, i) => {
      if (i % 2 === 0) { if (part) box.append(document.createTextNode(part)); return; }
      const wrap = el('div', 'chat-code');
      const pre = el('pre', null, part.replace(/\n$/, ''));
      const copy = el('button', 'quiet chat-copy', 'コピー');
      copy.type = 'button';
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(pre.textContent); copy.textContent = 'コピーしました'; } catch {
          const range = document.createRange();
          range.selectNodeContents(pre);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          copy.textContent = '選びました。Ctrl+C でコピー';
        }
        setTimeout(() => { copy.textContent = 'コピー'; }, 2500);
      });
      wrap.append(copy, pre);
      box.append(wrap);
    });
    return box;
  }
  // The owner asks the PC to add a GitHub repository to its list (op local_list_add, 2026-12-05):
  // the PC finds or clones it on its next patrol. Another account's repository (a company's) becomes 手元だけ.
  let listAddDraft = null; // what the owner typed there, kept across the 8-second redraw
  function listAddForm(name) {
    const form = el('form', 'chat-list-add');
    const input = el('input');
    input.value = listAddDraft ?? name;
    input.addEventListener('input', () => { listAddDraft = input.value; });
    input.placeholder = 'リポジトリ名（会社のものは 持ち主/名前）';
    input.maxLength = 140;
    input.setAttribute('aria-label', '手元の管理リストに足すリポジトリ');
    const add = el('button', null, '手元の管理リストに足す');
    add.type = 'submit';
    form.append(input, add);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const repo = input.value.trim();
      if (!repo || add.disabled) return;
      add.disabled = true;
      const done = await write({ op: 'local_list_add', repo, day: today() });
      add.disabled = false;
      if (!done.ok) {
        $('chat-status').textContent = done.text === errors.INVALID ? 'GitHub のリポジトリ名（会社のものは 持ち主/名前）を入れてください。' : done.text;
        return;
      }
      const a = done.answer;
      $('chat-status').textContent = (a.changed === false ? 'もう頼んであります。' : '') +
        '手元の PC が次の見回り（5 分おき）で足します。足せたら、この依頼の案にボタンが出ます。' +
        (a.local_only ? '「' + a.project + '」は手元だけの案件にしました（VPS と外の AI には見せません）。' : '');
    });
    return form;
  }
  // A request the worker proposes: one tap hands it over in this project (op chat_proposal).
  function proposalCard(p, seq) {
    const card = el('div', 'chat-proposal');
    card.append(el('span', 'chat-proposal-head', '依頼の案 → ' + workerLabel(p.to)), el('div', 'chat-proposal-title', p.title));
    if (p.body) { const more = el('details'); more.append(el('summary', null, '本文'), textBlock(p.body)); card.append(more); }
    if (p.accepted_item) {
      const done = el('a', 'chat-ref', '出しました（' + when(p.accepted_at) + '）。カードを開く');
      done.href = '/chat#' + encodeURIComponent(p.accepted_item);
      card.append(done);
      return card;
    }
    // The owner's PC takes only the projects on its list (board.json's repos): said before the tap (2026-12-05).
    // Work without a project only when the board knows it takes such work (its work folder, #70).
    const reach = shown?.local_reach?.[p.to];
    const toPc = typeof p.to === 'string' && p.to.startsWith('local-');
    if (toPc && (shown?.item?.project === NO_PROJECT ? reach?.takes !== true : reach?.takes === false)) {
      const project = shown.item.project;
      const list = (reach?.projects || []).join('・') || 'なし';
      card.append(el('p', 'chat-proposal-note', project === NO_PROJECT
        ? 'この会話は案件が決まっていないので、手元には回せません。見出しの「案件を変える」で案件を選んでください（手元が受ける案件: ' + list + '）。'
        : '「' + project + '」は手元の PC の管理リストに入っていないので、手元には回せません（手元が受ける案件: ' + list + '）。'));
      card.append(listAddForm(project === NO_PROJECT ? '' : project));
      return card;
    }
    const send = el('button', null, workerLabel(p.to) + ' に任せる');
    send.type = 'button';
    send.addEventListener('click', async () => {
      if (send.disabled || !current) return;
      send.disabled = true;
      const done = await write({ op: 'chat_proposal', item_id: current, seq, day: today() });
      $('chat-status').textContent = done.ok ? '依頼を出しました。看板のカードで受理を見られます。' : done.text;
      send.disabled = false;
      await refreshConversation();
      if (done.ok) loadBoard();
    });
    card.append(send);
    return card;
  }
  function bubble(role, who, at, text, ref, attachments, extra) {
    const row = el('div', 'chat-row ' + (role === 'owner' ? 'me' : 'ai'));
    const node = el('div', 'chat-msg');
    if (role !== 'owner') node.append(el('span', 'chat-who', who));
    if (text) node.append(textBlock(text));
    if (extra?.proposal) node.append(proposalCard(extra.proposal, extra.seq));
    for (const a of attachments || []) {
      const image = IMAGE_TYPES.includes(a.mime);
      const label = image ? a.name : a.name + '（' + a.chars + ' 字）';
      if (a.expired) { node.append(el('span', 'chat-card gone', label + '　期限切れ')); continue; }
      const href = '/api/board/attachment?id=' + encodeURIComponent(a.id);
      if (image) {
        // A sent image is shown small; a tap shows it large (the link still opens it in a new tab).
        const card = el('a', 'chat-shot');
        card.href = href;
        card.target = '_blank';
        card.rel = 'noopener noreferrer';
        card.addEventListener('click', (event) => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
          event.preventDefault();
          showImage(href, a.name);
        });
        const img = el('img');
        img.src = href;
        img.alt = a.name;
        img.loading = 'lazy';
        card.append(img);
        node.append(card);
        continue;
      }
      const card = el('a', 'chat-card', label);
      card.href = href;
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
      node.append(card);
    }
    if (typeof ref === 'string' && ref.startsWith('https://')) node.append(link(ref));
    const t = el('span', 'chat-time', (role === 'owner' && who ? who + '　' : '') + when(at));
    row.append(node, t);
    return row;
  }
  function showConversation(data) {
    shown = data;
    // Not redrawn while the owner types a repository name in the log (the next refresh catches up).
    if (document.activeElement?.closest?.('#chat-log .chat-list-add')) return;
    $('chat-title').textContent = data.item.title;
    $('chat-meta').textContent = (data.item.project === NO_PROJECT ? '案件なし' : data.item.project) + '　/　' + (states[data.item.state] || data.item.state);
    const log = $('chat-log');
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
    log.replaceChildren();
    const entries = [];
    if (data.handoff) entries.push({ at: data.handoff.requested_at || 0, role: 'owner', who: '→ ' + partnerLabel(data.handoff.to), text: data.handoff.title || data.item.title });
    for (const n of data.notes || []) {
      if (/^開始（picker/.test(n.text)) continue;
      entries.push({ at: n.at, role: 'agent', who: partnerLabel(n.actor), text: n.text, ref: n.ref });
    }
    for (const m of data.messages || []) {
      entries.push({ at: m.at, role: m.role, who: m.role === 'owner' ? '→ ' + partnerLabel(m.to) : partnerLabel(m.actor), text: m.text, ref: m.ref, attachments: m.attachments, status: m.status, extra: { proposal: m.proposal, seq: m.seq } });
    }
    entries.sort((a, b) => a.at - b.at);
    for (const e of entries) {
      log.append(bubble(e.role, e.who, e.at, e.text, e.ref, e.attachments, e.extra));
      if (e.status === 'context_waiting') log.append(el('div', 'chat-typing', '判断待ち · 会話の一部が作業役に渡らないため、作業は開始していません。'));
      if (e.status === 'unknown') log.append(el('div', 'chat-typing', '返事が届いていません。実行されたか分からないので、自動ではやり直しません。必要なら送り直してください。'));
    }
    const open = data.open;
    let wait = '';
    const h = data.handoff;
    const linked = isMuseChat(data.item.item_id);
    const reroute = $('chat-muse-reroute');
    // An unaccepted request may go to another worker: MuseDev's linked chat at once,
    // Claude Duet after an hour (it looks at the board every few hours).
    const waitedLong = h?.state === 'requested' && !h.accepted_by && Date.now() - Number(h.requested_at) > REROUTE_AFTER_MS;
    reroute.hidden = !(h?.state === 'requested' && !data.project_local &&
      ((linked && h.to === museDev) || (h.to === duet && waitedLong)));
    if (h?.identity_reply_via) {
      wait = partnerLabel(h.to) + ' が依頼元の本人確認待ち。持ち主が' +
        (h.identity_reply_via === 'slack' ? ' Slack ' : '担当との会話') + 'で返信してください。';
    } else if (h?.state === 'requested' && (linked || h.to === museDev)) {
      const name = partnerLabel(h.to);
      wait = name + (h.requester_declined_at ? ' が受付条件により見送りました。' :
        data.project_local ? ' に送信済み・未受理。この案件は手元だけのため受理できません。' :
        data.paused ? ' に送信済み・未受理。看板は一時停止中です。' :
        ' に送信済み・未受理。受理時刻は未確認です。');
    } else if (h?.state === 'accepted' && (linked || h.accepted_by === museDev)) {
      wait = partnerLabel(h.accepted_by) + ' が受理しました。';
    } else if (h?.state === 'unknown' && linked) {
      wait = '受理後の実行状態が不明です。自動でやり直しません。';
    } else if (!h && linked) {
      wait = '現在の依頼はありません。取り下げられた依頼を自動で送り直しません。';
    } else if (open && open.status === 'waiting') wait = open.to === duet ? duetWhen + 'に拾います。' + duetHurry
      : open.to === localPc ? '返事は、' + localWhen + '…'
      : partnerLabel(open.to) + ' が 1 分以内に拾います…';
    else if (open && open.status === 'taken') {
      const minutes = Math.max(1, Math.round((Date.now() - open.at) / 60000));
      wait = partnerLabel(open.to) + ' が考えています（' + minutes + ' 分）…' + (minutes >= 30
        ? '　長くかかっています。40 分を過ぎても返事が無いと、看板は「返事が届いていない」にして、自動ではやり直しません。' : '');
    }
    else if (h?.state === 'requested' && h.to === duet) wait = duetWhen + 'に受け取ります（依頼から ' + age(h.requested_at) + '）。' + duetHurry + (waitedLong ? '下の欄で別の担当へ回すこともできます。' : '');
    else if (data.handoff && ['requested', 'accepted'].includes(data.handoff.state)) wait = partnerLabel(data.handoff.accepted_by || data.handoff.to) + ' が作業しています。終わると、ここに結果が出ます…';
    if (data.messages?.at(-1)?.status === 'owner_reply_required') wait = 'あなたの返信を待っています。';
    if (wait) log.append(el('div', 'chat-typing', wait));
    const lastOwner = (data.messages || []).findLast(m => m.role === 'owner');
    const needsConfirmation = !open && lastOwner?.status === 'context_waiting';
    $('chat-state').textContent = needsConfirmation ? '前の会話を確認し、今回必要な指示と承認を書いて送り直してください。' : '';
    $('chat-reconfirm').hidden = !needsConfirmation;
    const confirm = $('chat-context-confirmed');
    const confirmationSeq = needsConfirmation ? String(lastOwner.seq) : '';
    if (confirm.dataset.seq !== confirmationSeq) confirm.checked = false;
    confirm.dataset.seq = confirmationSeq;
    const partner = $('chat-partner');
    // A 手元だけ project is talked over with the owner's PC only: the other partners are not offered.
    for (const o of partner.options) o.disabled = Boolean(data.project_local) && o.value !== localPc;
    if (data.project_local && chosenPartner && chosenPartner !== localPc) chosenPartner = null;
    if (document.activeElement !== partner) partner.value = chosenPartner || data.partner || 'vps-claude';
    const blocked = Boolean(open) || (linked && h?.state !== 'completed');
    // The project may change between turns, and not while a request on this card is open.
    const openRequest = h && ['requested', 'accepted', 'unknown'].includes(h.state);
    const movable = !linked && !open && !openRequest && data.item.kind === 'task';
    $('chat-project-form').hidden = !movable;
    if (movable && document.activeElement !== $('chat-project-input'))
      $('chat-project-input').value = data.item.project === NO_PROJECT ? '' : data.item.project;
    partnerNote();
    renderProjects();
    $('chat-text').disabled = blocked;
    $('chat-send').disabled = blocked;
    $('chat-file').disabled = blocked;
    $('chat-text').placeholder = blocked ? '返事が来るまで待ってください' : '続けて書く（20,000 字まで）';
    if (nearBottom || !log.dataset.shown) { log.scrollTop = log.scrollHeight; log.dataset.shown = '1'; }
  }
  // The partner the next message goes to, said in one line when it is not the one talked to last.
  function partnerNote() {
    const to = $('chat-partner').value;
    const last = shown && shown.partner;
    $('chat-partner-note').textContent = shown && last && to && to !== last
      ? 'ここから ' + partnerLabel(to) + ' に送ります（前は ' + partnerLabel(last) + '）' : '';
  }
  // The project a new chat's text names: the owner's GitHub repository by its address, or
  // the one project on the board named in it as a word. '' when it names none, or several.
  function guessProject(text) {
    const names = [...new Set((board?.items || []).map((i) => i.project))].filter((n) => n && n !== NO_PROJECT);
    const spelled = (name) => names.find((n) => n.toLowerCase() === name.toLowerCase()) || name;
    const owner = String(board?.ci_owner || '').toLowerCase();
    const repos = owner ? [...new Set([...text.matchAll(/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/g)]
      .filter((m) => m[1].toLowerCase() === owner).map((m) => spelled(m[2].replace(/\.git$/i, ''))))] : [];
    if (repos.length) return repos.length === 1 ? repos[0] : '';
    // Another owner's repository of the same name is not the board's project: addresses are left out.
    const words = text.replace(/https?:\/\/\S+/g, ' ');
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = names.filter((n) => new RegExp('(^|[^A-Za-z0-9._-])' + escape(n) + '($|[^A-Za-z0-9._-])', 'i').test(words));
    return found.length === 1 ? found[0] : '';
  }
  async function refreshConversation() {
    if (!current || busy) return;
    busy = true;
    const id = current;
    try {
      const response = await fetch('/api/board/chat?item_id=' + encodeURIComponent(id), { cache: 'no-store' });
      if (id !== current) return;
      if (response.ok) showConversation(await response.json());
      else $('chat-state').textContent = response.status === 401 ? 'ログインが切れています。このページを開き直してください。' : '会話を読めませんでした。';
    } catch {
      $('chat-state').textContent = '接続できません。通信を確かめてください。';
    } finally {
      busy = false;
      // The owner moved to another conversation while this one loaded: load that one now.
      if (id !== current) refreshConversation();
    }
  }

  // --- which view: the hash names the open conversation
  function route() {
    let id = '';
    try { id = decodeURIComponent(location.hash.slice(1)); } catch { /* malformed legacy bookmark */ }
    $('chat-notifications').href = id ? '/notifications?item=' + encodeURIComponent(id) : '/notifications';
    discardPending();
    chosenPartner = null;
    listAddDraft = null;
    $('chat-reconfirm').hidden = true;
    $('chat-project-form').hidden = true;
    $('chat-partner-note').textContent = '';
    $('chat-context-confirmed').checked = false;
    $('chat-context-confirmed').dataset.seq = '';
    clearInterval(chatTimer);
    chatTimer = null;
    closeSide();
    if (!id) {
      current = null;
      shown = null;
      $('chat-talk').hidden = true;
      $('chat-start').hidden = false;
      $('chat-title').textContent = '新しいチャット';
      $('chat-meta').textContent = '';
      renderList();
      renderProjects();
      if (!touch.matches) $('chat-start-text').focus();
      return;
    }
    if (id !== current) {
      // Until the new conversation is read, nothing is sent with the last one's partner and state.
      shown = null;
      $('chat-text').disabled = true;
      $('chat-send').disabled = true;
    }
    current = id;
    $('chat-start').hidden = true;
    $('chat-talk').hidden = false;
    const log = $('chat-log');
    log.replaceChildren(el('p', 'chat-loading', '読み込んでいます…'));
    delete log.dataset.shown;
    $('chat-status').textContent = startNote;
    startNote = '';
    renderList();
    refreshConversation();
    chatTimer = setInterval(() => { if (!document.hidden) refreshConversation(); }, 8000);
  }

  // --- the side list on a narrow screen
  function openSide() { document.body.classList.add('side-open'); $('chat-scrim').hidden = false; }
  function closeSide() { document.body.classList.remove('side-open'); $('chat-scrim').hidden = true; }

  // Enter sends on a keyboard (Shift+Enter is a new line); on a phone Enter is a new line.
  function sendOnEnter(area, form) {
    area.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || touch.matches) return;
      event.preventDefault();
      form.requestSubmit();
    });
  }
  function grow(area, max) {
    area.style.height = 'auto';
    area.style.height = Math.min(area.scrollHeight, max) + 'px';
  }

  // --- attachments
  // A file to attach, before it is stored: {name, body (text or image Blob), type, bytes, chars, thumb}.
  const TEXT_TYPE = 'text/plain; charset=utf-8';
  const isImage = (type) => IMAGE_TYPES.includes(type);
  function textFile(name, text) {
    return { name, body: text, type: TEXT_TYPE, bytes: new Blob([text]).size, chars: [...text].length, thumb: null };
  }
  // The card's words: "name（N 字・12 KB）" for text, "name（12 KB）" for an image.
  const cardLabel = (a) => a.name + '（' + (isImage(a.type || a.mime) ? '' : a.chars + ' 字・') + kb(a.bytes) + '）';
  function cardFor(a, fresh, onDrop) {
    const li = el('li', fresh ? 'chat-card fresh' : 'chat-card');
    if (a.thumb) {
      // The thumbnail is a button: it shows the image large before it is sent.
      const view = el('button', 'chat-thumb-btn');
      view.type = 'button';
      view.setAttribute('aria-label', a.name + ' を大きく見る');
      view.addEventListener('click', () => showImage(a.thumb, a.name));
      const img = el('img', 'chat-thumb');
      img.src = a.thumb;
      img.alt = '';
      view.append(img);
      li.append(view);
    }
    li.append(el('span', null, cardLabel(a)));
    const x = el('button', 'quiet chat-card-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', a.name + ' をやめる');
    x.addEventListener('click', onDrop);
    li.append(x);
    return li;
  }
  const forget = (a) => { if (a.thumb) URL.revokeObjectURL(a.thumb); };
  // The image large over the page; a tap anywhere or Esc closes it.
  function showImage(src, name) {
    const back = el('div', 'chat-lightbox');
    back.setAttribute('role', 'dialog');
    back.setAttribute('aria-modal', 'true');
    back.setAttribute('aria-label', name);
    const img = el('img');
    img.src = src;
    img.alt = name;
    const close = el('button', 'chat-lightbox-x', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '閉じる');
    back.append(img, close);
    const was = document.activeElement;
    const shut = () => { back.remove(); document.removeEventListener('keydown', onKey); if (was && was.focus) was.focus(); };
    const onKey = (event) => { if (event.key === 'Escape') shut(); };
    back.addEventListener('click', shut);
    document.addEventListener('keydown', onKey);
    document.body.append(back);
    close.focus();
  }
  // Checks a file against the limits; '' when it may be attached.
  function tooBig(file) {
    if (isImage(file.type)) return file.bytes > limits().image_max_bytes ? '1 枚の画像は 5 MB までです。' : '';
    return file.bytes > limits().max_bytes ? '1 ファイルは 1 MB までです。' : '';
  }

  function renderPending() {
    const list = $('chat-attach');
    list.replaceChildren();
    for (const a of pending) list.append(cardFor(a, a.id === freshId, () => dropPending(a.id)));
    list.hidden = !pending.length;
    freshId = null;
  }
  // Takes an unsent attachment back from the conversation it was stored on.
  const takeBack = (itemId, id) => fetch('/api/board/attachment?item_id=' + encodeURIComponent(itemId) + '&id=' + encodeURIComponent(id), { method: 'DELETE' }).catch(() => {});
  function dropPending(id) {
    const dropped = pending.filter((a) => a.id === id);
    for (const a of dropped) forget(a);
    pending = pending.filter((a) => a.id !== id);
    renderPending();
    for (const a of dropped) takeBack(a.itemId, a.id);
  }
  // Unsent attachments of the conversation being left are taken back (best effort).
  function discardPending() {
    const left = pending;
    pending = [];
    for (const a of left) { forget(a); takeBack(a.itemId, a.id); }
    renderPending();
  }
  // Stores one attachment on a conversation. {ok, attachment} or {ok:false, text}.
  async function upload(itemId, file) {
    try {
      const response = await fetch('/api/board/attachment?item_id=' + encodeURIComponent(itemId) + '&name=' + encodeURIComponent(file.name), {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': file.type },
        body: file.body,
      });
      let answer = null;
      try { answer = await response.json(); } catch { answer = null; }
      if (response.ok && answer && answer.ok === true) return { ok: true, attachment: answer.attachment, left: answer.left };
      return { ok: false, text: attachErrors[answer && answer.code] || errors[answer && answer.code] || '添付できませんでした。' };
    } catch {
      return { ok: false, text: '接続できません。通信を確かめてください。' };
    }
  }
  async function attach(file) {
    const status = $('chat-status');
    if (!current || $('chat-text').disabled) { status.textContent = '返事が来てから添付してください。'; forget(file); return false; }
    if (pending.length >= limits().per_message) { status.textContent = '1 回に添付できるのは ' + limits().per_message + ' 件までです。'; forget(file); return false; }
    const big = tooBig(file);
    if (big) { status.textContent = big; forget(file); return false; }
    uploading += 1;
    $('chat-send').disabled = true;
    status.textContent = '添付を保管しています…';
    const itemId = current;
    try {
      const stored = await upload(itemId, file);
      if (!stored.ok) { status.textContent = stored.text; forget(file); return false; }
      const a = stored.attachment;
      if (itemId !== current) {
        // The owner moved to another conversation while it was stored: it belongs
        // to the one left, so it is taken back there and the rest are not stored.
        takeBack(itemId, a.id);
        forget(file);
        return false;
      }
      pending.push({ id: a.id, itemId, name: a.name, bytes: a.bytes, chars: a.chars, type: file.type, thumb: file.thumb });
      freshId = a.id;
      renderPending();
      const left = stored.left;
      const low = left && (left.count < limits().per_message || left.bytes < limits().image_max_bytes);
      status.textContent = low ? 'この会話に添付できる残り: ' + left.count + ' 件・' + kb(left.bytes) : '';
      return true;
    } finally {
      uploading -= 1;
      if (!uploading) $('chat-send').disabled = !shown || Boolean(shown.open);
    }
  }

  // An image as it will be sent: a screenshot larger than IMAGE_EDGE on its long side is
  // scaled down (the AI sees no more detail than that, and it costs fewer of its tokens).
  // Returns a file to attach, or null when the browser cannot read the image.
  async function imageFile(blob, name) {
    let bitmap;
    try { bitmap = await createImageBitmap(blob); } catch { return null; }
    const scale = Math.min(1, IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    let out = blob;
    if (scale < 1 || !isImage(blob.type)) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const encode = (type, quality) => new Promise((done) => canvas.toBlob(done, type, quality));
      out = await encode('image/png');
      // A photo is far smaller as JPEG; a screenshot usually stays PNG.
      if (!out || out.size > IMAGE_PNG_MAX) out = await encode('image/jpeg', 0.9);
      if (!out) { bitmap.close(); return null; }
    }
    bitmap.close();
    const type = out.type;
    const base = name.replace(/\.[^.]*$/, '');
    const fixed = base + (type === 'image/jpeg' ? '.jpg' : type === 'image/webp' ? '.webp' : type === 'image/gif' ? '.gif' : '.png');
    return { name: fixed, body: out, type, bytes: out.size, chars: 0, thumb: URL.createObjectURL(out) };
  }
  // Reads the chosen, dropped or pasted files and hands each to `add(file)` (stops when it returns false).
  async function readFiles(files, status, add) {
    for (const file of files) {
      if (IMAGE_FILE_RE.test(file.name) || isImage(file.type)) {
        const image = await imageFile(file, file.name || 'スクリーンショット.png');
        if (!image) { status.textContent = '画像を読めませんでした。'; continue; }
        if (!await add(image)) break;
        continue;
      }
      if (!FILE_RE.test(file.name)) { status.textContent = '添付できるのは .txt .md .log と画像（PNG・JPEG・WebP・GIF）です。'; continue; }
      if (file.size > limits().max_bytes) { status.textContent = '1 ファイルは 1 MB までです。'; continue; }
      let text;
      try { text = await file.text(); } catch { status.textContent = 'ファイルを読めませんでした。'; continue; }
      if (!await add(textFile(file.name, text))) break;
    }
  }
  const attachFiles = (files) => readFiles(files, $('chat-status'), attach);
  // A paste: images on the clipboard (a screenshot) are attached; a long text becomes
  // a card; a short text goes into the box as usual.
  function onPaste(event, status, add) {
    const data = event.clipboardData;
    if (!data) return;
    const images = [...data.files].filter((f) => isImage(f.type));
    if (images.length) {
      event.preventDefault();
      readFiles(images.map((f) => (f.name ? f : new File([f], 'スクリーンショット.png', { type: f.type }))), status, add);
      return;
    }
    const pasted = data.getData('text/plain');
    if ([...pasted].length <= PASTE_ATTACH_CHARS) return;
    event.preventDefault();
    add(textFile('貼り付け.txt', pasted));
  }

  // Dragging files over an area lights up its box ("ここに置くと添付"); dropping attaches them.
  // enter/leave fire for every child, so a counter tells when the drag really left.
  function dropZone(area, box, onFiles) {
    let depth = 0;
    const hasFiles = (event) => event.dataTransfer && [...event.dataTransfer.types].includes('Files');
    const off = () => { depth = 0; box.classList.remove('drop-over'); };
    area.addEventListener('dragenter', (event) => { if (!hasFiles(event)) return; depth += 1; box.classList.add('drop-over'); });
    area.addEventListener('dragover', (event) => { if (hasFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } });
    area.addEventListener('dragleave', (event) => { if (!hasFiles(event)) return; depth -= 1; if (depth <= 0) off(); });
    area.addEventListener('drop', (event) => {
      off();
      if (!event.dataTransfer || !event.dataTransfer.files.length) return;
      event.preventDefault();
      onFiles([...event.dataTransfer.files]);
    });
  }

  // --- attachments of the new chat (kept in the page until the first send)
  function renderStartPending() {
    const list = $('chat-start-attach');
    list.replaceChildren();
    for (const a of startPending) {
      list.append(cardFor(a, a.key === freshId, () => { forget(a); startPending = startPending.filter((b) => b.key !== a.key); renderStartPending(); }));
    }
    list.hidden = !startPending.length;
    freshId = null;
  }
  function addStart(file) {
    const status = $('chat-start-status');
    if (startPending.length >= limits().per_message) { status.textContent = '1 回に添付できるのは ' + limits().per_message + ' 件までです。'; forget(file); return false; }
    const big = tooBig(file);
    if (big) { status.textContent = big; forget(file); return false; }
    startPending.push({ ...file, key: ++startKey });
    freshId = startKey;
    renderStartPending();
    status.textContent = '';
    return true;
  }
  function startTitle() {
    const first = startPending[0];
    if (!first) return '';
    const line = isImage(first.type) ? '' : first.body.split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, ' ')).find(Boolean) || '';
    return [...(line || first.name)].slice(0, 80).join('');
  }
  // After the work is made and handed over, its attachments go as the first message.
  // Returns '' or why they could not be sent.
  async function sendStartAttachments(itemId, to) {
    const ids = [];
    for (const a of startPending) {
      const stored = await upload(itemId, a);
      if (!stored.ok) return a.name + ' を添付できませんでした（' + stored.text + '）';
      ids.push(stored.attachment.id);
    }
    const sent = await write({ op: 'chat_send', item_id: itemId, text: '', to, attachments: ids });
    return sent.ok ? '' : '添付を送れませんでした（' + sent.text + '）';
  }

  function showSubmissionRecovery() {
    $('chat-start-recovery').hidden = !museSubmission;
    if (museSubmission) $('chat-start-previous').hash = encodeURIComponent('chat-muse/' + museSubmission);
  }

  function clearSubmission() {
    museSubmission = null;
    try { sessionStorage.removeItem('iris-muse-submission'); } catch { /* in-memory state is clear */ }
    showSubmissionRecovery();
  }

  function setup() {
    try { museSubmission = sessionStorage.getItem('iris-muse-submission'); } catch { /* storage may be disabled */ }
    showSubmissionRecovery();
    $('chat-start-separate').addEventListener('click', () => {
      clearSubmission();
      $('chat-start-status').textContent = '次の送信で別の依頼を作成します。';
    });
    for (const id of ['chat-start-partner', 'chat-partner', 'chat-muse-replacement'])
      for (const [v, l] of partners) if (!(id === 'chat-muse-replacement' && v === localPc)) $(id).append(option(v, l));
    $('chat-start-partner').append(option(museDev, 'MuseDev'));
    const startTiming = () => {
      const who = $('chat-start-partner').value;
      $('chat-start-timing').textContent = startTimingText(who);
      $('chat-start-text').maxLength = startLimit(who);
      renderProjects();
      count();
    };
    $('chat-start-partner').addEventListener('change', startTiming);
    $('chat-muse-reroute').addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = $('chat-muse-reroute-button');
      const h = shown?.handoff;
      const item = current;
      const select = $('chat-muse-replacement');
      const to = select.value;
      if (button.disabled || !isPartner(to) || h?.state !== 'requested' || !item) return;
      if (to === h.to) { $('chat-status').textContent = '今と同じ相手です。'; return; }
      button.disabled = true;
      try {
        const done = await write(h.to === museDev
          ? { op: 'chat_reroute_muse', item_id: item, request_id: h.request_id, to }
          : { op: 'route', item_id: item, to });
        if (item === current) {
          $('chat-status').textContent = done.ok ? '宛先を ' + partnerLabel(to) + ' に変更しました。' : done.text;
          select.value = '';
          await refreshConversation();
        }
        if (done.ok) loadBoard();
      } finally { button.disabled = false; }
    });
    $('chat-project-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const status = $('chat-status');
      const button = $('chat-project-button');
      const item = current;
      if (button.disabled || !item || !shown) return;
      const project = $('chat-project-input').value.trim() || NO_PROJECT;
      if (project === shown.item.project) { status.textContent = '今と同じ案件です。'; return; }
      const newRepository = project !== NO_PROJECT && !board?.items.some((i) => i.project === project);
      if (newRepository && !/^[a-z0-9][a-z0-9._-]{0,59}$/i.test(project)) { status.textContent = '新しい案件にはリポジトリ名だけを入力してください。'; return; }
      button.disabled = true;
      try {
        const done = await write({ op: 'chat_project', item_id: item, project, ...(newRepository ? { new_repository: true } : {}) });
        if (item === current) {
          status.textContent = done.ok ? '案件を ' + (project === NO_PROJECT ? '案件なし' : project) + ' にしました。次の発言から、そこで動きます。' : done.text;
          $('chat-project-input').blur();
          await refreshConversation();
        }
        if (done.ok) loadBoard();
      } finally { button.disabled = false; }
    });
    try { showOthers = localStorage.getItem('iris-chat-show-others') === '1'; } catch { /* storage may be disabled */ }
    $('chat-show-others').checked = showOthers;
    $('chat-show-others').addEventListener('change', (event) => {
      showOthers = event.target.checked;
      try { localStorage.setItem('iris-chat-show-others', showOthers ? '1' : '0'); } catch { /* kept for this page only */ }
      renderList();
    });
    $('chat-new').addEventListener('click', () => { if (location.hash) location.hash = ''; else route(); });
    $('chat-side-open').addEventListener('click', openSide);
    $('chat-side-close').addEventListener('click', closeSide);
    $('chat-scrim').addEventListener('click', closeSide);
    $('chat-list').addEventListener('click', (event) => { if (event.target.closest('a')) closeSide(); });

    const startText = $('chat-start-text');
    function count() { $('chat-start-count').textContent = [...startText.value].length + ' / ' + startLimit($('chat-start-partner').value).toLocaleString('ja-JP'); grow(startText, 220); }
    startTiming();
    const projectField = $('chat-start-project');
    let projectEdited = false;
    projectField.addEventListener('input', () => { projectEdited = true; });
    startText.addEventListener('input', () => {
      count();
      if (projectEdited) return;
      // A leading repo name and matching checkout path identify the same target.
      // A path mentioned later in the request may just be a reference.
      const target = startText.value.trimStart().match(/^([a-z0-9][a-z0-9._-]{0,59})\s+[a-z]:[\\/]([^\s]+)(?:\s|$)/i);
      const folder = target?.[2].replace(/[\\/]+$/, '').split(/[\\/]/).pop();
      projectField.value = target && folder === target[1] ? target[1] : guessProject(startText.value);
    });
    sendOnEnter(startText, $('chat-start-form'));
    // The same attachments as in a conversation: a long paste, a chosen or dropped file.
    startText.addEventListener('paste', (event) => onPaste(event, $('chat-start-status'), addStart));
    const addStartFiles = (files) => readFiles(files, $('chat-start-status'), addStart);
    $('chat-start-file').addEventListener('change', (event) => { addStartFiles([...event.target.files]); event.target.value = ''; });
    dropZone($('chat-start'), $('chat-start-form'), addStartFiles);
    $('chat-start-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const status = $('chat-start-status');
      const to = $('chat-start-partner').value;
      const server = isServerPartner(to);
      // To the server's workers the message goes as written (lines kept); to Duet and
      // MuseDev it is the handed work's one-line title, as before.
      const raw = startText.value.trim();
      const text = server ? raw : raw.replace(/\s+/g, ' ');
      const project = projectField.value.trim() || NO_PROJECT;
      const newRepository = project !== NO_PROJECT && !board?.items.some((item) => item.project === project);
      // With only attachments, the first line of the first one (or its name) is the title.
      const title = (server ? shortTitle(raw) : text) || startTitle();
      if (!title) { status.textContent = '書くか、添付してから送ってください。'; return; }
      if (!server && [...text].length > START_TITLE_MAX) {
        status.textContent = partnerLabel(to) + ' への最初のひとことは ' + START_TITLE_MAX + ' 字までです。短くして、続きは会話の 2 回目に書いてください。';
        return;
      }
      if (newRepository && !/^[a-z0-9][a-z0-9._-]{0,59}$/i.test(project)) { status.textContent = '新規案件にはリポジトリ名だけを入力してください。'; return; }
      // The PC works in a project's folder, or without a project in a work folder of its own when its
      // patrols say it takes such work (#70). An older picker does not: the chat is not made then.
      if (to === localPc && project === NO_PROJECT && !pcTakesNoProject()) { status.textContent = '手元の PC に頼むときは、案件（手元の管理リストにあるリポジトリ）を入れてください。'; return; }
      const send = $('chat-start-send');
      if (send.disabled) return;
      if (to === museDev && startPending.length) {
        status.textContent = 'MuseDev への最初の依頼は本文だけ送れます。添付を外してから送ってください。';
        return;
      }
      send.disabled = true;
      status.textContent = '送っています…';
      try {
        const day = today();
        const common = { project, title: [...title].slice(0, 200).join(''), day, ...(newRepository ? { new_repository: true } : {}) };
        let submission = null;
        if (to === museDev) {
          // Keep only the opaque id across an interrupted send or reload. The
          // server recognizes the same item and never restarts the request.
          $('chat-start-recovery').hidden = true;
          submission = museSubmission || crypto.randomUUID();
          museSubmission = submission;
          try { sessionStorage.setItem('iris-muse-submission', submission); } catch { /* keep it in memory */ }
        }
        const added = await write(to === museDev ? { op: 'chat_start_muse', submission_id: submission, ...common } : { op: 'add', ...common });
        if (!added.ok) {
          status.textContent = added.text;
          showSubmissionRecovery();
          return;
        }
        if (to === museDev) clearSubmission();
        const itemId = added.answer.item.item_id;
        let missed = '';
        let unsent = '';
        if (server) {
          // The first message with its attachments, as one turn: the worker answers it in the chat.
          const ids = [];
          for (const a of startPending) {
            const stored = await upload(itemId, a);
            if (!stored.ok) { missed = a.name + ' を添付できませんでした（' + stored.text + '）'; break; }
            ids.push(stored.attachment.id);
          }
          if (!missed) {
            const sent = await write({ op: 'chat_send', item_id: itemId, text: raw, to, ...(ids.length ? { attachments: ids } : {}) });
            if (!sent.ok) missed = '送れませんでした（' + sent.text + '）';
          }
          if (missed) unsent = raw;
        } else {
          const handed = to === museDev ? added : await write({ op: 'hand', item_id: itemId, day, to });
          if (!handed.ok) { status.textContent = '仕事は作りましたが、任せられませんでした（' + handed.text + '）。看板の「任せる」からやり直せます。'; return; }
          missed = to !== museDev && startPending.length ? await sendStartAttachments(itemId, to) : '';
        }
        startText.value = '';
        for (const a of startPending) forget(a);
        startPending = [];
        renderStartPending();
        projectField.value = '';
        projectEdited = false;
        count();
        await loadBoard();
        // The conversation page shows its own status line; route() says there what did not go.
        startNote = '';
        status.textContent = '';
        if (missed) startNote = server
          ? '会話は作りましたが、' + missed + '。下の欄に戻したので、添付し直して送ってください。'
          : '仕事は任せました。' + missed + '。続けて添付し直せます。';
        // What did not go is put back in the conversation's box (route() does not clear it).
        if (unsent) { $('chat-text').value = unsent; grow($('chat-text'), 240); }
        location.hash = encodeURIComponent(itemId);
      } finally { send.disabled = false; }
    });

    const text = $('chat-text');
    text.addEventListener('input', () => grow(text, 240));
    sendOnEnter(text, $('chat-form'));
    // A screenshot or a long paste becomes an attachment card; the page never puts it in the box.
    text.addEventListener('paste', (event) => onPaste(event, $('chat-status'), attach));
    $('chat-file').addEventListener('change', (event) => { attachFiles([...event.target.files]); event.target.value = ''; });
    $('chat-partner').addEventListener('change', (event) => { chosenPartner = isPartner(event.target.value) ? event.target.value : null; partnerNote(); renderProjects(); });
    dropZone($('chat-talk'), $('chat-form'), attachFiles);
    $('chat-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const status = $('chat-status');
      const body = text.value.trim();
      if (uploading) { status.textContent = '添付を保管しています。少し待ってください。'; return; }
      if (current && !shown) { status.textContent = '会話を読み込んでいます。少し待ってください。'; return; }
      if (isMuseChat(current) && shown?.handoff?.state !== 'completed') return;
      if (!current || (!body && !pending.length)) { status.textContent = '書いてから送ってください。'; return; }
      if ($('chat-partner').value === localPc && shown?.item?.project === NO_PROJECT && shown?.local_reach?.[localPc]?.takes !== true) {
        status.textContent = '案件が決まっていない会話は、手元の PC に送れません。見出しの「案件を変える」で、手元の管理リストにある案件を選んでください。';
        return;
      }
      const reconfirm = !$('chat-reconfirm').hidden;
      if (reconfirm && (!body || !$('chat-context-confirmed').checked)) {
        status.textContent = '今回の指示を書き、確認欄にチェックを入れてください。';
        return;
      }
      $('chat-send').disabled = true;
      status.textContent = '送っています…';
      const message = { op: 'chat_send', item_id: current, text: body, to: $('chat-partner').value };
      if (reconfirm) message.context_confirmed = Number($('chat-context-confirmed').dataset.seq);
      if (pending.length) message.attachments = pending.map((a) => a.id);
      const done = await write(message);
      $('chat-send').disabled = false;
      if (!done.ok) { status.textContent = done.text; return; }
      text.value = '';
      for (const a of pending) forget(a);
      pending = [];
      renderPending();
      grow(text, 240);
      status.textContent = '';
      const log = $('chat-log');
      log.scrollTop = log.scrollHeight;
      showConversation(done.answer);
      loadBoard();
    });

    const linkedItem = new URLSearchParams(location.search).get('item');
    if (linkedItem && /^[A-Za-z0-9._:/-]{1,128}$/.test(linkedItem))
      history.replaceState(null, '', '/chat#' + encodeURIComponent(linkedItem));
    window.addEventListener('hashchange', route);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadBoard(); refreshConversation(); } });
    setInterval(() => { if (!document.hidden) loadBoard(); }, 30000);
    route();
    loadBoard();
  }
  setup();
})();

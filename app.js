/* AI 비서실 대시보드
 * - 세션 토큰은 sessionStorage 에만 둔다.
 * - 401 이면 로그인 화면으로 되돌린다.
 * - 비서실 지시: 25초 폴링 + 화면 표시 즉시 ack
 * - 에이전트 채팅방: 28초 피드 동기화 + 정리·되돌리기
 */
(() => {
  "use strict";

  const CONFIG = window.APP_CONFIG || {};
  const DEMO =
    new URLSearchParams(window.location.search).has("demo") || Boolean(window.AI_OFFICE_DEMO);
  const DESK_POLL_MS = 25000;
  const ROOM_SYNC_MS = 28000;

  const KEY = {
    session: "aiOffice.session",
    email: "aiOffice.email",
    mode: "aiOffice.mode",
    turns: "aiOffice.turns",
  };

  const state = {
    token: sessionStorage.getItem(KEY.session) || "",
    email: sessionStorage.getItem(KEY.email) || "",
    mode: sessionStorage.getItem(KEY.mode) === "meeting" ? "meeting" : "single",
    turns: [4, 6, 8].includes(Number(sessionStorage.getItem(KEY.turns)))
      ? Number(sessionStorage.getItem(KEY.turns))
      : 4,
    deskTimer: null,
    roomTimer: null,
    deskNodes: new Map(),
    roomNodes: new Map(),
    hiddenIds: new Set(),
    lastCleared: null,
    feed: { items: [] },
    busy: false,
  };

  const $ = (sel, root = document) => root.querySelector(sel);

  class AuthError extends Error {}

  // --- API -------------------------------------------------------------

  function apiUrl(path) {
    return `${String(CONFIG.RELAY_BASE_URL || "").replace(/\/+$/, "")}${path}`;
  }

  async function api(path, options = {}) {
    const { method = "GET", body } = options;
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let res;
    try {
      res = await fetch(apiUrl(path), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new Error("network");
    }
    if (res.status === 401) {
      clearSession();
      showGate("세션이 만료됐어요. 다시 로그인해 주세요.");
      throw new AuthError("unauthorized");
    }
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.json()).detail || "";
      } catch (err) {
        /* ignore */
      }
      throw new Error(detail || `HTTP ${res.status}`);
    }
    return res.json();
  }

  // --- 로그인 -----------------------------------------------------------

  function clearSession() {
    state.token = "";
    state.email = "";
    sessionStorage.removeItem(KEY.session);
    sessionStorage.removeItem(KEY.email);
    stopTimers();
  }

  function showGate(message) {
    $("#app-screen").hidden = true;
    $("#login-screen").hidden = false;
    const err = $("#login-error");
    if (message) {
      err.textContent = message;
      err.hidden = false;
    } else {
      err.hidden = true;
    }
  }

  function showLoginError(message) {
    const err = $("#login-error");
    err.textContent = message;
    err.hidden = false;
  }

  function enterApp() {
    $("#login-screen").hidden = true;
    $("#app-screen").hidden = false;
    $("#user-email").textContent = state.email || "";
    applyModeToUi();
    startTimers();
    syncRoom({ silent: true });
    pollDesk();
  }

  function onGoogleCredential(response) {
    exchangeCredential(response.credential);
  }

  async function exchangeCredential(credential) {
    try {
      const res = await fetch(apiUrl("/api/auth/google"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential }),
      });
      if (res.status === 403) {
        showLoginError("허용된 계정이 아니에요. 관리자에게 이메일을 추가해 달라고 하세요.");
        return;
      }
      if (!res.ok) {
        showLoginError("로그인에 실패했어요. 잠시 뒤 다시 시도해 주세요.");
        return;
      }
      const data = await res.json();
      state.token = data.token;
      state.email = data.email || "";
      sessionStorage.setItem(KEY.session, state.token);
      sessionStorage.setItem(KEY.email, state.email);
      enterApp();
    } catch (err) {
      showLoginError("릴레이 서버에 연결하지 못했어요. 주소와 네트워크를 확인해 주세요.");
    }
  }

  function initGoogle() {
    if (!CONFIG.GOOGLE_CLIENT_ID || !CONFIG.RELAY_BASE_URL) {
      showGate("config.js 에 GOOGLE_CLIENT_ID 와 RELAY_BASE_URL 을 먼저 채워 주세요.");
      return;
    }
    const deadline = Date.now() + 10000;
    const timer = setInterval(() => {
      if (!window.google || !window.google.accounts || !window.google.accounts.id) {
        if (Date.now() > deadline) {
          clearInterval(timer);
          showLoginError("Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.");
        }
        return;
      }
      clearInterval(timer);
      window.google.accounts.id.initialize({
        client_id: CONFIG.GOOGLE_CLIENT_ID,
        callback: onGoogleCredential,
        auto_select: false,
        ux_mode: "popup",
      });
      window.google.accounts.id.renderButton($("#google-signin"), {
        type: "standard",
        theme: "outline",
        size: "large",
        text: "signin_with",
        shape: "pill",
        locale: "ko",
      });
    }, 200);
  }

  // --- 타이머 -----------------------------------------------------------

  function startTimers() {
    stopTimers();
    state.deskTimer = setInterval(pollDesk, DESK_POLL_MS);
    state.roomTimer = setInterval(() => syncRoom({ silent: true }), ROOM_SYNC_MS);
  }

  function stopTimers() {
    if (state.deskTimer) clearInterval(state.deskTimer);
    if (state.roomTimer) clearInterval(state.roomTimer);
    state.deskTimer = null;
    state.roomTimer = null;
  }

  // --- 공통 렌더 -------------------------------------------------------

  const SPEAKERS = {
    pickle: { name: "피클 AI", avatar: "피" },
    muse: { name: "메타 뮤즈", avatar: "뮤" },
  };

  function clock(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function badge(text) {
    return el("span", "turn-badge", text);
  }

  function userBubble(text, badgeText) {
    const row = el("div", "bubble-row me");
    const col = el("div", "bubble-col");
    const b = el("div", "bubble me", text);
    col.appendChild(b);
    const meta = el("div", "bubble-meta");
    meta.style.justifyContent = "flex-end";
    if (badgeText) meta.appendChild(badge(badgeText));
    meta.appendChild(el("span", "", "나"));
    col.appendChild(meta);
    row.appendChild(col);
    return row;
  }

  function agentBubble(who, text, badgeText, time) {
    const speaker = SPEAKERS[who] || SPEAKERS.muse;
    const row = el("div", `bubble-row ${who}`);
    row.appendChild(el("div", `avatar ${who}`, speaker.avatar));
    const col = el("div", "bubble-col");
    col.appendChild(el("div", "name-tag", speaker.name));
    col.appendChild(el("div", `bubble ${who}`, text));
    const meta = el("div", "bubble-meta");
    if (badgeText) meta.appendChild(badge(badgeText));
    if (time) meta.appendChild(el("span", "", time));
    col.appendChild(meta);
    row.appendChild(col);
    return row;
  }

  /** "[자동 회의 n/m] 주제: ..." 머리말을 해석한다. */
  function parseMeetingHeader(message) {
    const text = String(message || "");
    const m = /^\[자동 회의 (\d+)\/(\d+)\] 주제:[ \t]*([^\n]*)(?:\n+([\s\S]*))?$/.exec(text);
    if (!m) return null;
    return {
      turn: Number(m[1]),
      max: Number(m[2]),
      topic: (m[3] || "").trim(),
      rest: (m[4] || "").trim(),
    };
  }

  function targetLabel(source) {
    return source === "pickle" ? "피클AI" : "메타 뮤즈";
  }

  function meetingBadgeRow(turn, max, source, done) {
    const row = el("div", "meeting-badge-row");
    const text = done
      ? `🤝 회의 ${turn}/${max} · ${targetLabel(source)} 답변 도착`
      : `🤝 회의 ${turn}/${max} · ${targetLabel(source)}에게 전달 중`;
    const b = el("div", done ? "meeting-badge is-done" : "meeting-badge", text);
    b.title = text;
    row.appendChild(b);
    return row;
  }

  function badgeLabel(item) {
    if (!item.meeting_id || !item.max_turns || item.max_turns < 2) return "";
    return `${item.turn_index}/${item.max_turns}`;
  }

  /** 피드 항목 하나를 DOM 조각으로 만든다. */
  function buildItemNode(item) {
    const wrap = el("div", "msg-group");
    wrap.dataset.id = item.id;
    const answeredBy = item.source === "pickle" ? "pickle" : "muse";
    const header = parseMeetingHeader(item.message);
    let badgeRow = null;

    if (header && header.turn >= 2) {
      badgeRow = meetingBadgeRow(header.turn, header.max, item.source, item.status === "done");
      wrap.appendChild(badgeRow);
    } else if (header) {
      // 1턴: 머리말을 떼고 주제 원문만 보여준다.
      wrap.appendChild(userBubble(header.topic || item.topic || "", `${header.turn}/${header.max}`));
    } else {
      wrap.appendChild(userBubble(item.message, badgeLabel(item)));
    }

    const replySlot = el("div", "reply-slot");
    wrap.appendChild(replySlot);
    if (item.status === "done" && item.reply) {
      replySlot.appendChild(agentBubble(answeredBy, item.reply, badgeLabel(item), clock(item.replied_at)));
    }
    return { wrap, replySlot, badgeRow, answeredBy, item };
  }

  function applyReply(node, item) {
    if (!item.reply || node.replySlot.childElementCount > 0) return false;
    const who = node.answeredBy || (item.source === "pickle" ? "pickle" : "muse");
    node.replySlot.appendChild(agentBubble(who, item.reply, badgeLabel(item), clock(item.replied_at)));
    if (node.badgeRow) {
      const header = parseMeetingHeader(item.message);
      if (header) {
        const fresh = meetingBadgeRow(header.turn, header.max, item.source, true);
        node.badgeRow.replaceWith(fresh);
        node.badgeRow = fresh;
      }
    }
    return true;
  }

  // --- 탭 ---------------------------------------------------------------

  function setTab(name) {
    const desk = name === "desk";
    $("#tab-desk").classList.toggle("is-active", desk);
    $("#tab-desk").setAttribute("aria-selected", String(desk));
    $("#tab-room").classList.toggle("is-active", !desk);
    $("#tab-room").setAttribute("aria-selected", String(!desk));
    $("#desk-view").hidden = !desk;
    $("#room-view").hidden = desk;
    if (!desk) {
      syncRoom({ silent: true });
      scrollRoomToBottom();
    }
  }

  // --- 비서실 지시 -------------------------------------------------------

  function deskNode(item) {
    let node = state.deskNodes.get(item.id);
    if (!node) {
      const wrap = el("div", "msg-group");
      wrap.dataset.id = item.id;
      wrap.appendChild(userBubble(item.message, ""));
      const slot = el("div", "reply-slot");
      wrap.appendChild(slot);
      $("#desk-thread").appendChild(wrap);
      node = {
        wrap,
        replySlot: slot,
        answeredBy: item.source === "pickle" ? "pickle" : "muse",
      };
      state.deskNodes.set(item.id, node);
    }
    return node;
  }

  function setDeskStatus(text) {
    $("#desk-status").textContent = text;
  }

  async function sendDesk(event) {
    event.preventDefault();
    if (state.busy) return;
    const input = $("#desk-input");
    const message = input.value.trim();
    if (!message) return;
    const target = $("#desk-target").value;
    state.busy = true;
    $("#desk-send").disabled = true;
    try {
      const data = await api("/api/muse-chat/send", {
        method: "POST",
        body: { message, target, meeting_turns: 1 },
      });
      const item = data.item;
      deskNode(item);
      input.value = "";
      setDeskStatus(`답장을 기다려요. 25초마다 확인할게요. (${clock(item.created_at)})`);
      scrollRoomToBottom("#desk-thread");
      scheduleDeskPoll();
    } catch (err) {
      if (!(err instanceof AuthError)) {
        setDeskStatus(`보내지 못했어요: ${err.message === "network" ? "네트워크 오류" : err.message}`);
      }
    } finally {
      state.busy = false;
      $("#desk-send").disabled = false;
    }
  }

  function scheduleDeskPoll() {
    setTimeout(pollDesk, DESK_POLL_MS);
  }

  async function pollDesk() {
    if (!state.token || DEMO) return;
    try {
      const data = await api("/api/muse-chat/replies?limit=50");
      const singles = data.items.filter((item) => !item.meeting_id);
      let waiting = 0;
      for (const item of singles) {
        const node = deskNode(item);
        if (item.status === "done") {
          applyReply(node, item);
        } else {
          waiting += 1;
        }
        if (!item.acked) {
          // 화면에 띄운 즉시 확인 처리
          api("/api/muse-chat/ack", { method: "POST", body: { id: item.id } }).catch(() => {});
        }
      }
      if (waiting === 0 && singles.length === 0) {
        setDeskStatus("질문을 보내면 25초마다 답장을 확인해요.");
      } else if (waiting > 0) {
        setDeskStatus("다음 답변을 기다려요 · 25초마다 확인 중");
      } else {
        setDeskStatus(`최근 확인 ${new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })}`);
      }
    } catch (err) {
      if (!(err instanceof AuthError)) {
        setDeskStatus("연결이 잠시 끊겼어요. 다음 확인 때 다시 시도해요.");
      }
    }
  }

  // --- 에이전트 채팅방 ---------------------------------------------------

  function setRoomStatus(text, waiting) {
    const node = $("#room-status");
    node.textContent = text;
    node.classList.toggle("is-waiting", Boolean(waiting));
  }

  function nearBottom(container) {
    return container.scrollHeight - container.scrollTop - container.clientHeight < 140;
  }

  function scrollRoomToBottom(target = "#room-feed") {
    const box = $(target);
    if (!box) return;
    box.scrollTop = box.scrollHeight;
  }

  function renderRoomFeed(items) {
    const list = $("#room-feed");
    let shouldScroll = nearBottom(list);
    const seen = new Set();

    for (const item of items) {
      seen.add(item.id);
      if (state.hiddenIds.has(item.id)) {
        const old = state.roomNodes.get(item.id);
        if (old) {
          old.wrap.remove();
          state.roomNodes.delete(item.id);
        }
        continue;
      }
      let node = state.roomNodes.get(item.id);
      if (!node) {
        node = buildItemNode(item);
        state.roomNodes.set(item.id, node);
        list.appendChild(node.wrap);
      } else {
        applyReply(node, item);
      }
    }

    for (const [id, node] of state.roomNodes) {
      if (!seen.has(id)) {
        node.wrap.remove();
        state.roomNodes.delete(id);
      }
    }

    if (shouldScroll) scrollRoomToBottom();
  }

  async function syncRoom({ silent = false } = {}) {
    if (DEMO) {
      setRoomStatus("데모 화면이에요 · 실제 동기화는 로그인 후에 동작해요.", false);
      return;
    }
    if (!state.token) return;
    try {
      const data = await api("/api/agent-chat/feed?limit=100");
      state.feed = data;
      renderRoomFeed(data.items || []);
      const pending = (data.items || []).filter((i) => i.status === "pending" && !state.hiddenIds.has(i.id));
      const at = clock(data.server_time) || clock(new Date().toISOString());
      if (pending.length) {
        setRoomStatus(`다음 답변을 기다려요 · ${at} 동기화`, true);
      } else {
        setRoomStatus(`모든 답변이 도착했어요 · ${at} 동기화`, false);
      }
      if (!silent) scrollRoomToBottom();
    } catch (err) {
      if (!(err instanceof AuthError)) {
        setRoomStatus("동기화가 잠시 끊겼어요. 28초 뒤 다시 시도해요.", false);
      }
    }
  }

  async function sendRoom(event) {
    event.preventDefault();
    if (state.busy) return;
    const input = $("#room-input");
    const message = input.value.trim();
    if (!message) return;
    const meeting = state.mode === "meeting";
    state.busy = true;
    $("#room-send").disabled = true;
    try {
      const data = await api("/api/muse-chat/send", {
        method: "POST",
        body: {
          message,
          target: "muse",
          meeting_turns: meeting ? state.turns : 1,
        },
      });
      input.value = "";
      if (data.queued === false) {
        setRoomStatus("이미 이 회의에 답을 기다리는 턴이 있어요.", true);
      } else {
        setRoomStatus(
          meeting
            ? `${state.turns}턴 회의를 시작했어요. 다음 답변을 기다려요.`
            : "보냈어요. 다음 답변을 기다려요.",
          true
        );
      }
      state.hiddenIds.clear();
      state.lastCleared = null;
      $("#room-undo").disabled = true;
      await syncRoom();
      scrollRoomToBottom();
      resizeRoomInput();
    } catch (err) {
      if (!(err instanceof AuthError)) {
        setRoomStatus(`보내지 못했어요: ${err.message === "network" ? "네트워크 오류" : err.message}`, false);
      }
    } finally {
      state.busy = false;
      $("#room-send").disabled = false;
    }
  }

  function tidyRoom() {
    if (!state.roomNodes.size) return;
    state.lastCleared = [...state.roomNodes.keys()];
    state.hiddenIds = new Set(state.lastCleared);
    for (const node of state.roomNodes.values()) node.wrap.remove();
    state.roomNodes.clear();
    $("#room-undo").disabled = false;
    setRoomStatus("화면을 정리했어요. '되돌리기'로 다시 볼 수 있어요.", false);
  }

  function undoRoom() {
    state.hiddenIds.clear();
    state.lastCleared = null;
    $("#room-undo").disabled = true;
    renderRoomFeed(state.feed.items || []);
    scrollRoomToBottom();
    if (!DEMO) syncRoom({ silent: true });
    setRoomStatus("정리하기 전으로 되돌렸어요.", false);
  }

  // --- 모드/턴 UI -------------------------------------------------------

  function applyModeToUi() {
    const meeting = state.mode === "meeting";
    $("#mode-single").classList.toggle("is-active", !meeting);
    $("#mode-meeting").classList.toggle("is-active", meeting);
    $("#turn-pills").hidden = !meeting;
    document.querySelectorAll(".pill").forEach((pill) => {
      pill.classList.toggle("is-active", Number(pill.dataset.turns) === state.turns);
    });
    const guide =
      state.turns === 4
        ? "4턴 · 뮤즈 → 피클 → 뮤즈 → 피클 순서로 이어서 답해요."
        : `${state.turns}턴 · 뮤즈 → 피클 순서로 번갈아 답해요.`;
    $("#turn-guide").textContent = guide;
    $("#room-input").placeholder = meeting
      ? `회의 주제를 적어 주세요. ${state.turns}턴 동안 두 AI가 이어서 답해요.`
      : "한 가지 질문을 적어 주세요.";
  }

  function setMode(mode) {
    state.mode = mode;
    sessionStorage.setItem(KEY.mode, mode);
    applyModeToUi();
    $("#room-input").focus();
  }

  function setTurns(turns) {
    state.turns = turns;
    sessionStorage.setItem(KEY.turns, String(turns));
    applyModeToUi();
  }

  function resizeRoomInput() {
    const input = $("#room-input");
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }

  // --- 데모(정적 미리보기) ----------------------------------------------

  function demoItems() {
    return [
      {
        id: "d1",
        message: "이번 주말 준비를 정리하자",
        source: "agent-room",
        status: "done",
        reply: "좋아요. 1) 금요일 장보기 목록 2) 토요일 오전 운동 3) 일요일 저녁 정산 순서를 제안해요.",
        created_at: "2026-12-13T05:10:00+00:00",
        replied_at: "2026-12-13T05:10:40+00:00",
        acked: true,
        meeting_id: "m1",
        topic: "이번 주말 준비를 정리하자",
        turn_index: 1,
        max_turns: 4,
        turns_left: 3,
      },
      {
        id: "d2",
        message:
          "[자동 회의 2/4] 주제: 이번 주말 준비를 정리하자\n\n── 상대 직전 답변 (메타 뮤즈) ──\n좋아요. 1) 금요일 장보기 목록 …\n\n위 답변을 이어받아 답변해 주세요.",
        source: "pickle",
        status: "done",
        reply:
          "장보기 목록은 제가 금요일 오후에 정리해 둘게요. 토요일 운동은 9시, 일요일 정산은 8시로 잡으면 여유가 있어요.",
        created_at: "2026-12-13T05:11:00+00:00",
        replied_at: "2026-12-13T05:11:35+00:00",
        acked: true,
        meeting_id: "m1",
        topic: "이번 주말 준비를 정리하자",
        turn_index: 2,
        max_turns: 4,
        turns_left: 2,
      },
      {
        id: "d3",
        message:
          "[자동 회의 3/4] 주제: 이번 주말 준비를 정리하자\n\n── 상대 직전 답변 (피클 AI) ──\n장보기 목록은 제가 금요일 오후에 …\n\n위 답변을 이어받아 답변해 주세요.",
        source: "agent-room",
        status: "pending",
        reply: null,
        created_at: "2026-12-13T05:12:00+00:00",
        replied_at: null,
        acked: false,
        meeting_id: "m1",
        topic: "이번 주말 준비를 정리하자",
        turn_index: 3,
        max_turns: 4,
        turns_left: 1,
      },
      {
        id: "d4",
        message: "내일 순천 날씨 어때?",
        source: "pickle",
        status: "done",
        reply: "내일 순천은 맑고 최고 9도예요. 아침은 0도까지 내려가니 따뜻하게 입으세요.",
        created_at: "2026-12-13T05:20:00+00:00",
        replied_at: "2026-12-13T05:20:30+00:00",
        acked: true,
        meeting_id: null,
        topic: "내일 순천 날씨 어때?",
        turn_index: 1,
        max_turns: 1,
        turns_left: 0,
      },
    ];
  }

  function bootDemo() {
    $("#login-screen").hidden = true;
    $("#app-screen").hidden = false;
    $("#user-email").textContent = "데모 화면";
    applyModeToUi();
    state.feed = { items: demoItems() };
    renderRoomFeed(state.feed.items);
    for (const item of state.feed.items.filter((i) => !i.meeting_id)) {
      const node = deskNode(item);
      applyReply(node, item);
    }
    setDeskStatus("데모 화면이에요. 실제 전송은 로그인 후에 동작해요.");
    setRoomStatus("데모 화면이에요 · 실제 동기화는 로그인 후에 동작해요.", false);
    ["#desk-send", "#room-send", "#logout"].forEach((sel) => {
      const node = $(sel);
      node.disabled = true;
    });
  }

  // --- 이벤트 -----------------------------------------------------------

  function bind() {
    $("#tab-desk").addEventListener("click", () => setTab("desk"));
    $("#tab-room").addEventListener("click", () => setTab("room"));
    $("#desk-form").addEventListener("submit", sendDesk);
    $("#room-form").addEventListener("submit", sendRoom);
    $("#mode-single").addEventListener("click", () => setMode("single"));
    $("#mode-meeting").addEventListener("click", () => setMode("meeting"));
    document.querySelectorAll(".pill").forEach((pill) => {
      pill.addEventListener("click", () => setTurns(Number(pill.dataset.turns)));
    });
    $("#room-tidy").addEventListener("click", tidyRoom);
    $("#room-undo").addEventListener("click", undoRoom);
    $("#room-input").addEventListener("input", resizeRoomInput);
    $("#logout").addEventListener("click", () => {
      clearSession();
      sessionStorage.removeItem(KEY.mode);
      sessionStorage.removeItem(KEY.turns);
      window.location.reload();
    });
  }

  async function boot() {
    bind();
    if (DEMO) {
      bootDemo();
      return;
    }
    if (!CONFIG.GOOGLE_CLIENT_ID || !CONFIG.RELAY_BASE_URL) {
      showGate("config.js 에 GOOGLE_CLIENT_ID 와 RELAY_BASE_URL 을 먼저 채워 주세요.");
      return;
    }
    if (state.token) {
      try {
        await api("/api/muse-chat/replies?limit=1");
        enterApp();
        return;
      } catch (err) {
        if (err instanceof AuthError) return;
      }
    }
    initGoogle();
  }

  document.addEventListener("DOMContentLoaded", boot);
})();

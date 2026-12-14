// dsh-recent-sessions — browser half.
//
// Loaded by dsh-client-modules through the vendored lazy-CJS module table
// (window.__ModuleLoader__.load). Two registrations, one shared store:
//
//   sidebar.footer.action  the `最近会话 12` entry row, directly above Settings
//   shell.overlay          the sheet itself, floating over the workspace list
//   shell.bottom           the optional live bar: the sessions in progress,
//                          below every column and never over anything
//
// Why the overlay slot instead of a document.body portal: `shell.overlay` is
// the frame-wide layer outside every column's scroll container, and it is
// click-through until an entry opts back into pointer events — exactly the
// surface a sheet anchored to the sidebar foot needs. `shell.bottom` is the
// opposite: a reserved strip whose height reduces the columns, so a bar there
// cannot cover the list it summarizes.
//
// Data comes from the official Client snapshots, never from a new store:
//   sessions.list       byId summaries: title / updatedAt / running / blank /
//                       retainedBy / origin / parentId
//   uiSession status    pendingInteraction, completionUnread, running
//   workspaces.list     items[].sessionIds (workspace name), archivedSessionIds
//
// Subagent handling is the one place with a policy, and it is a setting:
//   fold     subagent sessions fold into their main session; the main row ranks
//            by the newest activity anywhere in its subtree, and expands in place
//   hide     subagent sessions never appear
//   separate every subagent session gets its own row
//
// The mode travels: panel switch -> localStorage (works offline) -> POST to the
// Host, which persists it into the profile patch through `configEditor`.
//
// The sheet is also its own search surface: the field takes focus when the sheet
// opens, a printable key anywhere in the sheet routes back to it, Escape clears a
// typed query and drops focus (with no query it closes the sheet), and the filter
// runs over the same client snapshots (title, workspace, id, state).

window.__ModuleLoader__.load({
  id: 'dsh-recent-sessions',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;
    // The sheet must clear the sidebar's drawer layer (viewport < 768 px), which
    // is a sibling stacking context of `shell.overlay`; only a body-level portal
    // can paint above it. Absent react-dom, the sheet stays in the overlay layer.
    const createPortal = (() => {
      try {
        const reactDom = require('react-dom');
        return typeof reactDom.createPortal === 'function' ? reactDom.createPortal : null;
      } catch (error) {
        return null;
      }
    })();
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React;
    // React 18 ships the store hook; the fallback keeps the panel alive on an
    // older module table instead of blanking the slot entry.
    const useSyncExternalStore = typeof React.useSyncExternalStore === 'function'
      ? React.useSyncExternalStore
      : function useStoreFallback(subscribe, getSnapshot) {
        const [value, setValue] = useState(getSnapshot);
        useEffect(() => {
          const read = () => { setValue(getSnapshot()); };
          read();
          return subscribe(read);
        }, [subscribe, getSnapshot]);
        return value;
      };

    const NS = 'recent-sessions';
    const CONFIG_URL = '/api/dsh-recent-sessions/config';
    const MODE_KEY = 'dsh.recent-sessions.subagent-mode.v1';
    const PANEL_ID = 'dsh-recent-sessions-panel';
    /** The collapsed settings block the header's settings toggle opens. */
    const SETTINGS_ID = PANEL_ID + '-settings';
    const BAR_ID = 'dsh-recent-sessions-activity-bar';
    /** The bar's child list, portalled so it never adds height to the strip. */
    const BAR_POP_ID = BAR_ID + '-list';
    /**
     * How long a session that stopped working keeps its row on the strip. A
     * finished session is at its most useful right after it ends, so the bar
     * must not drop it the instant the state flips.
     */
    const BAR_LINGER_MS = 30 * 60 * 1000;
    /** id -> the last moment the strip saw that session working (page-local). */
    const barLastActiveAt = new Map();

    const MODES = ['fold', 'hide', 'separate'];
    /** Day windows the sheet offers; 0 keeps every session regardless of age. */
    const AGE_WINDOWS = [0, 1, 7, 30];
    const RANGE_KEY = 'dsh.recent-sessions.max-age-days.v1';
    const BAR_KEY = 'dsh.recent-sessions.activity-bar.v1';
    const DEFAULTS = {
      subagentMode: 'fold',
      maxItems: 12,
      maxAgeDays: 0,
      panelOverhang: 0,
      closeOnPick: true,
      showWorkspace: true,
      defaultCollapsed: true,
      activityBar: false,
      refreshMs: 30000,
    };

    /** Gap between the entry row's top edge and the sheet's bottom edge. */
    const ANCHOR_GAP = 6;
    /** The sheet never gets shorter than this, even in a tiny window. */
    const MIN_PANEL_HEIGHT = 150;
    /** Deepest nesting the sheet renders before children collapse into their parent. */
    const MAX_DEPTH = 3;
    /** Distance between the sheet and the sidebar column's edge, in px. */
    const COLUMN_INSET = 6;

    const EMPTY_SET = new Set();
    const EMPTY_LIST = [];

    /* ------------------------------------------------------------- dictionary */

    const DICTS = {
      zh: {
        'entry.label': '最近会话',
        'entry.open': '展开最近会话',
        'entry.close': '收起最近会话',
        'entry.signal.warning': '有待确认的会话',
        'entry.signal.done': '有已完成未打开的会话',
        'panel.label': '最近会话',
        'head.title': '最近会话',
        'head.close': '收起最近会话',
        'head.settings': '设置',
        'head.settings.hint': '子代理、范围与进行中栏',
        'head.settings.filtered': '有筛选生效',
        'head.count': '{count} 个会话',
        'head.countOf': '{shown} / {count} 个会话',
        'head.matches': '找到 {count} 个',
        'head.matchesOf': '找到 {count} 个 · 显示 {shown}',
        'search.label': '搜索会话',
        'search.placeholder': '搜索会话、工作区…',
        'search.clear': '清空搜索 (Esc)',
        'search.scope': '搜索结果平铺展示，不受「范围」与子代理折叠影响',
        'modes.label': '子代理',
        'modes.fold': '折叠',
        'modes.hide': '隐藏',
        'modes.separate': '单独',
        'modes.fold.hint': '子代理并入主会话：主会话按子树里最新的活动排序，可展开查看',
        'modes.hide.hint': '不显示子代理会话，只列主会话自己的活动时间',
        'modes.separate.hint': '每个子代理会话各占一行，按它自己的活动排序',
        'modes.localOnly': '未能写入配置，本机生效',
        'range.label': '范围',
        'range.0': '不限',
        'range.1': '1 天',
        'range.7': '7 天',
        'range.30': '30 天',
        'range.0.hint': '不限时间，只按最后活动排序',
        'range.1.hint': '只看最近 24 小时内活动过的会话',
        'range.7.hint': '只看最近 7 天内活动过的会话',
        'range.30.hint': '只看最近 30 天内活动过的会话',
        'bar.switch': '进行中栏',
        'bar.on': '常驻',
        'bar.off': '关闭',
        'bar.on.hint': '在窗口底部常驻一条会话栏：进行中、等待确认和已完成未读的会话都在这里',
        'bar.off.hint': '不显示底部进行中栏',
        'bar.region': '进行中、未读与刚结束的会话',
        'bar.empty': '暂无进行中或未读的会话',
        'bar.seg.running': '{count} 个进行中',
        'bar.seg.waiting': '{count} 个待确认',
        'bar.seg.done': '{count} 个未读',
        'bar.doneLabel': '已完成未读',
        'bar.hide': '关闭进行中栏',
        'bar.expandList': '展开会话列表',
        'bar.collapseList': '收起会话列表',
        'bar.seg.linger': '{count} 个刚结束',
        'bar.linger': '刚刚结束',
        'bar.list': '进行中、未读与刚结束的会话',
        'bar.menuHint': '右键更多操作',
        'bar.pinned': '已固定',
        'bar.childRunning': '子代理运行中',
        'bar.childWarning': '子代理待确认',
        'row.menu': '会话操作',
        'row.blank': '新会话',
        'row.untitled': '未命名会话',
        'row.subagents': '{count} 个子代理',
        'row.bubbled': '按子代理的最新活动排序',
        'row.subagent': '子代理',
        'row.matchId': '会话 ID',
        'row.active': '当前选中 {name}',
        'row.expand': '展开 {name} 的子代理',
        'row.collapse': '收起 {name} 的子代理',
        'state.idle': '空闲',
        'state.running': '运行中',
        'state.done': '已完成',
        'state.approval': '等待批准',
        'state.plan-review': '等待计划确认',
        'state.question': '等待回答',
        'empty.title': '还没有最近的会话',
        'empty.hint': '打开或新建一个会话，这里就会按时间列出来',
        'empty.rangeTitle': '最近 {days} 天里没有会话',
        'empty.rangeHint': '更早的会话被「范围」挡住了',
        'empty.showAll': '改为不限',
        'empty.searchTitle': '没有匹配「{query}」的会话',
        'empty.searchHint': '可以搜会话标题、工作区名、路径或 Session ID；搜索不受「范围」限制',
        'empty.searchHideHint': '「隐藏」档不列出子代理会话，搜索也不会命中它们',
        'time.now': '刚刚',
        'time.minutes': '{count} 分钟前',
        'time.hours': '{count} 小时前',
        'time.yesterday': '昨天',
        'time.days': '{count} 天前',
      },
      en: {
        'entry.label': 'Recent sessions',
        'entry.open': 'Show recent sessions',
        'entry.close': 'Hide recent sessions',
        'entry.signal.warning': 'A session is waiting for confirmation',
        'entry.signal.done': 'A finished session is waiting to be opened',
        'panel.label': 'Recent sessions',
        'head.title': 'Recent sessions',
        'head.close': 'Hide recent sessions',
        'head.settings': 'Settings',
        'head.settings.hint': 'Subagents, range and the live bar',
        'head.settings.filtered': 'Filters applied',
        'head.count': '{count} sessions',
        'head.countOf': '{shown} of {count} sessions',
        'head.matches': '{count} matches',
        'head.matchesOf': '{count} matches · showing {shown}',
        'search.label': 'Search sessions',
        'search.placeholder': 'Search sessions, workspaces…',
        'search.clear': 'Clear search (Esc)',
        'search.scope': 'Search results are a flat list; Range and subagent folding do not apply',
        'modes.label': 'Subagents',
        'modes.fold': 'Fold',
        'modes.hide': 'Hide',
        'modes.separate': 'Separate',
        'modes.fold.hint': 'Fold subagents into their main session: the main row ranks by the newest activity in its subtree and expands in place',
        'modes.hide.hint': 'Never list subagent sessions; each main session ranks by its own activity',
        'modes.separate.hint': 'Give every subagent session its own row, ranked by its own activity',
        'modes.localOnly': 'Not saved to config; applies on this device',
        'range.label': 'Range',
        'range.0': 'All',
        'range.1': '1 d',
        'range.7': '7 d',
        'range.30': '30 d',
        'range.0.hint': 'No time limit; order by last activity only',
        'range.1.hint': 'Only sessions active in the last 24 hours',
        'range.7.hint': 'Only sessions active in the last 7 days',
        'range.30.hint': 'Only sessions active in the last 30 days',
        'bar.switch': 'Live bar',
        'bar.on': 'On',
        'bar.off': 'Off',
        'bar.on.hint': 'Keep a session bar at the bottom of the window: running, waiting and finished-unread sessions',
        'bar.off.hint': 'Do not show the bottom live bar',
        'bar.region': 'Sessions in progress, unread and just finished',
        'bar.empty': 'Nothing running or unread',
        'bar.seg.running': '{count} running',
        'bar.seg.waiting': '{count} waiting',
        'bar.seg.done': '{count} unread',
        'bar.doneLabel': 'Finished, unread',
        'bar.hide': 'Close the live bar',
        'bar.expandList': 'Expand the session list',
        'bar.collapseList': 'Collapse the session list',
        'bar.seg.linger': '{count} just finished',
        'bar.linger': 'Just finished',
        'bar.list': 'Sessions in progress, unread and just finished',
        'bar.menuHint': 'Right-click for actions',
        'bar.pinned': 'Pinned',
        'bar.childRunning': 'Subagent running',
        'bar.childWarning': 'Subagent needs you',
        'row.menu': 'Session actions',
        'row.blank': 'New session',
        'row.untitled': 'Untitled session',
        'row.subagents': '{count} subagents',
        'row.bubbled': 'Ranked by the newest subagent activity',
        'row.subagent': 'Subagent',
        'row.matchId': 'Session ID',
        'row.active': 'Selected {name}',
        'row.expand': 'Show the subagents of {name}',
        'row.collapse': 'Hide the subagents of {name}',
        'state.idle': 'Idle',
        'state.running': 'Running',
        'state.done': 'Finished',
        'state.approval': 'Waiting for approval',
        'state.plan-review': 'Waiting for plan review',
        'state.question': 'Waiting for an answer',
        'empty.title': 'Nothing recent yet',
        'empty.hint': 'Open or start a session and it will show up here by time',
        'empty.rangeTitle': 'No sessions in the last {days} days',
        'empty.rangeHint': 'Older sessions are outside the Range filter',
        'empty.showAll': 'Show all',
        'empty.searchTitle': 'No sessions match “{query}”',
        'empty.searchHint': 'Search titles, workspace names, paths or session IDs; search ignores Range',
        'empty.searchHideHint': 'Hide mode leaves subagent sessions out, so search cannot find them',
        'time.now': 'just now',
        'time.minutes': '{count} min ago',
        'time.hours': '{count} h ago',
        'time.yesterday': 'yesterday',
        'time.days': '{count} d ago',
      },
    };

    /* ------------------------------------------------------------------ store */

    function createStore(initial) {
      let value = initial;
      const listeners = new Set();
      return {
        getSnapshot() { return value; },
        subscribe(listener) {
          listeners.add(listener);
          return function unsubscribe() { listeners.delete(listener); };
        },
        set(next) {
          if (Object.is(next, value)) return;
          value = next;
          for (const listener of Array.from(listeners)) listener();
        },
        update(change) { this.set(change(value)); },
      };
    }

    /* ------------------------------------------------------------------ icons */

    const PATHS = {
      clock: [
        { d: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z' },
        { d: 'M8 5.2V8.4l2.2 1.4' },
      ],
      chevronDown: [{ d: 'M4 6.2 8 10.2l4-4' }],
      chevronUp: [{ d: 'M4 9.8 8 5.8l4 4' }],
      pin: [
        { d: 'M8 1.9c-2.3 0-4.1 1.7-4.1 3.9 0 2.7 4.1 8.3 4.1 8.3s4.1-5.6 4.1-8.3c0-2.2-1.8-3.9-4.1-3.9Z' },
        { d: 'M8 4.2a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2Z' },
      ],
      chevronRight: [{ d: 'M6.2 4 10.2 8l-4 4' }],
      search: [
        { d: 'M7.1 2.7a4.4 4.4 0 1 0 0 8.8 4.4 4.4 0 0 0 0-8.8Z' },
        { d: 'm10.6 10.6 2.6 2.6' },
      ],
      close: [{ d: 'M4 4l8 8' }, { d: 'M12 4l-8 8' }],
      // Three rails with their handles: the settings toggle, folded into the
      // sheet's header instead of taking a row of its own.
      sliders: [
        { d: 'M2.8 4.6h10.4' }, { d: 'M9.9 3.1v3' },
        { d: 'M2.8 8h10.4' }, { d: 'M6.1 6.5v3' },
        { d: 'M2.8 11.4h10.4' }, { d: 'M11.1 9.9v3' },
      ],
      ellipsis: null,
      branch: [
        { d: 'M3.5 4.2v7.6' },
        { d: 'M3.5 7.2h3.2c1.6 0 2.4-.8 2.4-2.4V3.8' },
        { d: 'M3.5 9.6h3.4c1.7 0 2.6.9 2.6 2.6v.4' },
      ],
    };

    function icon(name, size) {
      const width = size || 16;
      if (name === 'ellipsis') {
        return h(
          'svg',
          { width, height: width, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' },
          [3, 8, 13].map(cx => h('circle', { key: cx, cx, cy: 8, r: 1.1 })),
        );
      }
      const paths = PATHS[name] || EMPTY_LIST;
      return h(
        'svg',
        {
          width,
          height: width,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        paths.map((props, index) => h('path', { key: index, ...props })),
      );
    }

    /* --------------------------------------------------------------- snapshot */

    /** Selector hook over a bare snapshot source; stable when the source is absent. */
    function makeHook(source) {
      const subscribe = source && typeof source.subscribe === 'function'
        ? function subscribeSource(listener) { return source.subscribe(listener); }
        : function subscribeNothing() { return function noop() {}; };
      const read = source && typeof source.getSnapshot === 'function'
        ? function readSource() { return source.getSnapshot(); }
        : function readNothing() { return undefined; };
      return function useSelector(selector) {
        const value = useSyncExternalStore(subscribe, read, read);
        return typeof selector === 'function' ? selector(value) : value;
      };
    }

    function identity(value) { return value; }

    /* -------------------------------------------------------------- derivation */

    /** The session the main view currently shows, from official retain counts. */
    function currentSessionId(byId) {
      for (const key of Object.keys(byId)) {
        const summary = byId[key];
        const mainView = summary && summary.retainedBy ? summary.retainedBy.mainView : 0;
        if (typeof mainView === 'number' && mainView > 0) return summary.id || key;
      }
      return undefined;
    }

    /**
     * SessionId -> workspace facts, from the workspace rows' accounted members.
     * `title` is what a row shows (falling back to the path); `path` stays
     * separate because the search should match either spelling.
     */
    function workspaceIndex(state) {
      const index = new Map();
      const items = state && Array.isArray(state.items) ? state.items : EMPTY_LIST;
      for (const item of items) {
        if (!item) continue;
        const path = typeof item.path === 'string' ? item.path : '';
        const title = typeof item.title === 'string' && item.title !== '' ? item.title : path;
        const ids = Array.isArray(item.sessionIds) ? item.sessionIds : EMPTY_LIST;
        for (const id of ids) {
          if (!index.has(id)) index.set(id, { title: title || '', path });
        }
      }
      return index;
    }

    /** The three pending kinds the shipped sidebar treats as a visible state. */
    function visiblePendingKind(kind) {
      if (kind === 'approval' || kind === 'plan-review' || kind === 'question') return kind;
      return undefined;
    }

    function relativeTime(stamp, now, t, localeId) {
      const diff = Math.max(0, now - stamp);
      const minute = 60000;
      const hour = 60 * minute;
      const day = 24 * hour;
      if (diff < minute) return t('time.now');
      if (diff < hour) return t('time.minutes', { count: Math.floor(diff / minute) });
      if (diff < day) return t('time.hours', { count: Math.floor(diff / hour) });
      if (diff < 2 * day) return t('time.yesterday');
      if (diff < 30 * day) return t('time.days', { count: Math.floor(diff / day) });
      try {
        return new Date(stamp).toLocaleDateString(localeId === 'zh' ? 'zh-CN' : localeId || undefined);
      } catch (error) {
        return new Date(stamp).toISOString().slice(0, 10);
      }
    }

    /* ----------------------------------------------------------------- search */

    /**
     * Split a raw query into lower-cased terms. Every term must be present for a
     * row to match; an empty list means "no filter".
     */
    function searchTerms(query) {
      if (typeof query !== 'string') return EMPTY_LIST;
      const trimmed = query.trim();
      if (trimmed === '') return EMPTY_LIST;
      return trimmed.toLowerCase().split(/\s+/);
    }

    /** Escape a term so a literal query like `C++` stays a literal search. */
    function escapeRegExp(value) {
      return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    /**
     * Split `text` into alternating plain / matched parts, the shape
     * `String.prototype.split` returns for a capturing pattern.
     */
    function highlightParts(text, terms) {
      if (typeof text !== 'string' || text === '' || terms.length === 0) return [text];
      let pattern;
      try {
        pattern = new RegExp('(' + terms.map(escapeRegExp).join('|') + ')', 'gi');
      } catch (error) {
        return [text];
      }
      return text.split(pattern);
    }

    /** Render `text` with its search-term matches wrapped in `mark` elements. */
    function markedText(text, terms) {
      return highlightParts(text, terms).map((part, index) => (
        index % 2 === 1 ? h('mark', { key: index, className: 'rs-hl' }, part) : part
      ));
    }

    /**
     * Whether a key target already accepts typed text. Anything else in the
     * sheet routes printable keys to the search field.
     */
    function isTextEntry(value) {
      if (!isElement(value)) return false;
      const tag = value.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      const role = value.getAttribute('role');
      if (role === 'textbox' || role === 'searchbox' || role === 'combobox') return true;
      return value.isContentEditable === true;
    }

    /** Space on a focused button must keep activating it, not become a query. */
    function isButtonLike(value) {
      if (!isElement(value)) return false;
      return value.tagName === 'BUTTON' || value.tagName === 'A' || value.getAttribute('role') === 'button';
    }

    /** Composition-aware guard: Enter that commits an IME candidate is not "pick". */
    function isComposingEvent(event) {
      const native = event && event.nativeEvent ? event.nativeEvent : event;
      return Boolean(native && (native.isComposing === true || native.keyCode === 229));
    }

    /**
     * Fold the official snapshots into the rows the sheet draws.
     *
     * Every session the client knows about is a candidate; archived rows and
     * non-current blank rows leave, then lineage decides what is a root. The
     * mode only changes presentation, never which session is "recent".
     *
     * @returns `{ rows, total }` — `rows` is display order, `total` counts the
     *          top-level entries the `maxItems` limit applies to.
     */
    function buildView(input) {
      const list = input.list;
      const statuses = input.statuses;
      const workspaces = input.workspaces;
      const mode = input.mode;
      const maxItems = input.maxItems;
      const showWorkspace = input.showWorkspace;
      const expanded = input.expanded || EMPTY_SET;
      const now = input.now;
      const t = input.t;
      const localeId = input.localeId;
      const countOnly = input.countOnly === true;
      const ongoingOnly = input.ongoingOnly === true;
      // Bar-only: the page-local record of when each session was last seen
      // working, so a row can outlive its state by a grace period.
      const linger = input.linger instanceof Map ? input.linger : null;
      const lingerMs = typeof input.lingerMs === 'number' && input.lingerMs > 0 ? input.lingerMs : BAR_LINGER_MS;
      const query = typeof input.query === 'string' ? input.query : '';
      const terms = searchTerms(query);
      const searching = terms.length > 0;

      const byId = list && list.byId ? list.byId : {};
      const limit = typeof maxItems === 'number' && maxItems > 0 ? maxItems : DEFAULTS.maxItems;
      const ageDays = typeof input.maxAgeDays === 'number' && input.maxAgeDays > 0 ? input.maxAgeDays : 0;
      // The window tests the bubbled activity in fold mode, so a main session
      // stays recent while any of its subagents is. Read the clock here rather
      // than from `now`, which only ticks while the sheet is open.
      const cutoff = ageDays > 0 ? Date.now() - ageDays * 86400000 : 0;
      const archived = workspaces && workspaces.archivedSessionIds
        ? new Set(workspaces.archivedSessionIds)
        : EMPTY_SET;
      const names = workspaceIndex(workspaces);
      const currentId = currentSessionId(byId);

      const entries = [];
      for (const key of Object.keys(byId)) {
        const summary = byId[key];
        if (!summary) continue;
        const id = typeof summary.id === 'string' && summary.id !== '' ? summary.id : key;
        if (archived.has(id)) continue;
        if (typeof summary.updatedAt !== 'number' || !(summary.updatedAt > 0)) continue;
        if (summary.blank === true && id !== currentId) continue;
        const subagent = summary.origin === 'subagent';
        const parentId = subagent && typeof summary.parentId === 'string' && summary.parentId !== ''
          ? summary.parentId
          : undefined;
        entries.push({ id, summary, subagent, parentId, updatedAt: summary.updatedAt });
      }

      const index = new Map();
      for (const entry of entries) index.set(entry.id, entry);

      /**
       * A bad session log can present a lineage cycle (A's parent is B and B's
       * parent is A). The shipped list emits such members as roots so they are
       * never lost; do the same by dropping the parent link that closes the loop.
       */
      const cycling = new Set();
      for (const entry of entries) {
        let current = entry;
        let hops = 0;
        const seen = new Set([entry.id]);
        while (current.parentId !== undefined && hops < 32) {
          const parent = index.get(current.parentId);
          if (parent === undefined) break;
          if (seen.has(parent.id)) {
            cycling.add(entry.id);
            break;
          }
          seen.add(parent.id);
          current = parent;
          hops += 1;
        }
      }

      const children = new Map();
      const roots = [];
      for (const entry of entries) {
        const parent = entry.parentId === undefined || cycling.has(entry.id)
          ? undefined
          : index.get(entry.parentId);
        if (parent !== undefined && parent !== entry) {
          const bucket = children.get(parent.id) || [];
          bucket.push(entry);
          children.set(parent.id, bucket);
        } else {
          roots.push(entry);
        }
      }

      // Newest activity anywhere in a subtree: this is what "folding a subagent
      // into its main session as recent activity" means for the ordering.
      const activity = new Map();
      const visiting = new Set();
      function activityOf(entry) {
        const cached = activity.get(entry.id);
        if (cached !== undefined) return cached;
        if (visiting.has(entry.id)) return entry.updatedAt;
        visiting.add(entry.id);
        let value = entry.updatedAt;
        const kids = children.get(entry.id) || EMPTY_LIST;
        for (const child of kids) value = Math.max(value, activityOf(child));
        visiting.delete(entry.id);
        activity.set(entry.id, value);
        return value;
      }
      for (const entry of entries) activityOf(entry);

      function subtreeHas(entry, id) {
        return subtreeHasAt(entry, id, 0);
      }

      function subtreeHasAt(entry, id, depth) {
        if (depth > MAX_DEPTH + 4) return false;
        const kids = children.get(entry.id) || EMPTY_LIST;
        for (const child of kids) {
          if (child.id === id) return true;
          if (subtreeHasAt(child, id, depth + 1)) return true;
        }
        return false;
      }

      function descendantCount(entry) {
        return descendantCountAt(entry, 0);
      }

      function descendantCountAt(entry, depth) {
        if (depth > MAX_DEPTH + 4) return 0;
        let total = 0;
        const kids = children.get(entry.id) || EMPTY_LIST;
        for (const child of kids) total += 1 + descendantCountAt(child, depth + 1);
        return total;
      }

      function subtreeRunning(entry) {
        return subtreeRunningAt(entry, 0);
      }

      function subtreeRunningAt(entry, depth) {
        if (depth > MAX_DEPTH + 4) return false;
        const kids = children.get(entry.id) || EMPTY_LIST;
        for (const child of kids) {
          const status = statuses ? statuses.get(child.id) : undefined;
          const running = status && typeof status.running === 'boolean' ? status.running : child.summary.running === true;
          if (running || subtreeRunningAt(child, depth + 1)) return true;
        }
        return false;
      }

      /** Row title: a blank session has a generated label, everything else its title. */
      function titleOf(summary) {
        if (summary.blank === true) return t('row.blank');
        if (typeof summary.title === 'string' && summary.title.trim() !== '') return summary.title.trim();
        if (typeof summary.displayTitle === 'string' && summary.displayTitle.trim() !== '') {
          return summary.displayTitle.trim();
        }
        return t('row.untitled');
      }

      /** Dot state and its localized label, live status first, snapshot second. */
      function stateOf(entry, status) {
        const pending = visiblePendingKind(
          status && status.pendingInteraction ? status.pendingInteraction.kind : undefined,
        );
        const running = status && typeof status.running === 'boolean' ? status.running : entry.summary.running === true;
        if (pending !== undefined) return { state: 'warning', stateLabel: t('state.' + pending) };
        if (running) return { state: 'ongoing', stateLabel: t('state.running') };
        if (status !== undefined && status.completionUnread === true) return { state: 'done', stateLabel: t('state.done') };
        return { state: 'idle', stateLabel: t('state.idle') };
      }

      function present(entry, depth, rankedAt, extra) {
        const summary = entry.summary;
        const status = statuses ? statuses.get(entry.id) : undefined;
        const statusInfo = stateOf(entry, status);
        const state = statusInfo.state;
        const stateLabel = statusInfo.stateLabel;
        const title = titleOf(summary);

        const meta = [relativeTime(rankedAt, now, t, localeId)];
        // While filtering, spell out a non-idle state so a status match has a
        // visible reason; the idle dot needs no word on every row.
        if (searching && state !== 'idle') meta.push(stateLabel);
        const space = names.get(entry.id);
        const workspace = space ? space.title : '';
        if ((showWorkspace || searching) && workspace) meta.push(workspace);
        // A match on a field the row does not normally print (path, raw title,
        // display title, session id) is named here so filtering never looks magic.
        if (searching && extra.reason) meta.push(extra.reason);
        if (extra.count > 0) meta.push(t('row.subagents', { count: extra.count }));
        if (extra.markSubagent) meta.push(t('row.subagent'));

        return {
          key: entry.id + '@' + depth,
          id: entry.id,
          title,
          meta: meta.join(' · '),
          state,
          stateLabel,
          current: entry.id === currentId,
          ancestor: extra.ancestor,
          subagent: entry.subagent,
          pinned: extra.pinned === true,
          depth,
          hasChildren: extra.count > 0 && depth < MAX_DEPTH,
          expanded: expanded.has(entry.id),
          childRunning: extra.count > 0 && subtreeRunning(entry),
          bubbled: rankedAt > entry.updatedAt,
          menuTitle: title,
          workspace,
        };
      }

      const rows = [];

      // The bottom "in progress" bar asks a different question than the sheet:
      // which sessions are working right now. It ignores the Range window (a
      // three-day run is still running), the row cap and the search, and keeps
      // the fold semantics: a subagent's run — or its pending question — makes
      // its main row count too. Sessions the user pinned in the sidebar are
      // kept whatever their state, so only an explicit unpin takes them away.
      if (ongoingOnly) {
        const statusOf = entry => (statuses ? statuses.get(entry.id) : undefined);
        /** A pinned id is worth a row even when nothing is happening. */
        const pinnedIds = workspaces && Array.isArray(workspaces.pinnedSessionIds)
          ? workspaces.pinnedSessionIds
          : EMPTY_LIST;
        const pinnedSet = new Set(pinnedIds);
        // `pendingInteraction` is keyed to the session that must answer it, so a
        // waiting subagent needs its own probe; a main row's own state says
        // nothing about it.
        function subtreePending(entry, depth) {
          if (depth > MAX_DEPTH + 4) return false;
          for (const child of children.get(entry.id) || EMPTY_LIST) {
            const status = statuses ? statuses.get(child.id) : undefined;
            const kind = status && status.pendingInteraction ? status.pendingInteraction.kind : undefined;
            if (visiblePendingKind(kind) !== undefined) return true;
            if (subtreePending(child, depth + 1)) return true;
          }
          return false;
        }
        /**
         * The row the bar draws for one session: its own state first, then a
         * descendant's pending question or run (a chip must never read "idle"
         * while work goes on), then the state label the sheet uses.
         */
        function barRow(entry, pinned) {
          const childPending = mode !== 'separate' && subtreePending(entry, 0);
          const childRunning = mode !== 'separate' && subtreeRunning(entry);
          const rank = mode === 'fold' ? activityOf(entry) : entry.updatedAt;
          const row = present(entry, 0, rank, {
            count: mode === 'fold' ? descendantCount(entry) : 0,
            ancestor: false,
            markSubagent: entry.subagent,
            pinned,
          });
          if (row.state !== 'warning' && childPending) {
            row.state = 'warning';
            row.stateLabel = t('bar.childWarning');
          } else if (row.state !== 'ongoing' && row.state !== 'warning' && childRunning) {
            row.state = 'ongoing';
            row.stateLabel = t('bar.childRunning');
          }
          if (row.state === 'done') row.stateLabel = t('bar.doneLabel');
          return {
            row,
            rank,
            // Answers first, then things to read, then things still working.
            bucket: row.state === 'warning' ? 0 : row.state === 'done' ? 1 : row.state === 'ongoing' ? 2 : 3,
          };
        }

        // Pinned first, in the sidebar's pin order: they must stay reachable
        // even when the chip run scrolls sideways, and their position must not
        // move with activity. An archived or unknown id simply has no row.
        for (const id of pinnedIds) {
          const entry = index.get(id);
          if (entry === undefined) continue;
          rows.push(barRow(entry, true).row);
        }

        const candidates = mode === 'fold' ? roots : entries;
        const ranked = [];
        for (const entry of candidates) {
          if (pinnedSet.has(entry.id)) continue;
          if (mode === 'hide' && entry.subagent) continue;
          const built = barRow(entry, false);
          if (built.bucket === 3) continue;
          ranked.push(built);
        }
        ranked.sort((a, b) => (a.bucket - b.bucket) || (b.rank - a.rank));
        for (const item of ranked) rows.push(item.row);

        // Sessions that just stopped working stay for a grace period as idle
        // rows: the strip answers "what was I running a moment ago" without
        // keeping finished work forever. Only the bar draws them, never the
        // sheet, and a session that starts again re-enters the ranked rows
        // above, so it can never be listed twice.
        if (ongoingOnly && linger !== null && linger.size > 0) {
          const nowMs = Date.now();
          const listed = new Set(rows.map(row => row.id));
          const lingering = [];
          for (const [id, stamp] of linger) {
            if (listed.has(id) || pinnedSet.has(id)) continue;
            if (typeof stamp !== 'number' || nowMs - stamp > lingerMs) continue;
            const entry = index.get(id);
            if (entry === undefined) continue;
            // Only the modes that list this session may keep its row: hide drops
            // subagents, and fold paints them inside their main session.
            if (entry.subagent && mode !== 'separate') continue;
            const built = barRow(entry, false);
            // Not idle means the session is working again and is already listed.
            if (built.bucket !== 3) continue;
            built.row.linger = true;
            lingering.push({ row: built.row, rank: built.rank, stamp });
          }
          lingering.sort((a, b) => (b.rank - a.rank) || (b.stamp - a.stamp));
          for (const item of lingering) rows.push(item.row);
        }

        return {
          rows,
          total: rows.length,
          shown: rows.length,
          all: entries.length,
          waiting: rows.filter(row => row.state === 'warning').length,
          done: rows.filter(row => row.state === 'done').length,
          running: rows.filter(row => row.state === 'ongoing').length,
          linger: rows.filter(row => row.linger === true).length,
          pinned: rows.filter(row => row.pinned === true).length,
        };
      }

      // Presence flags for the sidebar entry: yellow when a listed top-level
      // session is waiting on the user, green when one finished unopened. They
      // never count. The entry always summarizes the sheet's default list (the
      // current mode, Range window and row cap, before expanding subagents), so
      // the entry view and the sheet compute the same flags from the same rows;
      // folded subagents deliberately do not contribute — a finished subagent
      // stays unread until it is opened, which would keep the green dot on.
      function signalsFor(listed) {
        const signals = { warning: false, done: false };
        for (const entry of listed) {
          const state = stateOf(entry, statuses ? statuses.get(entry.id) : undefined).state;
          if (state === 'warning') signals.warning = true;
          else if (state === 'done') signals.done = true;
          if (signals.warning && signals.done) break;
        }
        return signals;
      }

      // Separate mode ranks and filters every session on its own timestamp.
      const all = entries.length;

      // A search is a flat lookup across the candidate sessions: it deliberately
      // ignores the fold tree (a matching subagent is worth finding) and the
      // Range window (the user is looking for a session, not browsing), while
      // Hide mode still keeps subagents out as promised.
      if (searching) {
        const haystacks = new Map();
        function searchable(entry) {
          const cached = haystacks.get(entry.id);
          if (cached !== undefined) return cached;
          const summary = entry.summary;
          const space = names.get(entry.id);
          const status = statuses ? statuses.get(entry.id) : undefined;
          const statusInfo = stateOf(entry, status);
          const parts = [
            titleOf(summary),
            summary.title,
            summary.displayTitle,
            entry.id,
            space ? space.title : undefined,
            space ? space.path : undefined,
            statusInfo.state === 'idle' ? undefined : statusInfo.stateLabel,
          ];
          if (entry.subagent) parts.push(t('row.subagent'));
          const text = parts
            .filter(part => typeof part === 'string' && part !== '')
            .join('\n')
            .toLowerCase();
          haystacks.set(entry.id, text);
          return text;
        }

        /** Text the row actually shows, used to tell whether a reason is needed. */
        function visibleText(entry) {
          const summary = entry.summary;
          const space = names.get(entry.id);
          const status = statuses ? statuses.get(entry.id) : undefined;
          const statusInfo = stateOf(entry, status);
          const parts = [
            titleOf(summary),
            space ? space.title : '',
            statusInfo.state === 'idle' ? '' : statusInfo.stateLabel,
          ];
          if (entry.subagent) parts.push(t('row.subagent'));
          return parts.filter(part => typeof part === 'string' && part !== '').join('\n').toLowerCase();
        }

        /**
         * The fields that explain a match the row does not normally show. Returns
         * the raw/display title or workspace path values, or the `Session ID`
         * label, joined when several fields together cover the query terms.
         */
        function matchReason(entry) {
          const visible = visibleText(entry);
          let missing = terms.filter(term => visible.indexOf(term) === -1);
          if (missing.length === 0) return undefined;
          const summary = entry.summary;
          const title = titleOf(summary);
          const space = names.get(entry.id);
          const rawTitle = typeof summary.title === 'string' ? summary.title.trim() : '';
          const display = typeof summary.displayTitle === 'string' ? summary.displayTitle.trim() : '';
          const fields = [];
          if (rawTitle !== '' && rawTitle !== title) fields.push(rawTitle);
          if (display !== '' && display !== title) fields.push(display);
          if (space && space.path !== '' && space.path !== space.title) fields.push(space.path);
          const pieces = [];
          for (const field of fields) {
            const text = field.toLowerCase();
            const hits = missing.filter(term => text.indexOf(term) !== -1);
            if (hits.length === 0) continue;
            pieces.push(field);
            missing = missing.filter(term => hits.indexOf(term) === -1);
            if (missing.length === 0) break;
          }
          if (missing.length > 0) {
            const idText = entry.id.toLowerCase();
            if (missing.every(term => idText.indexOf(term) !== -1)) pieces.push(t('row.matchId'));
          }
          return pieces.length > 0 ? pieces.join(' · ') : undefined;
        }

        const eligible = mode === 'hide' ? entries.filter(entry => !entry.subagent) : entries;
        // In hide mode, remember whether a subagent would have matched so the
        // empty state can blame the mode instead of the query.
        const suppressed = mode === 'hide'
          ? entries.filter(entry => entry.subagent).filter((entry) => {
            const text = searchable(entry);
            return terms.every(term => text.indexOf(term) !== -1);
          }).length
          : 0;
        const matched = eligible.filter(entry => {
          const text = searchable(entry);
          return terms.every(term => text.indexOf(term) !== -1);
        });
        const ordered = matched.slice().sort((a, b) => b.updatedAt - a.updatedAt);
        const shown = Math.min(ordered.length, limit);
        const listed = ordered.slice(0, limit);
        const signals = signalsFor(listed);
        if (countOnly) {
          return { rows: EMPTY_LIST, total: ordered.length, shown, all: eligible.length, searching: true, suppressed, signals };
        }
        for (const entry of listed) {
          rows.push(present(entry, 0, entry.updatedAt, {
            count: 0,
            ancestor: false,
            markSubagent: entry.subagent,
            reason: matchReason(entry),
          }));
        }
        return { rows, total: ordered.length, shown, all: eligible.length, searching: true, suppressed, signals };
      }

      if (mode === 'separate') {
        const eligible = cutoff > 0 ? entries.filter(entry => entry.updatedAt >= cutoff) : entries;
        const ordered = eligible.slice().sort((a, b) => b.updatedAt - a.updatedAt);
        const shown = Math.min(ordered.length, limit);
        const listed = ordered.slice(0, limit);
        const signals = signalsFor(listed);
        if (countOnly) return { rows: EMPTY_LIST, total: ordered.length, shown, all, signals };
        for (const entry of listed) {
          rows.push(present(entry, 0, entry.updatedAt, {
            count: 0,
            ancestor: false,
            markSubagent: entry.subagent,
          }));
        }
        return { rows, total: ordered.length, shown, all, signals };
      }

      // fold / hide: top-level rows only, subagent rows live under their parent.
      // Folding ranks by the whole subtree; hiding keeps every session on its own
      // timestamp, as the mode promises.
      const rankOf = mode === 'fold' ? activityOf : (entry => entry.updatedAt);
      const visibleRoots = roots.filter(entry => (mode === 'fold' ? true : !entry.subagent));
      const allRoots = mode === 'fold' ? roots.length : visibleRoots.length;
      const rankedRoots = cutoff > 0
        ? visibleRoots.filter(entry => rankOf(entry) >= cutoff)
        : visibleRoots;
      const ordered = rankedRoots.slice().sort((a, b) => rankOf(b) - rankOf(a));
      const shown = Math.min(ordered.length, limit);
      const limited = ordered.slice(0, limit);
      const signals = signalsFor(limited);
      if (countOnly) return { rows: EMPTY_LIST, total: ordered.length, shown, all: allRoots, signals };

      function pushTree(entry, depth) {
        const count = mode === 'fold' ? descendantCount(entry) : 0;
        rows.push(present(entry, depth, mode === 'fold' ? activityOf(entry) : entry.updatedAt, {
          count,
          ancestor: mode === 'fold' && currentId !== undefined && entry.id !== currentId && subtreeHas(entry, currentId),
          markSubagent: entry.subagent && depth === 0,
        }));
        if (mode !== 'fold' || count === 0 || depth >= MAX_DEPTH) return;
        if (!expanded.has(entry.id)) return;
        const kids = (children.get(entry.id) || EMPTY_LIST).slice()
          .sort((a, b) => activityOf(b) - activityOf(a));
        for (const child of kids) pushTree(child, depth + 1);
      }

      for (const root of limited) pushTree(root, 0);
      return { rows, total: ordered.length, shown, all: allRoots, signals };
    }

    /* ----------------------------------------------------------------- styles */

    const CSS = [
      /* entry row ------------------------------------------------------- */
      // DSH 0.3 lays footer actions out in one horizontal flex row. The entry
      // takes the remaining width there (flex), while other plugin actions such
      // as Free chat stay compact icons; alone it fills the whole row.
      '.rs-entry {',
      '  position: relative; display: flex; align-items: center; gap: var(--dsh-sidebar-label-gap, 6px);',
      '  flex: 1 1 0; width: auto; min-width: 32px; height: 42px; margin: 0; padding: 0 calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 3px));',
      '  box-sizing: border-box; border: none; border-inline: var(--dsh-sidebar-paint-inset, 3px) solid transparent;',
      '  border-radius: var(--dsw-radius-md, 12px); background: transparent; background-clip: padding-box;',
      '  color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 14px; line-height: 22px;',
      '  text-align: left; cursor: pointer; overflow: hidden;',
      '}',
      '@media (hover: hover) { .rs-entry:hover { background-color: var(--dsw-alias-interactive-bg-hover); } }',
      '.rs-entry:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }',
      '.rs-entry__icon { flex: none; display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; color: var(--dsw-alias-label-secondary); }',
      '.rs-entry__label { flex: 1 1 auto; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.rs-entry__count { flex: none; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      '.rs-entry__signals { flex: none; display: inline-flex; align-items: center; gap: 4px; }',
      '.rs-entry__chevron { flex: none; display: inline-flex; color: var(--dsw-alias-label-tertiary); transition: transform 150ms ease; }',
      '.rs-entry[aria-expanded="true"] .rs-entry__chevron { transform: rotate(180deg); }',

      /* sheet ----------------------------------------------------------- */
      // The sheet is portalled to document.body, so its stacking is global: above
      // the sidebar drawer (71) and the modal mask (70), below the menus (1000).
      '.rs-panel {',
      '  position: fixed; z-index: 200; display: flex; flex-direction: column; box-sizing: border-box;',
      '  border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md, 12px);',
      /* A painted surface must not show the list behind it. layer-1/2/3 are the */
      /* opaque surfaces every shipped skin authors; the blur only rescues a skin */
      /* that makes this one translucent anyway. */
      '  background-color: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-overlay, var(--dsw-specific-sidebar-fill)));',
      '  background-image: linear-gradient(var(--dsw-alias-bg-layer-3, transparent), var(--dsw-alias-bg-layer-3, transparent));',
      '  -webkit-backdrop-filter: var(--dsw-mask-blur, blur(18px)); backdrop-filter: var(--dsw-mask-blur, blur(18px));',
      '  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.18));',
      '  overflow: hidden; pointer-events: auto;',
      '  animation: rs-panel-in 130ms ease-out;',
      '}',
      '@keyframes rs-panel-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }',
      '@media (prefers-reduced-motion: reduce) { .rs-panel { animation: none; } }',
      '.rs-head { flex: none; display: flex; align-items: center; gap: 6px; padding: 9px 6px 3px 12px; }',
      '.rs-head__title { flex: 1 1 auto; min-width: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.rs-head__count { flex: none; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
      // A non-default filter tints the icon and lights the dot; declared before
      // the hover rule so hovering still brightens it like every other button.
      '.rs-head__settings[data-filtered="true"] { color: var(--dsw-alias-state-business-primary); }',
      '.rs-iconbtn { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: none; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }',
      '.rs-iconbtn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.rs-iconbtn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }',
      // The settings toggle sits where the switches used to be: one 24 px control in the
      // header, pressed while the settings block is open. The dot marks a saved
      // filter that is not the default one, so a hidden switch still explains a
      // shorter list.
      '.rs-head__settings { position: relative; }',
      '.rs-head__settings[data-open="true"] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); }',
      '.rs-head__dot { position: absolute; top: 2px; right: 2px; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-state-business-primary); }',

      /* search ----------------------------------------------------------- */
      '.rs-search { flex: none; display: flex; align-items: center; gap: 6px; box-sizing: border-box; height: 30px; margin: 0 12px 8px; padding: 0 5px 0 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-layer-2); }',
      '.rs-search:focus-within { border-color: var(--dsw-alias-state-business-primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent); }',
      '.rs-search__icon { flex: none; display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary); }',
      '.rs-search__input { flex: 1 1 auto; min-width: 0; height: 100%; margin: 0; padding: 0; border: none; outline: none; background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 12px; line-height: 18px; }',
      '.rs-search__input::placeholder { color: var(--dsw-alias-label-tertiary); }',
      '.rs-search__input::-webkit-search-cancel-button, .rs-search__input::-webkit-search-decoration { -webkit-appearance: none; appearance: none; display: none; }',
      '.rs-search__clear { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: none; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }',
      '.rs-search__clear:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.rs-search__clear:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -1px; }',
      '.rs-searchhint { flex: none; margin-top: -2px; padding: 0 12px 6px; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }',
      '.rs-hl { border-radius: 2px; background: var(--dsw-alias-interactive-bg-active); color: inherit; }',
      '.rs-hl { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent); }',

      /* mode switch ----------------------------------------------------- */
      '.rs-modes { flex: none; display: flex; align-items: center; gap: 8px; padding: 2px 12px 8px; }',
      '.rs-modes__label { flex: none; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }',
      '.rs-seg { flex: 1 1 auto; display: flex; gap: 2px; padding: 2px; border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-layer-2); }',
      '.rs-seg__btn { flex: 1 1 0; min-width: 0; height: 22px; padding: 0 4px; border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); font-family: inherit; font-size: 11px; line-height: 22px; cursor: pointer; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.rs-seg__btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.rs-seg__btn[data-active="true"] { background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); font-weight: 500; }',
      '.rs-seg__btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -1px; }',
      '.rs-hint { flex: none; padding: 0 12px 6px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-state-warn-primary); }',

      /* settings --------------------------------------------------------- */
      // Closed by default: the sheet is a picker first, and three switch rows
      // cost the list a third of its height. The settings toggle in the header opens them
      // for this visit; the labels share one column so the segments line up.
      '.rs-settings { flex: 0 0 auto; max-height: 40vh; display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: center; column-gap: 8px; row-gap: 6px; min-height: 0; overflow-y: auto; overscroll-behavior: contain; margin: 0 0 2px; padding: 9px 12px; border-top: 1px solid var(--dsw-alias-border-l2); animation: rs-settings-in 120ms ease-out; }',
      '@keyframes rs-settings-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }',
      '@media (prefers-reduced-motion: reduce) { .rs-settings { animation: none; } }',
      // The rows themselves stay flex rows; inside the settings grid they only
      // contribute their label and segment, which then share the two columns.
      '.rs-settings .rs-modes { display: contents; }',
      '.rs-settings .rs-modes__label { color: var(--dsw-alias-label-secondary); }',
      '.rs-settings .rs-seg__btn { padding: 0 2px; }',

      /* list ------------------------------------------------------------ */
      '.rs-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 2px 6px 8px; }',
      '.rs-list::-webkit-scrollbar { width: 8px; }',
      '.rs-list::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l1); border-radius: 4px; }',
      '.rs-rowwrap { position: relative; display: flex; align-items: center; gap: 2px; padding-right: 4px; }',
      '.rs-row { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 8px; box-sizing: border-box; padding: 5px 6px; border: none; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; text-align: left; cursor: pointer; }',
      '.rs-row:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.rs-row:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }',
      '.rs-row[data-current="true"] { background: var(--dsw-alias-interactive-bg-active); }',
      '.rs-rowwrap[data-active="true"] .rs-row { background: var(--dsw-alias-interactive-bg-hover); box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary); }',
      '.rs-rowwrap[data-ancestor="true"]::before { content: ""; position: absolute; left: -4px; top: 8px; bottom: 8px; width: 2px; border-radius: 1px; background: var(--dsw-alias-state-business-primary); opacity: 0.75; }',
      '.rs-row__dot { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 10px; height: 10px; }',
      '.rs-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }',
      '.rs-dot[data-state="warning"] { background: var(--dsw-alias-state-warn-primary); }',
      '.rs-dot[data-state="done"] { background: var(--dsw-alias-state-success-primary); }',
      '.rs-dot[data-state="ongoing"] { background: var(--dsw-alias-state-business-primary); animation: rs-breathe 1.6s ease-in-out infinite; }',
      '@keyframes rs-breathe { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.45; transform: scale(0.82); } }',
      '@media (prefers-reduced-motion: reduce) { .rs-dot[data-state="ongoing"] { animation: none; } }',
      '.rs-row__body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }',
      '.rs-row__title { font-size: 13px; line-height: 18px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.rs-row__meta { display: flex; align-items: center; gap: 4px; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.rs-row__sub { display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary); }',
      '.rs-row__busy { width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-state-business-primary); }',
      '.rs-twisty { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 28px; padding: 0; border: none; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }',
      '.rs-twisty:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.rs-twisty:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }',
      '.rs-twisty__spacer { flex: none; width: 18px; }',
      '.rs-rowmenu { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: none; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; opacity: 0; transition: opacity 120ms ease; }',
      '.rs-rowwrap:hover .rs-rowmenu, .rs-rowwrap:focus-within .rs-rowmenu, .rs-rowmenu:focus-visible { opacity: 1; }',
      '.rs-rowmenu:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.rs-rowmenu:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }',
      '@media (hover: none) { .rs-rowmenu { opacity: 1; } }',
      '.rs-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }',

      /* empty state ----------------------------------------------------- */
      '.rs-empty { display: flex; flex-direction: column; gap: 4px; padding: 26px 16px 30px; text-align: center; }',
      '.rs-empty__title { font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }',
      '.rs-empty__hint { font-size: 11px; line-height: 17px; color: var(--dsw-alias-label-tertiary); }',
      '.rs-empty__action { align-self: center; margin-top: 6px; padding: 4px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 11px; line-height: 16px; cursor: pointer; }',
      '@media (hover: hover) { .rs-empty__action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }',

      /* live bar (shell.bottom) ------------------------------------------ */
      // The frame already paints `--dsw-alias-bg-base` behind this seat and sizes
      // the strip from its content, so the bar only owns its inner layout: one
      // row that never wraps, a scrollable chip run, and a hairline above it.
      '.rs-bar { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; min-height: 28px; padding: 0 8px 0 14px; border-top: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 12px; line-height: 18px; }',
      // The longer list is a child surface (below): the strip itself always
      // stays one 28px row, so opening it never resizes the columns above it.
      '.rs-bar__top { flex: none; display: inline-flex; align-items: center; min-width: 0; }',
      '.rs-bar__lead { flex: 0 1 auto; min-width: 0; display: inline-flex; align-items: center; gap: 6px; }',
      '.rs-bar__pulse { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }',
      '.rs-bar[data-active="true"] .rs-bar__pulse { background: var(--dsw-alias-state-business-primary); animation: rs-breathe 1.6s ease-in-out infinite; }',
      '@media (prefers-reduced-motion: reduce) { .rs-bar[data-active="true"] .rs-bar__pulse { animation: none; } }',
      '.rs-bar__label { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }',
      '.rs-bar__countbtn { flex: none; display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; margin: 0; padding: 0 4px; border: none; border-radius: 5px; background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 11px; line-height: 16px; font-weight: 600; font-variant-numeric: tabular-nums; cursor: pointer; }',
      '.rs-bar__countbtn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.rs-bar__countbtn[data-open="true"] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); }',
      '.rs-bar__countchev { display: inline-flex; align-items: center; justify-content: center; margin-left: 2px; color: var(--dsw-alias-label-tertiary); }',
      '.rs-bar__countbtn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }',
      '.rs-bar__body { flex: 1 1 auto; min-width: 0; }',
      '.rs-bar__list { display: flex; align-items: center; gap: 5px; overflow-x: auto; overflow-y: hidden; padding: 3px 3px; scrollbar-width: thin; }',
      '.rs-bar__list::-webkit-scrollbar { height: 6px; }',
      '.rs-bar__list::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l1); border-radius: 3px; }',
      '.rs-bar__chip { flex: none; display: inline-flex; align-items: center; gap: 6px; max-width: 220px; height: 22px; margin: 0; padding: 0 8px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 12px; line-height: 20px; text-align: left; cursor: pointer; }',
      '.rs-bar__chip:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.rs-bar__chip[data-current="true"] { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-interactive-bg-active); }',
      '.rs-bar__chip:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }',
      '.rs-bar__title { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.rs-bar__pin { flex: none; display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary); }',
      // The child list floats above the count, so the seat keeps its height and
      // the columns below it never reflow while it is open.
      '.rs-barpop { position: fixed; z-index: 240; display: flex; flex-direction: column; box-sizing: border-box; padding: 4px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md, 12px); background-color: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-overlay, var(--dsw-specific-sidebar-fill))); box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.18)); animation: rs-panel-in 120ms ease-out; }',
      '@media (prefers-reduced-motion: reduce) { .rs-barpop { animation: none; } }',
      '.rs-barpop__list { display: flex; flex-direction: column; gap: 2px; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }',
      '.rs-barpop__list::-webkit-scrollbar { width: 8px; }',
      '.rs-barpop__list::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l1); border-radius: 4px; }',
      // A lingering row is work that just ended: dimmed until hovered.
      '.rs-bar__chip[data-linger="true"] { opacity: 0.62; }',
      '.rs-bar__row[data-linger="true"] { opacity: 0.68; }',
      '@media (hover: hover) { .rs-bar__chip[data-linger="true"]:hover, .rs-bar__row[data-linger="true"]:hover { opacity: 1; } }',
      '.rs-bar__chip[data-linger="true"]:focus-visible, .rs-bar__row[data-linger="true"]:focus-visible { opacity: 1; }',
      '.rs-bar__row { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; padding: 4px 6px; border: none; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; text-align: left; cursor: pointer; }',
      '.rs-bar__row:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.rs-bar__row[data-current="true"] { background: var(--dsw-alias-interactive-bg-active); }',
      '.rs-bar__row:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }',
      '.rs-bar__rowbody { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }',
      '.rs-bar__rowtitle { font-size: 12px; line-height: 17px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.rs-bar__rowmeta { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
      '.rs-bar__actions { flex: none; display: inline-flex; align-items: center; gap: 2px; }',
      '.rs-bar__hide { margin-left: 2px; }',
    ].join('\n');

    /* ---------------------------------------------------------------- geometry */

    /** Host-published top inset (title strip, traffic lights) the sheet must not cover. */
    function frameOverlayTop() {
      try {
        const raw = window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-overlay-top');
        const value = Number.parseFloat(raw);
        return Number.isFinite(value) && value > 0 ? value : 12;
      } catch (error) {
        return 12;
      }
    }

    /** Whether a value is a DOM node; the guards below must hold outside a real DOM too. */
    function isNode(value) {
      return typeof Node !== 'undefined' && value instanceof Node;
    }

    /** Whether a value is a DOM element. */
    function isElement(value) {
      return typeof Element !== 'undefined' && value instanceof Element;
    }


    /**
     * The sidebar column the entry row lives in.
     *
     * Anchoring the sheet to the entry's own box is wrong as soon as another
     * plugin shares the footer row: the entry shrinks and the sheet comes out
     * narrower than the column. Walk up while the ancestor is still clearly a
     * column (far narrower than the window) and take that box, minus the
     * column's own inline padding, so the sheet spans the sidebar's content
     * width in any column size, zoom or window size.
     *
     * @param anchor - the entry row element.
     * @param anchorRect - its measured box.
     * @returns viewport box the sheet should cover.
     */
    function columnFrame(anchor, anchorRect, overhang) {
      const rootElement = document.documentElement;
      const viewportWidth = window.innerWidth || (rootElement ? rootElement.clientWidth : 0) || 0;
      let columnRect = null;
      let node = anchor.parentElement;
      for (let hops = 0; node !== null && hops < 8; hops += 1, node = node.parentElement) {
        const rect = node.getBoundingClientRect();
        // Slot outlets wrap occupants in `display: contents` boxes, which have
        // no box at all: skip them instead of stopping the walk there.
        if (rect.width <= 0 || rect.height <= 0) continue;
        // The app frame is the window; a column never is.
        if (viewportWidth > 0 && rect.width > viewportWidth * 0.6) break;
        columnRect = rect;
      }
      if (columnRect === null) {
        return { left: Math.round(anchorRect.left), width: Math.round(anchorRect.width) };
      }
      // A small inset keeps the sheet off the column edge without depending on
      // the column's own padding (which differs between hosts and skins).
      const extra = typeof overhang === 'number' && overhang > 0 ? Math.min(overhang, 320) : 0;
      const left = Math.round(columnRect.left + COLUMN_INSET);
      const span = Math.max(anchorRect.width, columnRect.width - COLUMN_INSET * 2) + extra;
      const viewportMax = viewportWidth > 0 ? viewportWidth - left - COLUMN_INSET : span;
      return { left, width: Math.round(Math.max(160, Math.min(span, viewportMax))) };
    }

    /* ---------------------------------------------------------------- reveal */

    /** Escape a session id for an attribute selector. */
    function attributeValue(value) {
      const css = window.CSS;
      if (css && typeof css.escape === 'function') return css.escape(value);
      return String(value).replace(/["\\]/g, '\\$&');
    }

    /**
     * The sidebar row for `id`, expanding its workspace group when the group is
     * collapsed and the row therefore not rendered.
     * @param title - workspace title, used to find the owning group header.
     * @returns the row element, or null when this session has no sidebar row.
     */
    function sidebarRowFor(id, title) {
      const selector = '[data-row-key="session:' + attributeValue(id) + '"]';
      const row = document.querySelector(selector);
      if (row !== null) return row;
      if (typeof title !== 'string' || title === '') return null;
      for (const header of document.querySelectorAll('[data-row-key^="workspace:"]')) {
        const text = (header.textContent || '').trim();
        if (!text.startsWith(title)) continue;
        // Clicking a group header only toggles its expansion; it selects nothing.
        if (header.getAttribute('aria-expanded') === 'false') header.click();
        return null;
      }
      return null;
    }

    /**
     * Bring the sidebar row of a just-opened session into view.
     *
     * The shipped browser keeps its own reveal to Session-search picks, so a
     * surface outside it has no service to ask; this walks the documented row
     * keys instead, expands the owning group once when the row is collapsed
     * away, and scrolls only when the row is actually outside the viewport.
     * Best effort: no row, no change.
     */
    function revealInSidebar(id, title) {
      let attempt = 0;
      const tick = () => {
        attempt += 1;
        const row = sidebarRowFor(id, attempt === 1 ? title : undefined);
        if (row === null) {
          if (attempt < 10) window.setTimeout(tick, 60);
          return;
        }
        const port = row.closest('[data-sidebar-scrollport]');
        if (port !== null) {
          const rowRect = row.getBoundingClientRect();
          const portRect = port.getBoundingClientRect();
          if (rowRect.top >= portRect.top && rowRect.bottom <= portRect.bottom) return;
        }
        try {
          row.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
        } catch (error) {
          row.scrollIntoView();
        }
      };
      window.requestAnimationFrame(tick);
    }

    /* ------------------------------------------------------------------ apply */

    function apply(ctx) {
      const locale = ctx.get('locale', false);

      // Translate through the Client locale service when available; the built-in
      // dictionary keeps the panel working in profiles that drop that service.
      // Registered inside an effect: the service rejects a duplicate namespace
      // and hands back the disposer that removing it needs.
      ctx.effect(function registerDictionaries() {
        if (locale === undefined || typeof locale.register !== 'function') return function noDictionaries() {};
        const disposers = [];
        for (const id of Object.keys(DICTS)) {
          try {
            const dispose = locale.register(NS, id, DICTS[id]);
            if (typeof dispose === 'function') disposers.push(dispose);
          } catch (error) {
            /* a locale the host does not know still falls back below */
          }
        }
        return function removeDictionaries() {
          for (const dispose of disposers) dispose();
        };
      }, 'recent-sessions: dictionaries');

      let translate;
      try {
        translate = locale && typeof locale.bind === 'function' ? locale.bind(NS) : undefined;
      } catch (error) {
        translate = undefined;
      }

      /** The active locale id from a LocaleSnapshot, when it carries one. */
      function localeIdOf(snapshot) {
        const id = snapshot && (snapshot.active || snapshot.locale || snapshot.id);
        return typeof id === 'string' && id !== '' ? id : undefined;
      }

      function activeLocaleId() {
        try {
          const snapshot = locale && typeof locale.getSnapshot === 'function'
            ? locale.getSnapshot()
            : (locale && typeof locale.getLocale === 'function' ? locale.getLocale() : undefined);
          return localeIdOf(snapshot) || 'zh';
        } catch (error) {
          return 'zh';
        }
      }

      /**
       * Translate a key: the Client locale service first (so a userland
       * dictionary can override), the built-in dictionaries as the floor.
       * @param key - dictionary key.
       * @param values - `{token}` replacements.
       */
      function t(key, values) {
        let text = '';
        if (translate) {
          try {
            text = translate(key);
          } catch (error) {
            text = '';
          }
        }
        if (typeof text !== 'string' || text === '' || text === key) {
          const id = activeLocaleId();
          const dict = DICTS[id] || DICTS.zh;
          text = dict[key] || DICTS.zh[key] || key;
        }
        if (values) {
          for (const token of Object.keys(values)) {
            text = text.split('{' + token + '}').join(String(values[token]));
          }
        }
        return text;
      }

      const panel = createStore({
        open: false,
        hydrated: false,
        mode: DEFAULTS.subagentMode,
        maxAgeDays: DEFAULTS.maxAgeDays,
        // Seeded synchronously: an enabled bar must not appear a frame late
        // and reflow the columns once per launch.
        bar: readStoredBar() === true,
        barTouched: false,
        barExpanded: false,
        config: DEFAULTS,
        canPersist: false,
        saving: false,
        persistError: '',
        expanded: new Set(),
        anchor: null,
        query: '',
        focusSearch: false,
        now: Date.now(),
      });

      /** Fallback hooks for hosts that do not hand the standard props to a slot. */
      const fallbacks = {
        sessions: makeHook(ctx.get('sessions', false) && ctx.get('sessions', false).list),
        status: makeHook(ctx.get('uiSession', false) && ctx.get('uiSession', false).sessionStatus),
        workspaces: makeHook(ctx.get('workspaces', false) && ctx.get('workspaces', false).list),
        locale: makeHook(locale),
      };

      /* ---- panel state ------------------------------------------------- */

      function openPanel() {
        panel.update(state => (state.open
          ? state
          : { ...state, open: true, now: Date.now(), query: '', focusSearch: true }));
      }

      function closePanel() {
        panel.update(state => (state.open || state.query !== '' || state.focusSearch
          ? { ...state, open: false, query: '', focusSearch: false }
          : state));
      }

      function togglePanel() {
        if (panel.getSnapshot().open) closePanel();
        else openPanel();
      }

      /** Replace the search query; the sheet stays open and filters in place. */
      function setQuery(value) {
        const next = typeof value === 'string' ? value : '';
        panel.update(state => (state.query === next ? state : { ...state, query: next }));
      }

      function toggleExpand(id) {
        panel.update((state) => {
          const next = new Set(state.expanded);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return { ...state, expanded: next };
        });
      }

      function setAnchor(element) {
        panel.update((state) => {
          if (state.anchor === element) return state;
          // The entry unmounts when the sidebar collapses to its rail: the sheet
          // has lost its anchor, so drop it instead of re-opening on return.
          if (element === null) return { ...state, anchor: null, open: false, query: '', focusSearch: false };
          return { ...state, anchor: element };
        });
      }

      function readStoredMode() {
        try {
          const stored = window.localStorage.getItem(MODE_KEY);
          return MODES.includes(stored) ? stored : undefined;
        } catch (error) {
          return undefined;
        }
      }

      function writeStoredMode(mode) {
        try {
          window.localStorage.setItem(MODE_KEY, mode);
        } catch (error) {
          /* private mode: the switch still applies for this page */
        }
      }

      function readStoredRange() {
        try {
          const raw = window.localStorage.getItem(RANGE_KEY);
          // An absent key is not the same as "unlimited": only an explicit
          // stored value may override the configured default.
          if (raw === null) return undefined;
          const stored = Number(raw);
          return AGE_WINDOWS.includes(stored) ? stored : undefined;
        } catch (error) {
          return undefined;
        }
      }

      function writeStoredRange(days) {
        try {
          window.localStorage.setItem(RANGE_KEY, String(days));
        } catch (error) {
          /* private mode: the switch still applies for this page */
        }
      }

      function readStoredBar() {
        try {
          const raw = window.localStorage.getItem(BAR_KEY);
          // An absent key is not the same as "off": only an explicit stored
          // value may override the configured default.
          if (raw === 'on') return true;
          if (raw === 'off') return false;
          return undefined;
        } catch (error) {
          return undefined;
        }
      }

      function writeStoredBar(on) {
        try {
          window.localStorage.setItem(BAR_KEY, on ? 'on' : 'off');
        } catch (error) {
          /* private mode: the switch still applies for this page */
        }
      }

      /** Send one preference to the Host, which persists it into the profile patch. */
      function persist(patch) {
        panel.update(current => ({ ...current, saving: true, persistError: '' }));
        fetch(CONFIG_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(patch),
        }).then(async (response) => {
          let payload = null;
          try {
            payload = await response.json();
          } catch (error) {
            payload = null;
          }
          if (!response.ok || (payload && payload.ok === false)) {
            throw new Error((payload && payload.error) || ('HTTP ' + response.status));
          }
          panel.update(current => ({ ...current, saving: false, persistError: '' }));
        }).catch((error) => {
          panel.update(current => ({
            ...current,
            saving: false,
            persistError: error && error.message ? error.message : String(error),
          }));
        });
      }

      function setMode(mode) {
        if (!MODES.includes(mode)) return;
        if (panel.getSnapshot().mode === mode) return;
        writeStoredMode(mode);
        panel.update(current => ({ ...current, mode }));
        persist({ subagentMode: mode });
      }

      function setRange(days) {
        if (!AGE_WINDOWS.includes(days)) return;
        if (panel.getSnapshot().maxAgeDays === days) return;
        writeStoredRange(days);
        panel.update(current => ({ ...current, maxAgeDays: days }));
        persist({ maxAgeDays: days });
      }

      function setBar(on) {
        const next = on === true;
        if (panel.getSnapshot().bar === next) return;
        writeStoredBar(next);
        panel.update(current => ({ ...current, bar: next, barTouched: true, barExpanded: false }));
        persist({ activityBar: next });
      }

      /** The bar's own pull-up list: page-local, never written to the profile. */
      function setBarExpanded(value) {
        const next = value === true;
        if (panel.getSnapshot().barExpanded === next) return;
        panel.update(current => ({ ...current, barExpanded: next }));
      }

      /**
       * Dismiss the strip for this device only: the sheet switch owns the saved
       * preference, so one dismissal cannot outrank a later `activityBar: true`
       * in the profile. Focus goes back to the entry row, which stays mounted.
       */
      function dismissBar() {
        writeStoredBar(false);
        panel.update(current => (current.bar
          ? { ...current, bar: false, barTouched: true, barExpanded: false }
          : current));
        const anchor = panel.getSnapshot().anchor;
        if (anchor && typeof anchor.focus === 'function') anchor.focus({ preventScroll: true });
      }

      /* ---- shared actions ---------------------------------------------- */

      function openSession(id) {
        const uiWorkspace = ctx.get('uiWorkspace', false);
        if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
          try {
            uiWorkspace.openSession(id);
            return true;
          } catch (error) {
            /* fall through to the row-click fallback */
          }
        }
        const row = document.querySelector('[data-row-key="session:' + attributeValue(id) + '"]');
        if (row !== null && typeof row.dispatchEvent === 'function') {
          row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return true;
        }
        ctx.logger?.warn?.(`[dsh-recent-sessions] could not open session ${id}`);
        return false;
      }

      /**
       * Act on a row: open the session, then (by default) collapse the sheet and
       * scroll the sidebar to the session's workspace.
       */
      function pickRow(row) {
        if (!openSession(row.id)) return;
        if (panel.getSnapshot().config.closeOnPick !== false) closePanel();
        revealInSidebar(row.id, row.workspace);
      }

      /**
       * Act on a bar chip: open the session and locate it in the sidebar. The
       * sheet follows `closeOnPick` like a row pick; the bar itself stays.
       */
      function pickBar(row) {
        if (!openSession(row.id)) return;
        if (panel.getSnapshot().barExpanded) setBarExpanded(false);
        if (panel.getSnapshot().config.closeOnPick !== false) closePanel();
        revealInSidebar(row.id, row.workspace);
      }

      /**
       * Open the official Session menu — pin / rename / fork / archive / copy
       * Session ID — under `element`, or at a pointer position for a right-click.
       * @returns whether a menu service was there to open.
       */
      function openRowMenu(id, title, element, point) {
        const menus = ctx.get('contextMenus', false);
        if (menus === undefined || typeof menus.open !== 'function') return false;
        let x = 0;
        let y = 0;
        if (point !== undefined) {
          x = point.x;
          y = point.y;
        } else if (element && typeof element.getBoundingClientRect === 'function') {
          const rect = element.getBoundingClientRect();
          x = rect.left;
          y = rect.bottom + 4;
        }
        menus.open(
          { kind: 'session', value: { sessionId: id, displayTitle: title } },
          { x: Math.round(x), y: Math.round(y) },
        );
        return true;
      }

      /**
       * Right-click a bar chip or row: the same Session menu the sheet's `⋯`
       * opens, so a running session can be pinned (or renamed, forked or
       * archived) without leaving the strip. A keyboard context-menu key has no
       * pointer position, so that case falls back to the trigger's own box.
       */
      function barContextMenu(row) {
        return function handleContextMenu(event) {
          const menus = ctx.get('contextMenus', false);
          if (menus === undefined || typeof menus.open !== 'function') return;
          event.preventDefault();
          event.stopPropagation();
          const keyboard = event.clientX === 0 && event.clientY === 0;
          openRowMenu(
            row.id,
            row.menuTitle || row.title,
            event.currentTarget,
            keyboard ? undefined : { x: event.clientX, y: event.clientY },
          );
        };
      }

      /* ---- data -------------------------------------------------------- */

      /**
       * Subscribe the component to the official snapshots and derive the rows.
       * Every hook is called on every render, so the hook order never depends on
       * which props the host supplied.
       * @param props - slot props carrying the standard selector hooks.
       * @param state - panel store snapshot.
       * @param options - `countOnly` skips row building for the entry badge.
       */
      function useView(props, state, options) {
        const useSessions = typeof props.useSessions === 'function' ? props.useSessions : fallbacks.sessions;
        const useWorkspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces : fallbacks.workspaces;
        const useSessionStatus = typeof props.useSessionStatus === 'function' ? props.useSessionStatus : fallbacks.status;
        const list = useSessions(identity);
        const workspaceState = useWorkspaces(identity);
        const statuses = useSessionStatus(identity);
        const localeSnapshot = fallbacks.locale(identity);
        const localeId = localeIdOf(localeSnapshot) || activeLocaleId();
        const countOnly = options !== undefined && options.countOnly === true;
        const ongoingOnly = options !== undefined && options.ongoingOnly === true;
        const query = countOnly || ongoingOnly ? '' : state.query;
        return useMemo(() => buildView({
          list,
          statuses,
          workspaces: workspaceState,
          mode: state.mode,
          maxItems: state.config.maxItems,
          maxAgeDays: state.maxAgeDays,
          showWorkspace: state.config.showWorkspace,
          expanded: countOnly ? EMPTY_SET : state.expanded,
          query,
          now: state.now,
          t,
          localeId,
          countOnly,
          ongoingOnly,
          linger: barLastActiveAt,
          lingerMs: BAR_LINGER_MS,
        }), [
          // The linger map is read through this snapshot: it only moves when a
          // render already re-runs (a snapshot change or the 30s clock tick).
          list, workspaceState, statuses, state.mode, state.expanded, state.now,
          state.config.maxItems, state.maxAgeDays, state.config.showWorkspace, localeId, countOnly, query,
          ongoingOnly,
        ]);
      }

      /* ---- entry row --------------------------------------------------- */

      function EntryRow(props) {
        const state = useSyncExternalStore(panel.subscribe, panel.getSnapshot, panel.getSnapshot);
        const view = useView(props, state, { countOnly: true });
        const wide = props.wide !== false;
        const setRef = useCallback((element) => { setAnchor(element); }, []);
        if (!wide) return null;
        // Presence, not counts: a yellow dot for a top-level session waiting on
        // the user and a green one for a finished session not opened yet. Both
        // can show at once, in urgency order, and both reuse the sheet's dot
        // states. Folded subagents do not contribute (see buildView).
        const signals = view.signals || { warning: false, done: false };
        const signalLabels = [];
        if (signals.warning) signalLabels.push(t('entry.signal.warning'));
        if (signals.done) signalLabels.push(t('entry.signal.done'));
        const signalText = signalLabels.join(' · ');
        const baseTitle = state.open ? t('entry.close') : t('entry.open');
        const countText = view.shown > 0 ? t('head.count', { count: view.shown }) : '';
        const detailText = [countText, signalText].filter(part => part !== '').join(' · ');
        const title = detailText === '' ? baseTitle : baseTitle + ' · ' + detailText;
        return h(
          'button',
          {
            type: 'button',
            ref: setRef,
            className: 'rs-entry',
            'aria-expanded': state.open ? 'true' : 'false',
            'aria-controls': PANEL_ID,
            'aria-haspopup': 'dialog',
            title,
            onClick: togglePanel,
          },
          h('span', { className: 'rs-entry__icon', 'aria-hidden': 'true' }, icon('clock', 16)),
          h('span', { className: 'rs-entry__label' }, t('entry.label')),
          view.shown > 0 ? h('span', { className: 'rs-entry__count' }, String(view.shown)) : null,
          signalText === ''
            ? null
            : h(
              'span',
              { className: 'rs-entry__signals' },
              signals.warning
                ? h('span', { className: 'rs-dot', 'data-state': 'warning', 'aria-hidden': 'true' })
                : null,
              signals.done
                ? h('span', { className: 'rs-dot', 'data-state': 'done', 'aria-hidden': 'true' })
                : null,
              h('span', { className: 'rs-sr' }, signalText),
            ),
          h('span', { className: 'rs-entry__chevron', 'aria-hidden': 'true' }, icon('chevronDown', 14)),
        );
      }

      /* ---- activity bar ------------------------------------------------ */

      /**
       * The `shell.bottom` strip: the sessions that are working right now —
       * running, or waiting on the user — always on screen below every column.
       *
       * The strip never grows. It keeps 28px whether its list is open or not,
       * and the longer list is a child surface opened from the count, portalled
       * above the strip: a `shell.bottom` occupant that grew would push all
       * three columns up, and the seat is shared with whatever else the frame
       * or another plugin renders there.
       *
       * A session that stops working keeps its row for `BAR_LINGER_MS`, drawn
       * with an idle dot: "what was running a moment ago" is the question the
       * strip is asked right after a turn ends.
       */
      function ActivityBar(props) {
        const state = useSyncExternalStore(panel.subscribe, panel.getSnapshot, panel.getSnapshot);
        const view = useView(props, state, { ongoingOnly: true });
        const countRef = useRef(null);
        const popRef = useRef(null);
        const focusListRef = useRef(false);
        const [popGeo, setPopGeo] = useState(null);
        const rows = view.rows;
        const active = rows.length > 0;
        // The pulse is the "something is working" signal: a strip holding only
        // lingering rows must not breathe as if work were still going on.
        const working = rows.some(row => row.linger !== true);
        const expanded = active && state.barExpanded === true;
        const listId = BAR_POP_ID;
        const rowSignature = rows.map(row => row.id + ':' + row.state).join('|');

        // Stamp the sessions that are working, and keep the clock running while
        // the strip exists: the stamp is the last moment the bar saw work (not
        // the session's last message), and the tick is what expires a row. The
        // map is page-local, so a reload starts from the snapshots again.
        useEffect(() => {
          if (state.bar !== true) return undefined;
          const touch = () => {
            const stamp = Date.now();
            for (const row of rows) {
              if (row.linger === true || row.state === 'idle') continue;
              barLastActiveAt.set(row.id, stamp);
            }
            for (const [id, at] of barLastActiveAt) {
              if (stamp - at > BAR_LINGER_MS * 4) barLastActiveAt.delete(id);
            }
          };
          touch();
          const interval = window.setInterval(() => {
            touch();
            panel.update(current => (current.bar ? { ...current, now: Date.now() } : current));
          }, Math.max(5000, state.config.refreshMs));
          return () => { window.clearInterval(interval); };
        }, [state.bar, state.config.refreshMs, rowSignature]);

        // Nothing left to list: the child surface cannot outlive its content.
        useEffect(() => {
          if (!active && state.barExpanded === true) setBarExpanded(false);
        }, [active, state.barExpanded]);

        // Measure the count, not the strip: the list hangs above the number it
        // belongs to, so opening it never changes the seat's height.
        useLayoutEffect(() => {
          if (!expanded) {
            setPopGeo(null);
            return undefined;
          }
          const measure = () => {
            const anchor = countRef.current;
            if (anchor === null || typeof anchor.getBoundingClientRect !== 'function') return;
            const rect = anchor.getBoundingClientRect();
            if (rect.width <= 0 && rect.height <= 0) return;
            const width = Math.round(Math.min(360, Math.max(220, window.innerWidth - 16)));
            const maxLeft = Math.max(8, window.innerWidth - width - 8);
            setPopGeo({
              left: Math.round(Math.min(Math.max(8, rect.left - 8), maxLeft)),
              width,
              bottom: Math.round(window.innerHeight - rect.top + 8),
              maxHeight: Math.round(Math.min(window.innerHeight * 0.4, 360)),
            });
          };
          measure();
          window.addEventListener('resize', measure);
          return () => { window.removeEventListener('resize', measure); };
        }, [expanded]);

        // Keyboard opening hands focus to the first row; a pointer click keeps
        // it on the number, the same split the sheet's settings toggle uses.
        useLayoutEffect(() => {
          if (!expanded || popGeo === null || !focusListRef.current) return;
          focusListRef.current = false;
          const pop = popRef.current;
          const first = pop !== null ? pop.querySelector('button') : null;
          if (first !== null && typeof first.focus === 'function') first.focus({ preventScroll: true });
        }, [expanded, popGeo]);

        // A click away or Escape folds the list; focus returns to the number so
        // the keyboard never lands on a vanished element.
        useEffect(() => {
          if (!expanded) return undefined;
          const close = () => {
            setBarExpanded(false);
            const anchor = countRef.current;
            if (anchor !== null && typeof anchor.focus === 'function') anchor.focus({ preventScroll: true });
          };
          const onPointerDown = (event) => {
            const target = event.target;
            const pop = popRef.current;
            const anchor = countRef.current;
            if (pop !== null && isNode(target) && pop.contains(target)) return;
            if (anchor !== null && isNode(target) && anchor.contains(target)) return;
            if (isElement(target) && target.closest('[role="menu"], [data-context-menu], [data-context-menu-trigger]') !== null) return;
            setBarExpanded(false);
          };
          const onKeyDown = (event) => {
            if (event.key !== 'Escape') return;
            const target = event.target;
            const sheet = document.getElementById(PANEL_ID);
            if (sheet !== null && isNode(target) && sheet.contains(target)) return;
            close();
          };
          document.addEventListener('pointerdown', onPointerDown, true);
          document.addEventListener('keydown', onKeyDown, true);
          return () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
          };
        }, [expanded]);

        if (state.bar !== true) return null;
        // The dot colours carry the state; the strip only spends width on the
        // session titles. What the count is made of stays available as a
        // tooltip and in the visually hidden live text, so nothing is lost.
        const segments = [];
        if (view.waiting > 0) segments.push(t('bar.seg.waiting', { count: view.waiting }));
        if (view.done > 0) segments.push(t('bar.seg.done', { count: view.done }));
        if (view.running > 0) segments.push(t('bar.seg.running', { count: view.running }));
        if (view.linger > 0) segments.push(t('bar.seg.linger', { count: view.linger }));
        const breakdown = segments.join(' · ');
        const describe = row => [
          row.title,
          row.pinned ? t('bar.pinned') : '',
          row.subagent ? t('row.subagent') : '',
          row.stateLabel,
          row.linger === true ? t('bar.linger') : '',
          row.workspace,
        ].filter(part => typeof part === 'string' && part !== '').join(' · ');

        /** One row of the child list: dot, optional pin, title, workspace. */
        const renderRow = (row) => {
          const label = describe(row);
          return h(
            'button',
            {
              key: row.id,
              type: 'button',
              className: 'rs-bar__row',
              'data-current': row.current ? 'true' : 'false',
              'data-linger': row.linger === true ? 'true' : 'false',
              'aria-current': row.current ? 'true' : undefined,
              title: label + ' · ' + t('bar.menuHint'),
              'aria-label': label,
              onClick: () => pickBar(row),
              onContextMenu: barContextMenu(row),
            },
            h('span', { className: 'rs-dot', 'data-state': row.state, 'aria-hidden': 'true' }),
            row.pinned
              ? h('span', { className: 'rs-bar__pin', 'aria-hidden': 'true' }, icon('pin', 10))
              : null,
            h(
              'span',
              { className: 'rs-bar__rowbody' },
              h('span', { className: 'rs-bar__rowtitle' }, row.title),
              h(
                'span',
                { className: 'rs-bar__rowmeta' },
                [
                  row.subagent ? t('row.subagent') : '',
                  row.workspace,
                  row.linger === true ? t('bar.linger') : '',
                ].filter(part => typeof part === 'string' && part !== '').join(' · '),
              ),
            ),
          );
        };

        const strip = h(
          'div',
          {
            id: BAR_ID,
            className: 'rs-bar',
            role: 'region',
            'aria-label': t('bar.region'),
            'data-active': working ? 'true' : 'false',
          },
          h(
            'span',
            { className: 'rs-bar__top', title: breakdown === '' ? undefined : breakdown },
            h(
              'span',
              { className: 'rs-bar__lead' },
              h('span', { className: 'rs-bar__pulse', 'aria-hidden': 'true' }),
              active
                ? h(
                  'button',
                  {
                    type: 'button',
                    ref: countRef,
                    className: 'rs-bar__countbtn',
                    'data-open': expanded ? 'true' : 'false',
                    'aria-expanded': expanded ? 'true' : 'false',
                    'aria-controls': expanded ? listId : undefined,
                    'aria-label': t(expanded ? 'bar.collapseList' : 'bar.expandList') + ' · ' + rows.length,
                    title: t(expanded ? 'bar.collapseList' : 'bar.expandList') + (breakdown === '' ? '' : ' · ' + breakdown),
                    onClick: (event) => {
                      const next = !expanded;
                      focusListRef.current = next && event.detail === 0;
                      setBarExpanded(next);
                    },
                    onKeyDown: (event) => {
                      if (!expanded || event.key !== 'Tab' || event.shiftKey) return;
                      const pop = popRef.current;
                      const first = pop !== null ? pop.querySelector('button') : null;
                      if (first === null) return;
                      event.preventDefault();
                      first.focus({ preventScroll: true });
                    },
                  },
                  String(rows.length),
                  h(
                    'span',
                    { className: 'rs-bar__countchev', 'aria-hidden': 'true' },
                    icon(expanded ? 'chevronDown' : 'chevronUp', 10),
                  ),
                )
                : h('span', { className: 'rs-bar__label' }, t('bar.empty')),
              h('span', { className: 'rs-sr', role: 'status', 'aria-live': 'polite' }, breakdown),
            ),
          ),
          h(
            'div',
            { className: 'rs-bar__body rs-bar__list', role: 'group', 'aria-label': t('bar.list') },
            rows.map((row) => {
              const label = describe(row);
              return h(
                'button',
                {
                  key: row.id,
                  type: 'button',
                  className: 'rs-bar__chip',
                  // While the list is open the same sessions are tabbable
                  // inside it; the strip must not offer a second run of stops.
                  tabIndex: expanded ? -1 : undefined,
                  'data-current': row.current ? 'true' : 'false',
                  'data-linger': row.linger === true ? 'true' : 'false',
                  'aria-current': row.current ? 'true' : undefined,
                  title: label + ' · ' + t('bar.menuHint'),
                  'aria-label': label,
                  onClick: () => pickBar(row),
                  onContextMenu: barContextMenu(row),
                },
                h('span', { className: 'rs-dot', 'data-state': row.state, 'aria-hidden': 'true' }),
                row.pinned
                  ? h('span', { className: 'rs-bar__pin', 'aria-hidden': 'true' }, icon('pin', 10))
                  : null,
                h('span', { className: 'rs-bar__title' }, row.title),
              );
            }),
          ),
          h(
            'span',
            { className: 'rs-bar__actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'rs-iconbtn rs-bar__hide',
                'aria-label': t('bar.hide'),
                title: t('bar.hide'),
                onClick: () => dismissBar(),
              },
              icon('close', 14),
            ),
          ),
        );

        if (!expanded) return strip;
        const list = h(
          'div',
          {
            id: listId,
            ref: popRef,
            className: 'rs-barpop',
            role: 'group',
            'aria-label': t('bar.list'),
            style: popGeo === null
              ? { visibility: 'hidden', left: '0px', width: '220px', bottom: '0px', maxHeight: '0px' }
              : {
                left: popGeo.left + 'px',
                width: popGeo.width + 'px',
                bottom: popGeo.bottom + 'px',
                maxHeight: popGeo.maxHeight + 'px',
              },
          },
          h(
            'div',
            {
              className: 'rs-barpop__list',
              onKeyDown: (event) => {
                if (event.key !== 'Tab') return;
                const pop = popRef.current;
                if (pop === null) return;
                const items = Array.from(pop.querySelectorAll('button'));
                if (items.length === 0) return;
                const target = event.target;
                const atEnd = !event.shiftKey && target === items[items.length - 1];
                const atStart = event.shiftKey && target === items[0];
                if (!atEnd && !atStart) return;
                const count = countRef.current;
                if (count === null) return;
                event.preventDefault();
                count.focus({ preventScroll: true });
              },
            },
            rows.map(renderRow),
          ),
        );
        if (createPortal === null) return h(React.Fragment, null, strip, list);
        return h(React.Fragment, null, strip, createPortal(list, document.body));
      }

      /* ---- sheet ------------------------------------------------------- */

      function Panel(props) {
        const state = useSyncExternalStore(panel.subscribe, panel.getSnapshot, panel.getSnapshot);
        if (!state.open || state.anchor === null) return null;
        return h(PanelBody, { ...props, panelState: state });
      }

      function PanelBody(props) {
        const state = props.panelState;
        const view = useView(props, state);
        // Identity of the visible result set, in order: a selection may only be
        // kept while the same rows occupy the same positions.
        const rowSignature = view.rows.map(row => row.key).join('|');
        const panelRef = useRef(null);
        const listRef = useRef(null);
        const searchRef = useRef(null);
        const settingsRef = useRef(null);
        // Set by a keyboard activation of the toggle, consumed once the block
        // exists: pointer users keep their focus where they clicked.
        const focusSettingsRef = useRef(false);
        const [geo, setGeo] = useState(null);
        const [activeIndex, setActiveIndex] = useState(-1);
        // Per-visit, not persisted: every open starts with the list at full
        // height, and the toggle shows the switches only while it is pressed.
        const [settingsOpen, setSettingsOpen] = useState(false);

        // Measure the anchor (the entry row) instead of guessing the sidebar's
        // geometry: the sheet then lines up with whatever column width, window
        // size or zoom the user runs.
        useLayoutEffect(() => {
          const anchor = state.anchor;
          if (!anchor) return undefined;
          let frame = 0;
          const measure = () => {
            const rect = anchor.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) {
              setGeo(null);
              return;
            }
            const column = columnFrame(anchor, rect, state.config.panelOverhang);
            const room = Math.max(MIN_PANEL_HEIGHT, Math.min(rect.top - frameOverlayTop() - 6, window.innerHeight * 0.62));
            setGeo({
              left: column.left,
              width: column.width,
              bottom: Math.round(window.innerHeight - rect.top + ANCHOR_GAP),
              maxHeight: Math.round(room),
            });
          };
          const schedule = () => {
            if (frame !== 0) return;
            frame = window.requestAnimationFrame(() => {
              frame = 0;
              measure();
            });
          };
          measure();
          window.addEventListener('resize', schedule);
          window.addEventListener('scroll', schedule, true);
          let observer;
          if (typeof window.ResizeObserver === 'function') {
            observer = new window.ResizeObserver(schedule);
            observer.observe(anchor);
          }
          return () => {
            if (frame !== 0) window.cancelAnimationFrame(frame);
            window.removeEventListener('resize', schedule);
            window.removeEventListener('scroll', schedule, true);
            if (observer) observer.disconnect();
          };
        }, [state.anchor, state.config.panelOverhang, state.bar, state.barExpanded]);

        // Relative time ages while the sheet stays open.
        useEffect(() => {
          const interval = window.setInterval(() => {
            panel.update(current => (current.open ? { ...current, now: Date.now() } : current));
          }, state.config.refreshMs);
          return () => { window.clearInterval(interval); };
        }, [state.config.refreshMs]);

        // Outside click closes (a row click stays inside). Escape with a query
        // clears it and moves focus off the field; Escape with no query closes
        // the sheet, as before. Inside the sheet (or on the page background) a
        // printable key routes to the search field, so typing works after
        // arrow-key navigation or a switch click too; host text fields keep their
        // own Escape, and typing in other host controls is left alone. The sheet
        // is never a modal; nothing behind it blocks.
        useEffect(() => {
          const onPointerDown = (event) => {
            const panelElement = panelRef.current;
            const anchorElement = state.anchor;
            if (!panelElement) return;
            const target = event.target;
            if (isNode(target) && panelElement.contains(target)) return;
            if (anchorElement && isNode(target) && anchorElement.contains(target)) return;
            // Menus and toasts are portalled outside the sheet; a click there is
            // a click on one of our own actions, not a click away.
            if (isElement(target) && target.closest('[role="menu"], [data-context-menu], [data-context-menu-trigger]') !== null) return;
            // The live bar is a sibling surface of the sheet, not a click away,
            // and its child list is portalled, so it needs its own guard.
            if (isElement(target) && target.closest('#' + BAR_ID) !== null) return;
            if (isElement(target) && target.closest('#' + BAR_POP_ID) !== null) return;
            closePanel();
          };
          const focusPanel = () => {
            const element = panelRef.current;
            if (element && typeof element.focus === 'function') element.focus({ preventScroll: true });
          };
          const onKeyDown = (event) => {
            const target = event.target;
            const panelElement = panelRef.current;
            const inSheet = panelElement !== null && isNode(target) && panelElement.contains(target);
            const onBackground = target === document.body || target === document.documentElement || target === document;
            const input = searchRef.current;
            const typing = isTextEntry(target);

            // A composition started while focus sat on a row or switch has no
            // editable target; move focus to the field so the next keystroke can
            // compose there instead of being swallowed.
            if (isComposingEvent(event)) {
              if (!typing && (inSheet || onBackground) && input !== null) {
                input.focus({ preventScroll: true });
              }
              return;
            }

            const live = panel.getSnapshot();
            if (event.key === 'Escape') {
              // A host text field or dialog opened from the sheet owns Escape.
              if (!inSheet && typing) return;
              event.preventDefault();
              // The bar's list floats above the sheet, so it takes this press:
              // one Escape must never close two layers at once, and must never
              // leave a layer stranded because the other one owned the key.
              if (live.barExpanded === true) {
                setBarExpanded(false);
                const count = document.querySelector('#' + BAR_ID + ' .rs-bar__countbtn');
                if (count !== null && typeof count.focus === 'function') count.focus({ preventScroll: true });
                return;
              }
              if (live.query.trim() !== '') {
                setQuery('');
                if (input !== null && document.activeElement === input && typeof input.blur === 'function') {
                  input.blur();
                }
                focusPanel();
                return;
              }
              // Escape folds the settings away before it closes the sheet: the
              // user dismisses the layer they opened last, not both at once.
              const settingsElement = panelElement !== null
                ? panelElement.querySelector('[data-settings="true"]')
                : null;
              if (settingsElement !== null) {
                setSettingsOpen(false);
                const toggle = panelElement.querySelector('[data-settings-toggle="true"]');
                if (toggle !== null && typeof toggle.focus === 'function') toggle.focus({ preventScroll: true });
                else focusPanel();
                return;
              }
              closePanel();
              const anchorElement = live.anchor;
              if (anchorElement && typeof anchorElement.focus === 'function') {
                anchorElement.focus({ preventScroll: true });
              }
              return;
            }

            // Printable keys belong to the sheet only while focus is in it (or on
            // the page background); a host control keeps its own typing.
            if (!inSheet && !onBackground) return;
            if (event.defaultPrevented || typing) return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            const key = event.key;
            if (typeof key !== 'string' || key.length !== 1) return;
            // Space still activates a focused button; every other printable key
            // starts (or continues) a search instead of doing nothing. A leading
            // space from the sheet background is not a query worth entering.
            if (key === ' ' && isButtonLike(target)) return;
            if (key === ' ' && live.query.trim() === '') {
              event.preventDefault();
              return;
            }
            if (input === null) return;
            event.preventDefault();
            event.stopPropagation();
            input.focus({ preventScroll: true });
            panel.update(current => ({ ...current, query: current.query + key }));
          };
          document.addEventListener('pointerdown', onPointerDown, true);
          document.addEventListener('keydown', onKeyDown, true);
          return () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
          };
        }, [state.anchor]);

        // Hand focus to the search field as soon as the measured sheet exists.
        // Only a user-initiated open focuses: a sheet restored by `defaultCollapsed:
        // false` must not pull focus out of the composer at startup. `geo` is null
        // on the first commit, so focus waits for the measured render.
        const focused = useRef(false);
        useLayoutEffect(() => {
          if (geo === null || focused.current || state.focusSearch !== true) return;
          focused.current = true;
          const input = searchRef.current;
          const element = input !== null ? input : panelRef.current;
          if (element && typeof element.focus === 'function') element.focus({ preventScroll: true });
        }, [geo, state.focusSearch]);

        // Keyboard activation of the toggle hands focus to the first switch: Tab
        // would otherwise walk through the close button and the search field to
        // reach a control the user just asked for.
        useLayoutEffect(() => {
          if (!settingsOpen || !focusSettingsRef.current) return;
          focusSettingsRef.current = false;
          const block = settingsRef.current;
          const first = block !== null ? block.querySelector('button') : null;
          if (first !== null && typeof first.focus === 'function') first.focus({ preventScroll: true });
        }, [settingsOpen]);

        // Clear a selection when the visible result set or its order changes.
        useLayoutEffect(() => {
          setActiveIndex(-1);
        }, [rowSignature]);

        // A new query starts at the top of the results instead of keeping the
        // previous scroll position (the list element survives the filter).
        useLayoutEffect(() => {
          const listElement = listRef.current;
          if (listElement !== null) listElement.scrollTop = 0;
        }, [state.query]);

        // Keep the highlighted row visible while the caret stays in the field.
        useLayoutEffect(() => {
          if (activeIndex < 0) return;
          const listElement = listRef.current;
          if (listElement === null) return;
          const item = listElement.querySelector('[data-row-index="' + activeIndex + '"]');
          if (item && typeof item.scrollIntoView === 'function') item.scrollIntoView({ block: 'nearest' });
        }, [activeIndex]);

        /** Move DOM focus into the result list; returns whether a row existed. */
        const moveFocusToRow = (key) => {
          const listElement = listRef.current;
          if (!listElement) return false;
          const items = Array.from(listElement.querySelectorAll('button[data-row-id]'));
          if (items.length === 0) return false;
          const index = items.indexOf(document.activeElement);
          let next;
          if (key === 'Home') next = 0;
          else if (key === 'End') next = items.length - 1;
          else if (index < 0) next = key === 'ArrowDown' ? 0 : items.length - 1;
          else next = Math.min(items.length - 1, Math.max(0, index + (key === 'ArrowDown' ? 1 : -1)));
          items[next].focus();
          setActiveIndex(-1);
          return true;
        };

        const onPanelKeyDown = (event) => {
          // An IME owns arrows/Enter while it is composing; don't move the
          // highlight out from under the candidate window.
          if (isComposingEvent(event)) return;
          const key = event.key;
          const input = searchRef.current;
          // Up/Down move a highlight over the results while the caret stays in
          // the field, so typing (and IME composition) never has to leave it.
          // Home/End still move the caret instead of jumping to a row.
          if (input !== null && event.target === input) {
            if (key === 'ArrowDown' || key === 'ArrowUp') {
              if (view.rows.length === 0) return;
              event.preventDefault();
              setActiveIndex((previous) => {
                const count = view.rows.length;
                if (previous < 0 || previous >= count) return key === 'ArrowDown' ? 0 : count - 1;
                return Math.min(count - 1, Math.max(0, previous + (key === 'ArrowDown' ? 1 : -1)));
              });
              return;
            }
            if (key === 'Enter') {
              if (isComposingEvent(event)) return;
              const selected = activeIndex >= 0 && activeIndex < view.rows.length
                ? view.rows[activeIndex]
                : undefined;
              const targetRow = selected !== undefined
                ? selected
                : (state.query.trim() !== '' && view.rows.length > 0 ? view.rows[0] : undefined);
              if (targetRow === undefined) return;
              event.preventDefault();
              pickRow(targetRow);
            }
            return;
          }
          if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
          if (moveFocusToRow(key)) event.preventDefault();
        };

        if (geo === null) return null;

        const rows = view.rows;
        const terms = searchTerms(state.query);
        const searching = view.searching === true;
        const activeRow = activeIndex >= 0 && activeIndex < rows.length ? rows[activeIndex] : undefined;
        /** Return focus to the field after a pointer action on a switch. */
        const focusSearch = () => {
          const input = searchRef.current;
          if (input && typeof input.focus === 'function') input.focus({ preventScroll: true });
        };
        // A saved filter that hides rows must stay legible even while the
        // switches are folded away: the toggle carries a dot, and its label says
        // that something is filtering the list.
        const filtersApplied = state.mode !== DEFAULTS.subagentMode || state.maxAgeDays !== DEFAULTS.maxAgeDays;
        const settingsLabel = filtersApplied
          ? t('head.settings') + ' · ' + t('head.settings.filtered')
          : t('head.settings');
        const sheetElement = h(
          'div',
          {
            id: PANEL_ID,
            ref: panelRef,
            className: 'rs-panel',
            role: 'dialog',
            'aria-label': t('panel.label'),
            'aria-modal': 'false',
            tabIndex: -1,
            style: {
              left: geo.left + 'px',
              width: geo.width + 'px',
              bottom: geo.bottom + 'px',
              maxHeight: geo.maxHeight + 'px',
            },
            onKeyDown: onPanelKeyDown,
          },
          h(
            'div',
            { className: 'rs-head' },
            h('span', { className: 'rs-head__title' }, t('head.title')),
            h('span', { className: 'rs-head__count', role: 'status', 'aria-live': 'polite' }, searching
              ? (view.shown < view.total
                ? t('head.matchesOf', { shown: view.shown, count: view.total })
                : t('head.matches', { count: view.total }))
              : (view.shown < view.total
                ? t('head.countOf', { shown: view.shown, count: view.total })
                : t('head.count', { count: view.total }))),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-iconbtn rs-head__settings',
                'data-settings-toggle': 'true',
                'data-open': settingsOpen ? 'true' : 'false',
                'data-filtered': filtersApplied ? 'true' : 'false',
                'aria-expanded': settingsOpen ? 'true' : 'false',
                // Only while the block exists: a dangling IDREF points at nothing.
                'aria-controls': settingsOpen ? SETTINGS_ID : undefined,
                'aria-label': settingsLabel,
                title: (filtersApplied ? t('head.settings.filtered') + ' · ' : '') + t('head.settings.hint'),
                onClick: (event) => {
                  const next = !settingsOpen;
                  focusSettingsRef.current = next && event.detail === 0;
                  setSettingsOpen(next);
                },
              },
              icon('sliders', 14),
              filtersApplied && !settingsOpen
                ? h('span', { className: 'rs-head__dot', 'aria-hidden': 'true' })
                : null,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'rs-iconbtn',
                'aria-label': t('head.close'),
                title: t('head.close'),
                onClick: () => {
                  closePanel();
                  const anchorElement = state.anchor;
                  if (anchorElement && typeof anchorElement.focus === 'function') anchorElement.focus();
                },
              },
              icon('close', 14),
            ),
          ),
          renderSearch(state, searchRef),
          // The three switches live behind the header's settings toggle: the sheet opens as
          // a picker, and the settings block costs list height only while asked.
          settingsOpen
            ? h(
              'div',
              {
                id: SETTINGS_ID,
                ref: settingsRef,
                className: 'rs-settings',
                role: 'group',
                'aria-label': t('head.settings'),
                'data-settings': 'true',
              },
              renderModes(state, focusSearch),
              renderRange(state, focusSearch),
              renderBar(state, focusSearch),
            )
            : null,
          // The warning explains the switches; without them it would point at
          // nothing, so it rides with the open settings block.
          settingsOpen && (state.persistError || (state.hydrated && !state.canPersist))
            ? h(
              'div',
              { className: 'rs-hint', role: 'status', title: state.persistError || undefined },
              t('modes.localOnly'),
            )
            : null,
          searching && rows.length > 0 ? h('div', { className: 'rs-searchhint' }, t('search.scope')) : null,
          rows.length === 0
            ? h(
              'div',
              { className: 'rs-empty' },
              searching
                ? h('div', { className: 'rs-empty__title' }, t('empty.searchTitle', { query: state.query.trim() }))
                : h('div', { className: 'rs-empty__title' }, view.total === 0 && view.all > 0 && state.maxAgeDays > 0
                  ? t('empty.rangeTitle', { days: state.maxAgeDays })
                  : t('empty.title')),
              searching
                ? h('div', { className: 'rs-empty__hint' }, state.mode === 'hide' && view.suppressed > 0
                  ? t('empty.searchHideHint')
                  : t('empty.searchHint'))
                : h('div', { className: 'rs-empty__hint' }, view.total === 0 && view.all > 0 && state.maxAgeDays > 0
                  ? t('empty.rangeHint')
                  : t('empty.hint')),
              searching
                ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'rs-empty__action',
                    onClick: () => {
                      setQuery('');
                      const input = searchRef.current;
                      if (input && typeof input.focus === 'function') input.focus({ preventScroll: true });
                    },
                  },
                  t('search.clear'),
                )
                : view.total === 0 && view.all > 0 && state.maxAgeDays > 0
                  ? h('button', { type: 'button', className: 'rs-empty__action', onClick: () => setRange(0) }, t('empty.showAll'))
                  : null,
            )
            : h(
              'div',
              { className: 'rs-list', ref: listRef, role: 'list' },
              rows.map((row, index) => renderRow(row, terms, index, activeIndex)),
            ),
          h(
            'span',
            { className: 'rs-sr', role: 'status', 'aria-live': 'polite' },
            activeRow ? t('row.active', { name: activeRow.title }) : '',
          ),
        );
        if (createPortal === null) return sheetElement;
        return createPortal(sheetElement, document.body);
      }

      /**
       * The search field. It stays at the top of the sheet: opening the sheet
       * focuses it, and a printable key anywhere in the sheet returns focus here.
       */
      function renderSearch(state, searchRef) {
        return h(
          'div',
          { className: 'rs-search', role: 'search' },
          h('span', { className: 'rs-search__icon', 'aria-hidden': 'true' }, icon('search', 14)),
          h('input', {
            ref: searchRef,
            className: 'rs-search__input',
            type: 'search',
            value: state.query,
            placeholder: t('search.placeholder'),
            'aria-label': t('search.label'),
            autoComplete: 'off',
            autoCorrect: 'off',
            autoCapitalize: 'off',
            enterKeyHint: 'search',
            spellCheck: false,
            onChange: (event) => setQuery(event.target.value),
          }),
          state.query.trim() === ''
            ? null
            : h(
              'button',
              {
                type: 'button',
                className: 'rs-search__clear',
                'aria-label': t('search.clear'),
                title: t('search.clear'),
                onClick: () => {
                  setQuery('');
                  const input = searchRef.current;
                  if (input && typeof input.focus === 'function') input.focus({ preventScroll: true });
                },
              },
              icon('close', 12),
            ),
        );
      }

      function renderModes(state, focusSearch) {
        return h(
          'div',
          { className: 'rs-modes' },
          h('span', { className: 'rs-modes__label' }, t('modes.label')),
          h(
            'div',
            { className: 'rs-seg', role: 'group', 'aria-label': t('modes.label') },
            MODES.map(mode => h(
              'button',
              {
                key: mode,
                type: 'button',
                className: 'rs-seg__btn',
                'data-active': state.mode === mode ? 'true' : 'false',
                'aria-pressed': state.mode === mode ? 'true' : 'false',
                title: t('modes.' + mode + '.hint'),
                onClick: (event) => {
                  setMode(mode);
                  // A mouse user keeps typing; keyboard activation keeps focus
                  // on the switch so its keys stay usable.
                  if (event.detail > 0) focusSearch();
                },
              },
              t('modes.' + mode),
            )),
          ),
        );
      }

      /** The `范围` switch: one segment per accepted day window. */
      function renderRange(state, focusSearch) {
        return h(
          'div',
          { className: 'rs-modes' },
          h('span', { className: 'rs-modes__label' }, t('range.label')),
          h(
            'div',
            { className: 'rs-seg', role: 'group', 'aria-label': t('range.label') },
            AGE_WINDOWS.map(days => h(
              'button',
              {
                key: String(days),
                type: 'button',
                className: 'rs-seg__btn',
                'data-active': state.maxAgeDays === days ? 'true' : 'false',
                'aria-pressed': state.maxAgeDays === days ? 'true' : 'false',
                title: t('range.' + days + '.hint'),
                onClick: (event) => {
                  setRange(days);
                  if (event.detail > 0) focusSearch();
                },
              },
              t('range.' + days),
            )),
          ),
        );
      }

      /** The `进行中栏` switch: keep a live strip of working sessions at the bottom. */
      function renderBar(state, focusSearch) {
        return h(
          'div',
          { className: 'rs-modes' },
          h('span', { className: 'rs-modes__label' }, t('bar.switch')),
          h(
            'div',
            { className: 'rs-seg', role: 'group', 'aria-label': t('bar.switch') },
            [false, true].map(on => h(
              'button',
              {
                key: on ? 'on' : 'off',
                type: 'button',
                className: 'rs-seg__btn',
                'data-active': state.bar === on ? 'true' : 'false',
                'aria-pressed': state.bar === on ? 'true' : 'false',
                title: t(on ? 'bar.on.hint' : 'bar.off.hint'),
                onClick: (event) => {
                  setBar(on);
                  if (event.detail > 0) focusSearch();
                },
              },
              t(on ? 'bar.on' : 'bar.off'),
            )),
          ),
        );
      }

      /** One row: twisty (parents only) + the row button + the actions menu. */
      function renderRow(row, terms, index, activeIndex) {
        const menus = ctx.get('contextMenus', false);
        const menuAvailable = menus !== undefined && typeof menus.open === 'function';
        return h(
          'div',
          {
            key: row.key,
            className: 'rs-rowwrap',
            role: 'listitem',
            'data-row-index': String(index),
            'data-active': index === activeIndex ? 'true' : 'false',
            'data-ancestor': row.ancestor ? 'true' : 'false',
            style: row.depth > 0 ? { paddingLeft: Math.min(row.depth, MAX_DEPTH) * 12 + 'px' } : undefined,
          },
          row.hasChildren
            ? h(
              'button',
              {
                type: 'button',
                className: 'rs-twisty',
                'aria-expanded': row.expanded ? 'true' : 'false',
                'aria-label': t(row.expanded ? 'row.collapse' : 'row.expand', { name: row.title }),
                title: t(row.expanded ? 'row.collapse' : 'row.expand', { name: row.title }),
                onClick: (event) => {
                  event.stopPropagation();
                  toggleExpand(row.id);
                },
              },
              icon(row.expanded ? 'chevronDown' : 'chevronRight', 14),
            )
            : h('span', { className: 'rs-twisty__spacer', 'aria-hidden': 'true' }),
          h(
            'button',
            {
              type: 'button',
              className: 'rs-row',
              'data-row-id': row.id,
              'data-current': row.current ? 'true' : 'false',
              'data-subagent': row.subagent ? 'true' : 'false',
              'aria-current': row.current ? 'true' : undefined,
              title: row.title,
              onClick: () => pickRow(row),
            },
            h(
              'span',
              { className: 'rs-row__dot' },
              row.state === 'idle' ? null : h('span', { className: 'rs-dot', 'data-state': row.state, 'aria-hidden': 'true' }),
              h('span', { className: 'rs-sr' }, row.stateLabel),
            ),
            h(
              'span',
              { className: 'rs-row__body' },
              h('span', { className: 'rs-row__title' }, markedText(row.title, terms)),
              h(
                'span',
                { className: 'rs-row__meta' },
                row.bubbled
                  ? h('span', { className: 'rs-row__sub', title: t('row.bubbled'), 'aria-hidden': 'true' }, icon('branch', 11))
                  : null,
                row.childRunning ? h('span', { className: 'rs-row__busy', 'aria-hidden': 'true' }) : null,
                h('span', null, markedText(row.meta, terms)),
              ),
            ),
          ),
          menuAvailable
            ? h(
              'button',
              {
                type: 'button',
                className: 'rs-rowmenu',
                'aria-label': t('row.menu'),
                title: t('row.menu'),
                onClick: (event) => {
                  event.stopPropagation();
                  openRowMenu(row.id, row.menuTitle, event.currentTarget);
                },
              },
              icon('ellipsis', 14),
            )
            : null,
        );
      }

      /* ---- registration ------------------------------------------------ */

      ctx.effect(function insertStyles() {
        const existing = document.getElementById('dsh-recent-sessions-styles');
        const style = existing || document.createElement('style');
        style.id = 'dsh-recent-sessions-styles';
        style.setAttribute('data-plugin', 'dsh-recent-sessions');
        style.textContent = CSS;
        if (!existing) document.head.appendChild(style);
        return function removeStyles() {
          style.remove();
        };
      }, 'recent-sessions: styles');

      ctx.effect(function loadConfig() {
        let cancelled = false;
        const stored = readStoredMode();
        const storedRange = readStoredRange();
        const storedBar = readStoredBar();
        fetch(CONFIG_URL, { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then(response => (response.ok ? response.json() : null))
          .then((payload) => {
            if (cancelled || !payload || typeof payload !== 'object') return;
            const config = {
              subagentMode: MODES.includes(payload.subagentMode) ? payload.subagentMode : DEFAULTS.subagentMode,
              maxItems: typeof payload.maxItems === 'number' ? payload.maxItems : DEFAULTS.maxItems,
              maxAgeDays: AGE_WINDOWS.includes(payload.maxAgeDays) ? payload.maxAgeDays : DEFAULTS.maxAgeDays,
              panelOverhang: typeof payload.panelOverhang === 'number' ? payload.panelOverhang : DEFAULTS.panelOverhang,
              closeOnPick: typeof payload.closeOnPick === 'boolean' ? payload.closeOnPick : DEFAULTS.closeOnPick,
              showWorkspace: typeof payload.showWorkspace === 'boolean' ? payload.showWorkspace : DEFAULTS.showWorkspace,
              defaultCollapsed: typeof payload.defaultCollapsed === 'boolean' ? payload.defaultCollapsed : DEFAULTS.defaultCollapsed,
              activityBar: typeof payload.activityBar === 'boolean' ? payload.activityBar : DEFAULTS.activityBar,
              refreshMs: typeof payload.refreshMs === 'number' ? payload.refreshMs : DEFAULTS.refreshMs,
            };
            const mode = stored !== undefined ? stored : config.subagentMode;
            const maxAgeDays = storedRange !== undefined ? storedRange : config.maxAgeDays;
            const bar = storedBar !== undefined ? storedBar : config.activityBar;
            panel.update((state) => {
              if (state.hydrated) return state;
              return {
                ...state,
                hydrated: true,
                config,
                mode,
                maxAgeDays,
                bar: state.barTouched ? state.bar : bar,
                canPersist: payload.canPersist === true,
                open: config.defaultCollapsed === false ? true : state.open,
              };
            });
          })
          .catch(() => {
            if (cancelled) return;
            const mode = stored !== undefined ? stored : DEFAULTS.subagentMode;
            const maxAgeDays = storedRange !== undefined ? storedRange : DEFAULTS.maxAgeDays;
            const bar = storedBar !== undefined ? storedBar : DEFAULTS.activityBar;
            panel.update(state => (state.hydrated
              ? state
              : { ...state, hydrated: true, mode, maxAgeDays, bar: state.barTouched ? state.bar : bar }));
          });
        return function disposeConfig() { cancelled = true; };
      }, 'recent-sessions: config');

      ctx.slots.inject('sidebar.footer.action', function () {
        return ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'recent-sessions.entry',
          order: 5,
        }, EntryRow);
      });

      ctx.slots.inject('shell.overlay', function () {
        return ctx.slots.register({
          name: 'shell.overlay',
          id: 'recent-sessions.panel',
          order: 55,
        }, Panel);
      });

      // The bottom strip is a `single` seat the frame reserves below all three
      // columns and leaves empty: its height reduces the columns, so the bar
      // never covers anything. A single seat takes no `id` or `order` (the
      // catalog lists no registration options), so name only.
      //
      // The entry exists only while the preference is on. A single seat renders
      // one occupant and a second registration shadows the first without
      // throwing, so a permanently registered (but invisible) entry could blank
      // another plugin's bottom bar; the switch must own the claim, not just
      // the paint.
      ctx.slots.inject('shell.bottom', function () {
        let disposeEntry = null;
        const sync = (state) => {
          const wanted = state.bar === true;
          if (wanted === (disposeEntry !== null)) return;
          if (!wanted) {
            disposeEntry();
            disposeEntry = null;
            return;
          }
          try {
            disposeEntry = ctx.slots.register({ name: 'shell.bottom' }, ActivityBar);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            ctx.logger?.warn?.(`[dsh-recent-sessions] bottom live bar unavailable: ${reason}`);
            // Keep the seat for this page rather than retrying on every tick.
            disposeEntry = function noLiveBar() {};
          }
        };
        sync(panel.getSnapshot());
        const unsubscribe = panel.subscribe(() => sync(panel.getSnapshot()));
        return function disposeLiveBar() {
          unsubscribe();
          if (disposeEntry !== null) {
            disposeEntry();
            disposeEntry = null;
          }
        };
      });
    }

    return {
      inject: ['slots'],
      apply,
    };
  },
});

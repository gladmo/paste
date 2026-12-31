import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { listen } from "@tauri-apps/api/event";

import { applyLanguageSetting, useT } from "../i18n";
import { THEME } from "../ui/theme";
import { packedToCss } from "../types";
import type { Clip, PanelView, Pinboard } from "../types";
import { initPanelListeners, usePanel } from "../stores/panel";
import { useSettings } from "../stores/settings";
import { CardBoundary, ClipCard } from "./ClipCard";
import { ConfirmDialog, Menu } from "./Menu";
import type { MenuItem } from "./Menu";
import { SearchBar } from "./SearchBar";
import { TabBar } from "./TabBar";

/** Configured-modifier check ("cmd" | "ctrl" | "alt" | "shift"). */
function modActive(e: KeyboardEvent, mod: string): boolean {
  switch (mod) {
    case "ctrl":
      return e.ctrlKey;
    case "alt":
      return e.altKey;
    case "shift":
      return e.shiftKey;
    case "cmd":
    default:
      return e.metaKey;
  }
}

const MOD_KEY_NAMES: Record<string, string[]> = {
  cmd: ["Meta", "MetaLeft", "MetaRight"],
  ctrl: ["Control", "ControlLeft", "ControlRight"],
  alt: ["Alt", "AltLeft", "AltRight"],
  shift: ["Shift", "ShiftLeft", "ShiftRight"],
};

// NOTE: closing/pasting actions must never be gated behind a webview
// setTimeout (e.g. a 160ms "fade then act" chain). A hidden WKWebView
// suspends script timers, so the delayed action silently never runs and a
// latch guarding it stays stuck until the next app launch. The fade-out is
// driven by Rust instead: paste_clip / hide_overlay emit overlay:hide (the
// panel store sets anim 0) and hide the panel after the transition.

function EmptyState({ view, query }: { view: PanelView; query: string }) {
  const t = useT();
  const label = query.trim()
    ? t("general.nothing-found")
    : view === "history"
      ? t("general.history-empty")
      : t("general.pinboard-empty");
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3 text-neutral-500">
      <svg className="h-10 w-10 opacity-40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
        <rect x="8" y="2" width="8" height="4" rx="1" />
      </svg>
      <p className="text-[13px] font-medium">{label}</p>
    </div>
  );
}

/** Selection toolbar replacing the normal toolbar while selecting. */
function SelectionBar() {
  const t = useT();
  const selected = usePanel((s) => s.selected);
  const clips = usePanel((s) => s.clips);
  const selectAll = usePanel((s) => s.selectAll);
  const clearSelection = usePanel((s) => s.clearSelection);
  const stopSelecting = usePanel((s) => s.stopSelecting);
  return (
    <div className="mb-3 flex h-[28px] shrink-0 items-center justify-center gap-3 px-7 text-[12px] font-medium text-neutral-200">
      <span className="text-neutral-400">{t("general.select-items")}</span>
      {selected.length > 0 && (
        <span className="rounded-full bg-[rgba(10,132,255,0.22)] px-2 py-0.5 text-[11px] font-semibold text-[#7cb8ff]">
          {t("general.selected-format", selected.length)}
        </span>
      )}
      <span className="h-4 w-px bg-[rgba(255,255,255,0.14)]" />
      <button type="button" onClick={selectAll} className="cursor-pointer text-neutral-300 hover:text-white">
        {t("general.action.select-all")}
      </button>
      <button
        type="button"
        onClick={clearSelection}
        disabled={!selected.length}
        className="cursor-pointer text-neutral-300 hover:text-white disabled:opacity-40"
      >
        {t("general.action.deselect-all")}
      </button>
      <span className="h-4 w-px bg-[rgba(255,255,255,0.14)]" />
      <span className="text-[11px] text-neutral-500">
        {clips.length} {t("general.clipboard-history").toLowerCase()}
      </span>
      <button
        type="button"
        onClick={stopSelecting}
        className="cursor-pointer rounded-full bg-[rgba(255,255,255,0.1)] px-3 py-0.5 text-neutral-100 hover:bg-[rgba(255,255,255,0.16)]"
      >
        {t("general.action.done")}
      </button>
    </div>
  );
}

export function Overlay() {
  const t = useT();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [canScroll, setCanScroll] = useState({ left: false, right: false });
  // Windowed rendering: cards are a fixed pitch (width + gap), so only the
  // slice around the scroll viewport is mounted; the full-width track keeps
  // the scrollbar honest. History can hold thousands of clips.
  const CARD_PITCH = THEME.card.width + THEME.card.gap;
  const CARD_OVERSCAN = 5;
  const [cardRange, setCardRange] = useState({ start: 0, end: 12 });
  const updateCardRange = useCallback((el: HTMLElement) => {
    const n = usePanel.getState().clips.length;
    const start = Math.max(
      0,
      Math.floor((el.scrollLeft - THEME.panel.stripPaddingX) / CARD_PITCH) - CARD_OVERSCAN,
    );
    const end = Math.min(
      n,
      Math.ceil((el.scrollLeft + el.clientWidth - THEME.panel.stripPaddingX) / CARD_PITCH) +
        CARD_OVERSCAN,
    );
    setCardRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  const anim = usePanel((s) => s.anim);
  const query = usePanel((s) => s.query);
  const view = usePanel((s) => s.view);
  const boardId = usePanel((s) => s.boardId);
  const clips = usePanel((s) => s.clips);
  const boards = usePanel((s) => s.boards);
  const active = usePanel((s) => s.active);
  const metaDown = usePanel((s) => s.metaDown);
  const selecting = usePanel((s) => s.selecting);
  const selected = usePanel((s) => s.selected);
  const setActive = usePanel((s) => s.setActive);
  const setMetaDown = usePanel((s) => s.setMetaDown);

  const [clipMenu, setClipMenu] = useState<{ x: number; y: number; clip: Clip } | null>(null);
  const [toolbarMenu, setToolbarMenu] = useState<{ x: number; y: number } | null>(null);
  const [confirmDeleteSelected, setConfirmDeleteSelected] = useState(false);
  const [confirmErase, setConfirmErase] = useState(false);

  const visible = clips;
  // Window actually mounted this frame: the scroll window ∪ the active
  // card's neighbourhood (keyboard navigation must find its card in the DOM).
  //
  // These are TWO ranges mounted side by side, never the span between them.
  // The old math took min(start)…max(end) of the pair, which with the
  // active card at index 0 (the default after every refresh) and the shelf
  // scrolled right turned a 16-card scroll window into 118 mounted cards —
  // the blank stretch in between included. That is what flooded the panel
  // with full-size images (121 cards / 197 MB measured, repro test 1A).
  // Both windows are clamped to the list: a search shrinks the list while
  // the scroller still holds the previous scrollLeft for a frame.
  const n = visible.length;
  const scrollStart = Math.min(cardRange.start, n);
  const scrollEnd = Math.min(cardRange.end, n);
  const activeStart = Math.max(0, active - 1);
  const activeEnd = Math.min(n, active + 2);
  const renderStart = Math.min(scrollStart, activeStart);
  const renderEnd = Math.max(scrollEnd, activeEnd);
  // Indices to mount: exactly the scroll window plus the active window,
  // with the blank stretch between them (if any) left unmounted.
  const mountedIndices: number[] = [];
  for (let i = renderStart; i < renderEnd; i++) {
    const inScrollWindow = i >= scrollStart && i < scrollEnd;
    const inActiveWindow = i >= activeStart && i < activeEnd;
    if (inScrollWindow || inActiveWindow) mountedIndices.push(i);
  }

  // ---- data refresh -------------------------------------------------------
  useEffect(() => {
    void usePanel.getState().refreshBoards();
    void useSettings
      .getState()
      .load()
      .then(() => applyLanguageSetting(useSettings.getState().settings.language));
    const off = listen("settings:updated", () =>
      void useSettings
        .getState()
        .load()
        .then(() => applyLanguageSetting(useSettings.getState().settings.language)),
    );
    return () => {
      off.then((fn) => fn());
    };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => void usePanel.getState().refresh(), 120);
    return () => clearTimeout(timer);
  }, [query, view, boardId]);
  useEffect(() => initPanelListeners(), []);

  // A new result list is a new shelf: send the scroller back to the start
  // before the windowed range is recomputed from it. Otherwise the stale
  // scrollLeft of the previous (longer) list leaks into the first render of
  // the new one — see `renderStart` above.
  const listKey = `${view}:${boardId ?? ""}:${query}`;
  useEffect(() => {
    if (listRef.current) listRef.current.scrollLeft = 0;
    setCardRange({ start: 0, end: 12 });
    updateCardRange(listRef.current ?? document.createElement("div"));
  }, [listKey, updateCardRange]);

  // Prepare-then-show: reset state and (re)load data while the panel is
  // still hidden, tell Rust to reveal it, and only then fade in — the user
  // never sees the previous summon's content flash before the animation.
  //
  // Summon generations: every overlay:show runs the synchronous reset
  // immediately and bumps the generation; a prepare still awaiting slow data
  // is superseded (its late overlay_ready is dropped) instead of dropping
  // the NEW summon — the old single-flight guard once swallowed a
  // re-summon's scroll/state reset whenever the previous data load hung
  // around, so the panel reopened at the previous scroll position.
  const summonGen = useRef(0);
  const resetForSummon = useCallback(() => {
    usePanel.setState({
      query: "",
      searchOpen: false,
      view: "history",
      boardId: null,
      active: 0,
      metaDown: false,
      selecting: false,
      selected: [],
      anim: 0,
    });
    if (listRef.current) listRef.current.scrollLeft = 0;
  }, []);
  const prepareAndShow = useCallback(
    async () => {
      const gen = ++summonGen.current;
      resetForSummon();
      // overlay_ready must ALWAYS be sent: the panel is only revealed by it
      // (or the 250ms Rust fallback, which shows an empty panel). If a data
      // load hangs — wedged mutex, stuck IPC — reveal anyway with whatever
      // state we have and leave a trace, instead of a silent blank panel
      // forever.
      const DATA_TIMEOUT = 2000;
      let timedOut = false;
      await Promise.race([
        Promise.all([usePanel.getState().refresh(), usePanel.getState().refreshBoards()]),
        new Promise<void>((resolve) => {
          setTimeout(() => {
            timedOut = true;
            resolve();
          }, DATA_TIMEOUT);
        }),
      ]);
      if (timedOut) {
        void invoke("debug_log", {
          line: `[web] prepare: data load exceeded ${DATA_TIMEOUT}ms, revealing anyway (clips=${usePanel.getState().clips.length})`,
        }).catch(() => {});
      }
      if (gen !== summonGen.current) {
        // A newer summon superseded this one; it sends its own overlay_ready.
        return;
      }
      // Rust reveals the panel here and answers with `overlay:revealed`,
      // which starts the fade-in — no guessing when the window is visible.
      // Reset the scroll again now that the refreshed data has rendered:
      // the synchronous reset in resetForSummon runs while the webview is
      // still hidden, and WKWebView does not reliably commit scroll offsets
      // laid out in that state — the panel used to reopen at the previous
      // summon's position.
      if (listRef.current) listRef.current.scrollLeft = 0;
      await invoke("overlay_ready").catch(() => {});
    },
    [resetForSummon],
  );

  // Dev freshness: the hidden panel's WebView misses vite HMR updates, so
  // reload shortly after the panel hides (page still live then; the load
  // finishes while hidden). Summons are instant — the page is preloaded —
  // and code is fresh from the previous hide. Canceled on re-summon.
  const devReloadTimer = useRef<number | null>(null);
  useEffect(() => {
    const cancelDevReload = () => {
      if (devReloadTimer.current !== null) {
        window.clearTimeout(devReloadTimer.current);
        devReloadTimer.current = null;
      }
    };
    const off = listen("overlay:show", () => {
      cancelDevReload();
      // Synchronous, unconditional reset — even if a previous prepare is
      // still awaiting slow data, the panel must open scrolled to the
      // leftmost card with a clean state (the async prepare supersedes it).
      resetForSummon();
      void prepareAndShow();
    });
    const offHide = listen("overlay:hide", () => {
      if (!import.meta.env.DEV) return;
      cancelDevReload();
      devReloadTimer.current = window.setTimeout(() => {
        devReloadTimer.current = null;
        window.location.reload();
      }, 400);
    });
    const offRevealed = listen("overlay:revealed", () => {
      // Belt-and-suspenders: force the newest (leftmost) card into view on
      // reveal, in case any scroll offset survived the hidden-state reset.
      requestAnimationFrame(() => {
        if (listRef.current) listRef.current.scrollLeft = 0;
        requestAnimationFrame(() => usePanel.setState({ anim: 1 }));
      });
    });
    const offErase = listen("menu:erase-history", () => {
      setConfirmErase(true);
    });
    // Run once per page load. Completes a show whose event raced the page
    // load (or the dev reload): Rust keeps the show pending until
    // `overlay_ready`, which is idempotent. When nothing is pending this
    // only pre-warms the data for the first summon.
    void prepareAndShow();
    return () => {
      cancelDevReload();
      off.then((fn) => fn());
      offHide.then((fn) => fn());
      offRevealed.then((fn) => fn());
      offErase.then((fn) => fn());
    };
  }, [prepareAndShow, resetForSummon]);

  // Keep the active card in view.
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  // Track scroll arrow availability + the rendered card window.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const update = () => {
      setCanScroll({
        left: el.scrollLeft > 8,
        right: el.scrollLeft + el.clientWidth < el.scrollWidth - 8,
      });
      updateCardRange(el);
    };
    update();
    el.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      el.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [visible.length, updateCardRange]);

  // The configured quick-paste modifier drives the number badges.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = useSettings.getState().settings.quickPasteModifier;
      const names = MOD_KEY_NAMES[mod] ?? MOD_KEY_NAMES.cmd;
      if (names.includes(e.key)) {
        setMetaDown(e.type === "keydown");
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
    };
  }, [setMetaDown]);

  // Close floating menus on outside interaction / blur.
  useEffect(() => {
    const close = () => {
      setClipMenu(null);
      setToolbarMenu(null);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
    };
  }, []);

  const pasteClip = useCallback((id: number, plain = false) => {
    // Invoke directly — no fade-out delay. paste_clip plays the animation
    // itself (overlay:hide → anim 0 → Rust hides after the transition), and
    // a timer-gated invoke would be lost whenever the webview's timers are
    // suspended by a racing panel hide.
    invoke("paste_clip", { id, plain }).catch((err) => {
      // paste_clip failures used to vanish (no .catch) — surface them to
      // /tmp/paste.log via the debug bridge so they are diagnosable.
      void invoke("debug_log", { line: `paste_clip error: ${err}` }).catch(() => {});
    });
  }, []);

  const switchViewDelta = useCallback(
    (delta: 1 | -1) => {
      const order: Array<{ view: PanelView; boardId: number | null }> = [
        { view: "history", boardId: null },
        { view: "pinned", boardId: null },
        ...boards
          .filter((b) => b.id !== 1)
          .map((b) => ({ view: "board" as PanelView, boardId: b.id })),
      ];
      const cur = order.findIndex(
        (o) => o.view === usePanel.getState().view && o.boardId === usePanel.getState().boardId,
      );
      const next = order[Math.max(0, Math.min(order.length - 1, cur + delta))];
      if (next) usePanel.getState().setView(next.view, next.boardId);
    },
    [boards],
  );

  // Global next/previous pinboard shortcuts and tray "Manage Pinboards".
  useEffect(() => {
    const offCycle = listen<number>("panel:cycle", (e) => switchViewDelta(e.payload >= 1 ? 1 : -1));
    const offManage = listen("panel:manage-pinboards", () => {
      usePanel.getState().setView("pinned");
    });
    return () => {
      offCycle.then((fn) => fn());
      offManage.then((fn) => fn());
    };
  }, [switchViewDelta]);

  // ---- keyboard -----------------------------------------------------------
  const quickMod = (e: KeyboardEvent) =>
    modActive(e, useSettings.getState().settings.quickPasteModifier);
  const plainMod = (e: KeyboardEvent) =>
    modActive(e, useSettings.getState().settings.plainTextModifier);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const state = usePanel.getState();
      // An input method owns the keyboard while it is composing: the
      // keystrokes are pinyin/romanisation, not commands. Acting on them
      // typed raw letters into the query, and Enter — the key that
      // commits a candidate — pasted the active clip and closed the
      // panel. Composition keydowns carry `isComposing` (keyCode 229 in
      // older WebKit); leave every one of them to the input.
      if (e.isComposing || e.keyCode === 229) return;
      // Keys that belong to the search field while the user is typing in
      // it: arrows move the caret, Enter is what an input method sends to
      // COMMIT a candidate (must not paste), Escape clears the query.
      const inSearchField = document.activeElement === inputRef.current && state.query.length > 0;
      if (inSearchField && (e.key === "Enter" || e.key.startsWith("Arrow"))) return;
      if (e.key === "Escape") {
        if (clipMenu) {
          setClipMenu(null);
        } else if (state.selecting) {
          state.stopSelecting();
        } else if (state.query) {
          state.setQuery("");
        } else if (state.searchOpen) {
          state.setSearchOpen(false);
        } else {
          // Rust's animated hide drives the fade (overlay:hide → anim 0).
          void invoke("hide_overlay").catch(() => {});
        }
      } else if ((e.key === "Backspace" || e.key === "Delete") && state.selecting && state.selected.length) {
        e.preventDefault();
        setConfirmDeleteSelected(true);
      } else if (e.key >= "1" && e.key <= "9" && quickMod(e)) {
        e.preventDefault();
        const idx = Number(e.key) - 1;
        const clip = state.clips[idx];
        if (clip) pasteClip(clip.id, plainMod(e));
      } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // Type-to-search. The search input is focused on summon (see the
        // focus effect below), so this branch only runs when focus was lost
        // (e.g. the user clicked a card). Focus the field and let the
        // browser deliver THIS keystroke to it — do not write `e.key` into
        // the store: that bypassed the input, which left an input method
        // with no text target, so its candidate window never opened and the
        // raw latin letters landed in the query instead.
        if (document.activeElement !== inputRef.current) {
          inputRef.current?.focus();
        }
      } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        if (e.altKey && e.metaKey) {
          e.preventDefault();
          switchViewDelta(1);
        } else {
          e.preventDefault();
          setActive(Math.min(state.active + 1, Math.max(state.clips.length - 1, 0)));
        }
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        if (e.altKey && e.metaKey) {
          e.preventDefault();
          switchViewDelta(-1);
        } else {
          e.preventDefault();
          setActive(Math.max(state.active - 1, 0));
        }
      } else if (e.key === "Enter") {
        const clip = state.clips[state.active];
        if (clip) pasteClip(clip.id, plainMod(e));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clipMenu, pasteClip, setActive, switchViewDelta]);

  // ---- clip context menu ---------------------------------------------------
  const clipMenuItems = useMemo(() => {
    if (!clipMenu) return [];
    const clip = clipMenu.clip;
    const boardsForSub: Pinboard[] = boards.filter((b) => b.id !== 1);
    const many = selected.length > 1 && selected.includes(clip.id);
    const items = [
      { key: "paste", label: t("general.action.paste"), onClick: () => pasteClip(clip.id) },
      {
        key: "paste-plain",
        label: t("general.action.paste-as-plain-text"),
        onClick: () => pasteClip(clip.id, true),
      },
      { key: "sep1", separator: true, label: "" },
      {
        key: "copy",
        label: t("general.action.copy"),
        onClick: () => void invoke("copy_clip", { id: clip.id }).catch(console.error),
      },
      {
        key: "copy-plain",
        label: t("general.action.copy-as-plain-text"),
        onClick: () => void invoke("copy_clip", { id: clip.id, plain: true }).catch(console.error),
      },
      ...(clip.contentType === "link"
        ? [
            {
              key: "open",
              label: t("replica.menu.open-link"),
              onClick: () => openUrl(clip.content).catch(console.error),
            },
          ]
        : []),
      ...(clip.contentType === "file"
        ? [
            {
              key: "reveal",
              label: t("preview.reveal-in-finder.title"),
              onClick: () => void invoke("reveal_in_finder", { path: clip.content }).catch(console.error),
            },
          ]
        : []),
      { key: "sep2", separator: true, label: "" },
      {
        key: "preview",
        label: t("general.action.preview"),
        onClick: () => void invoke("open_preview", { id: clip.id }).catch(console.error),
      },
      {
        key: "pin",
        label: clip.pinned ? t("general.action.unpin") : t("general.action.pin"),
        onClick: () => void invoke("toggle_pin", { id: clip.id }).catch(console.error),
      },
      {
        key: "pinboard",
        label: t("general.action.select-pinboard"),
        submenu: boardsForSub.map((b) => ({
          key: `board-${b.id}`,
          label: b.name,
          swatch: packedToCss(b.color),
          onClick: () =>
            void invoke("move_clip_to_pinboard", { id: clip.id, pinboardId: b.id }).catch(console.error),
        })),
      },
      { key: "sep3", separator: true, label: "" },
      {
        key: "select",
        label: t("general.action.select"),
        onClick: () => {
          usePanel.getState().startSelecting();
          usePanel.getState().toggleSelected(clip.id);
        },
      },
      { key: "select-all", label: t("general.action.select-all"), onClick: () => usePanel.getState().selectAll() },
      { key: "sep4", separator: true, label: "" },
      {
        key: "delete",
        label: many
          ? `${t("general.action.delete")} (${selected.length})`
          : t("general.action.delete"),
        danger: true,
        onClick: () => {
          if (many) {
            setConfirmDeleteSelected(true);
          } else {
            void invoke("delete_clip", { id: clip.id }).catch(console.error);
          }
        },
      },
    ];
    return items;
  }, [clipMenu, boards, selected, pasteClip, t]);

  const scrollBy = (dir: 1 | -1) => {
    listRef.current?.scrollBy({ left: dir * 500, behavior: "smooth" });
  };

  // Vertical wheel scrolls the card shelf horizontally (paste-ui.html).
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const onWheel = (evt: WheelEvent) => {
      if (Math.abs(evt.deltaY) > Math.abs(evt.deltaX)) {
        evt.preventDefault();
        el.scrollLeft += evt.deltaY;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [visible.length]);

  return (
    <div
      className={`relative flex h-full flex-col overflow-hidden transition-all duration-150 ease-out ${
        anim ? "translate-y-0 opacity-100" : "translate-y-4 opacity-0"
      }`}
      style={{
        backgroundColor: THEME.panel.background,
        borderTop: THEME.panel.borderTop,
        paddingTop: THEME.panel.paddingTop,
        paddingBottom: THEME.panel.paddingBottom,
      }}
    >
      {selecting ? (
        <SelectionBar />
      ) : (
        <div
          className="relative mb-3 flex shrink-0 items-center justify-center px-7"
          style={{ height: THEME.panel.headerHeight, gap: THEME.toolbar.gap }}
          onContextMenu={(e) => {
            // Panel-level menu: Erase History (tray menu lands in P5).
            e.preventDefault();
            setToolbarMenu({ x: e.clientX, y: e.clientY });
          }}
        >
          <SearchBar focusRef={inputRef} />
          <TabBar />

          {/* "⋯" panel menu button (far right, measured 22.5pt margin) */}
          <button
            type="button"
            aria-label={t("replica.menu.more")}
            title={t("replica.menu.more")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setToolbarMenu({ x: r.left - 180, y: r.bottom + 6 });
            }}
            className="absolute top-1/2 flex -translate-y-1/2 cursor-pointer items-center justify-center rounded-md p-1 text-neutral-400 transition-colors hover:bg-[rgba(255,255,255,0.05)] hover:text-white"
            style={{ right: THEME.toolbar.dotsRight }}
          >
            <svg width="16" height="4" viewBox="0 0 16 4" fill="currentColor">
              <circle cx="2" cy="2" r="1.6" />
              <circle cx="8" cy="2" r="1.6" />
              <circle cx="14" cy="2" r="1.6" />
            </svg>
          </button>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        {visible.length === 0 ? (
          <EmptyState view={view} query={query} />
        ) : (
          <>
            <div
              ref={listRef}
              className="custom-scrollbar group/strip h-full overflow-x-auto overflow-y-hidden"
              onScroll={(e) => {
                const el = e.currentTarget;
                setCanScroll({
                  left: el.scrollLeft > 8,
                  right: el.scrollLeft + el.clientWidth < el.scrollWidth - 8,
                });
                updateCardRange(el);
              }}
            >
              {/* full-width virtual track; cards are absolutely placed */}
              <div
                className="relative h-full"
                style={{
                  width:
                    visible.length > 0
                      ? THEME.panel.stripPaddingX * 2 +
                        visible.length * CARD_PITCH -
                        THEME.card.gap
                      : 0,
                }}
              >
                {mountedIndices.map((i) => {
                  const clip = visible[i];
                  return (
                      <div
                        key={clip.id}
                        style={{
                          position: "absolute",
                          left: THEME.panel.stripPaddingX + i * CARD_PITCH,
                          top: THEME.panel.stripPaddingY,
                        }}
                      >
                        <CardBoundary index={i}>
                          <ClipCard
                            clip={clip}
                            index={i}
                            isActive={i === active}
                            showIndex
                            metaDown={metaDown}
                            selecting={selecting}
                            selected={selected.includes(clip.id)}
                            handlers={{
                              onActivate: () => setActive(i),
                              onOpen: () => pasteClip(clip.id),
                              onContext: (e) => {
                                e.preventDefault();
                                if (!selecting) setActive(i);
                                setClipMenu({ x: e.clientX, y: e.clientY, clip });
                              },
                              onTogglePin: () =>
                                void invoke("toggle_pin", { id: clip.id }).catch(console.error),
                              onSelectionClick: () => usePanel.getState().toggleSelected(clip.id),
                            }}
                          />
                        </CardBoundary>
                      </div>
                    );
                  })}
              </div>
            </div>

            {/* edge scroll arrows */}
            {canScroll.left && (
              <button
                type="button"
                aria-label="scroll left"
                onClick={() => scrollBy(-1)}
                className="absolute left-1 top-1/2 z-10 flex h-10 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md bg-[rgba(20,20,20,0.55)] text-white/70 opacity-0 backdrop-blur transition-opacity hover:text-white group-hover/strip:opacity-100"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m15 18-6-6 6-6" />
                </svg>
              </button>
            )}
            {canScroll.right && (
              <button
                type="button"
                aria-label="scroll right"
                onClick={() => scrollBy(1)}
                className="absolute right-1 top-1/2 z-10 flex h-10 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md bg-[rgba(20,20,20,0.55)] text-white/70 opacity-0 backdrop-blur transition-opacity hover:text-white group-hover/strip:opacity-100"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </button>
            )}
          </>
        )}
      </div>

      {/* clip context menu */}
      {clipMenu && (
        <Menu x={clipMenu.x} y={clipMenu.y} items={clipMenuItems} onClose={() => setClipMenu(null)} />
      )}

      {/* toolbar context menu (create item / erase history) */}
      {toolbarMenu && (
        <Menu
          x={toolbarMenu.x}
          y={toolbarMenu.y}
          items={
            [
              {
                key: "create",
                label: t("general.new-text-item"),
                onClick: () => void invoke("open_create").catch(console.error),
              },
              {
                key: "manage",
                label: t("general.action.manage-pinboards"),
                onClick: () => usePanel.getState().setView("pinned"),
              },
              { key: "sep", separator: true, label: "" },
              {
                key: "erase",
                label: `${t("general.action.erase-history")}…`,
                danger: true,
                onClick: () => setConfirmErase(true),
              },
              {
                key: "settings",
                label: `${t("general.settings")}…`,
                onClick: () => void invoke("open_settings").catch(console.error),
              },
            ] satisfies MenuItem[]
          }
          onClose={() => setToolbarMenu(null)}
        />
      )}

      {/* delete selected confirmation */}
      {confirmDeleteSelected && (
        <ConfirmDialog
          title={t("alert.delete-selected-items.title")}
          confirmLabel={`${t("general.action.delete")} (${selected.length})`}
          cancelLabel={t("general.action.cancel")}
          danger
          onConfirm={async () => {
            setConfirmDeleteSelected(false);
            await invoke("delete_clips", { ids: usePanel.getState().selected }).catch(console.error);
            usePanel.getState().stopSelecting();
          }}
          onCancel={() => setConfirmDeleteSelected(false)}
        />
      )}

      {/* erase history confirmation (reachable from the toolbar context
          menu until the tray menu lands in P5) */}
      {confirmErase && (
        <ConfirmDialog
          title={t("alert.erase-history.title")}
          text={t("alert.erase-history.text")}
          confirmLabel={t("general.action.erase")}
          cancelLabel={t("general.action.cancel")}
          danger
          onConfirm={async () => {
            setConfirmErase(false);
            await invoke("erase_history").catch(console.error);
          }}
          onCancel={() => setConfirmErase(false)}
        />
      )}
    </div>
  );
}

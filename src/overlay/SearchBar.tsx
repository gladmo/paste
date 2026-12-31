import { useEffect, useRef } from "react";

import { useT } from "../i18n";
import { THEME } from "../ui/theme";
import { usePanel } from "../stores/panel";

function MagnifierIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20.5 20.5-4.6-4.6" />
    </svg>
  );
}

/**
 * Two-state search control matching the original toolbar:
 * collapsed = bare 16pt magnifier icon; expanded = input pill (opens on
 * click, on type-to-search, or when a query is present; collapses on
 * blur/Esc with an empty query).
 */
export function SearchBar({ focusRef }: { focusRef: React.RefObject<HTMLInputElement | null> }) {
  const t = useT();
  const query = usePanel((s) => s.query);
  const setQuery = usePanel((s) => s.setQuery);
  const searchOpen = usePanel((s) => s.searchOpen);
  const setSearchOpen = usePanel((s) => s.setSearchOpen);
  const inputRef = useRef<HTMLInputElement>(null);

  const expanded = searchOpen || query.length > 0;
  // Focus when the field opens, and again whenever the panel is (re)shown
  // while no other element holds focus. The panel is a non-activating
  // NSPanel: an input method needs a real focused text element to anchor
  // its candidate window. With the collapsed state rendering no <input>
  // at all, typing on the open panel went through the global keydown
  // handler, which wrote the raw letter into the store — the IME never saw
  // a text target, so no candidate popup appeared and "nihao" replaced the
  // query with latin letters. Rendering the input always and focusing it on
  // summon gives the IME what it needs.
  const wasExpanded = useRef(false);
  const anim = usePanel((s) => s.anim);

  useEffect(() => {
    if (focusRef) focusRef.current = inputRef.current;
    if (expanded && !wasExpanded.current) {
      inputRef.current?.focus();
      // No select() here: with a non-empty query the field only opens via
      // type-to-search (Overlay sets query to the first keystroke), and
      // selecting-all would let the second keystroke overwrite that char.
    }
    wasExpanded.current = expanded;
  });

  useEffect(() => {
    if (!anim) return;
    // The panel just became visible: claim keyboard focus for search so
    // an input method can attach. Defer a frame — focus() during the reveal
    // frame is swallowed by WKWebView while the window is still ordering in.
    const id = window.setTimeout(() => {
      if (document.activeElement === document.body || document.activeElement === null) {
        inputRef.current?.focus();
      }
    }, 0);
    return () => window.clearTimeout(id);
  }, [anim]);

  return (
    <div
      className={`flex shrink-0 items-center rounded-full transition-[width] duration-150 ${
        expanded ? "gap-2 border px-3 shadow-sm" : ""
      }`}
      style={{
        width: expanded ? THEME.search.widthOpen : THEME.search.height,
        height: THEME.search.height,
        backgroundColor: expanded ? THEME.search.bg : "transparent",
        borderColor: "rgba(255,255,255,0.1)",
      }}
    >
      {/* Collapsed: the button IS the magnifier. Expanded: it shrinks to
          the pill's leading icon and the input beside it takes the space. */}
      <button
        type="button"
        aria-label={t("general.search")}
        title={t("general.search")}
        onClick={() => setSearchOpen(true)}
        className={`flex shrink-0 cursor-pointer items-center justify-center rounded-full text-neutral-400 transition-colors hover:bg-[rgba(255,255,255,0.05)] hover:text-white ${
          expanded ? "" : "p-1.5"
        }`}
        tabIndex={-1}
        style={{ marginRight: expanded ? 0 : 4 }}
      >
        <MagnifierIcon size={expanded ? 14 : THEME.search.iconSize} />
      </button>
      {/* ONE input for both states, always mounted: switching between two
          separate <input> elements remounted it on the first keystroke,
          which dropped focus and killed the live IME composition. */}
      <input
        ref={inputRef}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onCompositionEnd={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
        onBlur={() => {
          if (!query) setSearchOpen(false);
        }}
        placeholder={t("general.search")}
        spellCheck={false}
        aria-label={t("general.search")}
        className={`min-w-0 bg-transparent text-xs font-normal outline-none ${
          expanded ? "w-full" : "w-0"
        }`}
        style={{ color: THEME.search.text }}
        onFocus={() => setSearchOpen(true)}
      />
      {query && (
        <button
          type="button"
          aria-label={t("general.action.cancel")}
          onClick={(e) => {
            e.stopPropagation();
            setQuery("");
            inputRef.current?.focus();
          }}
          className="shrink-0 cursor-pointer"
          style={{ color: THEME.search.icon }}
        >
          <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      )}
    </div>
  );
}

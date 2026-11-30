"use client";

// A dropdown with a search box, for long lists such as the clients (2026-12-01: every client dropdown
// searches). It looks like the Select trigger (select.tsx) and opens a popover: type part of a tag or a
// name to narrow the list (an exact match first, then the ones that start with it, then the rest that
// hold it), ArrowUp and ArrowDown move, Enter picks, Escape closes. It works inside a dialog or another
// popover, as the Selects it replaces did.

import * as React from "react";
import { Check, ChevronDownIcon, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export interface SearchSelectOption {
  value: string;
  /** What the list and the trigger show (a client's tag). */
  label: string;
  /** Quieter text after the label (a client's name, its status), searched too. */
  hint?: string | null;
}

/** The Select trigger's look (select.tsx), so a search dropdown sits among them unnoticed. */
const TRIGGER =
  "flex w-fit items-center justify-between gap-2 rounded-xl border border-transparent bg-muted px-4 py-2 text-[14px] whitespace-nowrap transition-[color,background-color,box-shadow,border-color] outline-none focus-visible:bg-card focus-visible:border-primary/50 focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 data-[placeholder]:text-muted-foreground data-[size=default]:h-11 data-[size=sm]:h-9 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground";

/** How well an option matches the search: 0 the best, -1 no match. */
function rank(o: SearchSelectOption, term: string): number {
  if (!term) return 0;
  const label = o.label.toLowerCase();
  if (label === term) return 0;
  if (label.startsWith(term)) return 1;
  if (label.includes(term)) return 2;
  if ((o.hint ?? "").toLowerCase().includes(term) || o.value.toLowerCase().includes(term)) return 3;
  return -1;
}

export function SearchSelect({
  value,
  onChange,
  options,
  noneOption,
  placeholder = "Choose",
  searchPlaceholder,
  emptyText = "No match",
  disabled = false,
  size = "default",
  className,
  ariaLabel,
  title,
  icon,
  onOpen,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SearchSelectOption[];
  /** A choice that is not an option, listed first: "No client tag", "All clients". */
  noneOption?: { value: string; label: string };
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  size?: "sm" | "default";
  className?: string;
  ariaLabel?: string;
  title?: string;
  /** Shown in the trigger before the value. */
  icon?: React.ReactNode;
  /** Called each time the list opens (a caller refreshes its list then). */
  onOpen?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [q, setQ] = React.useState("");
  const [active, setActive] = React.useState(0);
  const listRef = React.useRef<HTMLDivElement>(null);
  const listId = React.useId();

  const term = q.trim().toLowerCase();
  const items = React.useMemo<SearchSelectOption[]>(() => {
    const shown = options
      .map((o, i) => ({ o, i, r: rank(o, term) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .map((x) => x.o);
    const none = noneOption && (!term || noneOption.label.toLowerCase().includes(term)) ? [{ value: noneOption.value, label: noneOption.label }] : [];
    return [...none, ...shown];
  }, [options, noneOption, term]);

  const current = options.find((o) => o.value === value) ?? null;
  const isNone = !current && noneOption !== undefined && value === noneOption.value;
  const showPlaceholder = !current && !isNone;

  const openChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setQ("");
    const all = [...(noneOption ? [noneOption] : []), ...options];
    setActive(Math.max(0, all.findIndex((o) => o.value === value)));
    onOpen?.();
  };

  const pick = (v: string) => {
    onChange(v);
    setOpen(false);
  };

  React.useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, items]);

  const small = size === "sm";
  return (
    <Popover open={open} onOpenChange={openChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          data-size={size}
          data-placeholder={showPlaceholder ? "" : undefined}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          title={title}
          className={cn(TRIGGER, className)}
        >
          {icon}
          <span className="min-w-0 flex-1 truncate text-left">
            {current ? (
              <>
                {current.label}
                {current.hint ? <span className="text-muted-foreground"> · {current.hint}</span> : null}
              </>
            ) : isNone ? (
              noneOption?.label
            ) : (
              placeholder
            )}
          </span>
          <ChevronDownIcon className="size-4 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[max(var(--radix-popover-trigger-width),18rem)] p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => Math.min(a + 1, items.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(a - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                const o = items[active];
                if (o) pick(o.value);
              }
            }}
            placeholder={searchPlaceholder ?? `Search ${options.length} ${options.length === 1 ? "item" : "items"}`}
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-activedescendant={items[active] ? `${listId}-${active}` : undefined}
            aria-label={searchPlaceholder ?? "Search"}
            className={cn(
              "w-full rounded-lg bg-muted py-1.5 pr-2 pl-8 outline-none placeholder:text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40",
              small ? "h-8 text-xs" : "h-9 text-[13px]"
            )}
          />
        </div>
        <div ref={listRef} id={listId} role="listbox" className="mt-2 max-h-72 space-y-0.5 overflow-y-auto">
          {items.length === 0 ? (
            <p className={cn("px-2 py-2 text-muted-foreground", small ? "text-xs" : "text-[12px]")}>{emptyText}</p>
          ) : (
            items.map((o, i) => {
              const selected = o.value === value;
              const hint = o.hint ?? null;
              return (
                <button
                  key={`${i}:${o.value}`}
                  id={`${listId}-${i}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-index={i}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(o.value)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 text-left",
                    small ? "py-1 text-xs" : "py-1.5 text-[13px]",
                    i === active && "bg-muted",
                    selected && "font-medium"
                  )}
                >
                  <span className="shrink-0">{o.label}</span>
                  {hint ? <span className="min-w-0 truncate text-muted-foreground">{hint}</span> : null}
                  {selected ? <Check className="ml-auto size-3.5 shrink-0 text-primary" /> : null}
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

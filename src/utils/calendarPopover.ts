import { setIcon } from "obsidian";
import { t } from "../i18n";

declare const moment: typeof import("moment");

type Moment = ReturnType<typeof moment>;

interface CalendarPopoverOptions {
  // An element aligns the popover's right edge; a caret point aligns its left edge.
  anchor: HTMLElement | (() => { left: number; bottom: number });
  // Element whose right edge the popover's right edge meets, when that is not the anchor's.
  // With this or a caret point the height is capped to the room below, scrolling inside.
  alignTo?: HTMLElement;
  // Parent that actually hosts the popover (view body = wrot-container). Placed inside
  // the anchor it would overflow the sidebar when the button sits at the right edge.
  container: HTMLElement;
  initialDate: Moment;
  minDate?: Moment;
  // Called with the tapped day as a moment at 00:00.
  onSelect: (date: Moment) => void;
  // Cleanup, called on any close (select, outside click, Esc).
  onClose: () => void;
}

export interface CalendarPopoverHandle {
  close: () => void;
  // The popover is placed against the anchor's position at the time. Call this after
  // moving the anchor — scrolling the list under it — to place it again. Returns how far
  // the popover runs past the room below; zero or less when it fits.
  reposition: () => number;
}

const GRID_CELLS = 6 * 7; // fixed 6 weeks so the height never changes per month

export function openCalendarPopover(
  opts: CalendarPopoverOptions
): CalendarPopoverHandle {
  const { anchor, alignTo, container, initialDate, minDate, onSelect, onClose } = opts;

  let viewMonth = initialDate.clone().startOf("month");

  const popover = container.createDiv({ cls: "wrot-calendar-popover" });

  const GAP = 4;
  const EDGE = 8; // min margin from container edges; the popover's max-width leaves the same
  const positionPopover = (): number => {
    // An anchor dropped by a redraw has no box to follow; the popover stays where it was.
    if (anchor instanceof HTMLElement && !anchor.isConnected) return 0;
    const a = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor();
    const c = container.getBoundingClientRect();
    const w = popover.offsetWidth;
    const top = a.bottom - c.top + GAP;
    // On phones Obsidian's floating bars cover the bottom: by the container's padding in a native
    // sidebar, by the margin the stylesheet gives the popover in the main area.
    const covered = Math.max(
      parseFloat(getComputedStyle(container).paddingBottom),
      parseFloat(getComputedStyle(popover).marginBottom)
    );
    const limit = c.bottom - Math.max(EDGE, covered);
    if (alignTo || !(anchor instanceof HTMLElement)) {
      popover.style.maxHeight = `${Math.max(0, limit - a.bottom - GAP)}px`;
    }
    const maxLeft = c.width - w - EDGE;
    let left = "right" in a
      ? (alignTo ? alignTo.getBoundingClientRect().right : a.right) - c.left - w
      : a.left - c.left;
    if (left > maxLeft) left = maxLeft;
    if (left < EDGE) left = EDGE;
    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
    return popover.getBoundingClientRect().bottom - limit;
  };
  // Don't let clicks bubble to the anchor: its toggle handler would see "already
  // open → close", so pressing a nav arrow would close the popover.
  popover.addEventListener("click", (e) => e.stopPropagation());

  type Mode = "month" | "year";
  let mode: Mode = "month";
  const YEARS_PER_PAGE = 12; // years per page in year mode (fits the grid)

  const header = popover.createDiv({ cls: "wrot-calendar-header" });
  const prevBtn = header.createEl("button", { cls: "wrot-calendar-nav-btn" });
  setIcon(prevBtn, "chevron-left");
  const monthLabel = header.createEl("button", { cls: "wrot-calendar-month-label" });
  const nextBtn = header.createEl("button", { cls: "wrot-calendar-nav-btn" });
  setIcon(nextBtn, "chevron-right");

  const weekdaysRow = popover.createDiv({ cls: "wrot-calendar-weekdays" });
  const grid = popover.createDiv({ cls: "wrot-calendar-grid" });

  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    resize.disconnect();
    container.doc.removeEventListener("pointerdown", onOutside, true);
    container.doc.removeEventListener("keydown", onKeydown, true);
    popover.remove();
    onClose();
  };

  // Close on outside press. Captured early, so exclude inside targets to avoid
  // closing before a day cell's click lands.
  const onOutside = (e: PointerEvent) => {
    const target = e.target as Node | null;
    if (target && (popover.contains(target) || (anchor instanceof HTMLElement && anchor.contains(target)))) {
      return;
    }
    close();
  };

  const onKeydown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  const weekStart = moment.localeData().firstDayOfWeek();
  const weekdaysMin = moment.localeData().weekdaysMin(); // 7 entries, Sunday-first

  const renderWeekdays = () => {
    weekdaysRow.empty();
    for (let i = 0; i < 7; i++) {
      const dow = (weekStart + i) % 7;
      weekdaysRow.createSpan({
        cls: "wrot-calendar-weekday",
        text: weekdaysMin[dow],
      });
    }
  };

  const renderMonth = () => {
    monthLabel.setText(viewMonth.format(t("calendar.monthYearFormat")));
    weekdaysRow.show();
    grid.removeClass("wrot-calendar-grid-years");
    grid.empty();

    const today = moment();
    const monthStart = viewMonth.clone().startOf("month");
    // Days to rewind so the grid starts on the locale's first weekday.
    const lead = (monthStart.day() - weekStart + 7) % 7;
    const gridStart = monthStart.clone().subtract(lead, "day");

    for (let i = 0; i < GRID_CELLS; i++) {
      const day = gridStart.clone().add(i, "day");
      const cell = grid.createEl("button", {
        cls: "wrot-calendar-day",
        text: String(day.date()),
      });
      if (!day.isSame(viewMonth, "month")) {
        cell.addClass("wrot-calendar-day-outside");
      }
      if (day.isSame(today, "day")) {
        cell.addClass("wrot-calendar-day-today");
      }
      if (day.isSame(initialDate, "day")) {
        cell.addClass("wrot-calendar-day-selected");
      }
      if (minDate && day.isBefore(minDate, "day")) {
        cell.addClass("wrot-calendar-day-disabled");
        continue;
      }
      cell.addEventListener("click", () => {
        onSelect(day.clone().startOf("day"));
        close();
      });
    }
  };

  const renderYears = () => {
    const today = moment();
    const cur = viewMonth.year();
    // Page start year such that viewMonth's year falls within the page.
    const start = cur - (((cur % YEARS_PER_PAGE) + YEARS_PER_PAGE) % YEARS_PER_PAGE);
    monthLabel.setText(`${start} – ${start + YEARS_PER_PAGE - 1}`);
    weekdaysRow.hide();
    grid.addClass("wrot-calendar-grid-years");
    grid.empty();

    for (let i = 0; i < YEARS_PER_PAGE; i++) {
      const year = start + i;
      const cell = grid.createEl("button", {
        cls: "wrot-calendar-year",
        text: String(year),
      });
      // Prevent the focus move: after returning to month mode, focus would land on a
      // re-rendered day cell and leave a faint highlight.
      cell.addEventListener("pointerdown", (e) => e.preventDefault());
      if (year === today.year()) {
        cell.addClass("wrot-calendar-day-today");
      }
      if (year === viewMonth.year()) {
        cell.addClass("wrot-calendar-day-selected");
      }
      if (minDate && year < minDate.year()) {
        cell.addClass("wrot-calendar-day-disabled");
        continue;
      }
      cell.addEventListener("click", () => {
        viewMonth = viewMonth.clone().year(year);
        mode = "month";
        render();
        positionPopover();
      });
    }
  };

  const atEarliestPage = () => {
    if (!minDate) return false;
    if (mode === "year") {
      const cur = viewMonth.year();
      const start = cur - (((cur % YEARS_PER_PAGE) + YEARS_PER_PAGE) % YEARS_PER_PAGE);
      return start <= minDate.year();
    }
    return !viewMonth.isAfter(minDate, "month");
  };

  const render = () => {
    if (mode === "year") renderYears();
    else renderMonth();
    prevBtn.disabled = atEarliestPage();
  };

  // Pressing an arrow briefly moves focus arrow → anchor, flashing Obsidian's focus
  // background; preventDefault on pointerdown stops the focus move entirely.
  prevBtn.addEventListener("pointerdown", (e) => e.preventDefault());
  nextBtn.addEventListener("pointerdown", (e) => e.preventDefault());
  monthLabel.addEventListener("pointerdown", (e) => e.preventDefault());

  prevBtn.addEventListener("click", () => {
    const unit = mode === "year" ? YEARS_PER_PAGE : 1;
    viewMonth = viewMonth.clone().subtract(unit, mode === "year" ? "year" : "month");
    render();
  });
  nextBtn.addEventListener("click", () => {
    const unit = mode === "year" ? YEARS_PER_PAGE : 1;
    viewMonth = viewMonth.clone().add(unit, mode === "year" ? "year" : "month");
    render();
  });

  monthLabel.addEventListener("click", () => {
    mode = mode === "year" ? "month" : "year";
    render();
    positionPopover();
  });

  renderWeekdays();
  render();
  positionPopover();

  // The keyboard sliding away gives room back without moving the anchor. Taken from the container's
  // own window: on phones with the native interface the sidebar is a document of its own.
  const resize = new (container.win as typeof window).ResizeObserver(() => {
    positionPopover();
  });
  resize.observe(container);

  container.doc.addEventListener("pointerdown", onOutside, true);
  container.doc.addEventListener("keydown", onKeydown, true);

  return { close, reposition: positionPopover };
}

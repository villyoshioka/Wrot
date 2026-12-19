import { App, TFile, Platform, MarkdownView, PaneType, setIcon } from "obsidian";
import { blockTimeOf, parseMemos, type Memo } from "./memoParser";
import { ruleClassOf, stripRuleClasses } from "./patterns";
import { hexRgba } from "./color";
import { renderTextWithTagsAndUrls } from "./urlRenderer";
import { ListDepthTracker, parseListLine } from "./listParser";
import { t } from "../i18n";
import { openLinkNatively } from "./postLink";

declare const moment: typeof import("moment");

// LRU cache (Map insertion order) of parseMemos results per file.
const MEMO_CACHE = new Map<string, Memo[]>();
const MEMO_CACHE_MAX = 8;

function getCachedMemos(filePath: string): Memo[] | undefined {
  return MEMO_CACHE.get(filePath);
}

function setCachedMemos(filePath: string, memos: Memo[]): void {
  if (MEMO_CACHE.has(filePath)) MEMO_CACHE.delete(filePath);
  MEMO_CACHE.set(filePath, memos);
  while (MEMO_CACHE.size > MEMO_CACHE_MAX) {
    const iter = MEMO_CACHE.keys().next();
    if (iter.done) break;
    MEMO_CACHE.delete(iter.value);
  }
}

export function invalidateMemoCache(filePath: string): void {
  MEMO_CACHE.delete(filePath);
}

// Card DOM -> source memo, read by click handlers for the jump target. A WeakMap
// (not a closure) lets in-place updates swap the memo without rebuilding the card.
const CARD_MEMO = new WeakMap<HTMLElement, Memo>();

// Live-preview quote widgets compare equal across a rule change and keep their old DOM,
// so the source post's rule class is re-resolved on the cards already shown.
export function reapplyQuoteCardRules(docs: Document[], resolveRuleClass: (content: string) => string | null): void {
  for (const doc of docs) {
    doc.querySelectorAll<HTMLElement>(".wrot-quote-card").forEach((card) => {
      const memo = CARD_MEMO.get(card);
      if (!memo) return;
      stripRuleClasses(card);
      const cls = resolveRuleClass(memo.content);
      if (cls) card.classList.add(cls);
    });
  }
}

// Refresh quote cards referencing the changed file (data-quote-file holds a link path, matched by basename).
// In-place update avoids the placeholder flicker of a rebuild; rebuild only on unexpected structure.
export function refreshQuoteCardsForFile(
  app: App,
  file: TFile,
  resolveRuleClass?: (content: string) => string | null,
  resolveRuleAccent?: (ruleClass: string) => string | null
): void {
  const name = CSS.escape(file.basename);
  const cards = activeDocument.querySelectorAll<HTMLElement>(
    `.wrot-quote-card[data-quote-file="${name}"], .wrot-quote-card[data-quote-file$="/${name}"]`
  );
  cards.forEach((card) => {
    const slot = card.parentElement;
    if (!slot) return;
    const fileName = card.dataset.quoteFile;
    const blockId = card.dataset.quoteBlock;
    const currentFilePath = card.dataset.quoteContext ?? "";
    const timestampFormat = card.dataset.quoteTsFormat;
    if (!fileName || !blockId) return;
    const checkStrikethrough = card.dataset.quoteStrike === "1";
    if (
      updateQuoteCardInPlace(card, app, {
        fileName,
        blockId,
        currentFilePath,
        timestampFormat,
        resolveRuleClass,
        checkStrikethrough,
      })
    ) {
      return;
    }
    card.remove();
    renderQuoteCard(slot, fileName, blockId, app, currentFilePath, {
      timestampFormat,
      resolveRuleClass,
      resolveRuleAccent,
      checkStrikethrough,
    });
  });
}

// False when the card can't be updated in place; the caller rebuilds.
function updateQuoteCardInPlace(
  card: HTMLElement,
  app: App,
  opts: {
    fileName: string;
    blockId: string;
    currentFilePath: string;
    timestampFormat?: string;
    resolveRuleClass?: (content: string) => string | null;
    checkStrikethrough?: boolean;
  }
): boolean {
  const bodyEl = card.querySelector<HTMLElement>(".wrot-quote-card-body");
  const metaEl = card.querySelector<HTMLElement>(".wrot-quote-card-meta");
  if (!bodyEl || !metaEl) return false;

  const file = app.metadataCache.getFirstLinkpathDest(opts.fileName, opts.currentFilePath);
  if (!(file instanceof TFile)) {
    CARD_MEMO.delete(card);
    markDead(card, bodyEl, metaEl);
    return true;
  }

  const apply = (memos: Memo[]) => {
    const found = memos.find((m) => memoMatchesBlockId(m, opts.blockId));
    if (!found) {
      CARD_MEMO.delete(card);
      markDead(card, bodyEl, metaEl);
      return;
    }
    card.classList.remove("wrot-quote-card-dead");
    fillCardBody(bodyEl, metaEl, found, app, opts.timestampFormat, opts.checkStrikethrough);
    stripRuleClasses(card);
    if (opts.resolveRuleClass) {
      const cls = opts.resolveRuleClass(found.content);
      if (cls) card.classList.add(cls);
    }
    // The click handler reads CARD_MEMO, so refresh the jump target too.
    CARD_MEMO.set(card, found);
  };

  const cached = getCachedMemos(file.path);
  if (cached) {
    apply(cached);
    return true;
  }
  app.vault.cachedRead(file).then((content) => {
    const memos = parseMemos(content);
    setCachedMemos(file.path, memos);
    apply(memos);
  }).catch(() => {
    CARD_MEMO.delete(card);
    markDead(card, bodyEl, metaEl);
  });
  return true;
}

function memoMatchesBlockId(memo: Memo, blockId: string): boolean {
  if (!blockId.startsWith("wr-")) return false;
  const T = blockId.slice(3);
  return blockTimeOf(memo.time) === T;
}

const DEFAULT_TIMESTAMP_FORMAT = "YYYY/MM/DD HH:mm";

function formatMemoTimestamp(time: string, format?: string): string {
  return moment(time).format(format || DEFAULT_TIMESTAMP_FORMAT);
}

/**
 * Block forms that would crowd a quote-card preview.
 *
 * Each is collapsed to a placeholder before the preview text is rendered, then swapped back in
 * as a compact marker span afterwards. Applied in listed order; the placeholders are distinct so
 * a later pattern never sees an earlier one's output.
 */
interface PreviewMarker {
  re: RegExp;
  placeholder: string;
  /** Replacement for `re` when it differs from the bare placeholder. */
  replacement?: string;
  cls: string;
  /** Omitted for markers rendered as plain text. */
  icon?: string;
  label: string;
}

const PREVIEW_MARKERS: readonly PreviewMarker[] = [
  // Nested quote markers are flattened rather than expanded, preventing recursive nesting.
  {
    // eslint-disable-next-line no-useless-escape -- escape kept for regex readability
    re: /[\s]*\[\[[^\[\]]+#\^wr-\d{17}\]\][\s]*/g,
    placeholder: "QT:",
    replacement: " QT:",
    cls: "wrot-nested-quote-marker",
    label: "QT: ...",
  },
  {
    // eslint-disable-next-line no-useless-escape -- escape kept for regex readability
    re: /!\[\[[^\[\]]+\.(?:png|jpe?g|gif|webp|svg|bmp)\]\]/gi,
    placeholder: "@@WR_IMAGE_EMBED@@",
    cls: "wrot-quote-image-marker",
    icon: "image",
    label: " image",
  },
  {
    re: /\$\$[\s\S]+?\$\$/g,
    placeholder: "@@WR_MATH_BLOCK@@",
    cls: "wrot-quote-math-marker",
    icon: "sigma",
    label: " math",
  },
  {
    re: /(?:```|~~~)[\s\S]+?(?:```|~~~)/g,
    placeholder: "@@WR_CODE_BLOCK@@",
    cls: "wrot-quote-code-marker",
    icon: "code",
    label: " code",
  },
];

function sanitizeForPreview(text: string): string {
  return PREVIEW_MARKERS.reduce(
    (acc, m) => acc.replace(m.re, m.replacement ?? m.placeholder),
    text
  );
}

function markerSpan(marker: PreviewMarker): HTMLElement {
  const span = createSpan();
  span.className = marker.cls;
  if (marker.icon) {
    const iconEl = createSpan();
    iconEl.className = `${marker.cls}-icon`;
    setIcon(iconEl, marker.icon);
    span.appendChild(iconEl);
  }
  span.appendChild(activeDocument.createTextNode(marker.label));
  return span;
}

/** One pass per marker: a text node holding two kinds of placeholder is split by both. */
function decoratePreviewMarkers(root: HTMLElement): void {
  for (const marker of PREVIEW_MARKERS) {
    const walker = activeDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let n: Node | null;
    while ((n = walker.nextNode())) {
      if ((n as Text).data.includes(marker.placeholder)) textNodes.push(n as Text);
    }
    for (const tn of textNodes) {
      const parent = tn.parentNode;
      if (!parent) continue;
      const parts = tn.data.split(marker.placeholder);
      const frag = createFragment();
      parts.forEach((part, i) => {
        if (part) frag.appendChild(activeDocument.createTextNode(part));
        if (i < parts.length - 1) frag.appendChild(markerSpan(marker));
      });
      parent.replaceChild(frag, tn);
    }
  }
}

const PREVIEW_MAX_LINES = 3;
const PREVIEW_MAX_CHARS_PER_LINE = 200;

// One block element per line (flat structure) keeps the max-height 3-line clipping stable.
function renderPreviewLines(
  bodyEl: HTMLElement,
  content: string,
  app: App,
  checkStrikethrough?: boolean
): void {
  const lines = sanitizeForPreview(content)
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(0, PREVIEW_MAX_LINES);

  const inlineCallbacks = {
    resolveImagePath: (fileName: string) => {
      const file = app.metadataCache.getFirstLinkpathDest(fileName, "");
      return file ? app.vault.getResourcePath(file) : null;
    },
    resolveLinkTarget: (linkName: string) => {
      return app.metadataCache.getFirstLinkpathDest(linkName, "") !== null;
    },
    vaultName: app.vault.getName(),
  };

  const listDepth = new ListDepthTracker();

  for (const rawLine of lines) {
    const line = rawLine.length > PREVIEW_MAX_CHARS_PER_LINE
      ? rawLine.slice(0, PREVIEW_MAX_CHARS_PER_LINE) + "…"
      : rawLine;

    const info = parseListLine(line);
    let itemDepth = 0;
    let itemOrdinal = 1;
    if (info) {
      const placed = listDepth.place(info);
      itemDepth = placed.depth;
      itemOrdinal = placed.ordinal;
    } else {
      listDepth.reset();
    }
    const lineEl = bodyEl.createDiv({ cls: "wrot-quote-card-line" });
    if (itemDepth > 0) lineEl.addClass(`wrot-quote-card-line-depth-${itemDepth}`);

    if (info?.kind === "check") {
      const slot = lineEl.createSpan({ cls: "wrot-quote-card-marker-slot wrot-quote-card-marker-check" });
      slot.createSpan({
        cls: info.checked
          ? "wrot-quote-card-check wrot-quote-card-check-done"
          : "wrot-quote-card-check",
      });
      const textSpan = lineEl.createSpan({
        cls: info.checked && checkStrikethrough
          ? "wrot-quote-card-line-text wrot-check-done"
          : "wrot-quote-card-line-text",
      });
      renderTextWithTagsAndUrls(textSpan, info.content, inlineCallbacks);
    } else if (info?.kind === "bullet") {
      const slot = lineEl.createSpan({ cls: "wrot-quote-card-marker-slot wrot-quote-card-marker-bullet" });
      slot.textContent = "・";
      const textSpan = lineEl.createSpan({ cls: "wrot-quote-card-line-text" });
      renderTextWithTagsAndUrls(textSpan, info.content, inlineCallbacks);
    } else if (info?.kind === "ol") {
      const slot = lineEl.createSpan({ cls: "wrot-quote-card-marker-slot wrot-quote-card-marker-ol" });
      slot.textContent = `${itemOrdinal}.`;
      const textSpan = lineEl.createSpan({ cls: "wrot-quote-card-line-text" });
      renderTextWithTagsAndUrls(textSpan, info.content, inlineCallbacks);
    } else {
      const textSpan = lineEl.createSpan({ cls: "wrot-quote-card-line-text" });
      renderTextWithTagsAndUrls(textSpan, line, inlineCallbacks);
    }
  }

  decoratePreviewMarkers(bodyEl);
}

function fillCardBody(
  bodyEl: HTMLElement,
  metaEl: HTMLElement,
  memo: Memo,
  app: App,
  timestampFormat?: string,
  checkStrikethrough?: boolean
): void {
  bodyEl.empty();
  renderPreviewLines(bodyEl, memo.content, app, checkStrikethrough);
  metaEl.textContent = formatMemoTimestamp(memo.time, timestampFormat);
}

function markDead(card: HTMLElement, bodyEl: HTMLElement, metaEl: HTMLElement): void {
  card.classList.add("wrot-quote-card-dead");
  bodyEl.textContent = t("quote.card.notFound");
  metaEl.textContent = "";
}

// RV-only jump handling: waits for the target DOM via MutationObserver instead of time-based
// polling. In RV, line numbers don't map to screen positions, so polling could miss the flash or stop at the viewport edge.
function flashJumpTargetReadingView(
  blockId: string,
  resolveRuleAccent?: (ruleClass: string) => string | null,
  skipScroll?: boolean
): void {
  // Failsafe only, not a normal-path limit: stops observing forever if the target never appears.
  const overallTimeoutMs = 10000;
  // Size changes must stay quiet for this long to count as settled.
  const resizeSettleMs = 200;
  // Gap between centering and flash so the scroll visually settles.
  const scrollSettleDelay = 120;
  const flashDuration = 1600;

  let canceled = false;
  let centeredOnce = false;
  const pendingTimeouts = new Set<number>();
  const flashed = new WeakSet<HTMLElement>();
  let mutationObserver: MutationObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let resizeSettleTimeout: number | null = null;
  let currentTarget: HTMLElement | null = null;

  const stopMutationWatch = () => {
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
  };
  const stopResizeWatch = () => {
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (resizeSettleTimeout !== null) {
      window.clearTimeout(resizeSettleTimeout);
      resizeSettleTimeout = null;
    }
  };

  let interruptListenersAttached = false;
  const removeInterruptListeners = () => {
    if (!interruptListenersAttached) return;
    activeDocument.removeEventListener("keydown", cancel, true);
    activeDocument.removeEventListener("mousedown", cancel, true);
    activeDocument.removeEventListener("wheel", cancel, true);
    activeDocument.removeEventListener("touchstart", cancel, true);
    interruptListenersAttached = false;
  };
  const cancel = () => {
    if (canceled) return;
    canceled = true;
    for (const id of pendingTimeouts) window.clearTimeout(id);
    pendingTimeouts.clear();
    stopMutationWatch();
    stopResizeWatch();
    const targets = collectFlashTargets(blockId);
    for (const el of targets) {
      el.classList.remove("wrot-quote-jump-flash");
      el.style.removeProperty("--wrot-flash-color");
    }
    removeInterruptListeners();
  };
  // Attach interrupt listeners only after centering starts: while the target is still unmounted
  // (virtual scroll), a lingering touchstart or iOS delayed mousedown would cancel the watch and the jump would land without flashing.
  const attachInterruptListenersOnce = () => {
    if (interruptListenersAttached) return;
    interruptListenersAttached = true;
    activeDocument.addEventListener("keydown", cancel, true);
    activeDocument.addEventListener("mousedown", cancel, true);
    activeDocument.addEventListener("wheel", cancel, true);
    activeDocument.addEventListener("touchstart", cancel, true);
  };

  const schedule = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      pendingTimeouts.delete(id);
      if (canceled) return;
      fn();
    }, ms);
    pendingTimeouts.add(id);
  };

  const flashAll = () => {
    if (canceled) return;
    const targets = collectFlashTargets(blockId);
    for (const el of targets) {
      if (flashed.has(el)) continue;
      flashed.add(el);
      el.classList.remove("wrot-quote-jump-flash");
      void el.offsetWidth;
      const ruleClass = ruleClassOf(el);
      const accent = ruleClass && resolveRuleAccent ? resolveRuleAccent(ruleClass) : null;
      if (accent) {
        el.style.setProperty("--wrot-flash-color", hexRgba(accent, 0.22));
      } else {
        el.style.removeProperty("--wrot-flash-color");
      }
      el.classList.add("wrot-quote-jump-flash");
      schedule(() => {
        el.classList.remove("wrot-quote-jump-flash");
        el.style.removeProperty("--wrot-flash-color");
      }, flashDuration);
    }
  };

  const onTargetAppeared = (target: HTMLElement) => {
    if (canceled || centeredOnce) return;
    centeredOnce = true;
    currentTarget = target;
    attachInterruptListenersOnce();
    if (!skipScroll) scrollElementIntoCenter(target);
    let firstObservation = true;
    let flashed_once = false;
    const finalizeIfQuiet = () => {
      if (canceled) return;
      if (currentTarget && !skipScroll) scrollElementIntoCenter(currentTarget);
      if (!flashed_once) {
        flashed_once = true;
        schedule(flashAll, scrollSettleDelay);
      }
    };
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (firstObservation) {
          firstObservation = false;
          return;
        }
        if (canceled) return;
        if (resizeSettleTimeout !== null) window.clearTimeout(resizeSettleTimeout);
        resizeSettleTimeout = window.setTimeout(() => {
          resizeSettleTimeout = null;
          if (canceled) return;
          if (currentTarget) scrollElementIntoCenter(currentTarget);
          if (!flashed_once) {
            flashed_once = true;
            schedule(flashAll, scrollSettleDelay);
          }
        }, resizeSettleMs);
      });
      resizeObserver.observe(target);
    }
    // Kick the flash even if no resize ever fires (layout already settled).
    schedule(finalizeIfQuiet, resizeSettleMs);
  };

  // Obsidian can keep both LV and RV containers of the same note in the DOM; grabbing the hidden
  // LV-side match makes scroll/flash invisible. Require a visible element (offsetParent !== null) under .markdown-reading-view with no .markdown-source-view ancestor.
  const pickVisibleReadingViewTarget = (): HTMLElement | null => {
    const all = collectFlashTargets(blockId);
    if (all.length === 0) return null;
    const visibleRV = all.filter((el) => {
      if (el.offsetParent === null) return false;
      let cur: HTMLElement | null = el;
      let foundRV = false;
      let foundLV = false;
      while (cur) {
        if (cur.classList.contains("markdown-reading-view")) foundRV = true;
        if (cur.classList.contains("markdown-source-view")) foundLV = true;
        cur = cur.parentElement;
      }
      return foundRV && !foundLV;
    });
    if (visibleRV.length > 0) return visibleRV[0];
    return null;
  };

  const initialPreferred = pickVisibleReadingViewTarget();
  if (initialPreferred) {
    onTargetAppeared(initialPreferred);
  } else {
    // Not mounted yet: observe the whole document, since where the RV container mounts is not guaranteed.
    const pickPreferred = pickVisibleReadingViewTarget;
    mutationObserver = new MutationObserver(() => {
      if (canceled || centeredOnce) {
        stopMutationWatch();
        return;
      }
      const preferred = pickPreferred();
      if (preferred) {
        stopMutationWatch();
        onTargetAppeared(preferred);
      }
    });
    mutationObserver.observe(activeDocument.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
  }

  // Failsafe: RV virtual scrolling never mounts deeply off-screen blocks, so this can fire
  // legitimately. Accepted as an Obsidian constraint — forcing a mount would jitter the scroll.
  const overallId = window.setTimeout(() => {
    pendingTimeouts.delete(overallId);
    stopMutationWatch();
    stopResizeWatch();
    removeInterruptListeners();
  }, overallTimeoutMs);
  pendingTimeouts.add(overallId);
}

function flashJumpTarget(
  blockId: string,
  app: App,
  resolveRuleAccent?: (ruleClass: string) => string | null,
  // Resolved by the caller: deriving it from the active view misclassifies LV/RV
  // when the jump starts from the Wrot timeline or another note.
  targetView?: MarkdownView | null,
  skipScroll?: boolean
): void {
  const isReadingView = targetView?.getMode?.() === "preview";
  if (isReadingView) {
    flashJumpTargetReadingView(blockId, resolveRuleAccent, skipScroll);
    return;
  }

  const searchAt = [80, 250, 500, 900, 1500, 2200];
  const scrollSettleDelay = 200;
  const flashDuration = 1600;
  let canceled = false;
  let scrolled = false;
  const pendingTimeouts = new Set<number>();
  const flashed = new WeakSet<HTMLElement>();
  // OGP cards and MathJax render late and inflate the target after centering;
  // observe size changes and re-center each time.
  let resizeObserver: ResizeObserver | null = null;
  let resizeSettleTimeout: number | null = null;
  const stopResizeWatch = () => {
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (resizeSettleTimeout !== null) {
      window.clearTimeout(resizeSettleTimeout);
      resizeSettleTimeout = null;
    }
  };

  const removeInterruptListeners = () => {
    activeDocument.removeEventListener("keydown", cancel, true);
    activeDocument.removeEventListener("mousedown", cancel, true);
    activeDocument.removeEventListener("wheel", cancel, true);
    activeDocument.removeEventListener("touchstart", cancel, true);
  };
  const cancel = () => {
    if (canceled) return;
    canceled = true;
    for (const id of pendingTimeouts) window.clearTimeout(id);
    pendingTimeouts.clear();
    stopResizeWatch();
    const targets = collectFlashTargets(blockId);
    for (const el of targets) {
      el.classList.remove("wrot-quote-jump-flash");
      el.style.removeProperty("--wrot-flash-color");
    }
    removeInterruptListeners();
  };
  // On mobile (esp. iOS) a lingering touchstart can fire right after the tap that produced
  // the click; subscribing in the same event sequence would self-cancel the jump, so defer to the next frame.
  window.requestAnimationFrame(() => {
    if (canceled) return;
    activeDocument.addEventListener("keydown", cancel, true);
    activeDocument.addEventListener("mousedown", cancel, true);
    activeDocument.addEventListener("wheel", cancel, true);
    activeDocument.addEventListener("touchstart", cancel, true);
  });

  const schedule = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      pendingTimeouts.delete(id);
      if (canceled) return;
      fn();
    }, ms);
    pendingTimeouts.add(id);
  };

  const flashAll = () => {
    if (canceled) return;
    const targets = collectFlashTargets(blockId);
    for (const el of targets) {
      if (flashed.has(el)) continue;
      flashed.add(el);
      el.classList.remove("wrot-quote-jump-flash");
      void el.offsetWidth;
      const ruleClass = ruleClassOf(el);
      const accent = ruleClass && resolveRuleAccent ? resolveRuleAccent(ruleClass) : null;
      if (accent) {
        el.style.setProperty("--wrot-flash-color", hexRgba(accent, 0.22));
      } else {
        el.style.removeProperty("--wrot-flash-color");
      }
      el.classList.add("wrot-quote-jump-flash");
      schedule(() => {
        el.classList.remove("wrot-quote-jump-flash");
        el.style.removeProperty("--wrot-flash-color");
      }, flashDuration);
    }
  };

  // applyScroll/openLinkText scroll by line count, which drifts badly when images/math inflate
  // line heights; once the target is in the DOM, re-center using real DOM coordinates.
  const tryFlash = (): boolean => {
    if (canceled || scrolled) return false;
    const targets = collectFlashTargets(blockId);
    if (targets.length === 0) return false;
    scrolled = true;
    if (skipScroll) {
      schedule(flashAll, scrollSettleDelay);
      return true;
    }
    // Targets may span LV/RV/timeline; center on the one inside the active view when possible.
    const activeContainer = getActiveViewContainer(app);
    const preferred = activeContainer
      ? targets.find((el) => activeContainer.contains(el)) ?? targets[0]
      : targets[0];
    scrollElementIntoCenter(preferred);
    if (typeof ResizeObserver !== "undefined") {
      stopResizeWatch();
      let firstObservation = true;
      resizeObserver = new ResizeObserver(() => {
        // ResizeObserver fires once on observe() with the current size; skip it.
        if (firstObservation) {
          firstObservation = false;
          return;
        }
        if (canceled) return;
        if (resizeSettleTimeout !== null) {
          window.clearTimeout(resizeSettleTimeout);
        }
        resizeSettleTimeout = window.setTimeout(() => {
          resizeSettleTimeout = null;
          if (canceled) return;
          scrollElementIntoCenter(preferred);
        }, 80);
      });
      resizeObserver.observe(preferred);
      // Hard stop so endless late renders cannot keep the observer alive.
      const stopId = window.setTimeout(() => {
        pendingTimeouts.delete(stopId);
        stopResizeWatch();
      }, searchAt[searchAt.length - 1] + 800);
      pendingTimeouts.add(stopId);
    }
    schedule(flashAll, scrollSettleDelay);
    return true;
  };

  for (const ms of searchAt) {
    schedule(() => {
      if (scrolled) return;
      tryFlash();
    }, ms);
  }
  // After the last attempt, remove only the interrupt listeners; an in-flight flash keeps running.
  const cleanupId = window.setTimeout(() => {
    pendingTimeouts.delete(cleanupId);
    removeInterruptListeners();
  }, searchAt[searchAt.length - 1] + scrollSettleDelay + flashDuration + 200);
  pendingTimeouts.add(cleanupId);
}

function getActiveViewContainer(app: App): HTMLElement | null {
  const view = app.workspace.getActiveViewOfType(MarkdownView);
  return view?.containerEl ?? null;
}

// scrollIntoView scrolls every scrollable ancestor; in RV that can drag the outer container
// and reset the whole view to the top. Adjust only the nearest scrollable ancestor's scrollTop.
function findNearestScrollableAncestor(el: HTMLElement): HTMLElement | null {
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    const style = getComputedStyle(cur);
    const overflowY = style.overflowY;
    const scrollable =
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      cur.scrollHeight > cur.clientHeight;
    if (scrollable) return cur;
    cur = cur.parentElement;
  }
  return null;
}

// Jumps to a target already fully on screen must not move the view (flash only).
function isFullyVisibleInScroller(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.height === 0) return false;
  const scroller = findNearestScrollableAncestor(el);
  if (!scroller) {
    const viewportH = window.innerHeight || activeDocument.documentElement.clientHeight;
    return rect.top >= 0 && rect.bottom <= viewportH;
  }
  const scrollerRect = scroller.getBoundingClientRect();
  return rect.top >= scrollerRect.top && rect.bottom <= scrollerRect.bottom;
}

function scrollElementIntoCenter(el: HTMLElement): void {
  const scroller = findNearestScrollableAncestor(el);
  if (!scroller) {
    el.scrollIntoView({ block: "center", behavior: "auto" });
    return;
  }
  const apply = () => {
    const scrollerRect = scroller.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const offsetWithinScroller = elRect.top - scrollerRect.top + scroller.scrollTop;
    const desiredTop = offsetWithinScroller - (scroller.clientHeight - elRect.height) / 2;
    const maxTop = scroller.scrollHeight - scroller.clientHeight;
    scroller.scrollTop = Math.max(0, Math.min(desiredTop, maxTop));
  };
  apply();
  // On mobile (esp. iOS) a single scrollTop write can be overridden by momentum
  // scrolling; re-apply on the next frame.
  window.requestAnimationFrame(apply);
}

/** Centers a timeline card and flashes it, tinted by its tag rule's accent. */
export function flashTimelineCard(el: HTMLElement, resolveRuleAccent: (ruleClass: string) => string | null): void {
  scrollElementIntoCenter(el);
  const ruleClass = ruleClassOf(el);
  const accent = ruleClass ? resolveRuleAccent(ruleClass) : null;
  if (accent) el.style.setProperty("--wrot-flash-color", hexRgba(accent, 0.22));
  else el.style.removeProperty("--wrot-flash-color");
  el.classList.remove("wrot-quote-jump-flash");
  void el.offsetWidth;
  el.classList.add("wrot-quote-jump-flash");
  window.setTimeout(() => {
    el.classList.remove("wrot-quote-jump-flash");
    el.style.removeProperty("--wrot-flash-color");
  }, 1600);
}

function collectFlashTargets(blockId: string): HTMLElement[] {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- assertion needed for cross-version Obsidian typings
  const all = Array.from(
    activeDocument.querySelectorAll(`.wrot-block-id-${blockId}`)
  ) as HTMLElement[];

  if (!Platform.isMobile) return all;

  if (Platform.isPhone) {
    return all.filter((el) => !el.classList.contains("wrot-card"));
  }

  // Tablets: include timeline cards only when the Wrot view is in a pinned sidebar
  // (.workspace-drawer.is-pinned); an unpinned (transient) drawer is excluded.
  const wrCardEls = all.filter((el) => el.classList.contains("wrot-card"));
  const isUnpinnedDrawer = wrCardEls.some((el) => {
    const drawer = el.closest(".workspace-drawer");
    return drawer !== null && !drawer.classList.contains("is-pinned");
  });
  if (isUnpinnedDrawer) {
    return all.filter((el) => !el.classList.contains("wrot-card"));
  }
  return all;
}

/** Opens the note holding the post, then scrolls to the post and flashes it. */
export async function jumpToPostInNote(
  app: App,
  file: TFile,
  memo: Memo,
  options: {
    open: (newLeaf: PaneType | boolean) => Promise<void>;
    resolveRuleAccent?: (ruleClass: string) => string | null;
    // Set when the click itself asked for a new tab, split or window.
    newLeaf?: PaneType | boolean;
  }
): Promise<void> {
  const blockId = `wr-${blockTimeOf(memo.time)}`;
  const activeView = app.workspace.getActiveViewOfType(MarkdownView);
  const isSameFile = activeView?.file?.path === file.path;
  // Unified jump for same-file / cross-file / timeline origins: open via openLinkText if
  // needed, then applyScroll — openLinkText alone can no-op when the file is already open.
  let targetView: MarkdownView | null = activeView;
  if (!isSameFile || options.newLeaf) {
    const recent = app.workspace.getMostRecentLeaf();
    const useRecent = !activeView && recent && recent.view instanceof MarkdownView;
    if (useRecent && recent) {
      app.workspace.setActiveLeaf(recent, { focus: true });
    }
    const openInNew = !activeView && !useRecent;
    await options.open(options.newLeaf || openInNew);
    targetView = app.workspace.getActiveViewOfType(MarkdownView);
    // Opened in a background tab: the view in front is another note, not one to scroll.
    if (targetView && targetView.file?.path !== file.path) return;
  }
  // Decide before any scrolling whether the target is already fully on screen;
  // if so, skip both the line-based scroll and the later centering (no view hop).
  let alreadyVisible = false;
  if (targetView) {
    const container = targetView.containerEl;
    const mounted = collectFlashTargets(blockId).find(
      (el) => el.offsetParent !== null && container.contains(el)
    );
    alreadyVisible = !!mounted && isFullyVisibleInScroller(mounted);
    if (!alreadyVisible) {
      // applyScroll only lands the line near the top; flashJumpTarget re-centers later
      // using real DOM coordinates.
      const mode = (targetView as { currentMode?: { applyScroll?: (line: number) => void } }).currentMode;
      if (mode && typeof mode.applyScroll === "function") {
        mode.applyScroll(memo.lineStart);
      }
    }
  }
  flashJumpTarget(blockId, app, options.resolveRuleAccent, targetView, alreadyVisible);
}

export function renderQuoteCard(
  slot: HTMLElement,
  fileName: string,
  blockId: string,
  app: App,
  currentFilePath: string,
  options?: {
    timestampFormat?: string;
    // Colors the card by the source post's tag rule, independent of the quoting post's rule.
    resolveRuleClass?: (content: string) => string | null;
    resolveRuleAccent?: (ruleClass: string) => string | null;
    // Strike through checked items (pass the same value as the main list setting).
    checkStrikethrough?: boolean;
  }
): void {
  const timestampFormat = options?.timestampFormat;
  const resolveRuleClass = options?.resolveRuleClass;
  const resolveRuleAccent = options?.resolveRuleAccent;
  const checkStrikethrough = options?.checkStrikethrough ?? false;
  // An <a href> lets Obsidian's internal link handling swallow mousedown/mouseup so the
  // click may never arrive; use <div role="link"> with our own click handler instead.
  const card = slot.createDiv({ cls: "wrot-quote-card" });
  card.setAttr("role", "link");
  card.setAttr("tabindex", "0");
  card.dataset.quoteFile = fileName;
  card.dataset.quoteBlock = blockId;
  card.dataset.quoteContext = currentFilePath;
  if (timestampFormat) card.dataset.quoteTsFormat = timestampFormat;
  // Stored in dataset so refreshQuoteCardsForFile can carry the setting over.
  if (checkStrikethrough) card.dataset.quoteStrike = "1";
  const bodyEl = card.createDiv({ cls: "wrot-quote-card-body", text: "…" });
  const metaEl = card.createDiv({ cls: "wrot-quote-card-meta" });

  const file = app.metadataCache.getFirstLinkpathDest(fileName, currentFilePath);
  if (!(file instanceof TFile)) {
    markDead(card, bodyEl, metaEl);
    return;
  }

  // Register the handler eagerly: a click before the memo loads would otherwise fall through to
  // default navigation, leaving stuck hover and a double-press bug. CARD_MEMO gates readiness.
  card.addEventListener("click", (e) => void (async () => {
    e.preventDefault();
    e.stopPropagation();
    const memoReady = CARD_MEMO.get(card);
    if (!memoReady) return;
    // Quote cards always open the note; where other post links lead is a setting.
    await jumpToPostInNote(app, file, memoReady, {
      open: (newLeaf) => openLinkNatively(app, `${fileName}#^${blockId}`, currentFilePath, newLeaf),
      resolveRuleAccent,
    });
  })());

  const setupClick = (memo: Memo) => {
    fillCardBody(bodyEl, metaEl, memo, app, timestampFormat, checkStrikethrough);
    if (resolveRuleClass) {
      stripRuleClasses(card);
      const cls = resolveRuleClass(memo.content);
      if (cls) card.classList.add(cls);
    }
    CARD_MEMO.set(card, memo);
  };

  const cached = getCachedMemos(file.path);
  if (cached) {
    const found = cached.find((m) => memoMatchesBlockId(m, blockId));
    if (found) {
      setupClick(found);
      return;
    }
    markDead(card, bodyEl, metaEl);
    return;
  }

  app.vault.cachedRead(file).then((content) => {
    const memos = parseMemos(content);
    setCachedMemos(file.path, memos);
    const found = memos.find((m) => memoMatchesBlockId(m, blockId));
    if (found) {
      setupClick(found);
    } else {
      markDead(card, bodyEl, metaEl);
    }
  }).catch(() => {
    markDead(card, bodyEl, metaEl);
  });
}

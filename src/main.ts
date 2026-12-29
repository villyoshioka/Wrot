import { App, EventRef, Platform, Plugin, TAbstractFile, TFile, Workspace, WorkspaceLeaf, Notice, normalizePath, MarkdownView, PaneType } from "obsidian";
import { VIEW_TYPE_WROT } from "./constants";
import {
  WrotSettings,
  DEFAULT_SETTINGS,
  FIXED_PALETTE,
  PaletteKey,
  WrotSettingTab,
  TagColorRule,
  PinEntry,
  ScheduledPinEntry,
  ToolbarSlot,
  DEFAULT_TOOLBAR_LAYOUT,
  resolveToolbarLayout,
  currentHour,
  hidesAt,
} from "./settings";
import { WrotView } from "./views/WrotView";
import { registerWrotPostProcessor } from "./postProcessor";
import { createWrEditorExtension, tagRulesChanged, vaultFilesChanged } from "./editorExtension";
import { OGPCache } from "./utils/ogpCache";
import { GraphTagInjector } from "./utils/graphTags";
import { jumpToPostInNote, reapplyQuoteCardRules } from "./utils/quoteCard";
import { mergeRecentTags } from "./utils/tagSuggest";
import { ATTACHMENT_EXT_RE, matchTags, normalizeTag, renamedTag, ruleClassOf, stripRuleClasses, tagPattern } from "./utils/patterns";
import { parsePlace, placeOfTimeZone, skyGradient } from "./utils/sky";
import { blendColor, codeLightness, darkenColor, readDiagramTheme, readThemeColor, readThemeHighlightColors, validHex } from "./utils/color";
import { boostSelectors, WrStyleSheet } from "./styles/styleInjector";
import { buildPaletteCss } from "./styles/paletteCss";
import { buildTagRuleCss } from "./styles/tagRuleCss";
import { setMathJaxReadyHandler, upgradeMathFallbacks } from "./utils/mathjax";
import { POST_LINK_RE, markdownLinkTarget, openingNatively } from "./utils/postLink";
import { blockTimeOf, parseMemos, type Memo } from "./utils/memoParser";
import { getDailyNoteFile } from "./utils/dailyNote";
import { initI18n, t, getActiveLocale, defaultTimestampFormat, defaultHeaderDateFormat } from "./i18n";

declare const moment: typeof import("moment");

/** State kept beside data.json, and the settings keys that used to hold it there. */
const PINS_FILE = "pins.json";
const TAG_RULES_FILE = "tagrules.json";
const LAYOUT_FILE = "layout.json";
const DRAFT_FILE = "draft.json";
const MOVED_OUT_OF_SETTINGS = ["pins", "scheduledPins", "tagColorRules", "toolbarLayout"] as const;

export default class WrotPlugin extends Plugin {
  settings!: WrotSettings;
  ogpCache!: OGPCache;
  graphTags!: GraphTagInjector;
  // No leading #, newest first.
  recentTags: string[] = [];
  private legacyRecentTags: string[] | null = null;
  draft = "";
  private lastWrittenDraft: string | null = null;
  private pinFixedUnset = false;
  // Side-file read (pins, rules, layout, draft), settled after layout; writers await it so a save never lands on unread values.
  private deferredState: Promise<void> | null = null;
  private bgSheet = new WrStyleSheet("wrot-bg-override");
  private tagRuleSheet = new WrStyleSheet("wrot-tag-rule-override");
  private fontSheet = new WrStyleSheet("wrot-font-override");
  private popoutDocs = new Set<Document>();
  private cardColors: { bg: string; muted: string } | null = null;
  // Skies already worked out, by the time of the post: a note asks for all of its own on every keystroke.
  private skies = new Map<number, string>();
  // Guards against the MathJax-ready callback re-rendering through an already
  // unregistered postProcessor (stripping wr decorations) after the plugin is disabled.
  private unloading = false;
  private openingPatched = false;
  // Saves begun per side file; a re-read that sees one start meanwhile drops what it read.
  private sideSaves = { pins: 0, rules: 0, tags: 0 };

  async onload(): Promise<void> {
    this.patchOpeningBehavior();
    this.patchTrashFile();
    initI18n();
    await this.loadSettings();
    // Started after layout: reads issued during load queue ahead of Obsidian's own styles.css read in the fs pool and count against startup.
    this.deferredState = new Promise((resolve) => {
      this.app.workspace.onLayoutReady(() => {
        this.loadDeferredState().then(resolve, resolve);
      });
    });
    this.ogpCache = new OGPCache();
    this.ogpCache.enabled = this.settings.enableOgpFetch;
    this.graphTags = new GraphTagInjector(this);

    this.registerView(
      VIEW_TYPE_WROT,
      (leaf) => new WrotView(leaf, this)
    );

    this.addRibbonIcon("feather", "Wrot", () => {
      // eslint-disable-next-line @typescript-eslint/no-floating-promises -- fire-and-forget; failure is non-critical
      this.activateView();
    });

    const placements = [
      ["left", "open-left-sidebar", "command.openLeft"],
      ["right", "open-right-sidebar", "command.openRight"],
      ["main", "open-main-area", "command.openMain"],
    ] as const;
    for (const [placement, id, key] of placements) {
      this.addCommand({ id, name: t(key), callback: () => this.openAt(placement) });
    }
    this.addCommand({ id: "open-settings", name: t("command.openSettings"), callback: () => this.openSettings() });

    registerWrotPostProcessor(this);

    this.registerEditorExtension([createWrEditorExtension(this.ogpCache, this.app, this)]);

    this.registerEvent(
      this.app.workspace.on("css-change", () => {
        this.applyBgColor();
        this.applyTagColorRules();
      })
    );
    this.registerEvent(
      this.app.workspace.on("window-open", (win) => {
        this.popoutDocs.add(win.doc);
        this.syncStyleDocs();
      })
    );
    this.registerEvent(
      this.app.workspace.on("window-close", (win) => {
        this.popoutDocs.delete(win.doc);
      })
    );
    setMathJaxReadyHandler(() => this.onMathJaxReady());

    this.app.workspace.onLayoutReady(() => {
      // Touching body (class, inline property, adopted sheet) during load invalidates the
      // whole document's style; the recalc then lands in the startup measurement.
      this.applyFontFollow();
      this.applySubmitGradient();
      this.applyCalendarDayShape();
      this.applyBgColor();
      // A phone's native sidebar is put in a document of its own, or in a new one, without any
      // workspace event, and it may hold nothing but notes with posts in them.
      const { leftSplit, rightSplit } = this.app.workspace;
      for (const side of [leftSplit, rightSplit]) {
        // containerEl is not in the public typings.
        const { containerEl } = side as unknown as { containerEl?: HTMLElement };
        if (containerEl) this.register(containerEl.onWindowMigrated(() => this.syncStyleDocs()));
      }
      // eslint-disable-next-line @typescript-eslint/no-floating-promises -- fire-and-forget; failure leaves pins and rules empty, which every reader tolerates
      this.startDeferredWork();
    });

    // Incremental graph-tag updates use metadataCache "changed" (fires after re-parse, with
    // fresh cache and content) instead of vault "modify", avoiding parser races and double reads.
    this.registerEvent(
      this.app.metadataCache.on("changed", (file, data, cache) => {
        this.graphTags.onFileChanged(file, data, cache);
      })
    );
    this.registerEvent(
      this.app.metadataCache.on("deleted", (file) => {
        this.graphTags.onFileDeleted(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile) this.graphTags.onFileRenamed(file.path, oldPath);
        // eslint-disable-next-line @typescript-eslint/no-floating-promises -- fire-and-forget; a missed move leaves the pin unshown
        this.movePinsOf(oldPath, file.path, !(file instanceof TFile));
      })
    );

    // Deletions are watched via metadataCache: vault "delete" fires before the cache updates.
    const onAttachmentChange = (file: unknown) => {
      if (!(file instanceof TFile)) return;
      if (!ATTACHMENT_EXT_RE.test(file.extension)) return;
      this.refreshAttachmentDecorations();
    };
    this.registerEvent(this.app.metadataCache.on("deleted", onAttachmentChange));
    this.registerEvent(this.app.vault.on("create", onAttachmentChange));
    this.registerEvent(this.app.vault.on("rename", onAttachmentChange));
  }

  openTagSearch(tag: string): void {
    const searchPlugin = (
      this.app as {
        internalPlugins?: {
          getPluginById?: (id: string) => { instance?: { openGlobalSearch: (query: string) => void } } | undefined;
        };
      }
    ).internalPlugins?.getPluginById?.("global-search");
    if (searchPlugin?.instance) {
      const useIntegrated =
        this.graphTags.enabled && !this.graphTags.isExcludedTag(tag);
      const query = useIntegrated
        ? this.graphTags.buildTagSearchQuery(tag)
        : `"${tag.replace(/"/g, '\\"')}"`;
      searchPlugin.instance.openGlobalSearch(query);
    } else {
      new Notice(t("view.notice.searchPluginNotFound"));
    }
  }

  // hadMathJax is part of widget eq(), so the LP nudge rebuilds only fallback math widgets.
  private onMathJaxReady(): void {
    window.setTimeout(() => {
      if (this.unloading) return;
      upgradeMathFallbacks();
      this.forEachView((view) => view.composer?.redraw());
      this.redrawNotes(vaultFilesChanged);
    }, 100);
  }

  refreshAttachmentDecorations(): void {
    this.redrawNotes(vaultFilesChanged, true);
  }

  /** Redraws the posts in every open note; `rerender` also redraws the ones in Reading view. */
  private redrawNotes(effect: typeof vaultFilesChanged, rerender = false): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) return;

      const previewMode = (view as { previewMode?: { rerender?: (full: boolean) => void } }).previewMode;
      if (rerender && previewMode?.rerender) {
        try {
          previewMode.rerender(true);
        // eslint-disable-next-line no-empty -- intentional no-op
        } catch {}
      }

      const cm = (view.editor as { cm?: { dispatch?: (tr: { effects: unknown }) => void } })?.cm;
      if (cm?.dispatch) {
        try {
          cm.dispatch({ effects: effect.of(null) });
        // eslint-disable-next-line no-empty -- intentional no-op
        } catch {}
      }
    });
  }

  applySubmitGradient(): void {
    for (const doc of this.styleDocs()) {
      doc.body.classList.toggle("wrot-submit-gradient", this.settings.submitGradient);
      doc.body.setAttr("data-wrot-gradient", this.settings.submitGradientMode);
    }
  }

  applyFontFollow(): void {
    for (const doc of this.styleDocs()) {
      doc.body.classList.toggle("wrot-font-follow", this.settings.followObsidianFontSize);
    }
    if (this.settings.followObsidianFontSize) {
      // Scale from --font-text-size to preserve the 14:13:12 size ratio.
      this.fontSheet.apply(`/* @css */
        body {
          --wrot-font-text: var(--font-text-size);
          --wrot-font-ui-small: calc(var(--font-text-size) * 0.929);
          --wrot-font-ui-smaller: calc(var(--font-text-size) * 0.857);
          --wrot-font-date: min(var(--font-text-size), 24px);
        }
      `, this.styleDocs());
    } else {
      this.fontSheet.apply(`/* @css */
        body {
          --wrot-font-text: 14px;
          --wrot-font-ui-small: 13px;
          --wrot-font-ui-smaller: 12px;
          --wrot-font-date: 14px;
        }
      `, this.styleDocs());
    }
  }

  // Theme values are read here, not from activeDocument: a phone sidebar is its own document and
  // still has the previous theme when "css-change" fires.
  get mainDoc(): Document {
    return this.app.workspace.rootSplit.doc;
  }

  // Only the active mode's theme values are readable; the other mode falls back to FIXED_PALETTE.
  paletteColor(key: PaletteKey): string {
    const picked = validHex(this.settings[key], "");
    if (picked) return picked;
    const isDark = this.mainDoc.body.classList.contains("theme-dark");
    const text = key.endsWith("Dark") === isDark ? readThemeColor(this.mainDoc, "--text-normal") : null;
    if (!text) return FIXED_PALETTE[key];
    if (key.startsWith("text")) return darkenColor(text, 12);
    const pane = readThemeColor(
      this.mainDoc,
      this.settings.viewPlacement === "main" ? "--background-primary" : "--background-secondary"
    );
    return pane ? blendColor(pane, text, 0.07) : FIXED_PALETTE[key];
  }

  /** The background and text of an ordinary post in the active mode; a tag rule without its own follows them. */
  postColors(): { bg: string; text: string } {
    const isDark = this.mainDoc.body.classList.contains("theme-dark");
    return {
      bg: this.paletteColor(isDark ? "bgColorDark" : "bgColorLight"),
      text: this.paletteColor(isDark ? "textColorDark" : "textColorLight"),
    };
  }

  /** Whether a color is what an ordinary post has, or had before 3.5.0, in either mode. */
  isPostColor(kind: "bg" | "text", color: string): boolean {
    return ([`${kind}ColorLight`, `${kind}ColorDark`] as const).some(
      (key) => color === this.paletteColor(key) || color === FIXED_PALETTE[key]
    );
  }

  applyBgColor(): void {
    const isDark = this.mainDoc.body.classList.contains("theme-dark");
    const { bg: bgColor, text: textColor } = this.postColors();
    const mutedColor = blendColor(textColor, bgColor, 0.45);
    const css = buildPaletteCss({
      bgColor,
      hoverColor: darkenColor(bgColor, 10),
      textColor,
      mutedColor,
      faintColor: blendColor(textColor, bgColor, 0.6),
      unresolvedLinkColor: blendColor(textColor, bgColor, 0.3),
      codeLightness: codeLightness(textColor, bgColor),
      highlightTheme: readThemeHighlightColors(this.mainDoc, isDark),
      diagramTheme: readDiagramTheme(this.mainDoc),
    });
    this.bgSheet.apply(boostSelectors(css, 2), this.styleDocs());
    const old = this.cardColors;
    if (old?.bg === bgColor && old.muted === mutedColor) return;
    this.cardColors = { bg: bgColor, muted: mutedColor };
    if (this.settings.skyColors) this.repaintSky(old !== null);
  }

  /**
   * The sky of the moment a post was written, as a background image; null while that is off, and
   * for a post whose tag rule gives it a background of its own.
   */
  skyOf(postedAt: number, ruleClass?: string | null): string | null {
    // Before the layout is ready there are no colors yet; applyBgColor repaints once it has them.
    if (!this.settings.skyColors || !this.cardColors || isNaN(postedAt)) return null;
    const ruleBg = ruleClass && this.ruleOfClass(ruleClass)?.bgColor;
    if (ruleBg && ruleBg !== this.cardColors.bg) return null;
    let sky = this.skies.get(postedAt);
    if (!sky) {
      const { bg, muted } = this.cardColors;
      sky = skyGradient(postedAt, parsePlace(this.settings.skyPlace) ?? placeOfTimeZone(), bg, muted);
      this.skies.set(postedAt, sky);
    }
    return sky;
  }

  /** Paints a post, in the timeline or in Reading view, with its sky. */
  paintSky(el: HTMLElement, postedAt: number): void {
    el.setAttr("data-wrot-posted", postedAt);
    const sky = this.skyOf(postedAt, ruleClassOf(el));
    el.toggleClass("wrot-sky", sky !== null);
    if (sky) el.style.setProperty("background-image", sky);
    else el.style.removeProperty("background-image");
  }

  private repaintDrawnSkies(): void {
    for (const doc of this.styleDocs()) {
      doc.querySelectorAll<HTMLElement>("[data-wrot-posted]").forEach((el) => {
        this.paintSky(el, Number(el.getAttr("data-wrot-posted")));
      });
    }
  }

  /**
   * Repaints every sky after its setting or the colors change. Reading view keeps parts of a note
   * out of the page, so it is drawn again.
   */
  repaintSky(rerender = true): void {
    this.skies.clear();
    this.repaintDrawnSkies();
    this.redrawNotes(tagRulesChanged, rerender);
  }

  findTagColorRule(memoTags: string[]): TagColorRule | null {
    if (!this.settings.tagColorRulesEnabled) return null;
    const rules = this.settings.tagColorRules;
    if (!rules || rules.length === 0 || !memoTags || memoTags.length === 0) return null;
    for (const raw of memoTags) {
      const tag = normalizeTag(raw);
      if (!tag) continue;
      for (const rule of rules) {
        const ruleTag = normalizeTag(rule.tag);
        if (!ruleTag) continue;
        if (ruleTag === tag) return rule;
      }
    }
    return null;
  }

  // Scans every rule: findTagColorRule stops at the first tag matching any rule, so a memo
  // with both a colour tag and a flagged tag could slip through depending on tag order.
  matchesRuleFlag(
    memoTags: string[],
    hasFlag: (rule: TagColorRule) => boolean
  ): boolean {
    if (!this.settings.tagColorRulesEnabled) return false;
    const rules = this.settings.tagColorRules;
    if (!rules || rules.length === 0 || !memoTags || memoTags.length === 0) return false;

    const flagged = new Set<string>();
    for (const rule of rules) {
      if (!hasFlag(rule)) continue;
      const ruleTag = normalizeTag(rule.tag);
      if (ruleTag) flagged.add(ruleTag);
    }
    if (flagged.size === 0) return false;

    return memoTags.some((raw) => {
      const tag = normalizeTag(raw);
      return tag !== "" && flagged.has(tag);
    });
  }

  /** Whether these tags fall under a rule hiding them from the timeline at this hour. */
  hiddenFromTimeline(memoTags: string[], hour = currentHour()): boolean {
    return this.matchesRuleFlag(memoTags, (rule) => rule.hideFromTimeline === true && hidesAt(rule, hour));
  }

  /** The wrot-tag-rule-<n> class for the first rule these tags match, if any. */
  ruleClassFor(tags: string[]): string | null {
    const rule = this.findTagColorRule(tags);
    const idx = rule ? this.settings.tagColorRules.indexOf(rule) : -1;
    return idx < 0 ? null : `wrot-tag-rule-${idx}`;
  }

  getTagRuleClassForContent(content: string): string | null {
    return this.ruleClassFor(content.match(tagPattern()) ?? []);
  }

  private ruleOfClass(ruleClass: string): TagColorRule | undefined {
    const m = ruleClass.match(/^wrot-tag-rule-(\d+)$/);
    return m ? this.settings.tagColorRules?.[parseInt(m[1], 10)] : undefined;
  }

  getRuleAccentColor(ruleClass: string): string | null {
    const rule = this.ruleOfClass(ruleClass);
    if (!rule) return null;
    const hexRe = /^#[0-9a-fA-F]{6}$/;
    if (rule.accentColor && hexRe.test(rule.accentColor)) return rule.accentColor;
    return null;
  }

  applyCalendarDayShape(): void {
    const radiusMap = { circle: "50%", rounded: "6px", square: "0px" } as const;
    const radius = radiusMap[this.settings.calendarDayShape ?? "circle"];
    for (const doc of this.styleDocs()) {
      doc.body.style.setProperty("--wrot-cal-day-radius", radius);
    }
  }

  // `document`, not activeDocument: the latter follows focus and would send styles to the wrong window.
  // The leaves' own documents are asked for as well: under the phone's native interface the
  // sidebars live in separate web views, which Obsidian opens without a "window-open".
  private styleDocs(): Document[] {
    const docs = new Set([document, ...this.popoutDocs]);
    this.app.workspace.iterateAllLeaves((leaf) => {
      docs.add(leaf.view.containerEl.ownerDocument);
    });
    return [...docs];
  }

  syncStyleDocs(): void {
    const docs = this.styleDocs();
    this.bgSheet.sync(docs);
    this.tagRuleSheet.sync(docs);
    this.fontSheet.sync(docs);
    this.applyFontFollow();
    this.applySubmitGradient();
    this.applyCalendarDayShape();
  }

  applyTagColorRules(): void {
    this.tagRuleSheet.remove();
    if (!this.settings.tagColorRulesEnabled) return;
    const rules = this.settings.tagColorRules || [];
    if (rules.length === 0) return;

    const isDark = this.mainDoc.body.classList.contains("theme-dark");
    const { bg, text } = this.postColors();
    const colored = rules.map((r) => ({ ...r, bgColor: r.bgColor || bg, textColor: r.textColor || text }));
    const css = buildTagRuleCss(colored, readThemeHighlightColors(this.mainDoc, isDark), readDiagramTheme(this.mainDoc));
    if (css.length === 0) return;

    this.tagRuleSheet.apply(boostSelectors(css, 4), this.styleDocs());
  }

  refreshReadingViews(): void {
    // Sweep stale wrot-tag-rule-<n> classes off existing blocks; settings-UI classes lack the numeric suffix.
    const sweepSelector =
      '.wrot-card[class*="wrot-tag-rule-"], ' +
      'div.block-language-wr[class*="wrot-tag-rule-"], ' +
      'pre[class*="wrot-tag-rule-"], ' +
      '.cm-line[class*="wrot-tag-rule-"], ' +
      '.code-block-flair[class*="wrot-tag-rule-"], ' +
      '.copy-code-button[class*="wrot-tag-rule-"], ' +
      '.wrot-flair-bg[class*="wrot-tag-rule-"]';
    const docs = this.styleDocs();
    for (const doc of docs) {
      doc.querySelectorAll<HTMLElement>(sweepSelector).forEach(stripRuleClasses);
    }

    if (!this.settings.tagColorRulesEnabled) return;

    const codeBlocks = docs.flatMap((doc) =>
      Array.from(
        doc.querySelectorAll('code.language-wr, .block-language-wr code, pre > code[class*="language-wr"]')
      )
    );
    codeBlocks.forEach((code) => {
      const block = code.closest<HTMLElement>(".block-language-wr") || code.closest("pre");
      if (!block) return;

      const targets: HTMLElement[] = [block];
      const container = block.parentElement;
      if (container) {
        container.querySelectorAll<HTMLElement>(".code-block-flair, .copy-code-button").forEach((el) => targets.push(el));
      }
      block.querySelectorAll<HTMLElement>(".code-block-flair, .copy-code-button").forEach((el) => targets.push(el));

      const rawText = code.getAttribute("data-wrot-original") || code.textContent || "";
      const blockTags = matchTags(rawText);
      const cls = this.ruleClassFor(blockTags);
      if (!cls) return;
      for (const t of targets) t.classList.add(cls);
    });
  }

  refreshAllWrDecorations(): void {
    this.refreshViews();
    this.refreshReadingViews();
    reapplyQuoteCardRules(this.styleDocs(), (content) => this.getTagRuleClassForContent(content));
    this.redrawNotes(tagRulesChanged);
    this.repaintDrawnSkies();
  }

  /** Runs `fn` against every open Wrot view, in the main window and any popout. */
  // A leaf restored with the workspace but not yet shown holds a deferred placeholder, not a
  // WrotView; it builds from current plugin state when first shown, so it is skipped here.
  forEachView(fn: (view: WrotView) => void): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_WROT)) {
      if (leaf.view instanceof WrotView) fn(leaf.view);
    }
  }

  refreshViews(): void {
    this.forEachView((view) => {
      // eslint-disable-next-line @typescript-eslint/no-floating-promises -- fire-and-forget; failure is non-critical
      view.refresh();
    });
  }

  updateSubmitButton(): void {
    this.forEachView((view) => view.refreshSubmitButton());
  }

  updateToolbarLayout(): void {
    this.forEachView((view) => view.applyToolbarLayout());
  }

  onunload(): void {
    this.unloading = true;
    setMathJaxReadyHandler(null);
    // Stop the background reconcile first: otherwise it keeps injecting after the cleanup below.
    this.graphTags?.stop();
    this.graphTags?.removeAll();
    this.bgSheet.remove();
    this.tagRuleSheet.remove();
    this.fontSheet.remove();
    for (const doc of this.styleDocs()) {
      doc.body.classList.remove("wrot-font-follow", "wrot-submit-gradient");
      doc.body.removeAttribute("data-wrot-gradient");
    }
  }

  /** Opens Obsidian's settings on Wrot's tab. `app.setting` is internal, so it is probed first. */
  openSettings(): void {
    const settingApi = (this.app as { setting?: { open?: () => void; openTabById?: (id: string) => void } }).setting;
    if (settingApi?.open && settingApi?.openTabById) {
      settingApi.open();
      settingApi.openTabById(this.manifest.id);
    }
  }

  /** Opens the timeline at `placement`, which also becomes the placement setting. */
  private async openAt(placement: WrotSettings["viewPlacement"]): Promise<void> {
    if (this.settings.viewPlacement !== placement) {
      this.settings.viewPlacement = placement;
      await this.saveSettings();
      await this.relocateView();
    }
    await this.activateView();
  }

  async activateView(focusInput = true): Promise<WorkspaceLeaf> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_WROT);
    let leaf = existing[0];
    if (!leaf) {
      leaf = this.createLeaf();
      await leaf.setViewState({ type: VIEW_TYPE_WROT, active: true });
    }
    await workspace.revealLeaf(leaf);
    if (focusInput) this.focusViewInput(leaf);
    return leaf;
  }

  /**
   * Takes over every opening of a post link (`note#^wr-T`): Obsidian alone can't scroll to a post.
   * openLinkText is where Obsidian routes link clicks from reading view, live preview and
   * Wrot's own rendering; quote cards pass through via openLinkNatively.
   */
  private patchLinkOpening(): void {
    // Held as a plain property: the original is called with call(), never as a detached method.
    const workspace = this.app.workspace as unknown as { openLinkText: Workspace["openLinkText"] };
    const orig = workspace.openLinkText;
    let active = true;
    const patched: typeof orig = (linktext, sourcePath, newLeaf, openViewState) => {
      const m = active && !openingNatively() ? linktext.match(POST_LINK_RE) : null;
      if (!m) return orig.call(workspace, linktext, sourcePath, newLeaf, openViewState);
      // Rebuilt from the match: the original text may still be wrapped in [[ ]].
      const open = (leaf: PaneType | boolean | undefined) =>
        orig.call(workspace, `${m[1]}#^wr-${m[2]}`, sourcePath, leaf, openViewState);
      return this.openPostLink(m[1], m[2], sourcePath, newLeaf, open).catch(() => open(newLeaf));
    };
    workspace.openLinkText = patched;
    this.register(() => {
      // Another plugin may have wrapped ours since; then only switch ours off.
      if (workspace.openLinkText === patched) workspace.openLinkText = orig;
      else active = false;
    });
  }

  private async openPostLink(
    linkpath: string,
    blockTime: string,
    sourcePath: string,
    newLeaf: PaneType | boolean | undefined,
    open: (newLeaf: PaneType | boolean | undefined) => Promise<void>
  ): Promise<void> {
    const file = this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
    const memo = file
      ? parseMemos(await this.app.vault.cachedRead(file)).find((m) => blockTimeOf(m.time) === blockTime)
      : undefined;
    if (!file || !memo) return open(newLeaf);
    if (this.settings.postLinkTarget === "timeline" && (await this.showInTimeline(file, memo, blockTime))) return;
    await jumpToPostInNote(this.app, file, memo, {
      open,
      newLeaf,
      resolveRuleAccent: (ruleClass) => this.getRuleAccentColor(ruleClass),
    });
  }

  /** False when the timeline has no way to show the post. */
  private async showInTimeline(file: TFile, memo: Memo, blockTime: string): Promise<boolean> {
    const date = moment(blockTime.slice(0, 8), "YYYYMMDD");
    // The timeline reaches a note only as the one for a date.
    if (getDailyNoteFile(this.app, date)?.path !== file.path) return false;
    if (this.hiddenFromTimeline(memo.tags)) return false;
    const leaf = await this.activateView(false);
    if (!(leaf.view instanceof WrotView)) return false;
    await leaf.view.jumpToPost(date, blockTime);
    return true;
  }

  private createLeaf(): WorkspaceLeaf {
    const { workspace } = this.app;
    switch (this.settings.viewPlacement) {
      case "left":
        return workspace.getLeftLeaf(false)!;
      case "right":
        return workspace.getRightLeaf(false)!;
      case "main":
      default:
        return workspace.getLeaf("tab");
    }
  }

  /**
   * Moves the timeline to the placement just chosen in settings, opening it there when no view
   * is open: Obsidian lists only open views in a sidebar, so the choice would seem to do nothing.
   *
   * Order matters: focusing a leaf (setViewState `active: true`, or the app's own fallback
   * when the active leaf is detached) closes the settings modal in the same window. So the
   * new leaf is opened and made active without focus first, and only then the old ones go.
   */
  async relocateView(): Promise<void> {
    this.applyBgColor();
    this.applyTagColorRules();
    const { workspace } = this.app;
    const old = workspace.getLeavesOfType(VIEW_TYPE_WROT);
    const leaf = this.createLeaf();
    await leaf.setViewState({ type: VIEW_TYPE_WROT, active: false });
    workspace.setActiveLeaf(leaf, { focus: false });
    for (const l of old) l.detach();
    await workspace.revealLeaf(leaf);
  }

  private focusViewInput(leaf: WorkspaceLeaf): void {
    if (leaf.view instanceof WrotView) leaf.view.focusInput();
  }

  /**
   * Before 3.10.0 a rule stored the ordinary colors of the moment it was added. Where both are
   * still those, they were never picked: blank them, so that the rule follows light and dark. Once
   * per mode, as a theme's colors can only be read in the mode that is active.
   */
  private async releaseUnchangedRuleColors(): Promise<void> {
    const { tagColorRules: rules, ruleColorsReleased: done } = this.settings;
    const mode = this.mainDoc.body.classList.contains("theme-dark") ? "dark" : "light";
    if (rules.length === 0 || done.includes(mode)) return;
    const unchanged = rules.filter((r) => this.isPostColor("bg", r.bgColor) && this.isPostColor("text", r.textColor));
    for (const rule of unchanged) rule.bgColor = rule.textColor = "";
    if (unchanged.length > 0) await this.saveTagRules();
    this.settings.ruleColorsReleased = [...done, mode];
    await this.saveSettings();
  }

  /**
   * Everything that waits for layout, in the order it has to happen.
   *
   * Pins and tag rules come off disk first: the settings tab enumerates the rules the moment
   * it is registered, the tag-rule sheet is built from them, and the graph integration reads
   * which rules opt out of it. Anything drawn before they arrived carries no rule class, so
   * the same re-apply a settings change uses puts them on -- skipped when there are no rules,
   * which is the default and costs nothing.
   */
  private async startDeferredWork(): Promise<void> {
    await this.deferredState;
    await this.releaseUnchangedRuleColors();
    const settingTab = new WrotSettingTab(this.app, this);
    const redrawTagRules = () => {
      this.applyTagColorRules();
      this.refreshAllWrDecorations();
      this.graphTags.rebuild();
      if (settingTab.containerEl.isShown()) settingTab.update();
    };
    this.patchTagRename(redrawTagRules);

    // Another device's pins (and pin limit), tag rules and tag history arrive by sync rewriting
    // their files. Our own saves echo back too, so nothing is redrawn unless what is read
    // differs from what is held.
    const pinsPath = this.pluginFilePath(PINS_FILE);
    const rulesPath = this.pluginFilePath(TAG_RULES_FILE);
    const tagsPath = this.tagHistoryPath();
    if (pinsPath) {
      const followPinsFile = () => {
        const held = () => JSON.stringify([this.settings.pins, this.settings.scheduledPins]);
        const before = held();
        const limitBefore = this.settings.pinLimit;
        void this.reloadPins().then(() => {
          const limitChanged = this.settings.pinLimit !== limitBefore;
          if (limitChanged && settingTab.containerEl.isShown()) settingTab.update();
          if (limitChanged || held() !== before) this.forEachView((view) => void view.followSyncedPins());
        });
      };
      const followTagRules = () => {
        void this.reloadTagRules().then((changed) => {
          if (changed) redrawTagRules();
        });
      };
      const followAll = () => {
        followPinsFile();
        followTagRules();
        void this.reloadRecentTags();
      };
      const vault = this.app.vault as unknown as {
        on(name: "raw", cb: (path: string) => void): EventRef;
      };
      // On mobile, these files changed by sync raise no signal of their own (seen with iCloud on
      // iPhone), so they are also re-read when a note changes and when the app comes back.
      this.registerEvent(
        vault.on("raw", (path) => {
          if (path === pinsPath) followPinsFile();
          else if (path === rulesPath) followTagRules();
          else if (path === tagsPath) void this.reloadRecentTags();
          else if (Platform.isMobile && path.endsWith(".md")) followAll();
        })
      );
      if (Platform.isMobile) {
        this.registerDomEvent(activeDocument, "visibilitychange", () => {
          if (activeDocument.visibilityState === "visible") followAll();
        });
      }
    }

    // Registering evaluates getSettingDefinitions() immediately, so it stays off the load path.
    this.addSettingTab(settingTab);
    this.applyTagColorRules();
    if (this.settings.tagColorRulesEnabled && this.settings.tagColorRules.length > 0) {
      this.refreshAllWrDecorations();
    } else if (this.settings.pins.length > 0 || this.settings.scheduledPins.length > 0) {
      // A timeline restored with the workspace drew before the pins were known.
      this.refreshViews();
    }
    // Same story for the toolbar: a form built before layout.json arrived shows the
    // shipped arrangement, so redraw it once the saved one is in hand.
    if (this.settings.toolbarLayout.length > 0) this.updateToolbarLayout();
    if (this.draft) this.forEachView((view) => view.restoreDraft());
    void this.graphTags.start();
    this.patchLinkOpening();
    this.registerEvent(this.app.workspace.on("editor-paste", (evt, editor) => {
      if (evt.defaultPrevented) return;
      const target = markdownLinkTarget(evt.clipboardData?.getData("text/plain") ?? "");
      if (!target) return;
      const from = editor.getCursor("from");
      const to = editor.getCursor("to");
      const line = editor.getLine(from.line);
      // Only between the parentheses of a markdown link, as "Insert Markdown link" leaves them.
      if (from.line !== to.line || !line.slice(0, from.ch).endsWith("](") || !line.slice(to.ch).startsWith(")")) return;
      evt.preventDefault();
      editor.replaceSelection(target);
    }));
    if (!this.openingPatched && this.wantsOpenOnStartup()) {
      this.openAfterStartup();
    }
  }

  private wantsOpenOnStartup(): boolean {
    return this.settings.openOnStartup && this.settings.viewPlacement === "main";
  }

  /**
   * Replaces the app's private startup-opening step (`runOpeningBehavior`, called once the
   * workspace is restored) so that, when Wrot is set to open on startup, the "default file to
   * open" (daily note, specific file, new note) is never opened at all; otherwise the original
   * runs untouched. Skipping it, instead of covering it afterwards, is what removes the flash
   * of that file. Settings are read lazily because the hook fires well after loadSettings.
   */
  private patchOpeningBehavior(): void {
    const app = this.app as App & { runOpeningBehavior?: (path: string) => unknown };
    const orig = app.runOpeningBehavior;
    if (typeof orig !== "function") return;
    app.runOpeningBehavior = (path: string) => {
      if (this.wantsOpenOnStartup()) return this.activateView();
      return orig.call(app, path);
    };
    this.openingPatched = true;
    this.register(() => {
      app.runOpeningBehavior = orig;
    });
  }

  /**
   * Fallback for when the private hook above is missing (renamed in a newer Obsidian): brings
   * the timeline to the front once Obsidian has finished its own startup opening.
   *
   * Layout-ready fires before the app applies its "default file to open" setting (daily note,
   * specific file, new note), so a view revealed at layout-ready is covered by that file a
   * moment later. The app marks the container `mod-loading` for the whole startup sequence
   * and clears it right after that opening step, which is the earliest public signal that
   * nothing else will be brought forward. A leaf restored with the workspace is reused.
   */
  private openAfterStartup(): void {
    // The main window's container, even if a restored popout window holds the focus.
    const container = this.app.workspace.containerEl.closest(".app-container");
    if (!container || !container.classList.contains("mod-loading")) {
      void this.activateView();
      return;
    }
    const observer = new MutationObserver(() => {
      if (container.classList.contains("mod-loading")) return;
      observer.disconnect();
      void this.activateView();
    });
    observer.observe(container, { attributes: true, attributeFilter: ["class"] });
    this.register(() => observer.disconnect());
  }

  async loadSettings(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- value from untyped Obsidian/CodeMirror internal API
    const raw = (await this.loadData()) ?? {};
    let dirty = false;
    // loadRecentTags writes tags.json only when it doesn't exist yet.
    const rawRecentTags = (raw as { recentTags?: unknown }).recentTags;
    if (Array.isArray(rawRecentTags)) {
      this.legacyRecentTags = rawRecentTags.filter((v): v is string => typeof v === "string");
    }
    // Pin/rule keys stay in raw on purpose: loadDeferredState drops them only once written elsewhere.
    for (const key of ["autoLinkEnabled", "autoLinkExcludeList", "zenMode", "zenModePins", "recentTags", "cancelLabel", "composerMode"]) {
      if (key in raw) {
        delete (raw as Record<string, unknown>)[key];
        dirty = true;
      }
    }
    if ("graphTagsMode" in raw) {
      const mode = (raw as { graphTagsMode?: unknown }).graphTagsMode;
      (raw as Record<string, unknown>).graphTagsEnabled = mode !== "off";
      delete (raw as Record<string, unknown>).graphTagsMode;
      dirty = true;
    }
    const localizedDefaults: WrotSettings = {
      ...DEFAULT_SETTINGS,
      headerDateFormat: defaultHeaderDateFormat(),
      timestampFormat: defaultTimestampFormat(),
      submitLabel: t("defaults.submitLabel"),
      updateLabel: t("defaults.updateLabel"),
      inputPlaceholder: t("defaults.inputPlaceholder"),
    };
    this.pinFixedUnset = !("pinFixed" in raw);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- value from untyped Obsidian/CodeMirror internal API
    this.settings = Object.assign({}, localizedDefaults, raw);

    // Missing calendarDayShape: fresh installs get "rounded", existing users keep "circle".
    // Presence of viewPlacement (a day-one settings key) tells the two apart.
    if (!("calendarDayShape" in raw)) {
      this.settings.calendarDayShape = ("viewPlacement" in raw) ? "circle" : "rounded";
      dirty = true;
    }

    // Once only, so a later deliberate pick of an old default colour survives.
    if (!("paletteFollowsTheme" in raw)) {
      for (const key of Object.keys(FIXED_PALETTE) as PaletteKey[]) {
        if (this.settings[key].toLowerCase() === FIXED_PALETTE[key]) this.settings[key] = "";
      }
      this.settings.paletteFollowsTheme = true;
      dirty = true;
    }

    // Missing lastLocale (pre-i18n users) only records; it must not reset.
    const currentLocale = getActiveLocale();
    const previousLocale = (raw as { lastLocale?: string }).lastLocale;
    if (previousLocale !== undefined && previousLocale !== currentLocale) {
      this.settings.headerDateFormat = defaultHeaderDateFormat();
      this.settings.timestampFormat = defaultTimestampFormat();
      this.settings.submitLabel = t("defaults.submitLabel");
      this.settings.updateLabel = t("defaults.updateLabel");
      this.settings.inputPlaceholder = t("defaults.inputPlaceholder");
      dirty = true;
    }
    if (previousLocale !== currentLocale) {
      this.settings.lastLocale = currentLocale;
      dirty = true;
    }

    if (dirty) {
      // Written whole, not through writeSettingsFile: the pins and rules may still be living
      // here, and stripping them before loadDeferredState has copied them out would lose them.
      await this.saveData(this.settings);
    }
  }

  /**
   * data.json holds the settings alone.
   *
   * Pins and tag rules stay on `settings` in memory, so every reader is unchanged, but they
   * are stripped on the way out — otherwise the split would last exactly until the next save.
   */
  private async writeSettingsFile(): Promise<void> {
    const toWrite: Record<string, unknown> = { ...this.settings };
    for (const key of MOVED_OUT_OF_SETTINGS) delete toWrite[key];
    await this.saveData(toWrite);
  }

  async saveSettings(): Promise<void> {
    // Waits for the same reason savePins does: stripping the moved keys before they have
    // been copied out would take them with it.
    await this.deferredState;
    await this.writeSettingsFile();
    if (this.ogpCache) {
      this.ogpCache.enabled = this.settings.enableOgpFetch;
    }
  }

  /**
   * data.json is what the user decided; everything that piles up on its own lives beside it.
   *
   * Pins move whenever a memo is pinned from the timeline and tag rules grow with every rule
   * added, so leaving either in the settings file meant it was rewritten by ordinary use and
   * got longer the more the plugin was used. Split out, data.json only changes when a setting
   * does. Each gets its own file for the same reason: pins move daily, rules only when
   * settings are open, and the toolbar arrangement is rewritten on every press while it is
   * being arranged, so one file would drag all of it along with each of them.
   */
  private pluginFilePath(name: string): string | null {
    const dir = this.manifest.dir;
    return dir ? normalizePath(`${dir}/${name}`) : null;
  }

  /** Reads a JSON file kept beside data.json. Returns null when there is nothing to read. */
  private async readSideFile(name: string): Promise<unknown> {
    const path = this.pluginFilePath(name);
    if (!path) return null;
    try {
      if (!(await this.app.vault.adapter.exists(path))) return null;
      return JSON.parse(await this.app.vault.adapter.read(path));
    } catch {
      return null;
    }
  }

  private async writeSideFile(name: string, value: unknown): Promise<void> {
    const path = this.pluginFilePath(name);
    if (!path) return;
    try {
      await this.app.vault.adapter.write(path, JSON.stringify(value));
    } catch {
      // Save failure is non-fatal; the next change tries again.
    }
  }

  private tagHistoryPath(): string | null {
    return this.pluginFilePath("tags.json");
  }

  async loadRecentTags(): Promise<void> {
    const path = this.tagHistoryPath();
    if (!path) return;
    try {
      if (await this.app.vault.adapter.exists(path)) {
        const parsed: unknown = JSON.parse(await this.app.vault.adapter.read(path));
        this.recentTags = Array.isArray(parsed)
          ? parsed.filter((v): v is string => typeof v === "string")
          : [];
      } else if (this.legacyRecentTags) {
        this.recentTags = this.legacyRecentTags;
        await this.saveRecentTags();
      }
    } catch {
      this.recentTags = [];
    }
    this.legacyRecentTags = null;
  }

  /** Adds tags just used to the suggestion history, once that history has been read. */
  async rememberTags(used: string[]): Promise<void> {
    this.sideSaves.tags++;
    // Merging into the list before tags.json is read would write over it.
    await this.deferredState;
    this.recentTags = mergeRecentTags(this.recentTags, used);
    await this.saveRecentTags();
  }

  async saveRecentTags(): Promise<void> {
    this.sideSaves.tags++;
    const path = this.tagHistoryPath();
    if (!path) return;
    try {
      await this.app.vault.adapter.write(path, JSON.stringify(this.recentTags));
    } catch {
      // Save failure is non-fatal; retried on the next post.
    }
  }

  /**
   * Pins and tag rules, read after layout rather than during load.
   *
   * Nothing needs either until then: the tag-rule sheet and the graph-tag integration both
   * already start after layout, and the timeline reads pins only once it is open. Keeping
   * the reads out of onload keeps them out of the startup measurement too.
   */
  async loadDeferredState(): Promise<void> {
    const [pinData, ruleData, layoutData, draftData] = await Promise.all([
      this.readSideFile(PINS_FILE),
      this.readSideFile(TAG_RULES_FILE),
      this.readSideFile(LAYOUT_FILE),
      this.readSideFile(DRAFT_FILE),
      this.loadRecentTags(),
    ]);

    if (typeof draftData === "string") {
      this.draft = draftData;
      this.lastWrittenDraft = draftData;
    }

    // Copy out before data.json drops the keys: clearing first loses them if the app stops between.
    let migrated = false;

    const pins = pinData as { pins?: unknown; scheduledPins?: unknown; pinLimit?: unknown } | null;
    if (pins) {
      this.adoptPinLimit(pins.pinLimit);
      this.settings.pins = Array.isArray(pins.pins) ? (pins.pins as PinEntry[]) : [];
      this.settings.scheduledPins = Array.isArray(pins.scheduledPins)
        ? (pins.scheduledPins as ScheduledPinEntry[])
        : [];
    } else if (this.settings.pins.length > 0 || this.settings.scheduledPins.length > 0) {
      // Written directly rather than through savePins, which waits on this very read.
      await this.writeSideFile(PINS_FILE, {
        pins: this.settings.pins,
        scheduledPins: this.settings.scheduledPins,
      });
      migrated = true;
    }

    if (Array.isArray(ruleData)) {
      this.settings.tagColorRules = ruleData as TagColorRule[];
    } else if (this.settings.tagColorRules.length > 0) {
      await this.writeSideFile(TAG_RULES_FILE, this.settings.tagColorRules);
      migrated = true;
    }

    if (Array.isArray(layoutData)) {
      const known = new Set(DEFAULT_TOOLBAR_LAYOUT.map((slot) => slot.id));
      const kept = (layoutData as ToolbarSlot[]).filter((slot) => known.has(slot?.id));
      this.settings.toolbarLayout = kept;
      if (kept.length !== layoutData.length) await this.writeSideFile(LAYOUT_FILE, kept);
    } else if (this.settings.toolbarLayout.length > 0) {
      await this.writeSideFile(LAYOUT_FILE, this.settings.toolbarLayout);
      migrated = true;
    } else {
      this.settings.toolbarLayout = resolveToolbarLayout(undefined);
      await this.writeSideFile(LAYOUT_FILE, this.settings.toolbarLayout);
    }

    if (this.pinFixedUnset) {
      this.pinFixedUnset = false;
      this.settings.pinFixed =
        this.settings.pins.length > 0 || this.settings.scheduledPins.length > 0;
      migrated = true;
    }

    if (migrated) await this.writeSettingsFile();
  }

  // Both wait on the read first: writing before it lands would put the empty starting value
  // over whatever the file — or the data.json being migrated from — still holds.
  async savePins(): Promise<void> {
    this.sideSaves.pins++;
    await this.deferredState;
    await this.writeSideFile(PINS_FILE, {
      pins: this.settings.pins,
      scheduledPins: this.settings.scheduledPins,
      pinLimit: this.settings.pinLimit,
    });
  }

  /**
   * pins.json carries the limit its pins were trimmed to, so another device takes both at once
   * (data.json keeps the setting too, but syncs apart and is not watched).
   */
  private adoptPinLimit(value: unknown): void {
    if (value === 1 || value === 3 || value === 5) this.settings.pinLimit = value;
  }

  /**
   * A recurring pin's post past its own day: the note keeps that day's checks as written, and
   * the following days' checks live in the pin, changed only from today's pinned card.
   */
  isRepeatLocked(filePath: string, time: string): boolean {
    return (
      this.settings.pins.some((p) => p.repeat && p.file === filePath && p.timestamp === time) &&
      !moment(time).isSame(moment(), "day")
    );
  }

  /** Pins follow their note when it, or a folder holding it, is renamed or moved. */
  private async movePinsOf(oldPath: string, newPath: string, isFolder: boolean): Promise<void> {
    await this.deferredState;
    const moved = (path: string) =>
      path === oldPath ? newPath : isFolder && path.startsWith(`${oldPath}/`) ? newPath + path.slice(oldPath.length) : null;
    let changed = false;
    for (const pin of [...this.settings.pins, ...this.settings.scheduledPins]) {
      const to = moved(pin.file);
      if (to === null) continue;
      pin.file = to;
      changed = true;
    }
    if (!changed) return;
    await this.savePins();
    this.refreshViews();
  }

  /**
   * A note or folder deleted on this device takes its pins with it. Deletions made here (file
   * explorer, delete command) go through trashFile; Obsidian Sync and iCloud remove files
   * underneath it, so a deletion or rename synced in from another device leaves the pins to
   * the pins.json that device wrote.
   */
  private patchTrashFile(): void {
    const fm = this.app.fileManager;
    const orig = fm.trashFile.bind(fm);
    fm.trashFile = async (file: TAbstractFile) => {
      const path = file.path;
      const isFolder = !(file instanceof TFile);
      const result = await orig(file);
      if (!this.app.vault.getAbstractFileByPath(path)) await this.dropPinsOf(path, isFolder);
      return result;
    };
    this.register(() => {
      fm.trashFile = orig;
    });
  }

  private async dropPinsOf(path: string, isFolder: boolean): Promise<void> {
    await this.deferredState;
    const kept = (pin: { file: string }) => pin.file !== path && !(isFolder && pin.file.startsWith(`${path}/`));
    const before = this.settings.pins.length + this.settings.scheduledPins.length;
    this.settings.pins = this.settings.pins.filter(kept);
    this.settings.scheduledPins = this.settings.scheduledPins.filter(kept);
    if (this.settings.pins.length + this.settings.scheduledPins.length === before) return;
    await this.savePins();
    this.refreshViews();
  }

  /**
   * Tag rules follow a tag renamed in Obsidian. `renameTag` is not public API and raises no
   * event; without it the rules just keep the old name.
   */
  private patchTagRename(onRenamed: () => void): void {
    const fm = this.app.fileManager as unknown as {
      renameTag?: (from: string, to: string, ...rest: unknown[]) => Promise<{ changed?: number } | undefined>;
    };
    const orig = fm.renameTag;
    if (typeof orig !== "function") return;
    fm.renameTag = async (from, to, ...rest) => {
      const result = await orig.call(fm, from, to, ...rest);
      if (result?.changed && (await this.renameRuleTags(from, to))) onRenamed();
      return result;
    };
    this.register(() => {
      fm.renameTag = orig;
    });
  }

  private async renameRuleTags(from: string, to: string): Promise<boolean> {
    // Obsidian rewrites only the tags it knows of: posts keep a tag left out of the integration.
    if (!this.graphTags.enabled) return false;
    const rules = this.settings.tagColorRules;
    let changed = false;
    for (const rule of rules) {
      if (this.graphTags.isExcludedTag(rule.tag)) continue;
      const next = renamedTag(rule.tag, from, to);
      if (next === null || next === rule.tag) continue;
      // Merged into a tag with a rule of its own: that rule stands.
      if (rules.some((r) => r !== rule && normalizeTag(r.tag) === normalizeTag(next))) continue;
      rule.tag = next;
      changed = true;
    }
    if (changed) await this.saveTagRules();
    return changed;
  }

  /** Re-reads pins.json, so a change another device synced in is seen before acting on the pins. */
  async reloadPins(): Promise<void> {
    await this.deferredState;
    const saves = this.sideSaves.pins;
    const pins = (await this.readSideFile(PINS_FILE)) as { pins?: unknown; scheduledPins?: unknown; pinLimit?: unknown } | null;
    // A save begun during the read holds newer pins than the file just read.
    if (!pins || saves !== this.sideSaves.pins) return;
    this.adoptPinLimit(pins.pinLimit);
    if (Array.isArray(pins.pins)) this.settings.pins = pins.pins as PinEntry[];
    if (Array.isArray(pins.scheduledPins)) this.settings.scheduledPins = pins.scheduledPins as ScheduledPinEntry[];
  }

  async saveTagRules(): Promise<void> {
    this.sideSaves.rules++;
    await this.deferredState;
    await this.writeSideFile(TAG_RULES_FILE, this.settings.tagColorRules);
  }

  /**
   * Re-reads tagrules.json. Returns whether the rules changed; unchanged rules are kept as the
   * same objects, which an open settings tab edits in place.
   */
  private async reloadTagRules(): Promise<boolean> {
    await this.deferredState;
    const saves = this.sideSaves.rules;
    const data = await this.readSideFile(TAG_RULES_FILE);
    if (!Array.isArray(data) || saves !== this.sideSaves.rules) return false;
    if (JSON.stringify(data) === JSON.stringify(this.settings.tagColorRules)) return false;
    this.settings.tagColorRules = data as TagColorRule[];
    return true;
  }

  private async reloadRecentTags(): Promise<void> {
    await this.deferredState;
    const saves = this.sideSaves.tags;
    const data = await this.readSideFile("tags.json");
    if (!Array.isArray(data) || saves !== this.sideSaves.tags) return;
    this.recentTags = data.filter((v): v is string => typeof v === "string");
  }

  async saveToolbarLayout(): Promise<void> {
    await this.deferredState;
    await this.writeSideFile(LAYOUT_FILE, this.settings.toolbarLayout);
  }

  draftFilePath(): string | null {
    return this.pluginFilePath(DRAFT_FILE);
  }

  /** Re-reads draft.json (it can change through sync). True when it differs from what was last known. */
  async reloadDraft(): Promise<boolean> {
    await this.deferredState;
    const data = await this.readSideFile(DRAFT_FILE);
    const text = typeof data === "string" ? data : "";
    if (text === this.lastWrittenDraft) return false;
    this.draft = text;
    this.lastWrittenDraft = text;
    return true;
  }

  async saveDraft(text: string): Promise<void> {
    this.draft = text;
    await this.deferredState;
    if (text === this.lastWrittenDraft) return;
    this.lastWrittenDraft = text;
    await this.writeSideFile(DRAFT_FILE, text);
  }
}

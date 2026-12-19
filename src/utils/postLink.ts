import type { App, PaneType } from "obsidian";

/**
 * A link to one post: `<note>#^wr-<17-digit T>`. Captures the note and T.
 * Also takes the target still wrapped in [[ ]], which is what a markdown link written as
 * `[text]([[note#^wr-T]])` hands to openLinkText.
 */
export const POST_LINK_RE = /^(?:\[\[)?([^#|[\]]+)#\^wr-(\d{17})(?:\|[^\]]*)?(?:\]\])?$/;

/**
 * A pasted post link rewritten for the parentheses of a markdown link, where Obsidian would read
 * the [[ ]] as part of the note name. Null when the text is not a `[[note#^wr-T]]` link.
 */
export function markdownLinkTarget(text: string): string | null {
  const link = text.trim();
  const m = link.startsWith("[[") && link.endsWith("]]") ? link.match(POST_LINK_RE) : null;
  // Spaces as %20, as Obsidian writes them itself; note names cannot hold the other characters it escapes.
  return m ? `${m[1]}#^wr-${m[2]}`.replace(/ /g, "%20") : null;
}

let native = false;

/** True while openLinkNatively is calling into openLinkText. */
export function openingNatively(): boolean {
  return native;
}

/**
 * Opens a link with Obsidian's own handling, past Wrot's post-link redirect.
 * The redirect reads the flag on entry, which happens synchronously inside this call.
 */
export function openLinkNatively(app: App, linktext: string, sourcePath: string, newLeaf: PaneType | boolean): Promise<void> {
  native = true;
  try {
    return app.workspace.openLinkText(linktext, sourcePath, newLeaf);
  } finally {
    native = false;
  }
}

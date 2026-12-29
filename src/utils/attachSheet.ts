import { App, Platform, setIcon } from "obsidian";
import { t } from "../i18n";

export interface PickedPhoto {
  url: string;
  name: string;
}

/** Photos in Obsidian's iPhone app: the full library, or a panel of recent ones that leads to it. */
interface PhotoPlugin {
  pickPhotos(o: { titles: Record<string, string>; dark: boolean }): Promise<{ files?: PickedPhoto[]; failed?: string[] }>;
  showAttachSheet(o: { kind: "photos"; titles: Record<string, string> }): Promise<void>;
}

/** What the mobile app adds to the page. Not a public API. */
interface Bridge {
  PluginHeaders?: { name: string; methods?: { name: string }[] }[];
  Plugins: { Keyboard: PhotoPlugin };
  /** The address the page can read a file on the device from. */
  convertFileSrc(url: string): string;
}
const bridge = () => (window as unknown as { Capacitor?: Bridge }).Capacitor;

/**
 * What Obsidian's own editing toolbar uses (1.16 and later). A web page can only reach the photos
 * through iOS's menu, and that closes the keyboard. This is not a public API, so it is null
 * wherever the app does not have `method`.
 */
export function photoPlugin(method: keyof PhotoPlugin): PhotoPlugin | null {
  const cap = bridge();
  const keyboard = cap?.PluginHeaders?.find((h) => h.name === "Keyboard");
  const has = keyboard?.methods?.some((m) => m.name === method);
  return Platform.isIosApp && cap && has ? cap.Plugins.Keyboard : null;
}

/** Obsidian's side of the photo panel. `attachSheet` is set while a note has it open. */
export function noteKeyboard(app: App): { attachSheet: string | null; setMode(mode: string): void } | undefined {
  return (app as unknown as { mobileToolbar?: { keyboard?: ReturnType<typeof noteKeyboard> } }).mobileToolbar?.keyboard;
}

/** Reads a photo the app handed over. It is a file on the device, which requestUrl cannot read. */
export async function readPhoto({ url, name }: PickedPhoto): Promise<File> {
  const blob = await (await window.fetch(bridge()?.convertFileSrc(url) ?? url)).blob();
  const ext = /\.(png|jpe?g|gif|webp|hei[cf])$/i.exec(name)?.[1].toLowerCase();
  const type = blob.type.startsWith("image/") || !ext ? blob.type : `image/${ext.replace("jpg", "jpeg")}`;
  return new File([blob], name, { type });
}

export type AttachSource = "photos" | "camera" | "files";

const ROWS = [
  ["photos", "image", "view.photos"],
  ["camera", "camera", "view.camera"],
  ["files", "folder", "view.files"],
] as const;

/**
 * Stands in for iOS's own photo/file menu, which closes the keyboard as soon as it is up. It opens
 * under the form rather than over it: iOS draws the caret on top of the page, over any sheet.
 */
export function openAttachSheet(opts: {
  anchor: HTMLElement;
  form: HTMLElement;
  // Parent that hosts the sheet (the view body), so it never spills out of the pane.
  container: HTMLElement;
  /** Whether a press must leave the focus, and with it the keyboard, where it is. */
  keepsFocus: () => boolean;
  onPick: (source: AttachSource) => void;
  onClose: () => void;
}): { close: () => void } {
  const { anchor, form, container, keepsFocus, onPick, onClose } = opts;
  const backdrop = container.createDiv({ cls: "wrot-attach-backdrop", attr: { tabindex: "-1" } });
  const sheet = container.createDiv({ cls: "wrot-attach-sheet" });
  sheet.createDiv({ cls: "wrot-attach-title", text: t("view.attachSheet") });

  const place = (): void => {
    const box = container.getBoundingClientRect();
    const top = Math.max(anchor.getBoundingClientRect().bottom, form.getBoundingClientRect().bottom) - box.top + 4;
    sheet.setCssStyles({ top: `${top}px`, maxHeight: `${Math.max(0, box.height - top - 8)}px` });
  };
  const resized = new (container.win as typeof window).ResizeObserver(place);

  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    resized.disconnect();
    container.removeEventListener("keydown", onKey, true);
    backdrop.remove();
    sheet.remove();
    onClose();
  };

  for (const [source, icon, label] of ROWS) {
    const row = sheet.createDiv({ cls: "wrot-attach-row tappable" });
    setIcon(row, icon);
    row.createDiv({ cls: "wrot-attach-name", text: t(label) });
    row.addEventListener("click", () => {
      close();
      onPick(source);
    });
  }
  // On mousedown, not pointerdown: that one can cut iOS's keyboard off from the field.
  for (const el of [backdrop, sheet]) {
    el.addEventListener("mousedown", (e) => {
      if (keepsFocus()) e.preventDefault();
    });
  }
  backdrop.addEventListener("click", close);
  container.addEventListener("keydown", onKey, true);
  resized.observe(container);
  resized.observe(form);
  place();
  if (!keepsFocus()) backdrop.focus({ preventScroll: true });
  return { close };
}

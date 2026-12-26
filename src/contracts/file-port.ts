import type { AttachedFileDraft } from "../domain/conversation.js";
import type { ImageDesktopAPI } from "./images.js";
import type { MobileShot } from "./mobile-panels.js";

export type ImageBytes = { data: string; contentType: string };

/** A file as a screen shows it. `truncated` says the end of a long one was left out. */
export type FileContent =
  | { status: "text"; path: string; text: string; truncated: boolean }
  | { status: "image"; path: string; data: string; contentType: string }
  | { status: "binary"; path: string; bytes: number };

/** Files dropped or pasted into the window, and the images kept for composers and replies. */
export type FilePort = {
  runtime: Pick<ImageDesktopAPI, "saveAttachment" | "preserveMessageImages" | "readMessageImage" | "downloadImage"> & {
    /** Keeps a file sent from elsewhere, given as base64, and answers where. */
    saveFile(name: string, data: string): Promise<string>;
    /** An image sent with a message of `taskId`'s, from whichever computer holds that thread. A preview is cut small. */
    readSentImage(file: string, preview: boolean, taskId: string): Promise<ImageBytes>;
    /** A picture this app took of a page or a device, made light for a phone. */
    phoneShot(picture: { path: string; width: number; height: number }, seen?: string): Promise<MobileShot>;
    /**
     * A file on this machine, found under `roots` when its path is relative. One outside every root is
     * refused unless `anywhere`.
     */
    readFile(roots: string[], file: string, anywhere: boolean): Promise<FileContent>;
  };
  windowCalls: Pick<ImageDesktopAPI, "saveAttachment" | "readAttachment" | "readAttachmentContext"> & {
    /** What each of those paths is. A path that is neither a file nor a folder is left out. */
    describeFiles(paths: string[]): Promise<AttachedFileDraft[]>;
  };
  windowOwn: {
    /** Where a dropped or pasted file sits on this machine. Empty for anything that is not a file on disk. */
    pathForFile(file: File): string;
  };
};

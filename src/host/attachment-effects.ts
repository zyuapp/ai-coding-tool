import { errorMessage } from "../contracts/errors.js";
import type { OutgoingAttachment, RunAttachment } from "../domain/conversation.js";
import type { RuntimeDesktop } from "./runtime-desktop.js";
import type { EffectHandlers } from "./effect-host.js";
import type { HostModule } from "./host-module.js";

/**
 * A staged image that carries no marks is already on disk. One that does arrives with the marks
 * already drawn into its source by the composer that drew them, so only the file needs writing.
 * One another computer sent ahead arrives as its file alone, marks and all.
 */
async function written(attachment: OutgoingAttachment, desktop: RuntimeDesktop): Promise<RunAttachment> {
  const path = attachment.path !== undefined && (attachment.annotations.length === 0 || !attachment.source)
    ? attachment.path
    : await desktop.saveAttachment(attachment.source.replace(/^data:[^,]*,/, ""), attachment.path);
  return {
    path,
    labels: attachment.annotations.filter((annotation) => annotation.kind === "box").map((annotation) => annotation.text),
    ...(attachment.context ? { context: attachment.context } : {}),
  };
}

/** The composer's images on their way out, and the files a phone sent, which the message they ride waits for. */
export const attachmentEffects = {
  "send-attachments": async ({ type: _type, attachments, files, ...carrier }, { dispatch, desktop }) => {
    const { taskId, start } = carrier;
    try {
      const [saved, kept] = await Promise.all([
        Promise.all(attachments.map((attachment) => written(attachment, desktop))),
        Promise.all((files ?? []).map(async (file) => ({ id: crypto.randomUUID(), path: await desktop.saveFile(file.name, file.data), name: file.name }))),
      ]);
      const ids = attachments.map((attachment) => attachment.id);
      await dispatch({ type: "attachments.saved", ...carrier, ids, attachments: saved, ...(kept.length ? { files: kept } : {}) });
    } catch (error) {
      await dispatch({ type: "attachments.failed", ...(taskId === undefined ? {} : { taskId }), ...(start ? { start } : {}), message: errorMessage(error) });
    }
  },
} satisfies EffectHandlers<"send-attachments">;

export const attachmentHost = { effects: attachmentEffects } satisfies HostModule;

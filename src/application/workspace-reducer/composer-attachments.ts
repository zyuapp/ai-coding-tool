/** The images a composer sends: what has to be on disk first, and what stopped them getting there. */
import { reduceSending } from "./sending.js";
import { afterward, type SliceTransition } from "./slice.js";
import type { WorkspaceInput } from "./types.js";
import { attachmentSendFor, MAIN_COMPOSER, type AttachmentSendState } from "../composer-attachments.js";
import { imagesFor, withImages } from "../composer-drafts.js";
import { promptKey, type WorkspaceState } from "../workspace-state.js";
import type { ComposerState } from "../state/composer.js";
import { MAX_ATTACHMENTS, type Annotation, type AttachedFile, type OutgoingAttachment, type OutgoingFile, type RunAttachment } from "../../domain/conversation.js";
import type { ThreadStart } from "../../contracts/task-commands.js";

const MOVED_DRAFT_ERROR = "The images were not sent because you left the new thread. Send them again from there.";

export const ATTACHMENT_INPUTS = ["attachments.send", "attachments.saved", "attachments.failed", "attachments.notice", "attachments.prepare"] as const;
type AttachmentInput = Extract<WorkspaceInput, { type: (typeof ATTACHMENT_INPUTS)[number] }>;

/** Where the images are going, and the message they ride when it comes with its own words, as a phone's does. */
type Carrier = { taskId?: string; messageId?: string; steer?: boolean; text?: string; annotations?: Annotation[]; start?: ThreadStart };

export type AttachmentEvent =
  /** The composer's images, now on disk, and the ids of the ones the strip can let go of. */
  | Carrier & { type: "attachments.saved"; ids: string[]; attachments: RunAttachment[]; files?: AttachedFile[] }
  | { type: "attachments.failed"; taskId?: string; start?: ThreadStart; message: string };

/** Writes a composer's images out, then sends the message they ride, in that order. */
export type AttachmentEffect = Carrier & { type: "send-attachments"; attachments: OutgoingAttachment[]; files?: OutgoingFile[] };

/** The images a composer sends are the composer's own. */
type Own = ComposerState;

function withSend(state: Own, taskId: string | undefined, send: AttachmentSendState): Pick<Own, "attachmentSends"> {
  return { attachmentSends: { ...state.attachmentSends, [taskId ?? MAIN_COMPOSER]: send } };
}

/** A marked image leaves as a new file, so its draft follows that file until the run that carries it starts. */
function withWrittenImages(state: WorkspaceState, { taskId, ids, attachments }: Extract<AttachmentInput, { type: "attachments.saved" }>): Pick<Own, "images"> {
  const key = taskId ?? attachmentSendFor(state.attachmentSends).draftKey ?? promptKey(state);
  return withImages({ images: state.images }, key, imagesFor(state, key).map((image) => {
    const at = ids.indexOf(image.id);
    return at < 0 ? image : { ...image, path: attachments[at]!.path };
  }));
}

/** What of `input` says where its images go and what they ride. */
function carrierOf({ taskId, messageId, steer, text, annotations, start }: Carrier): Carrier {
  return {
    ...(taskId === undefined ? {} : { taskId }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(steer ? { steer } : {}),
    ...(text === undefined ? {} : { text }),
    ...(annotations?.length ? { annotations } : {}),
    ...(start ? { start } : {}),
  };
}

/** The images' send. Words that came with them, even none, go with them; otherwise the composer's own are sent. */
function sent(state: WorkspaceState, input: Carrier, attachments: RunAttachment[], files: AttachedFile[] = []): SliceTransition<Own> {
  const { taskId, messageId, steer, text, annotations, start } = input;
  return reduceSending(state, {
    type: "task.send",
    ...(taskId === undefined ? {} : { taskId }),
    ...(messageId === undefined ? {} : { messageId }),
    attachments,
    ...(steer && !start ? { steer } : {}),
    ...(text !== undefined || start ? { text: text ?? "", ...(annotations ? { annotations } : {}), ...(files.length ? { files } : {}) } : {}),
    ...start,
  });
}

export function reduceComposerAttachments(state: WorkspaceState, input: AttachmentInput): SliceTransition<Own> {
  const send = attachmentSendFor(state.attachmentSends, input.taskId);
  switch (input.type) {
    case "attachments.send": {
      /** A start that carries its own words and place is no composer's: it neither waits on one nor marks one busy. */
      if (input.start) {
        if (input.attachments.length > MAX_ATTACHMENTS) return { result: { ok: false, message: `You can attach up to ${MAX_ATTACHMENTS} images.` } };
        if (input.attachments.length === 0 && !input.files?.length) return sent(state, input, []);
        const { taskId: _placed, ...carrier } = carrierOf(input);
        return { effects: [{ type: "send-attachments", ...carrier, attachments: input.attachments, ...(input.files?.length ? { files: input.files } : {}) }] };
      }
      /** One send carries the whole strip, so a second cannot start until the first has written and started. */
      const key = input.taskId ?? promptKey(state);
      if (send.busy || Object.values(state.pendingRuns).some((pending) => pending.draftKey === key)) return {};
      /** Pasting and grabbing fill the same strip from different sides, so the total is checked once here. */
      if (input.attachments.length > MAX_ATTACHMENTS) {
        return { patch: withSend(state, input.taskId, { ...send, error: `You can attach up to ${MAX_ATTACHMENTS} images.` }), result: { ok: false, message: `You can attach up to ${MAX_ATTACHMENTS} images.` } };
      }
      if (input.attachments.length === 0 && !input.files?.length) return sent(state, input, []);
      return {
        patch: withSend(state, input.taskId, { busy: true, error: null, sent: send.sent, ...(input.taskId === undefined && input.text === undefined ? { draftKey: key } : {}) }),
        effects: [{ type: "send-attachments", ...carrierOf(input), attachments: input.attachments, ...(input.files?.length ? { files: input.files } : {}) }],
      };
    }

    case "attachments.saved": {
      if (input.start) return sent(state, input, input.attachments, input.files);
      /** The main composer moved on while they were written, so they go to the thread they left from. */
      const left = send.draftKey !== undefined && send.draftKey !== promptKey(state) ? send.draftKey : undefined;
      if (left !== undefined && !state.threads.some((thread) => thread.id === left)) {
        return { patch: withSend(state, input.taskId, { busy: false, error: MOVED_DRAFT_ERROR, sent: [] }), result: { ok: false, message: MOVED_DRAFT_ERROR } };
      }
      const written = { ...withWrittenImages(state, input), ...withSend(state, input.taskId, { busy: false, error: null, sent: input.ids }) };
      return { patch: written, ...sent(afterward(state, { patch: written }), left === undefined ? input : { ...input, taskId: left }, input.attachments, input.files) };
    }

    case "attachments.failed":
      if (input.start) return { result: { ok: false, message: input.message } };
      return { patch: withSend(state, input.taskId, { busy: false, error: input.message, sent: send.sent }), result: { ok: false, message: input.message } };

    /** Only another computer's images have a way to go before they are sent. */
    case "attachments.prepare":
      return {};

    case "attachments.notice":
      if (send.error === input.message) return {};
      return { patch: withSend(state, input.taskId, { ...send, error: input.message }) };
  }
}

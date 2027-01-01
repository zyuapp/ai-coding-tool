/**
 * A message on its way to the computer that holds its thread, shown in that thread from the moment it
 * is sent. It goes by one id on both computers, so that computer's own copy takes its place.
 */
import type { ConversationMessage } from "../domain/conversation.js";
import { createSentMessage } from "../domain/conversation.js";
import { attachmentNameFor } from "../domain/attachment-name.js";
import type { OutgoingAttachment } from "../domain/conversation.js";
import type { SentDraft } from "./computers.js";
import type { WorkspaceState } from "./workspace-state.js";

/** A draft that has left its composer for its thread. */
export type OutgoingMessage = SentDraft & { message: ConversationMessage };

/** The message a draft makes, as the other computer will make it. Nothing when there is nothing in it. */
export function outgoingMessage({ prompt, annotations, pastes }: SentDraft, attachments: readonly OutgoingAttachment[]): ConversationMessage | undefined {
  const text = prompt.trim();
  if (!text && !annotations.length && !pastes.length && !attachments.length) return undefined;
  return createSentMessage({
    text, pastes,
    annotations: annotations.map(({ anchor: _anchored, ...annotation }) => annotation),
    attachments: attachments.map(({ id, source }) => attachmentNameFor(id, source)),
  });
}

/** Whether the computer holding the thread has the message, in the thread or waiting for its run to end. */
export function hasArrived(remote: WorkspaceState, { key, message }: OutgoingMessage): boolean {
  return Boolean(remote.queuedMessages[key]?.some((queued) => queued.id === message.id)
    || remote.threads.find((thread) => thread.id === key)?.messages.some((held) => held.id === message.id));
}

/** Whether a message sent to a thread there now waits behind what it is doing. */
function queuesBehind(remote: WorkspaceState, key: string): boolean {
  return Boolean(remote.activeRuns[key] || remote.threads.find((thread) => thread.id === key)?.limitPause);
}

/** Whether a message is already on its way to starting a run of that thread, which takes no second one. */
export function startsThere(remote: WorkspaceState, key: string): boolean {
  return !queuesBehind(remote, key) && Object.values(remote.pendingRuns).some((pending) => pending.taskId === key && !pending.queuedIds);
}

/** One message shown in its thread: behind the run going there, or as the message a run is starting on. */
function withOne(remote: WorkspaceState, { key, message, steer }: OutgoingMessage): WorkspaceState {
  const { id, text, attachments = [], annotations, pastes } = message;
  if (queuesBehind(remote, key)) {
    const queued = { id, text, prompt: text, attachments, ...(annotations ? { annotations } : {}), ...(pastes ? { pastes } : {}), ...(steer ? { steering: true } : {}) };
    return { ...remote, queuedMessages: { ...remote.queuedMessages, [key]: [...remote.queuedMessages[key] ?? [], queued] } };
  }
  return {
    ...remote,
    threads: remote.threads.map((thread) => thread.id === key && !thread.historySummary ? { ...thread, messages: [...thread.messages, message] } : thread),
    pendingRuns: { ...remote.pendingRuns, [id]: { id, runId: id, origin: "composer", taskId: key, text, prompt: text, attachments } },
  };
}

const shown = new WeakMap<WorkspaceState, { outgoing: readonly OutgoingMessage[]; state: WorkspaceState }>();

/** A paired computer's state with what is on its way there already in its threads. */
export function withOutgoing(remote: WorkspaceState, outgoing: readonly OutgoingMessage[]): WorkspaceState {
  if (!outgoing.length) return remote;
  const held = shown.get(remote);
  if (held?.outgoing === outgoing) return held.state;
  const state = outgoing.filter((sent) => !hasArrived(remote, sent) && remote.threads.some((thread) => thread.id === sent.key)).reduce(withOne, remote);
  shown.set(remote, { outgoing, state });
  return state;
}

import type { NewThreadDraftState } from "../application/state/new-thread-draft.js";
import type { KeyValueStorage } from "../application/task-store.js";
import { errorMessage } from "../contracts/errors.js";
import { currentModel, isAgentEffort, isAgentEngine, isModelId } from "../domain/agent-engine.js";
import { isExecutionPolicy } from "../domain/run.js";
import { isThreadRole } from "../domain/thread-role.js";

/** How a phone's next thread starts, which it picks apart from the window's own draft. */
export type PhoneDraft = NewThreadDraftState;

const PHONE_DRAFTS_KEY = "aicodingtool.phone-drafts.v1";

const isText = (value: unknown) => typeof value === "string";
const isFlag = (value: unknown) => typeof value === "boolean";
const orNull = (check: (value: unknown) => boolean) => (value: unknown) => value === null || check(value);

function isBranch(value: unknown): boolean {
  const branch = value as { name?: unknown; create?: unknown } | null;
  return typeof branch === "object" && branch !== null && isText(branch.name) && isFlag(branch.create);
}

const CHECKS: Record<keyof PhoneDraft, (value: unknown) => boolean> = {
  draftProjectId: orNull(isText),
  draftPolicy: isExecutionPolicy,
  draftBranch: orNull(isBranch),
  draftWorktree: isFlag,
  draftWorktreeId: orNull(isText),
  draftRole: orNull(isThreadRole),
  draftEngine: isAgentEngine,
  draftModel: isModelId,
  draftEffort: isAgentEffort,
  draftFastMode: isFlag,
};

export const PHONE_DRAFT_FIELDS = Object.keys(CHECKS) as (keyof PhoneDraft)[];

function savedDraft(value: unknown): PhoneDraft | null {
  if (typeof value !== "object" || value === null) return null;
  const saved = value as Record<string, unknown>;
  const draft = Object.fromEntries(PHONE_DRAFT_FIELDS.map((field) => [field, field === "draftModel" ? currentModel(saved[field]) : saved[field]]));
  return PHONE_DRAFT_FIELDS.every((field) => CHECKS[field](draft[field])) ? draft as PhoneDraft : null;
}

function readDrafts(storage: KeyValueStorage): Map<string, PhoneDraft> {
  const drafts = new Map<string, PhoneDraft>();
  try {
    const saved: unknown = JSON.parse(storage.getItem(PHONE_DRAFTS_KEY) ?? "{}");
    if (typeof saved !== "object" || saved === null) return drafts;
    for (const [deviceId, value] of Object.entries(saved)) {
      const draft = savedDraft(value);
      if (draft) drafts.set(deviceId, draft);
    }
  } catch { /* An unreadable file is a phone that has picked nothing. */ }
  return drafts;
}

/**
 * Each phone's draft, kept across a restart of the app: a message a phone sent while the computer was
 * away starts where and as what the phone chose.
 */
export function createPhoneDrafts(storage: KeyValueStorage, onFailure: (message: string) => void) {
  const kept = readDrafts(storage);
  return {
    saved: new Map(kept) as ReadonlyMap<string, PhoneDraft>,
    /** Writes what changed. `paired` are the phones let in, empty until they are known; any other is forgotten. */
    save(phones: ReadonlyMap<string, { draft: PhoneDraft | null }>, paired: readonly { id: string }[]) {
      const letIn = (deviceId: string) => !paired.length || paired.some((device) => device.id === deviceId);
      let changed = false;
      for (const [deviceId, { draft }] of phones) {
        if (!draft || kept.get(deviceId) === draft || !letIn(deviceId)) continue;
        kept.set(deviceId, draft);
        changed = true;
      }
      if (!changed) return;
      for (const deviceId of kept.keys()) if (!letIn(deviceId)) kept.delete(deviceId);
      try { storage.setItem(PHONE_DRAFTS_KEY, JSON.stringify(Object.fromEntries(kept))); }
      catch (error) { onFailure(`Could not save a phone's draft: ${errorMessage(error)}`); }
    },
  };
}

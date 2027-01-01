import { errorMessage } from "../contracts/errors.js";
import type { EffectHandlers } from "./effect-host.js";
import type { HostModule } from "./host-module.js";

/** Other computers running this app: finding them, pairing, and what is carried to one of them. */
export const computerEffects = {
  "computer.discover": async (_effect, { dispatch, desktop }) => {
    try {
      await dispatch({ type: "computers.found", found: await desktop.discoverComputers() });
    } catch (error) {
      await dispatch({ type: "computers.search-failed", message: errorMessage(error) });
    }
  },

  "computer.pair": async (effect, { dispatch, desktop }) => {
    try {
      await desktop.pairComputer(effect.host, effect.name, effect.code);
    } catch (error) {
      await dispatch({ type: "computers.pair-failed", message: errorMessage(error) });
    }
  },

  "computer.forget": async (effect, { dispatch, desktop }) => {
    try {
      await desktop.forgetComputer(effect.id);
    } catch (error) {
      await dispatch({ type: "action.failed", message: errorMessage(error) });
    }
  },

  "computer.reconnect": async (effect, { dispatch, desktop }) => {
    try {
      await desktop.reconnectComputer(effect.id);
    } catch (error) {
      await dispatch({ type: "action.failed", message: errorMessage(error) });
    }
  },

  "computer.rename": async (effect, { dispatch, desktop }) => {
    try {
      await desktop.renameComputer(effect.name);
    } catch (error) {
      await dispatch({ type: "action.failed", message: errorMessage(error) });
    }
  },

  "computer.label": async (effect, { dispatch, desktop }) => {
    try {
      await desktop.labelComputer(effect.id, effect.name);
    } catch (error) {
      await dispatch({ type: "action.failed", message: errorMessage(error) });
    }
  },

  /**
   * What the other computer refused comes back as this window's own error, since it is the one that
   * asked. A draft a send carried is let go of only once that computer has taken it.
   */
  "computer.forward": async (effect, { dispatch, desktop }) => {
    try {
      const result = await desktop.sendToComputer(effect.id, effect.inputs);
      /** That computer refusing a start says it started nothing, which an answer lost on the way cannot. */
      if (!result.ok && effect.proposal) {
        await dispatch({ type: "proposal.settled", ...effect.proposal, message: result.message, refused: true });
        return;
      }
      if (!result.ok) throw new Error(result.message);
      if (effect.proposal) {
        const { taskId, proposalId } = effect.proposal;
        await dispatch(result.taskId === undefined
          ? { type: "proposal.settled", taskId, proposalId, message: "That computer did not say which thread it started." }
          : { type: "proposal.settled", taskId, proposalId, threadId: result.taskId });
        return;
      }
      const { taskId, projectId } = result;
      if (taskId !== undefined || projectId !== undefined) await dispatch({ type: "computers.answered", ...(taskId === undefined ? {} : { taskId }), ...(projectId === undefined ? {} : { projectId }) });
      if (effect.projectAddRequest !== undefined) await dispatch({ type: "project.add-finished", request: effect.projectAddRequest, ...(projectId === undefined ? {} : { projectId }) });
      if (effect.draft) await dispatch({ type: "computers.forwarded", draft: effect.draft });
    } catch (error) {
      /**
       * Whether anyone here is looking is told anew when the thread is next selected, and a computer's
       * limits and its threads' pull requests are asked anew on the next refresh, and an image sent ahead goes with its message instead, so a line that
       * dropped any of them is no error, and neither is housekeeping retried once the line is back.
       */
      if (effect.silent || effect.inputs.every((input) => input.type === "view.set-focused" || input.type === "usage.read" || input.type === "attachments.prepare" || input.type === "pull-request.read-member")) return;
      if (effect.proposal) {
        await dispatch({ type: "proposal.settled", ...effect.proposal, message: errorMessage(error) });
        return;
      }
      if (effect.projectAddRequest !== undefined) {
        await dispatch({ type: "project.add-finished", request: effect.projectAddRequest, error: errorMessage(error) });
        return;
      }
      if (effect.quiet) {
        await dispatch({ type: "computers.refused", message: errorMessage(error) });
        return;
      }
      const { draft } = effect;
      if (draft?.message) {
        await dispatch({ type: "computers.returned", draft: { ...draft, message: draft.message }, message: errorMessage(error) });
        return;
      }
      const composer = draft?.attachments?.key;
      /** A project is removed from Settings, so that computer's refusal is shown on the Projects page. */
      const page = effect.inputs.some((input) => input.type === "project.remove") ? { page: "projects" as const } : {};
      await dispatch(composer === undefined
        ? { type: "action.failed", message: errorMessage(error), ...page }
        : { type: "attachments.failed", ...(composer ? { taskId: composer } : {}), message: errorMessage(error) });
    }
  },
} satisfies Partial<EffectHandlers>;

export const computerHost = {
  effects: computerEffects,
  subscribe: (host) => {
    const { desktop } = host;
    const stops = [
      desktop.onComputersChanged((name, links) => void host.dispatch({ type: "computers.changed", name, links })),
      desktop.onComputerState((id, state) => void host.dispatch({ type: "computer.state", id, state })),
      desktop.onComputerNotice((id, notice) => void host.dispatch({ type: "computer.notice", id, notice })),
    ];
    return () => { for (const stop of stops) stop(); };
  },
} satisfies HostModule;

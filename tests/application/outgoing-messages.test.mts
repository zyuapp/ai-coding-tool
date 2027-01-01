import assert from "node:assert/strict";
import { test } from "vitest";
import { COMPUTER_CAPABILITIES } from "../../src/contracts/computer-capabilities.ts";
import { reduce } from "../../src/application/workspace-reducer.ts";
import type { WorkspaceState } from "../../src/application/workspace-state.ts";
import { deriveView } from "../../src/application/workspace-view.ts";
import { activeRun, effectOf, task, workspace } from "./workspace-reducer-fixtures.mts";

test("a message to a thread elsewhere is in it at once and only once, and comes back to its composer if it never got there", () => {
  const shot = { id: "shot", source: "data:image/jpeg;base64,/9j/", annotations: [] };
  const marked = { id: "marked", source: "data:image/png;base64,AQID", annotations: [{ kind: "box" as const, x: 0, y: 0, width: 1, height: 1, text: "here" }] };
  const shows = (state: WorkspaceState) => deriveView(state).currentThread!.messages.filter((message) => message.kind === "user").map((message) => message.text);
  const on = (remote: WorkspaceState) => ({ ...workspace().computers, active: "linux", paired: [{ id: "linux", name: "linux", host: "linux.tail.ts.net", status: "connected" as const, error: null, pairedAt: 1, capabilities: COMPUTER_CAPABILITIES, state: remote }] });
  const withHolder = (state: WorkspaceState, holder: WorkspaceState) => reduce(state, { type: "computer.state", id: "linux", state: holder }).state;

  const idle = workspace({ projects: [{ id: "remote-project", root: "/linux/app", workspaceId: "ws-remote" }], threads: [task("remote-thread", { projectId: "remote-project" })], currentId: "remote-thread" });
  const drafted = { ...workspace({ prompts: { "remote-thread": "Look here" } }), computers: on(idle) };
  const sending = reduce(drafted, { type: "attachments.send", attachments: [shot, marked] });
  const { inputs, draft } = effectOf(sending, "computer.forward");
  assert.ok(draft?.message);
  const sent = { ...draft, message: draft.message };
  assert.deepEqual(shows(sending.state), ["Look here"]);
  assert.equal(draft.message.attachments?.[0], "shot.jpg");
  assert.notEqual(draft.message.attachments?.[1], "marked.png", "a marked image is a new file there");
  const view = deriveView(sending.state);
  assert.equal(view.prompt, "");
  assert.equal(view.waitingOn, "run", "the composer waits as for any run starting");
  assert.deepEqual(view.attachmentSends[""]?.leaving, ["shot", "marked"]);

  /** That computer's own copy takes its place, whether its state or its answer is here first. */
  let holder = idle;
  for (const input of inputs.slice(0, -1)) holder = reduce(holder, input).state;
  const saving = reduce(holder, inputs.at(-1)!);
  const save = effectOf(saving, "send-attachments");
  const { type: _type, attachments: _images, files: _files, ...carrier } = save;
  const starting = reduce(saving.state, { type: "attachments.saved", ...carrier, ids: ["shot"], attachments: [{ path: "/linux/shot.jpg", labels: [] }] });
  const started = reduce(starting.state, { type: "run.resolved", pendingId: effectOf(starting, "resolve-run-workspace").pendingId, workspace: { id: "ws-remote", kind: "project", root: "/linux/app" } }).state;
  const arrived = withHolder(sending.state, started);
  assert.deepEqual(shows(arrived), ["Look here"]);
  const settled = reduce(arrived, { type: "computers.forwarded", draft }).state;
  assert.deepEqual(shows(settled), ["Look here"]);
  assert.deepEqual(settled.attachmentSends[""], { busy: false, error: null, sent: ["shot", "marked"] });

  const typing = reduce(sending.state, { type: "view.set-prompt", taskId: "remote-thread", prompt: "And then" }).state;
  const returned = reduce(typing, { type: "computers.returned", draft: sent, message: "Refused there" }).state;
  assert.deepEqual(shows(returned), []);
  assert.equal(returned.prompts["remote-thread"], "Look here\n\nAnd then");
  assert.deepEqual(returned.attachmentSends[""], { busy: false, error: "Refused there", sent: [] });
  const unanswered = reduce(arrived, { type: "computers.returned", draft: sent, message: "No answer" }).state;
  assert.equal(unanswered.prompts["remote-thread"], undefined, "a message that is there is not handed back to be sent twice");

  /** Behind a run going there it waits in the queue, where that computer keeps it under the same id. */
  const busy = { ...idle, activeRuns: { "remote-thread": activeRun("remote-thread", "run") } };
  const queueing = reduce(withHolder(drafted, busy), { type: "attachments.send", attachments: [] });
  assert.deepEqual(deriveView(queueing.state).queuedMessages.map((message) => [message.text, message.steering]), [["Look here", undefined]]);
  const steering = reduce(withHolder(drafted, busy), { type: "attachments.send", attachments: [], steer: true });
  assert.equal(deriveView(steering.state).queuedMessages[0]?.steering, true);
  let queued: WorkspaceState = busy;
  for (const input of effectOf(queueing, "computer.forward").inputs) queued = reduce(queued, input).state;
  assert.deepEqual(deriveView(withHolder(queueing.state, queued)).queuedMessages.map((message) => message.text), ["Look here"]);
});

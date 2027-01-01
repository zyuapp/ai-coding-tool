import assert from "node:assert/strict";
import React, { act } from "react";
import { test, vi } from "vitest";
import { mount } from "../../support/renderer-dom.mts";
import { fakeDesktop } from "../../support/desktop-api.mts";
import { settleUntil } from "../../support/settle.mts";
import { useComposerAttachments, type ComposerAttachments } from "../../../src/renderer/components/ComposerAttachments.tsx";
import { useSavingOutbox } from "../../support/composer-outbox.mts";
import { renderAnnotatedSource } from "../../../src/renderer/annotate/marks.ts";
import { CommandControlsProvider } from "../../../src/renderer/components/CommandControl.tsx";
import type { AppCommand } from "../../../src/contracts/commands.ts";
import type { RunAttachment, StagedImage } from "../../../src/domain/conversation.ts";
import type { ScreenshotContext } from "../../../src/domain/screenshot-context.ts";

vi.mock("../../../src/renderer/components/ImageAnnotator.tsx", () => ({ ImageAnnotator: () => null }));
vi.mock("../../../src/renderer/annotate/marks.ts", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  renderAnnotatedSource: vi.fn(async () => "data:image/png;base64,AQID"),
}));

const context: ScreenshotContext = { version: 1, platform: "linux-hyprland", app: "Editor", title: "Draft", capturedAt: 123, accessibility: { status: "captured", text: "Document ready", truncated: false } };

test("annotating and recalling a screenshot preserves its context and original capture time", async () => {
  const saved: Array<{ data: string; original?: string }> = [];
  const reads: string[] = [];
  window.desktop = fakeDesktop({
    readAttachmentContext: async (path) => { reads.push(path); return context; },
    saveAttachment: async (data, original) => { saved.push({ data, original }); return "/tmp/annotated.png"; },
  });
  let controller: ComposerAttachments;
  let sent: RunAttachment[] = [];
  function Harness({ images }: { images: StagedImage[] }) {
    controller = useComposerAttachments("task-1", images, useSavingOutbox((attachments) => { sent = attachments; }));
    return null;
  }
  const view = await mount(React.createElement(Harness, { images: [{ id: "shot", path: "/tmp/shot.png", label: "Editor" }] }));
  await settleUntil(() => controller.items.length === 1);
  await act(async () => controller.applyAnnotations("shot", [{ kind: "box", x: 0.1, y: 0.1, width: 0.3, height: 0.2, text: "Fix this" }], "data:image/png;base64,AQID"));
  await act(async () => controller.send(false));
  assert.deepEqual(saved, [{ data: "AQID", original: "/tmp/shot.png" }]);
  assert.deepEqual(sent, [{ path: "/tmp/annotated.png", labels: ["Fix this"], context }]);
  await view.render(React.createElement(Harness, { images: [{ id: "recalled", path: "/tmp/annotated.png", label: "" }] }));
  await settleUntil(() => controller.items.length === 1);
  await act(async () => controller.send(false));
  assert.deepEqual(sent, [{ path: "/tmp/annotated.png", labels: [], context }]);
  assert.deepEqual(reads, ["/tmp/shot.png", "/tmp/annotated.png"]);
  assert.equal(saved.length, 1, "recalling does not replace the capture or resave its pixels");
  await view.unmount();
});

test("sending again while the marks are being drawn sends the image once", async () => {
  const saved: string[] = [];
  window.desktop = fakeDesktop({ saveAttachment: async (data) => { saved.push(data); return "/tmp/annotated.png"; } });
  let controller: ComposerAttachments;
  const images = [{ id: "shot", path: "/tmp/shot.png", label: "Editor" }];
  function Harness() { controller = useComposerAttachments("task-1", images, useSavingOutbox(() => {})); return null; }
  const view = await mount(React.createElement(Harness));
  await settleUntil(() => controller.items.length === 1);
  await act(async () => controller.applyAnnotations("shot", [{ kind: "box", x: 0.1, y: 0.1, width: 0.3, height: 0.2, text: "" }], "data:image/png;base64,AQID"));
  await act(async () => { controller.send(false); controller.send(false); controller.send(false); });
  assert.equal(saved.length, 1);
  await view.unmount();
});

test("an unavailable metadata read never prevents attaching or sending the image", async () => {
  window.desktop = fakeDesktop({ readAttachmentContext: async () => { throw new Error("Unavailable"); } });
  let controller: ComposerAttachments;
  const images = [{ id: "shot", path: "/tmp/shot.png", label: "Editor" }];
  let sent: RunAttachment[] = [];
  function Harness() { controller = useComposerAttachments("task-1", images, useSavingOutbox((attachments) => { sent = attachments; })); return null; }
  const view = await mount(React.createElement(Harness));
  await settleUntil(() => controller.items.length === 1);
  await act(async () => controller.send(false));
  assert.deepEqual(sent, [{ path: "/tmp/shot.png", labels: [] }]);
  await view.unmount();
});

test("a second capture arriving during the first context read retains both screenshots", async () => {
  const pending = new Map<string, (value: ScreenshotContext) => void>();
  window.desktop = fakeDesktop({ readAttachmentContext: (path) => new Promise((resolve) => pending.set(path, resolve)) });
  let controller!: ComposerAttachments;
  let sent: RunAttachment[] = [];
  function Harness({ images }: { images: StagedImage[] }) { controller = useComposerAttachments("task-1", images, useSavingOutbox((attachments) => { sent = attachments; })); return null; }
  const first = { id: "first", path: "/tmp/first.png", label: "First" };
  const second = { id: "second", path: "/tmp/second.png", label: "Second" };
  const view = await mount(React.createElement(Harness, { images: [first] }));
  try {
    await view.render(React.createElement(Harness, { images: [first, second] }));
    await act(async () => {
      pending.get(first.path)!(context);
      pending.get(second.path)!({ ...context, title: "Second" });
    });
    assert.deepEqual(controller.items.map((image) => image.id), ["first", "second"]);
    await act(async () => controller.send(false));
    assert.deepEqual(sent.map(({ path, context }) => [path, context?.title]), [[first.path, "Draft"], [second.path, "Second"]]);
  } finally {
    await view.unmount();
  }
});

test("sending during metadata loading cannot silently omit the staged screenshot", async () => {
  let resolve!: (value: ScreenshotContext) => void;
  window.desktop = fakeDesktop({ readAttachmentContext: () => new Promise((done) => { resolve = done; }) });
  let controller!: ComposerAttachments;
  const images = [{ id: "shot", path: "/tmp/shot.png", label: "Capture" }];
  const sends: RunAttachment[][] = [];
  function Harness() { controller = useComposerAttachments("task-1", images, useSavingOutbox((attachments) => sends.push(attachments))); return null; }
  const view = await mount(React.createElement(Harness));
  try {
    assert.equal(controller.sending, true);
    await act(async () => controller.send(false));
    assert.equal(sends.length, 0);
    await act(async () => resolve(context));
    assert.equal(controller.sending, false);
    assert.equal(controller.error, null);
    await act(async () => controller.send(false));
    assert.deepEqual(sends, [[{ path: "/tmp/shot.png", labels: [], context }]]);
  } finally { await view.unmount(); }
});

test("changing threads while context loads cannot restore an old thread's screenshot", async () => {
  const pending = new Map<string, Array<(value: ScreenshotContext) => void>>();
  window.desktop = fakeDesktop({ readAttachmentContext: (path) => new Promise((resolve) => pending.set(path, [...(pending.get(path) ?? []), resolve])) });
  let controller!: ComposerAttachments;
  function Harness({ images }: { images: StagedImage[] }) { controller = useComposerAttachments("task-1", images, useSavingOutbox(() => {})); return null; }
  const first = { id: "first", path: "/tmp/first.png", label: "First" };
  const second = { id: "second", path: "/tmp/second.png", label: "Second" };
  const view = await mount(React.createElement(React.StrictMode, null, React.createElement(Harness, { images: [first] })));
  try {
    await view.render(React.createElement(React.StrictMode, null, React.createElement(Harness, { images: [second] })));
    await act(async () => {
      for (const resolve of pending.get(second.path) ?? []) resolve({ ...context, title: "Second" });
      for (const resolve of pending.get(first.path) ?? []) resolve(context);
    });
    assert.deepEqual(controller.items.map(({ id, context }) => [id, context?.title]), [["second", "Second"]]);
  } finally { await view.unmount(); }
});

test("each thread keeps its own pasted images, and marks drawn for one never leave from another", async () => {
  window.desktop = fakeDesktop({ saveAttachment: async () => "/tmp/annotated.png" });
  let controller!: ComposerAttachments;
  const sends: RunAttachment[][] = [];
  function Harness({ scope, images }: { scope: string; images: StagedImage[] }) {
    controller = useComposerAttachments(scope, images, useSavingOutbox((attachments) => sends.push(attachments)));
    return null;
  }
  const shot = { id: "shot", path: "/tmp/shot.png", label: "Editor" };
  const view = await mount(React.createElement(Harness, { scope: "task-1", images: [] }));
  try {
    await act(async () => controller.attachPasted([new File([new Uint8Array([1, 2, 3])], "pasted.png", { type: "image/png" })]));
    assert.equal(controller.items.length, 1);
    const pasted = controller.items[0].id;

    await view.render(React.createElement(Harness, { scope: "task-2", images: [shot] }));
    await settleUntil(() => controller.items.length === 1);
    assert.deepEqual(controller.items.map(({ id }) => id), ["shot"], "another thread shows only its own images");
    await act(async () => controller.applyAnnotations("shot", [{ kind: "box", x: 0.1, y: 0.1, width: 0.3, height: 0.2, text: "" }], "data:image/png;base64,AQID"));

    let draw!: (source: string) => void;
    vi.mocked(renderAnnotatedSource).mockImplementationOnce(() => new Promise((resolve) => { draw = resolve; }));
    await act(async () => controller.send(false));
    await view.render(React.createElement(Harness, { scope: "task-1", images: [] }));
    await act(async () => draw("data:image/png;base64,AQID"));
    assert.deepEqual(sends, [], "the marks drawn for task-2 do not leave from task-1");
    assert.deepEqual(controller.items.map(({ id }) => id), [pasted], "the pasted image waited for its thread");

    await view.render(React.createElement(Harness, { scope: "task-2", images: [shot] }));
    assert.equal(controller.items[0]?.annotations.length, 1, "the marked image is still there to send");
  } finally { await view.unmount(); }
});

test("a paste that finishes after the thread changed lands in the thread it was pasted into", async () => {
  window.desktop = fakeDesktop();
  let controller!: ComposerAttachments;
  function Harness({ scope }: { scope: string }) { controller = useComposerAttachments(scope, [], useSavingOutbox(() => {})); return null; }
  const read = FileReader.prototype.readAsDataURL;
  const held: Array<() => void> = [];
  FileReader.prototype.readAsDataURL = function (this: FileReader, blob: Blob) { held.push(() => read.call(this, blob)); };
  const view = await mount(React.createElement(Harness, { scope: "task-1" }));
  try {
    const pasting = controller.attachPasted([new File([new Uint8Array([1, 2, 3])], "pasted.png", { type: "image/png" })]);
    await view.render(React.createElement(Harness, { scope: "task-2" }));
    FileReader.prototype.readAsDataURL = read;
    await act(async () => { for (const release of held) release(); await pasting; });
    assert.deepEqual(controller.items, [], "task-2 never shows task-1's paste");
    await view.render(React.createElement(Harness, { scope: "task-1" }));
    assert.equal(controller.items.length, 1);
  } finally {
    FileReader.prototype.readAsDataURL = read;
    await view.unmount();
  }
});

test("an image that left while its thread was parked is not brought back with it", async () => {
  let save!: () => void;
  window.desktop = fakeDesktop({ saveAttachment: () => new Promise((resolve) => { save = () => resolve("/tmp/pasted.png"); }) });
  let controller!: ComposerAttachments;
  const sends: RunAttachment[][] = [];
  function Harness({ scope }: { scope: string }) { controller = useComposerAttachments(scope, [], useSavingOutbox((attachments) => sends.push(attachments))); return null; }
  const view = await mount(React.createElement(Harness, { scope: "task-1" }));
  try {
    await act(async () => controller.attachPasted([new File([new Uint8Array([1, 2, 3])], "pasted.png", { type: "image/png" })]));
    await act(async () => controller.send(false));
    await view.render(React.createElement(Harness, { scope: "task-2" }));
    await act(async () => save());
    await settleUntil(() => sends.length === 1);
    await view.render(React.createElement(Harness, { scope: "task-1" }));
    assert.deepEqual(controller.items, []);
  } finally { await view.unmount(); }
});

test("an image starts on its way to the computer its thread is on once, and its chip is gone while its message shows it", async () => {
  window.desktop = fakeDesktop({});
  let controller: ComposerAttachments;
  const ahead: AppCommand[] = [];
  const dispatch = (command: AppCommand) => { ahead.push(command); };
  const images: StagedImage[] = [{ id: "shot", path: "/tmp/shot.png", label: "Editor" }];
  function Strip({ leaving }: { leaving?: string[] }) {
    controller = useComposerAttachments("task-1", images, { state: { busy: false, error: null, sent: [], ...(leaving ? { leaving } : {}) }, send: () => {}, notice: () => {} });
    return null;
  }
  const on = (computer: string | null, leaving?: string[]) => React.createElement(CommandControlsProvider, { value: { computer, available: () => true, dispatch } }, React.createElement(Strip, { leaving }));
  const view = await mount(on(null));
  await settleUntil(() => controller.items.length === 1);
  assert.equal(ahead.length, 0, "an image for a thread here goes nowhere before it is sent");
  await view.render(on("linux"));
  await view.render(on("linux", ["shot"]));
  assert.deepEqual(ahead.map((command) => command.type === "attachments.prepare" && [command.taskId, command.attachments.map(({ id }) => id)]), [["task-1", ["shot"]]]);
  assert.equal(controller!.items.length, 0);
  await view.render(on("linux"));
  assert.equal(controller!.items.length, 1, "one handed back is in the strip again");
  await view.unmount();
});

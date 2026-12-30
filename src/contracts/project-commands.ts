import { deviceId, literals, nullableText, number, optional, optionalText, pathText, text, type Declarations } from "./command-declaration.js";
import * as phone from "./phone-commands.js";

export type ProjectCommand =
  /**
   * `start` asks for a folder by path to start a thread in, rather than one to add to the sidebar.
   * `computerId` asks for one on that computer, `this` for this one, rather than on whichever is shown.
   */
  | { type: "project.open"; start?: true; computerId?: string }
  /**
   * `clone` fetches a Git repository into `root` first, and `create` makes the folder when it is not
   * there. `quiet` is a thread asking: the outcome answers it alone, and the window stays as it was.
   */
  | { type: "project.add"; root: string; computerId?: string; start?: true; clone?: string; create?: true; quiet?: true }
  | { type: "view.add-project-close" }
  | { type: "view.add-project-device"; computerId: string }
  | { type: "view.add-project-path"; root: string }
  | { type: "view.add-project-pick" }
  | { type: "view.add-project-submit" }
  | { type: "view.add-project-key"; key: "ArrowUp" | "ArrowDown" | "Tab" | "Enter" | "Escape" }
  | { type: "view.add-project-accept"; index: number }
  /** `index` counts the folders in the sidebar with the moved one already taken out. */
  /**
   * Names the folder in the sidebar, points it at another directory, or both. A blank `name` takes
   * the name off, so the folder goes by its own again. A `root` that is not a folder the app can
   * open leaves everything as it was and says why.
   */
  | { type: "project.edit"; projectId: string; name?: string | null; root?: string }
  /** Asks for the folder of a project whose own was moved or deleted. */
  | { type: "project.locate"; projectId: string }
  /**
   * Moves the folder itself to `root` on disk, and the project with it. `afterRun` is a thread at work
   * in it, whose run ends first, and `then` what that thread goes on with once the folder has moved.
   */
  | { type: "project.move-folder"; projectId: string; root: string; afterRun?: string; then?: string }
  | { type: "project.remove"; projectId: string };

/** An address is checked in full by the computer that clones it. */
const repositoryText = (value: unknown): value is string => pathText(value) && value.trim().length > 0;

/** A folder on this computer opened as a project, never one on another computer the desktop is linked to. */
const addsProject: phone.PhoneRule = (command) => phone.isString(command.root, phone.MAX_PATH_LENGTH) && command.root.trim().length > 0
  && command.computerId === undefined && (command.start === undefined || command.start === true)
  && command.clone === undefined && command.create === undefined && command.quiet === undefined;

/** A thread adds a folder and leaves the window alone. Its request, not the command, names another computer. */
const addsQuietly = (command: Extract<ProjectCommand, { type: "project.add" }>) => command.computerId === undefined && command.start === undefined;

/** A thread names the project as the tools name one. Which run a move waits for is the app's to say. */
const movesFolder = (command: Extract<ProjectCommand, { type: "project.move-folder" }>) => command.projectId.trim().length > 0 && command.root.trim().length > 0 && command.afterRun === undefined;

const editsProject: phone.PhoneRule = (command) => phone.isString(command.projectId, phone.MAX_PATH_LENGTH)
  && (command.name === undefined || phone.isBlankable(command.name, 200))
  && (command.root === undefined || phone.isString(command.root, phone.MAX_PATH_LENGTH));

const removesProject: phone.PhoneRule = (command) => phone.isString(command.projectId, phone.MAX_PATH_LENGTH);

export const projectCommands = {
  "project.open": { fields: { start: optional(literals(true)), computerId: optional(deviceId) }, at: "local" },
  "project.add": { fields: { root: (value): value is string => pathText(value) && value.trim().length > 0, computerId: optional(deviceId), start: optional(literals(true)), clone: optional(repositoryText), create: optional(literals(true)), quiet: optional(literals(true)) }, at: "own", agent: addsQuietly, phone: addsProject },
  "view.add-project-close": { fields: {}, at: "local" },
  "view.add-project-device": { fields: { computerId: deviceId }, at: "local" },
  "view.add-project-path": { fields: { root: pathText }, at: "local" },
  "view.add-project-pick": { fields: {}, at: "local" },
  "view.add-project-submit": { fields: {}, at: "local" },
  "view.add-project-key": { fields: { key: literals("ArrowUp", "ArrowDown", "Tab", "Enter", "Escape") }, at: "local" },
  "view.add-project-accept": { fields: { index: (value): value is number => number(value) && Number.isInteger(value) && value >= 0 && value < 20 }, at: "local" },
  "project.edit": { fields: { projectId: text, name: optional(nullableText), root: optionalText }, at: "project", phone: editsProject },
  "project.locate": { fields: { projectId: text }, at: "local" },
  "project.move-folder": { fields: { projectId: text, root: pathText, afterRun: optionalText, then: optionalText }, at: "project", agent: movesFolder },
  "project.remove": { fields: { projectId: text }, at: "project", phone: removesProject },
} satisfies Declarations<ProjectCommand>;

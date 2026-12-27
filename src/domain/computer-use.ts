/** What the machine grants computer use, and what a run is given of it. */
export type ComputerUsePermissions = {
  accessibility: boolean;
  screenRecording: boolean;
  /** Only macOS has permissions to grant. Elsewhere this says what the desktop allows, for Settings to show. */
  runtime?: ComputerUseRuntime;
};

export type ComputerUseRuntime = { status: "available" | "limited" | "unavailable"; message: string };

export type ComputerUsePermission = "accessibility" | "screenRecording";

type ComputerUseMcp = {
  command: string;
  args: string[];
  env: Record<string, string>;
};

export type ComputerUseRunConfig =
  | { status: "available"; mcp: ComputerUseMcp }
  | { status: "setup-required" }
  | { status: "unavailable"; message: string };

/** Whether two readings of the platform say the same thing, so a poll that brings no news changes nothing. */
export function sameComputerUsePermissions(left: ComputerUsePermissions, right: ComputerUsePermissions) {
  if (left.accessibility !== right.accessibility || left.screenRecording !== right.screenRecording) return false;
  return left.runtime?.status === right.runtime?.status && left.runtime?.message === right.runtime?.message;
}

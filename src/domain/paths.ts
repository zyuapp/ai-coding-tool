/** A path written the way Windows writes one: from a drive, or from another computer's share. */
const WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|\\\\)/;

export function isWindowsPath(path: string) {
  return WINDOWS_ROOT.test(path);
}

/**
 * The folders and file a path names, in order. A path says itself which separator it uses, since
 * the computer it is on may not be this one; elsewhere a backslash is only a letter in a name.
 */
export function pathSegments(path: string): string[] {
  return path.split(isWindowsPath(path) ? /[\\/]/ : "/").filter(Boolean);
}

/** The last name in a path, or nothing for a path with no name in it. */
export function pathName(path: string): string | undefined {
  return pathSegments(path).at(-1);
}

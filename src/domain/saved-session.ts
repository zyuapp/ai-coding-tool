/** A conversation kept by an engine's own command, as that engine lists it. */
export type SavedSession = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** The folder it was held in. */
  cwd: string;
};

/** The project a saved session belongs to. `missing` is a folder that is no longer there. */
export type SavedSessionFolder = { root: string; missing?: true };

/** A saved session with the project it lands in, or none for one held in a checkout this app made. */
export type ImportableSession = Omit<SavedSession, "cwd"> & { folder?: SavedSessionFolder };

/** The sessions the app does not have yet, newest first. */
export function newSessions<Session extends Pick<SavedSession, "id" | "updatedAt">>(sessions: readonly Session[], known: readonly string[]): Session[] {
  const had = new Set(known);
  return sessions.filter((session) => !had.has(session.id)).sort((a, b) => b.updatedAt - a.updatedAt);
}

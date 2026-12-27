/** How often the user is looked for, which is how long after coming back they may still count as away. */
const PRESENCE_EVERY_MS = 10_000;

type PresenceMonitor = {
  on(event: "lock-screen" | "unlock-screen" | "suspend" | "resume", listener: () => void): unknown;
};

/**
 * Keeps `tell` up to date on whether the user is at this computer, by `here`. A lock or a sleep
 * counts at once rather than at the next look, since a sleeping computer gets no next look.
 */
export function watchPresence(monitor: PresenceMonitor, here: () => boolean, tell: (present: boolean) => void) {
  let gone = false;
  const look = () => tell(!gone && here());
  const leave = () => { gone = true; look(); };
  const back = () => { gone = false; look(); };
  monitor.on("lock-screen", leave);
  monitor.on("suspend", leave);
  monitor.on("unlock-screen", back);
  monitor.on("resume", back);
  setInterval(look, PRESENCE_EVERY_MS).unref();
  look();
}

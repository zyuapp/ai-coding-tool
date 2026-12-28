import { useMemo } from "react";
import { startsWithin } from "../application/coordination-view";
import { isHome } from "../domain/home";
import { homePage, shownDay } from "../domain/home-days";
import type { useTaskWorkspace } from "./task-workspace/useTaskWorkspace";
import { useToday } from "./today-clock";

type Workspace = Pick<ReturnType<typeof useTaskWorkspace>, "currentThread" | "homeDay" | "coordination" | "status" | "waitingOn" | "limitPause">;

/** The day of Home on screen, or null on any other thread: Home with that day's messages alone, and the threads that stand among them. */
export function useHomePage({ currentThread, homeDay, coordination, status, waitingOn, limitPause }: Workspace) {
  const today = useToday();
  const home = isHome(currentThread) ? currentThread : undefined;
  const day = shownDay(homeDay, today);
  const busy = status === "running" || Boolean(waitingOn || limitPause || home?.resourceStop);
  const messages = home?.messages;
  const page = useMemo(() => messages && homePage(messages, day, today, busy), [messages, day, today, busy]);
  const thread = useMemo(() => {
    if (!home || !page) return undefined;
    const { resourceStop, ...rest } = home;
    return { ...rest, messages: page.messages, ...(page.live && resourceStop ? { resourceStop } : {}) };
  }, [home, page]);
  const { starts, members } = coordination;
  const placed = useMemo(() => page && startsWithin({ starts, members }, page, day === today), [starts, members, page, day, today]);
  return page && thread && placed ? { ...page, thread, starts: placed, day, earlier: day < today } : null;
}

import { useEffect, useState } from "react";
import { dayAfter } from "../domain/home-days";
import { dayStart } from "../domain/recency";

/** The longest wait between looks at the clock, since a computer that slept through midnight wakes with its timer late. */
const RECHECK_MS = 10 * 60_000;

/** When today began, which moves at midnight. */
export function useToday(): number {
  const [today, setToday] = useState(() => dayStart(Date.now()));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      clearTimeout(timer);
      const now = Date.now();
      const day = dayStart(now);
      setToday(day);
      timer = setTimeout(look, Math.min(dayAfter(day) - now, RECHECK_MS));
    };
    look();
    window.addEventListener("focus", look);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", look);
    };
  }, []);
  return today;
}

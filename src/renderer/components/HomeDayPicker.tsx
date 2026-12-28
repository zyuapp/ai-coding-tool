import { useRef } from "react";
import { LuCalendarDays as CalendarDays, LuX as X } from "react-icons/lu";
import type { AppCommand } from "../../contracts/commands";
import type { ConversationMessage } from "../../domain/conversation";
import { homeDays, shownDay, type HomeDay } from "../../domain/home-days";
import { dayLabel } from "../../domain/recency";
import { useDismissibleLayer } from "../focus";
import { useToday } from "../today-clock";
import { IconButton } from "../ui/Button";
import { CommandIconButton, useCommandControls } from "./CommandControl";
import { MenuList } from "./PopoverMenu";

const HOME_DAY_MENU = "workspace:home-day";
const BACK_TO_TODAY: AppCommand = { type: "view.home-day", at: null };

/**
 * Picks the day of Home on screen. Today needs no words; an earlier day is named beside the key, with
 * the way back to today next to its name. A Home with nothing from before today has nothing to pick.
 */
export function HomeDayPicker({ messages, picked, openMenu, onSetOpenMenu }: {
  messages: readonly ConversationMessage[];
  picked: HomeDay | null;
  openMenu: string | null;
  onSetOpenMenu: (menu: string | null) => void;
}) {
  const { dispatch } = useCommandControls();
  const today = useToday();
  const day = shownDay(picked, today);
  const open = openMenu === HOME_DAY_MENU;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useDismissibleLayer(open, [root], () => onSetOpenMenu(null), trigger);
  /** The key that was pressed goes with the day's name, so the keyboard moves to the calendar. */
  const backToToday = () => {
    trigger.current?.focus();
    dispatch(BACK_TO_TODAY);
  };
  if (day === today && !messages.some((message) => message.at < today)) return null;
  return (
    <div ref={root} className={`home-day${open ? " open" : ""}`} data-popover-menu>
      {day !== today && <>
        <span className="home-day-name" role="status">{dayLabel(day, today)}</span>
        <CommandIconButton label="Back to today" command={BACK_TO_TODAY} onClick={backToToday}>
          <X size={16} aria-hidden="true" />
        </CommandIconButton>
      </>}
      <IconButton ref={trigger} label="Choose a day" aria-haspopup="menu" aria-expanded={open} onClick={() => onSetOpenMenu(open ? null : HOME_DAY_MENU)}>
        <CalendarDays size={18} aria-hidden="true" />
      </IconButton>
      {open && <MenuList
        className="home-day-popover"
        onClose={() => onSetOpenMenu(null)}
        entries={homeDays(messages, today).map((at) => ({ label: dayLabel(at, today), checked: at === day, command: { type: "view.home-day", at } }))}
      />}
    </div>
  );
}

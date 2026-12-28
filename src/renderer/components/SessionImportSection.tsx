import { useEffect, useRef } from "react";
import { LuLoaderCircle as Loader } from "react-icons/lu";
import { sessionImportRows, type SessionImportRow } from "../../application/session-import";
import { NO_SESSION_IMPORT, type SessionImport } from "../../application/state/session-import";
import type { AgentEngine } from "../../domain/agent-engine";
import { Button } from "../ui/Button";
import { SettingRowBase, SettingStatus } from "./SettingRow";
import { SettingsSection } from "./SettingsLayout";
import { SpinningIcon } from "./SpinningIcon";
import { ThreadEngineIcon } from "./ThreadEngineIcon";

export type SessionImportSettings = { state: SessionImport; onRead: () => void; onImport: (engine: AgentEngine) => void };

export const NO_SESSION_IMPORT_SETTINGS: SessionImportSettings = { state: NO_SESSION_IMPORT, onRead() {}, onImport() {} };

function ImportRow({ row, onImport }: { row: SessionImportRow; onImport: () => void }) {
  const element = useRef<HTMLDivElement>(null);
  return (
    <SettingRowBase ref={element} tabIndex={-1} className="session-import-row" title={row.name} description={<p role="status">{row.says}</p>}
      leading={row.finished ? <SettingStatus done quiet /> : <span className="setting-glyph" aria-hidden="true"><ThreadEngineIcon engine={row.engine} size={16} /></span>}>
      {row.run
        ? <em><SpinningIcon icon={Loader} spinning size={12} aria-hidden="true" />{row.run.done} of {row.run.total}</em>
        /** The button goes once pressed, so the row takes the keyboard from it. */
        : row.canImport && <Button aria-label={`Import ${row.name}`} onClick={() => { element.current?.focus(); onImport(); }}>Import</Button>}
    </SettingRowBase>
  );
}

/** The conversations held in the engines' own commands, brought in as threads. */
export function SessionImportSection({ settings: { state, onRead, onImport } }: { settings: SessionImportSettings }) {
  useEffect(() => { onRead(); }, []);
  return (
    <SettingsSection setting="engines.import">
      {sessionImportRows(state).map((row) => <ImportRow key={row.engine} row={row} onImport={() => onImport(row.engine)} />)}
    </SettingsSection>
  );
}

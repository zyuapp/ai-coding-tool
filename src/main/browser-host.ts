import { writeFile } from "node:fs/promises";
import { BaseWindow, BrowserWindow, session, WebContentsView, type Rectangle, type Session } from "electron";
import type { BrowserPageEvent } from "../contracts/ipc.js";
import type {
  BrowserAction,
  BrowserPermissions,
  BrowserBounds,
  BrowserConsoleEntry,
  BrowserConsoleLevel,
  BrowserFit,
  BrowserGesture,
  BrowserInspection,
  BrowserInspectionResult,
  BrowserKey,
  BrowserNetworkEntry,
  BrowserShot,
  BrowserSnapshot,
  BrowserWaitCondition,
} from "../domain/browser.js";
import { cookieOnSite } from "../domain/browser-import.js";
import type { FindResults } from "../domain/find.js";
import { chromeHeaders, chromeIdentity } from "./browser-headers.js";
import { shotFolder } from "./shot-folder.js";
import type { WindowCapability } from "./window-capability.js";

/**
 * The browser panel's pages. One partition serves the whole app, so a login the user makes in the
 * panel is there for every thread and every project, and is still there after a restart.
 */
const PARTITION = "persist:browser";
/**
 * What a page may use without being asked. Everything else is refused, since nothing in the panel
 * would ask the user: a page could otherwise read the clipboard, use the camera, or launch another app.
 */
const PAGE_PERMISSIONS = new Set<string>(["fullscreen", "clipboard-sanitized-write", "pointerLock", "storage-access", "top-level-storage-access", "persistent-storage"]);
/** Sites refuse sign-in from a user agent that names an embedded runtime, so Electron's is replaced. */
const IDENTITY = chromeIdentity(process.versions.chrome);
const REF_ATTRIBUTE = "data-aicodingtool-ref";
const DEFAULT_TEXT_LIMIT = 4_000;
/** A page is outside the app's trust boundary, so it cannot make one snapshot grow without limit. */
const MAX_SNAPSHOT_ELEMENTS = 1_000;
/** A page nobody is looking at still lays itself out, so it is given a window's worth of room. */
const PARKED_VIEWPORT: Rectangle = { x: 0, y: 0, width: 1_200, height: 800 };
/** Chromium will not draw a picture larger than this, and a long page is cut off rather than refused. */
const MAX_SHOT_PIXELS = 8_000;
/** Developer diagnostics stay useful without letting a noisy page retain memory without limit. */
const MAX_DIAGNOSTIC_ENTRIES = 200;
const MAX_DIAGNOSTIC_TEXT = 4_000;
const NETWORK_IDLE_MS = 500;

type NavigationOwner = { id: string; taskId?: string };

type Tab = NavigationOwner & {
  view: WebContentsView;
  /** Whether the window is drawing this page. Only the page on screen is ever a child of it. */
  shown: boolean;
  /** Settles once the Chromium commands sent to this page so far are done. */
  commanded: Promise<void>;
  /** The size a phone watching this page has it laid out at while the window is not drawing it. */
  fitted: (BrowserFit & { timer: NodeJS.Timeout }) | null;
  epoch: number;
  consoleEntries: (BrowserConsoleEntry & { pageOrigin: string })[];
  networkEntries: (BrowserNetworkEntry & { pageOrigin: string })[];
  consoleSequence: number;
  networkSequence: number;
  pendingRequests: Set<number>;
  lastNetworkAt: number;
};

const tabs = new Map<string, Tab>();
const popups = new Map<number, { owner: NavigationOwner; window: BrowserWindow }>();
let host: BrowserWindow | null = null;
let publish: (event: BrowserPageEvent) => void = () => undefined;
let publishFind: (tabId: string, results: FindResults) => void = () => undefined;
let keyPressed: (input: Electron.Input) => boolean = () => false;
let activeId: string | null = null;
let bounds: BrowserBounds | null = null;
let parked: Rectangle = PARKED_VIEWPORT;
let parking: BaseWindow | null = null;
let browserSession: Session | null = null;
const tabByContents = new Map<number, string>();
const pendingRequests = new Map<number, { tabId: string; startedAt: number; method: string; url: string; resourceType: string; pageOrigin: string }>();

let allowedOrigins = new Set<string>();
let autonomousTasks = new Set<string>();

export function configurePermissions(permissions: BrowserPermissions) {
  allowedOrigins = new Set(permissions.origins);
  autonomousTasks = new Set(permissions.autonomousTaskIds);
}

function originOf(url: string) {
  try { return new URL(url).origin; } catch { return ""; }
}

function permitted(taskId: string | undefined, url: string) {
  return taskId === undefined || autonomousTasks.has(taskId) || allowedOrigins.has(originOf(url));
}

function requirePage(tab: Tab, taskId?: string) {
  if (!permitted(taskId, tab.view.webContents.getURL())) throw new Error("This site needs browser approval before the agent can use it.");
}

/** Also checks inside the document, since navigation can precede queued script execution. */
function guardedScript(script: string, taskId?: string) {
  if (taskId === undefined || autonomousTasks.has(taskId)) return script;
  return `(() => { if (!${JSON.stringify([...allowedOrigins])}.includes(location.origin)) throw new Error('This site needs browser approval.'); return (${script}); })()`;
}

function allowNavigation(tab: NavigationOwner, url: string) {
  if (!/^https?:/.test(url)) return false;
  if (permitted(tab.taskId, url)) return true;
  report(tab.id, { loading: false, navigationRequest: { taskId: tab.taskId!, url } });
  return false;
}

function samePage(tab: Tab, epoch: number, taskId?: string) {
  requirePage(tab, taskId);
  if (tab.epoch !== epoch || !tabs.has(tab.id)) throw new Error("The page changed while it was being read. Try again.");
}

/** Shared by snapshots and element searches: password values are never a source of a label. */
const ELEMENT_LABEL = `node.getAttribute('aria-label') || node.getAttribute('placeholder') || node.getAttribute('title')
  || node.getAttribute('alt') || Array.from(node.labels || []).map((label) => label.innerText || label.textContent || '').join(' ').trim()
  || (node.innerText || (node.tagName === 'INPUT' && node.type === 'password' ? '' : node.value) || '').trim() || node.getAttribute('name') || ''`;

/** Reads what a caller can act on, keeping the refs it hands out on the elements themselves. */
const SNAPSHOT_SCRIPT = `(() => {
  const limit = __LIMIT__;
  const selector = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=textbox],[contenteditable=""],[contenteditable=true]';
  const elements = [];
  let ref = 0;
  for (const node of document.querySelectorAll(selector)) {
    if (node.disabled) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const style = getComputedStyle(node);
    if (style.visibility === 'hidden' || style.opacity === '0') continue;
    node.setAttribute('${REF_ATTRIBUTE}', String(++ref));
    const tag = node.tagName.toLowerCase();
    const type = tag === 'input' ? (node.getAttribute('type') || 'text').toLowerCase() : '';
    const label = ${ELEMENT_LABEL};
    const element = { ref: String(ref), role: node.getAttribute('role') || (type ? tag + ':' + type : tag), name: label.replace(/\\s+/g, ' ').slice(0, 140) };
    if (type !== 'password' && typeof node.value === 'string' && node.value) element.value = node.value.slice(0, 140);
    elements.push(element);
    if (elements.length >= ${MAX_SNAPSHOT_ELEMENTS}) break;
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim();
  return { url: location.href, title: document.title, text: text.slice(0, limit), truncated: text.length > limit, elements };
})()`;

/**
 * Gives a page the mouse's side buttons, which the panel has no other way to hear: the page is its
 * own WebContents, so the window never sees the press, and Chromium acts on neither button itself.
 */
const MOUSE_NAVIGATION_SCRIPT = `(() => {
  const go = (event) => {
    if (event.button !== 3 && event.button !== 4) return;
    event.preventDefault();
    if (event.type === 'mouseup') history[event.button === 3 ? 'back' : 'forward']();
  };
  addEventListener('mousedown', go, true);
  addEventListener('mouseup', go, true);
})()`;

function actionScript(action: BrowserAction) {
  const ref = JSON.stringify(action.ref);
  const found = `const node = document.querySelector('[${REF_ATTRIBUTE}=' + JSON.stringify(${ref}) + ']');
    if (!node) return 'No element has the ref ' + ${ref} + '. Take a fresh snapshot first.';
    node.scrollIntoView({ block: 'center', inline: 'center' });`;
  if (action.kind === "click") {
    return `(() => { ${found}
      node.click();
      return 'Clicked ' + (node.innerText || node.getAttribute('aria-label') || node.tagName).trim().slice(0, 80);
    })()`;
  }
  const text = JSON.stringify(action.text);
  return `(() => { ${found}
    node.focus();
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set;
    if (setter) setter.call(node, ${text}); else node.textContent = ${text};
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    ${action.submit ? `if (node.form) node.form.requestSubmit ? node.form.requestSubmit() : node.form.submit();
    else node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));` : ""}
    return 'Typed into ' + (node.getAttribute('aria-label') || node.getAttribute('placeholder') || node.tagName);
  })()`;
}

export function startBrowserHost(window: BrowserWindow, handlers: { onPage: (event: BrowserPageEvent) => void; onFind: (tabId: string, results: FindResults) => void; onKey: (input: Electron.Input) => boolean }) {
  host = window;
  publish = handlers.onPage;
  publishFind = handlers.onFind;
  keyPressed = handlers.onKey;
  const partition = session.fromPartition(PARTITION);
  browserSession = partition;
  partition.setUserAgent(IDENTITY.userAgent);
  partition.setPermissionRequestHandler((_contents, permission, callback) => callback(PAGE_PERMISSIONS.has(permission)));
  partition.setPermissionCheckHandler((_contents, permission) => PAGE_PERMISSIONS.has(permission));
  /** The user agent is one of several things a request says about the browser; these are the rest. */
  partition.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ requestHeaders: chromeHeaders(details.url, details.requestHeaders, IDENTITY) });
  });
  partition.webRequest.onBeforeRequest((details, callback) => {
    const popup = details.webContentsId === undefined ? undefined : popups.get(details.webContentsId);
    if (popup && details.resourceType === "mainFrame" && !allowNavigation(popup.owner, details.url)) { callback({ cancel: true }); return; }
    const tabId = details.webContentsId === undefined ? undefined : tabByContents.get(details.webContentsId);
    const tab = tabId ? tabs.get(tabId) : undefined;
    if (tab) {
      if (details.resourceType === "mainFrame" && !allowNavigation(tab, details.url)) { callback({ cancel: true }); return; }
      const startedAt = Date.now();
      pendingRequests.set(details.id, { tabId: tab.id, startedAt, method: details.method, url: details.url, resourceType: details.resourceType, pageOrigin: originOf(details.resourceType === "mainFrame" ? details.url : tab.view.webContents.getURL()) });
      /** A live socket may stay open for hours and does not mean the page is still settling. */
      if (details.resourceType !== "webSocket") tab.pendingRequests.add(details.id);
      tab.lastNetworkAt = startedAt;
    }
    callback({});
  });
  partition.webRequest.onCompleted((details) => finishRequest(details.id, {
    url: details.url,
    status: details.statusCode,
    fromCache: details.fromCache,
  }));
  partition.webRequest.onErrorOccurred((details) => finishRequest(details.id, { url: details.url, error: details.error }));
}

/** Every view is dropped when the window goes, so a closed window leaves no page running. */
export function stopBrowserHost() {
  for (const id of [...tabs.keys()]) closeTab(id);
  host = null;
  activeId = null;
  bounds = null;
  parked = PARKED_VIEWPORT;
  /** A window left behind is one the app still counts, and the app quits by counting its windows. */
  if (parking && !parking.isDestroyed()) parking.destroy();
  parking = null;
  if (browserSession) {
    browserSession.webRequest.onBeforeSendHeaders(null);
    browserSession.webRequest.onBeforeRequest(null);
    browserSession.webRequest.onCompleted(null);
    browserSession.webRequest.onErrorOccurred(null);
  }
  browserSession = null;
  tabByContents.clear();
  pendingRequests.clear();
  configurePermissions({ origins: [], autonomousTaskIds: [] });
  shots.discard();
}

function boundedPush<T>(entries: T[], entry: T) {
  entries.push(entry);
  if (entries.length > MAX_DIAGNOSTIC_ENTRIES) entries.splice(0, entries.length - MAX_DIAGNOSTIC_ENTRIES);
}

function finishRequest(id: number, result: { url: string; status?: number; error?: string; fromCache?: boolean }) {
  const started = pendingRequests.get(id);
  if (!started) return;
  pendingRequests.delete(id);
  const tab = tabs.get(started.tabId);
  if (!tab) return;
  tab.pendingRequests.delete(id);
  tab.lastNetworkAt = Date.now();
  boundedPush(tab.networkEntries, {
    pageOrigin: started.pageOrigin,
    sequence: ++tab.networkSequence,
    startedAt: started.startedAt,
    method: started.method,
    url: result.url || started.url,
    resourceType: started.resourceType,
    durationMs: Math.max(0, Date.now() - started.startedAt),
    ...(result.status === undefined ? {} : { status: result.status }),
    ...(result.error ? { error: result.error.slice(0, MAX_DIAGNOSTIC_TEXT) } : {}),
    ...(result.fromCache === undefined ? {} : { fromCache: result.fromCache }),
  });
}

function report(tabId: string, event: Omit<BrowserPageEvent, "tabId">) {
  publish({ tabId, ...event });
}

/**
 * Where a page waits while the panel is not showing it. A window of its own is what gives it a
 * viewport to lay out in: a page belonging to no window at all measures zero by zero, which is no
 * page to read. Nothing ever shows this window.
 */
function parkingWindow(): BaseWindow | null {
  if (parking && !parking.isDestroyed()) return parking;
  if (!host || host.isDestroyed()) return null;
  parking = new BaseWindow({ show: false, width: PARKED_VIEWPORT.width, height: PARKED_VIEWPORT.height });
  return parking;
}

/**
 * Which window a page belongs to, which is the app's own only while the panel is showing it. A page
 * navigating inside a window takes the keyboard off whatever there had it, drawn or not, so a run
 * browsing in the background is parked out of the app's window rather than hidden inside it.
 */
function layout(tab: Tab) {
  if (!host || host.isDestroyed()) return;
  const shown = tab.id === activeId && bounds !== null;
  const home = shown ? host : parkingWindow();
  if (!home) return;
  if (shown !== tab.shown) {
    home.contentView.addChildView(tab.view);
    tab.shown = shown;
  }
  tab.view.setVisible(shown);
  tab.view.setBounds(shown && bounds ? inWindow(bounds) : tab.fitted ? { x: 0, y: 0, width: tab.fitted.width, height: tab.fitted.height } : parked);
}

/** How long a page keeps a phone's size after the phone last asked for it. */
const FIT_MS = 10_000;

/** Lays a page out at a phone's size for as long as the phone keeps asking, or back at its own with no size. */
export function fitPage(tabId: string, fit?: BrowserFit) {
  const tab = tabs.get(tabId);
  if (!tab || (!fit && !tab.fitted)) return;
  const before = tab.fitted;
  if (before) clearTimeout(before.timer);
  tab.fitted = fit ? { width: fit.width, height: fit.height, timer: setTimeout(() => fitPage(tabId), FIT_MS) } : null;
  if (before?.width !== fit?.width || before?.height !== fit?.height) layout(tab);
}

/**
 * The panel reports CSS pixels and a view is placed in window points, which differ by however much
 * the window is zoomed. Reading the zoom here keeps the page over the panel at any zoom level.
 */
function inWindow(box: BrowserBounds): Rectangle {
  const zoom = host && !host.isDestroyed() ? host.webContents.getZoomFactor() : 1;
  return {
    x: Math.round(box.x * zoom),
    y: Math.round(box.y * zoom),
    width: Math.max(1, Math.round(box.width * zoom)),
    height: Math.max(1, Math.round(box.height * zoom)),
  };
}

/** Idempotent: a tab that already has a view keeps it, so showing a tab never reloads its page. */
export function openTab(tabId: string, url?: string, taskId?: string) {
  if (tabs.get(tabId)) return;
  if (!host || host.isDestroyed()) return;
  const view = new WebContentsView({
    webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false },
  });
  const tab: Tab = {
    id: tabId,
    taskId,
    epoch: 0,
    view,
    shown: false,
    commanded: Promise.resolve(),
    fitted: null,
    consoleEntries: [],
    networkEntries: [],
    consoleSequence: 0,
    networkSequence: 0,
    pendingRequests: new Set(),
    lastNetworkAt: Date.now(),
  };
  tabs.set(tabId, tab);
  tabByContents.set(view.webContents.id, tabId);
  parkingWindow()?.contentView.addChildView(view);
  watch(tab);
  if (url) void load(tab, url);
  layout(tab);
}

function watch(tab: Tab) {
  const { id, view } = tab;
  const contents = view.webContents;
  const state = () => ({ url: contents.getURL(), title: contents.getTitle(), canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward() });
  /** A closed page's last events must not reach a record the reducer kept for reopening it. */
  const live = () => tabs.get(id)?.view === view;
  /** Built only for a live page, since a closed one's contents can no longer be read. */
  const tell = (event: () => Omit<BrowserPageEvent, "tabId">) => { if (live()) report(id, event()); };
  contents.on("did-start-loading", () => tell(() => ({ loading: true })));
  contents.on("did-stop-loading", () => tell(() => ({ loading: false, ...state() })));
  contents.on("page-title-updated", (_event, title) => tell(() => ({ title })));
  contents.on("did-navigate", () => { tab.epoch++; tell(state); });
  contents.on("did-navigate-in-page", () => tell(state));
  contents.on("did-fail-load", (_event, code, description, validatedURL, isMainFrame) => {
    if (isMainFrame && code !== -3) tell(() => ({ loading: false, error: `${description} (${validatedURL})` }));
  });
  contents.on("render-process-gone", () => tell(() => ({ loading: false, error: "The page stopped responding." })));
  contents.on("console-message", (details) => {
    if (!live()) return;
    const level: BrowserConsoleLevel = details.level;
    boundedPush(tab.consoleEntries, {
      pageOrigin: originOf(contents.getURL()),
      sequence: ++tab.consoleSequence,
      at: Date.now(),
      level,
      message: details.message.slice(0, MAX_DIAGNOSTIC_TEXT),
      ...(details.sourceId ? { source: details.sourceId.slice(0, MAX_DIAGNOSTIC_TEXT) } : {}),
      ...(details.lineNumber > 0 ? { line: details.lineNumber } : {}),
    });
  });
  /** Chromium counts a page's matches itself, and numbers the one it is on from one. */
  contents.on("found-in-page", (_event, result) => {
    if (live()) publishFind(id, { matches: result.matches, index: Math.max(0, (result.activeMatchOrdinal ?? 1) - 1) });
  });
  watchNavigation(contents, tab);
  /** Each document is a fresh page, so each one is given the side buttons again. */
  contents.on("dom-ready", () => {
    void contents.executeJavaScript(MOUSE_NAVIGATION_SCRIPT).catch(() => undefined);
  });
}

/** Popups inherit the initiating task and the same navigation checks as their opener. */
function watchNavigation(contents: Electron.WebContents, owner: NavigationOwner) {
  contents.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type === "mouseDown") owner.taskId = undefined;
  });
  contents.on("before-input-event", (event, input) => {
    if (keyPressed(input)) event.preventDefault();
    else if (input.type === "keyDown") owner.taskId = undefined;
  });
  contents.on("will-navigate", (event, url) => {
    if (!allowNavigation(owner, url)) event.preventDefault();
  });
  contents.on("will-redirect", (event, url, _inPlace, isMainFrame) => {
    if (isMainFrame && !allowNavigation(owner, url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (!allowNavigation(owner, url)) return { action: "deny" };
    const childOwner = { ...owner };
    return {
      action: "allow", overrideBrowserWindowOptions: { width: 560, height: 720, autoHideMenuBar: true },
      createWindow: (options) => {
        const window = new BrowserWindow(options);
        const contentsId = window.webContents.id;
        popups.set(contentsId, { owner: childOwner, window });
        watchNavigation(window.webContents, childOwner);
        window.on("closed", () => { popups.delete(contentsId); });
        return window.webContents;
      },
    };
  });
}

async function load(tab: Tab, url: string) {
  try {
    if (!allowNavigation(tab, url)) return;
    await tab.view.webContents.loadURL(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("ERR_ABORTED") && tabs.get(tab.id) === tab) report(tab.id, { loading: false, error: message });
  }
}

export function navigate(tabId: string, url: string, taskId?: string) {
  const tab = tabs.get(tabId);
  if (!tab) {
    openTab(tabId, url, taskId);
    return;
  }
  tab.taskId = taskId;
  void load(tab, url);
}

export function goHistory(tabId: string, delta: -1 | 1, taskId?: string) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  requirePage(tab, taskId);
  tab.taskId = taskId;
  const history = tab.view.webContents.navigationHistory;
  if (!history) return;
  if (delta === -1 && history.canGoBack()) history.goBack();
  if (delta === 1 && history.canGoForward()) history.goForward();
}

export function reload(tabId: string, taskId?: string) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  requirePage(tab, taskId);
  tab.taskId = taskId;
  tab.view.webContents.reload();
}

/** Searches a page, stepping to the next match when the query is one the page is already showing. */
export function findInPage(tabId: string, query: string, options: { forward: boolean; findNext: boolean }) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  tab.view.webContents.findInPage(query, { forward: options.forward, findNext: options.findNext });
}

export function stopFindInPage(tabId: string) {
  tabs.get(tabId)?.view.webContents.stopFindInPage("clearSelection");
}

export function focusTab(tabId: string) {
  tabs.get(tabId)?.view.webContents.focus();
}

export function closeTab(tabId: string) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  tabs.delete(tabId);
  if (tab.fitted) clearTimeout(tab.fitted.timer);
  for (const [contentsId, popup] of popups) {
    if (popup.owner.id !== tabId) continue;
    popups.delete(contentsId);
    if (!popup.window.isDestroyed()) popup.window.destroy();
  }
  tabByContents.delete(tab.view.webContents.id);
  for (const [requestId, request] of pendingRequests) {
    if (request.tabId === tabId) pendingRequests.delete(requestId);
  }
  const home = tab.shown ? host : parking;
  if (home && !home.isDestroyed()) home.contentView.removeChildView(tab.view);
  tab.view.webContents.close();
}

/** Which tab the panel shows. The view is only drawn once the panel has also reported where it is. */
export function showTab(tabId: string | null) {
  activeId = tabId;
  for (const tab of tabs.values()) layout(tab);
}

/** Where the panel is, in window coordinates. Null means the panel is not on screen at all. */
export function setBounds(box: BrowserBounds | null) {
  bounds = box;
  /** A page off screen lays out in the panel it would appear in, or a window's worth when there is none. */
  parked = box ? { ...inWindow(box), x: 0, y: 0 } : PARKED_VIEWPORT;
  for (const tab of tabs.values()) layout(tab);
}

async function settled(tabId: string, timeoutMs: number) {
  const tab = tabs.get(tabId);
  if (!tab) return null;
  const contents = tab.view.webContents;
  if (!contents.isLoading()) return tab;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      contents.off("did-stop-loading", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    contents.once("did-stop-loading", done);
  });
  return tabs.get(tabId) ?? null;
}

/** Waits for the page to settle, then reads it. Null when that tab is gone by the time it settles. */
export async function readPage(tabId: string, textLimit: number, timeoutMs: number, taskId?: string): Promise<BrowserSnapshot | null> {
  const tab = await settled(tabId, timeoutMs);
  if (!tab) return null;
  requirePage(tab, taskId);
  const epoch = tab.epoch;
  const limit = Math.max(200, Math.min(textLimit || DEFAULT_TEXT_LIMIT, 120_000));
  const page = await tab.view.webContents.executeJavaScript(guardedScript(SNAPSHOT_SCRIPT.replace("__LIMIT__", String(limit)), taskId), true) as {
    url: string;
    title: string;
    text: string;
    truncated: boolean;
    elements: BrowserSnapshot["elements"];
  };
  samePage(tab, epoch, taskId);
  if (!permitted(taskId, page.url)) throw new Error("This site needs browser approval.");
  return {
    tabId,
    url: page.url,
    title: page.title,
    loading: tab.view.webContents.isLoading(),
    text: page.truncated ? `${page.text}\n… (page text truncated)` : page.text,
    elements: page.elements,
  };
}

function newest<T extends { sequence: number }>(entries: T[], since: number, limit: number, keep: (entry: T) => boolean) {
  const matching = entries.filter((entry) => entry.sequence > since && keep(entry));
  const selected = matching.slice(-limit);
  return { entries: selected, omitted: matching.length - selected.length };
}

const consoleRanks: Record<BrowserConsoleLevel, number> = { debug: 0, info: 1, warning: 2, error: 3 };

/** Reads bounded diagnostic history or waits for a condition in one tab. */
export async function inspectPage(tabId: string, inspection: BrowserInspection, taskId?: string): Promise<BrowserInspectionResult | null> {
  const tab = tabs.get(tabId);
  if (!tab) return null;
  requirePage(tab, taskId);
  const contents = tab.view.webContents;
  if (inspection.op === "console") {
    const minimum = consoleRanks[inspection.minimumLevel ?? "debug"];
    const read = newest(tab.consoleEntries.filter((entry) => permitted(taskId, entry.pageOrigin)).map(({ pageOrigin: _origin, ...entry }) => entry), inspection.since ?? 0, Math.max(1, Math.min(inspection.limit ?? 50, MAX_DIAGNOSTIC_ENTRIES)), (entry) => consoleRanks[entry.level] >= minimum);
    return { kind: "console", tabId, url: contents.getURL(), title: contents.getTitle(), ...read, latestSequence: tab.consoleSequence };
  }
  if (inspection.op === "network") {
    const read = newest(tab.networkEntries.filter((entry) => permitted(taskId, entry.pageOrigin)).map(({ pageOrigin: _origin, ...entry }) => entry), inspection.since ?? 0, Math.max(1, Math.min(inspection.limit ?? 50, MAX_DIAGNOSTIC_ENTRIES)), (entry) => !inspection.failuresOnly || entry.error !== undefined || (entry.status ?? 0) >= 400);
    return { kind: "network", tabId, url: contents.getURL(), title: contents.getTitle(), ...read, latestSequence: tab.networkSequence };
  }
  return waitForPage(tab, inspection, taskId);
}

function pageConditionScript(condition: BrowserWaitCondition, value: string) {
  const sought = JSON.stringify(value.toLocaleLowerCase());
  const selector = JSON.stringify('a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=textbox],[contenteditable=""],[contenteditable=true]');
  const found = `Array.from(document.querySelectorAll(${selector})).some((node) => {
    const label = ${ELEMENT_LABEL};
    return String(label).toLocaleLowerCase().includes(${sought});
  })`;
  if (condition === "text" || condition === "text-gone") {
    const present = `(document.body?.innerText || '').toLocaleLowerCase().includes(${sought})`;
    return condition === "text" ? present : `!${present}`;
  }
  return condition === "element" ? found : `!(${found})`;
}

async function waitMatches(tab: Tab, condition: BrowserWaitCondition, value: string, taskId?: string) {
  requirePage(tab, taskId);
  if (condition === "url") return tab.view.webContents.getURL().toLocaleLowerCase().includes(value.toLocaleLowerCase());
  if (condition === "network-idle") return tab.pendingRequests.size === 0 && Date.now() - tab.lastNetworkAt >= NETWORK_IDLE_MS;
  const epoch = tab.epoch;
  const result = await tab.view.webContents.executeJavaScript(guardedScript(pageConditionScript(condition, value), taskId), true) as boolean;
  samePage(tab, epoch, taskId);
  return result;
}

async function waitForPage(tab: Tab, inspection: Extract<BrowserInspection, { op: "wait" }>, taskId?: string): Promise<BrowserInspectionResult | null> {
  const startedAt = Date.now();
  const deadline = startedAt + inspection.timeoutMs;
  let matched = false;
  do {
    if (!tabs.has(tab.id)) return null;
    matched = await waitMatches(tab, inspection.condition, inspection.value ?? "", taskId);
    if (matched || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
  } while (true);
  requirePage(tab, taskId);
  const contents = tab.view.webContents;
  return {
    kind: "wait",
    tabId: tab.id,
    url: contents.getURL(),
    title: contents.getTitle(),
    condition: inspection.condition,
    ...(inspection.value === undefined ? {} : { value: inspection.value }),
    matched,
    elapsedMs: Date.now() - startedAt,
  };
}

/** Pictures only serve who asked for them, so none outlives the window they were taken in. */
const shots = shotFolder("aicodingtool-shots-");

async function writeShot(bytes: Buffer) {
  const file = await shots.next();
  await writeFile(file, bytes);
  await shots.took(file);
  return file;
}

type LayoutMetrics = {
  /** The same viewport in the screen's own dots. */
  layoutViewport: { clientWidth: number };
  cssContentSize: { width: number; height: number };
  cssLayoutViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
};

function pixels(value: number) {
  return Math.max(1, Math.min(Math.round(value), MAX_SHOT_PIXELS));
}

/** What the picture covers: the page as far as it goes, or only the part a window would show. */
function shotClip(metrics: LayoutMetrics, fullPage: boolean) {
  const viewport = metrics.cssLayoutViewport;
  const box = fullPage
    ? { x: 0, y: 0, width: metrics.cssContentSize.width, height: metrics.cssContentSize.height }
    : { x: viewport.pageX, y: viewport.pageY, width: viewport.clientWidth, height: viewport.clientHeight };
  return { x: Math.round(box.x), y: Math.round(box.y), width: pixels(box.width), height: pixels(box.height), scale: 1 };
}

/** What the file really measures, which on a dense screen is a multiple of the page's own size. */
function pngSize(bytes: Buffer) {
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * Works on the page through Chromium's own commands. A page the window is not drawing measures zero by
 * zero and takes no touches, so it is made visible where it is parked for as long as the work lasts.
 * The parking window is never shown, so this puts nothing on screen. One piece of work ends before the
 * next starts, since each lets go of the page as it ends.
 */
function commanding<T>(tab: Tab, work: (debug: Electron.Debugger, metrics: LayoutMetrics) => Promise<T>): Promise<T> {
  const turn = tab.commanded.then(() => command(tab, work));
  tab.commanded = turn.then(() => {}, () => {});
  return turn;
}

/** The longest one piece of work may hold a page, so one the page never answers cannot stop those behind it. */
const COMMAND_LIMIT_MS = 15_000;

async function command<T>(tab: Tab, work: (debug: Electron.Debugger, metrics: LayoutMetrics) => Promise<T>): Promise<T> {
  const debug = tab.view.webContents.debugger;
  /** The debugger takes one client at a time, so one already attached is left as it was found. */
  const borrowed = !debug.isAttached();
  if (borrowed) debug.attach("1.3");
  const woken = !tab.shown;
  if (woken) {
    tab.view.setVisible(true);
    /** Chromium holds back every touch on a page it takes to be in the background. */
    tab.view.webContents.setBackgroundThrottling(false);
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The page did not answer.")), COMMAND_LIMIT_MS); });
  try {
    return await Promise.race([debug.sendCommand("Page.getLayoutMetrics").then((metrics) => work(debug, metrics as LayoutMetrics)), late]);
  } finally {
    clearTimeout(timer);
    if (woken && !tab.view.webContents.isDestroyed()) tab.view.webContents.setBackgroundThrottling(true);
    /** Laying the tab out again puts it back the way the window has it, whatever changed meanwhile. */
    if (woken) layout(tab);
    if (borrowed && debug.isAttached()) debug.detach();
  }
}

/** Draws the page as Chromium captures it rather than reading what is on screen. */
function drawPage(tab: Tab, fullPage: boolean) {
  return commanding(tab, async (debug, metrics) => {
    const drawn = await debug.sendCommand("Page.captureScreenshot", { format: "png", clip: shotClip(metrics, fullPage), captureBeyondViewport: true, fromSurface: true }) as { data: string };
    const bytes = Buffer.from(drawn.data, "base64");
    return { bytes, ...pngSize(bytes) };
  });
}

/** Waits for the page to settle, then writes a picture of it. Null when that tab is gone by then. */
export async function capturePage(tabId: string, fullPage: boolean, timeoutMs: number, taskId?: string): Promise<BrowserShot | null> {
  const tab = await settled(tabId, timeoutMs);
  if (!tab) return null;
  const contents = tab.view.webContents;
  requirePage(tab, taskId);
  const epoch = tab.epoch;
  const drawn = await drawPage(tab, fullPage);
  samePage(tab, epoch, taskId);
  return { tabId, url: contents.getURL(), title: contents.getTitle(), path: await writeShot(drawn.bytes), width: drawn.width, height: drawn.height };
}

/** A phone's screen has no more dots across than this. */
const PICTURE_WIDTH = 1_200;

/**
 * What a page shows, as a JPEG small enough for a phone, or null when that tab is gone. Chromium encodes
 * it, so this process never holds up for it. A page the window is drawing keeps its size, since drawing
 * it smaller would show there.
 */
export async function pagePicture(tabId: string, timeoutMs: number): Promise<Buffer | null> {
  const tab = await settled(tabId, timeoutMs);
  if (!tab) return null;
  return commanding(tab, async (debug, metrics) => {
    const clip = shotClip(metrics, false);
    const dots = clip.width * metrics.layoutViewport.clientWidth / metrics.cssLayoutViewport.clientWidth;
    const scale = tab.shown ? 1 : Math.min(1, PICTURE_WIDTH / dots);
    const drawn = await debug.sendCommand("Page.captureScreenshot", { format: "jpeg", quality: 65, clip: { ...clip, scale }, captureBeyondViewport: true, fromSurface: true }) as { data: string };
    return Buffer.from(drawn.data, "base64");
  });
}

export async function act(tabId: string, action: BrowserAction, taskId?: string): Promise<string> {
  const tab = tabs.get(tabId);
  if (!tab) return "That tab is no longer open.";
  requirePage(tab, taskId);
  tab.taskId = taskId;
  const result = await tab.view.webContents.executeJavaScript(guardedScript(actionScript(action), taskId), true) as string;
  requirePage(tab, taskId);
  return result;
}

/** Windows virtual key codes, which Chromium acts on, and the text a key types. */
const KEYS: Record<BrowserKey, { code: number; text?: string }> = {
  Enter: { code: 13, text: "\r" }, Backspace: { code: 8 }, Tab: { code: 9 }, Escape: { code: 27 },
  ArrowUp: { code: 38 }, ArrowDown: { code: 40 }, ArrowLeft: { code: 37 }, ArrowRight: { code: 39 },
};

/** A person's touch on the page from another screen, sent as the mouse and keyboard would send it. */
export async function gesture(tabId: string, touch: BrowserGesture): Promise<void> {
  const tab = tabs.get(tabId);
  if (!tab) throw new Error("That tab is no longer open.");
  tab.taskId = undefined;
  await commanding(tab, async (debug, { cssLayoutViewport: { clientWidth, clientHeight } }) => {
    if (touch.kind === "insert") return debug.sendCommand("Input.insertText", { text: touch.text });
    if (touch.kind === "key") {
      const { code, text } = KEYS[touch.key];
      const key = { key: touch.key, code: touch.key, windowsVirtualKeyCode: code };
      await debug.sendCommand("Input.dispatchKeyEvent", { ...key, type: text ? "keyDown" : "rawKeyDown", ...(text ? { text } : {}) });
      return debug.sendCommand("Input.dispatchKeyEvent", { ...key, type: "keyUp" });
    }
    const at = { x: Math.round(touch.x * clientWidth), y: Math.round(touch.y * clientHeight) };
    if (touch.kind === "scroll") return debug.sendCommand("Input.dispatchMouseEvent", { ...at, type: "mouseWheel", deltaX: -touch.byX * clientWidth, deltaY: -touch.byY * clientHeight });
    await debug.sendCommand("Input.dispatchMouseEvent", { ...at, type: "mouseMoved" });
    for (const type of ["mousePressed", "mouseReleased"]) await debug.sendCommand("Input.dispatchMouseEvent", { ...at, type, button: "left", clickCount: 1 });
  });
}

/** Signs the whole app out of everything the panel has ever logged into. */
export async function clearData() {
  allowedOrigins.clear();
  const partition = session.fromPartition(PARTITION);
  await partition.clearStorageData();
  await partition.clearCache();
  for (const tab of tabs.values()) tab.view.webContents.reload();
}

/**
 * Replaces those sites' cookies in the panel's session with these, then reloads the pages on those
 * sites. Nothing is removed when there is nothing to set. Answers how many were set.
 */
export async function replaceCookies(cookies: Electron.CookiesSetDetails[], sites: string[]): Promise<number> {
  const partition = session.fromPartition(PARTITION);
  if (cookies.length) {
    const removals = (await partition.cookies.get({})).flatMap(({ domain, secure, path: cookiePath, name }) =>
      domain && sites.some((site) => cookieOnSite(domain, site))
        ? [partition.cookies.remove(`${secure ? "https" : "http"}://${domain.replace(/^\./, "")}${cookiePath ?? "/"}`, name)]
        : []);
    await Promise.allSettled(removals);
  }
  let added = 0;
  for (let start = 0; start < cookies.length; start += 100) {
    const results = await Promise.allSettled(cookies.slice(start, start + 100).map((cookie) => partition.cookies.set(cookie)));
    added += results.filter((result) => result.status === "fulfilled").length;
  }
  await partition.cookies.flushStore();
  for (const tab of tabs.values()) {
    const host = URL.parse(tab.view.webContents.getURL())?.hostname;
    if (host && sites.some((site) => cookieOnSite(host, site))) tab.view.webContents.reload();
  }
  return added;
}

export const browserCapability: WindowCapability = {
  start: ({ window, events, keyboard }) => startBrowserHost(window, {
    onPage: (event) => { events.emit("browser:event", event); },
    onFind: (tabId, results) => { events.emit("browser:find", { tabId, ...results }); },
    onKey: (input) => keyboard.handleKey(input, "browser"),
  }),
  stopWithWindow: stopBrowserHost,
};

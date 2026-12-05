import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

const sourcePath = fileURLToPath(new URL("../userchrome-hot-reload.uc.js", import.meta.url));
const source = readFileSync(sourcePath, "utf8");

function createHarness() {
  const windows = [];
  const prefValues = new Map([
    ["extensions.zen-userchrome-hot-reload.reload-chrome", false],
    ["extensions.zen-userchrome-hot-reload.reload-content", false],
    ["extensions.zen-userchrome-hot-reload.reload-sine-mods", false],
  ]);
  const prefObservers = new Map();
  const obsObservers = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimerId = 1;
  let currentTime = 1_000;
  const entryFiles = [
    "/profile/chrome/userChrome.css",
    "/profile/chrome/userContent.css",
    "/profile/chrome/active.css",
    "/profile/chrome/content.css",
  ];
  let children = [...entryFiles];
  const extraRoots = new Map();
  const directoryReadCounts = new Map();
  const statRequests = new Set();
  const fileStatCounts = new Map();
  let activeStats = 0;
  let peakConcurrentStats = 0;
  const menuItems = new Map();
  const specialEntries = new Map();
  let pathExpandingCycleRoot = null;
  let cssModified = 1;
  const cssFileStats = new Map(entryFiles.map((path) => [path, { lastModified: 1, size: 10 }]));
  const cssTexts = new Map([
    ["/profile/chrome/userChrome.css", '@import "active.css";'],
    ["/profile/chrome/userContent.css", '@import url("content.css");'],
    ["/profile/chrome/active.css", ".active { color: red; }"],
    ["/profile/chrome/content.css", ".content { color: blue; }"],
  ]);
  let sheetLoads = 0;
  let sineMetadataModified = 1;
  let sineStyleModified = 1;
  let sineModsData = {
    "test-mod": {
      enabled: true,
      style: { chrome: "theme.css" },
    },
  };
  const rebuildCalls = [];
  const registeredActors = [];
  const warnings = [];
  const failingStats = new Set();
  let mostRecentWindowOverride = null;

  const io = {
    async stat(path) {
      statRequests.add(path);
      if (failingStats.has(path)) throw new Error("Simulated stat failure");
      if (cssFileStats.has(path)) fileStatCounts.set(path, (fileStatCounts.get(path) ?? 0) + 1);
      if (pathExpandingCycleRoot && (path === pathExpandingCycleRoot || path.startsWith(pathExpandingCycleRoot + "/"))) {
        return { type: "directory", lastModified: 1, size: 1 };
      }
      if (specialEntries.has(path)) {
        return { type: specialEntries.get(path), lastModified: 1, size: 10 };
      }
      if (path === "/profile/chrome") {
        return { type: "directory", lastModified: 1, size: children.length };
      }
      if (extraRoots.has(path)) {
        return { type: "directory", lastModified: 1, size: extraRoots.get(path).length };
      }
      if (path === "/profile/chrome/sine-mods/mods.json") {
        return {
          type: "regular",
          lastModified: sineMetadataModified,
          size: JSON.stringify(sineModsData).length,
        };
      }
      if (path === "/profile/chrome/sine-mods/test-mod/theme.css") {
        return { type: "regular", lastModified: sineStyleModified, size: 20 };
      }
      if (cssFileStats.has(path) && (children.includes(path) || [...extraRoots.values()].some((paths) => paths.includes(path)))) {
        return { type: "regular", ...cssFileStats.get(path) };
      }
      throw new Error("Path not found: " + path);
    },
    async readUTF8(path) {
      if (!cssTexts.has(path)) {
        throw new Error("CSS file not found: " + path);
      }
      return cssTexts.get(path);
    },
    async readJSON(path) {
      if (path !== "/profile/chrome/sine-mods/mods.json") throw new Error("Unexpected JSON path: " + path);
      return structuredClone(sineModsData);
    },
    async getChildren(path) {
      directoryReadCounts.set(path, (directoryReadCounts.get(path) ?? 0) + 1);
      if (pathExpandingCycleRoot && (path === pathExpandingCycleRoot || path.startsWith(pathExpandingCycleRoot + "/"))) {
        return [path + "/loop"];
      }
      return [...(path === "/profile/chrome" ? children : extraRoots.get(path) ?? [])];
    },
  };

  const unwrappedStat = io.stat.bind(io);
  io.stat = async (path) => {
    activeStats += 1;
    peakConcurrentStats = Math.max(peakConcurrentStats, activeStats);
    try {
      await Promise.resolve();
      return await unwrappedStat(path);
    } finally {
      activeStats -= 1;
    }
  };

  function addWindow({ withAppMenu = false, lazyAppMenu = false } = {}) {
    const listeners = new Map();
    const panelListeners = new Map();
    let appMenuViewReady = !lazyAppMenu;
    const popup = withAppMenu ? { appendChild(item) { item.isConnected = true; menuItems.set(item.id, item); } } : null;
    const panel = withAppMenu
      ? {
          addEventListener(name, callback) { panelListeners.set(name, callback); },
          removeEventListener(name) { panelListeners.delete(name); },
        }
      : null;
    const document = {
      getElementById(id) {
        // Zen's main view is cloned from a template when the menu opens.
        if (id === "appMenu-mainView") {
          return appMenuViewReady && popup
            ? { querySelector: (selector) => selector === ".panel-subview-body" ? popup : null }
            : null;
        }
        if (id === "appMenu-popup") return panel;
        return menuItems.get(id) ?? null;
      },
      createXULElement() {
        const itemListeners = new Map();
        return {
          id: null,
          isConnected: false,
          setAttribute() {},
          removeAttribute() {},
          appendChild(child) {
            this.children.push(child);
            child.isConnected = true;
            if (child.id) menuItems.set(child.id, child);
          },
          children: [],
          addEventListener(name, callback) { itemListeners.set(name, callback); },
          removeEventListener(name, callback) { if (itemListeners.get(name) === callback) itemListeners.delete(name); },
          remove() { this.isConnected = false; menuItems.delete(this.id); },
          __listeners: itemListeners,
        };
      },
    };
    const win = {
      closed: false,
      browsingContext: { id: "test-browsing-context" },
      document,
      addEventListener(name, callback) {
        listeners.set(name, callback);
      },
      removeEventListener(name, callback) {
        if (listeners.get(name) === callback) listeners.delete(name);
      },
      windowUtils: {
        USER_SHEET: 0,
        removeSheet() {},
        loadSheet() { sheetLoads += 1; },
      },
      gBrowser: { tabs: [] },
      __listeners: listeners,
    };
    win.__showAppMenu = () => {
      appMenuViewReady = true;
      panelListeners.get("popupshowing")?.();
    };
    windows.push(win);

    const services = {
      prefs: {
        prefHasUserValue: (name) => prefValues.has(name),
        getBoolPref: (name) => prefValues.get(name),
        getStringPref: (name) => prefValues.get(name),
        getIntPref: (name) => prefValues.get(name),
        setBoolPref(name, value) {
          prefValues.set(name, value);
          for (const observer of prefObservers.get(name) ?? []) observer.observe();
        },
        setStringPref(name, value) {
          prefValues.set(name, value);
          for (const observer of prefObservers.get(name) ?? []) observer.observe();
        },
        clearUserPref(name) {
          prefValues.delete(name);
          for (const observer of prefObservers.get(name) ?? []) observer.observe();
        },
        addObserver(name, observer) {
          const observers = prefObservers.get(name) ?? [];
          observers.push(observer);
          prefObservers.set(name, observers);
        },
        removeObserver(name, observer) {
          prefObservers.set(name, (prefObservers.get(name) ?? []).filter((item) => item !== observer));
        },
      },
      wm: {
        getMostRecentWindow: () => mostRecentWindowOverride ?? windows.at(-1) ?? null,
        getEnumerator: () => {
          const openWindows = windows.filter((candidate) => !candidate.closed);
          let index = 0;
          return {
            hasMoreElements: () => index < openWindows.length,
            getNext: () => openWindows[index++],
          };
        },
      },
      appinfo: { name: "Test Browser", version: "1" },
      io: {
        newURI(spec, charset, baseURI) {
          const parsed = baseURI ? new URL(spec, baseURI.spec) : new URL(spec);
          return {
            spec: parsed.href,
            scheme: parsed.protocol.slice(0, -1),
            QueryInterface() {
              return { file: { path: decodeURIComponent(parsed.pathname) } };
            },
          };
        },
      },
      obs: {
        notifyObservers() {},
        addObserver(observer, topic) {
          const observers = obsObservers.get(topic) ?? [];
          observers.push(observer);
          obsObservers.set(topic, observers);
        },
        removeObserver(observer, topic) {
          obsObservers.set(topic, (obsObservers.get(topic) ?? []).filter((item) => item !== observer));
        },
      },
    };

    const context = vm.createContext({
      window: win,
      Services: services,
      IOUtils: io,
      PathUtils: {
        profileDir: "/profile",
        join: (...parts) => parts.join("/"),
        filename: (path) => path.split("/").at(-1),
        toFileURI: (path) => "file://" + path,
      },
      ChromeUtils: {
        registerWindowActor(name, options) {
          registeredActors.push({ name, options });
        },
      },
      Ci: {
        nsIFileURL: {},
      },
      setInterval(callback) {
        const id = nextTimerId++;
        intervals.set(id, { callback, window: win });
        return id;
      },
      clearInterval(id) {
        intervals.delete(id);
      },
      setTimeout(callback) {
        const id = nextTimerId++;
        timeouts.set(id, { callback, window: win });
        return id;
      },
      clearTimeout(id) {
        timeouts.delete(id);
      },
      console: {
        debug() {},
        info() {},
        warn(...args) { warnings.push(args); },
        error() {},
      },
      Date: class TestDate extends Date {
        static now() { return currentTime; }
      },
      Map,
      Set,
      Promise,
      Array,
      Number,
      String,
      Math,
    });
    vm.runInContext(source, context, { filename: "userchrome-hot-reload.uc.js" });
    return win;
  }

  async function flushAsyncWork() {
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  return {
    addWindow,
    addContentTab(win, actor) {
      const browsingContext = {
        children: [],
        currentWindowGlobal: actor.windowGlobal ?? {
          getActor() {
            return actor;
          },
        },
      };
      win.gBrowser.tabs.push({ linkedBrowser: { browsingContext } });
      return browsingContext;
    },
    setPref(name, value) {
      prefValues.set(name, value);
      for (const observer of prefObservers.get(name) ?? []) observer.observe();
    },
    clearPref(name) {
      prefValues.delete(name);
      for (const observer of prefObservers.get(name) ?? []) observer.observe();
    },
    fireDocumentInserted(subject, topic = "document-element-inserted") {
      for (const observer of obsObservers.get(topic) ?? []) observer.observe(subject, topic);
    },
    observerCount(topic) {
      return (obsObservers.get(topic) ?? []).length;
    },
    intervals,
    timeouts,
    flushAsyncWork,
    setCssFiles(paths) {
      children = [...new Set([...entryFiles, ...paths])];
      for (const path of paths) {
        cssModified += 1;
        cssFileStats.set(path, { lastModified: cssModified, size: 10 });
        if (!cssTexts.has(path)) cssTexts.set(path, "");
      }
    },
    setExtraRoot(root, paths) {
      extraRoots.set(root, [...paths]);
      if (root.startsWith("/profile/chrome/") && !children.includes(root)) children.push(root);
      for (const path of paths) {
        cssModified += 1;
        cssFileStats.set(path, { lastModified: cssModified, size: 10 });
        if (!cssTexts.has(path)) cssTexts.set(path, "");
      }
    },
    modifyCssFile(path, content) {
      cssModified += 1;
      cssFileStats.set(path, { lastModified: cssModified, size: content.length });
      cssTexts.set(path, content);
    },
    replaceCssFile(path, content) {
      const previous = cssFileStats.get(path);
      assert.ok(previous, "expected the CSS file to exist before replacement");
      cssModified += 1;
      cssFileStats.set(path, { lastModified: cssModified, size: previous.size });
      cssTexts.set(path, content);
    },
    renameCssFile(oldPath, newPath) {
      const index = children.indexOf(oldPath);
      assert.notEqual(index, -1, "expected the CSS file to exist before rename");
      const previous = cssFileStats.get(oldPath);
      children[index] = newPath;
      cssFileStats.delete(oldPath);
      cssFileStats.set(newPath, {
        lastModified: (previous?.lastModified ?? 0) + 1,
        size: previous?.size ?? 10,
      });
      cssTexts.set(newPath, cssTexts.get(oldPath) ?? "");
      cssTexts.delete(oldPath);
    },
    advanceTime(milliseconds) {
      currentTime += milliseconds;
    },
    setCssText(path, content) {
      cssTexts.set(path, content);
      cssFileStats.set(path, { lastModified: cssModified, size: content.length });
    },
    sheetLoads: () => sheetLoads,
    directoryReads: (path) => directoryReadCounts.get(path) ?? 0,
    directoryReadTotal: () => [...directoryReadCounts.values()].reduce((total, count) => total + count, 0),
    wasStatRequested: (path) => statRequests.has(path),
    fileStatCount: (path) => fileStatCounts.get(path) ?? 0,
    peakConcurrentStats: () => peakConcurrentStats,
    getPreference(name) { return prefValues.get(name); },
    hasMenuItem(id) { return menuItems.has(id); },
    triggerMenuItem(id) {
      const item = menuItems.get(id);
      assert.ok(item, "expected app-menu item");
      const handler = item.__listeners.get("command");
      assert.equal(typeof handler, "function");
      handler();
    },
    showAppMenu(win) { win.__showAppMenu?.(); },
    addSpecialEntry(path, type) {
      children.push(path);
      specialEntries.set(path, type);
    },
    addPathExpandingSymlinkCycle(root) {
      children.push(root);
      pathExpandingCycleRoot = root;
    },
    modifySineStyle() {
      sineStyleModified += 1;
    },
    modifySineMetadata(nextData) {
      sineModsData = nextData;
      sineMetadataModified += 1;
    },
    setManager(win) {
      win.manager = {
        async rebuildMods(...args) {
          rebuildCalls.push(args);
          return true;
        },
      };
    },
    setSineApiManager(win) {
      // Current Sine deletes window.manager and exposes it as SineAPI.manager.
      win.SineAPI = {
        manager: {
          async rebuildMods(...args) {
            rebuildCalls.push(args);
            return true;
          },
        },
      };
    },
    rebuildCalls,
    registeredActors,
    warnings,
    failStatFor(path) { failingStats.add(path); },
    unfailStatFor(path) { failingStats.delete(path); },
    setMostRecentWindow(win) { mostRecentWindowOverride = win; },
    async runDebouncedReload() {
      const pending = [...timeouts.values()];
      assert.ok(pending.length > 0, "expected a pending debounced reload");
      timeouts.clear();
      for (const timer of pending) timer.callback();
      await flushAsyncWork();
    },
    runPollFor(win) {
      const timer = [...intervals.values()].find((entry) => entry.window === win);
      assert.ok(timer, "expected this window to own the poll interval");
      timer.callback();
    },
    closeWindow(win) {
      win.closed = true;
      win.__listeners.get("beforeunload")?.();
    },
    activePollers: () => intervals.size,
  };
}

function triggerManualReload(win) {
  const handler = win.__listeners.get("keydown");
  assert.equal(typeof handler, "function", "expected the default manual-reload hotkey");
  handler({
    key: "F5",
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    preventDefault() {},
    stopPropagation() {},
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("new most-recent window takes ownership without leaving a second poller", async () => {
  const harness = createHarness();
  const first = harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(harness.activePollers(), 1);

  const second = harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(first.__userChromeHotReloadIsWatcherOwner, false);
  assert.equal(second.__userChromeHotReloadIsWatcherOwner, true);
  assert.equal(harness.activePollers(), 1);

  harness.closeWindow(second);
  assert.equal(first.__userChromeHotReloadIsWatcherOwner, true);
  assert.equal(harness.activePollers(), 1);
});

test("focusing a new window restores the watcher after a delayed handoff", async () => {
  const harness = createHarness();
  const first = harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(first.__userChromeHotReloadIsWatcherOwner, true);
  assert.equal(harness.activePollers(), 1);

  // Simulate the race where the old window is still reported as most recent
  // while the new window's script runs, so its init cannot claim ownership.
  harness.setMostRecentWindow(first);
  const second = harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(second.__userChromeHotReloadIsWatcherOwner, undefined);
  assert.equal(first.__userChromeHotReloadIsWatcherOwner, true);
  assert.equal(harness.activePollers(), 1);

  // Once the new window becomes current and receives focus, it takes over.
  harness.setMostRecentWindow(second);
  second.__listeners.get("focus")?.();
  await harness.flushAsyncWork();
  assert.equal(second.__userChromeHotReloadIsWatcherOwner, true);
  assert.equal(first.__userChromeHotReloadIsWatcherOwner, false);
  assert.equal(harness.activePollers(), 1);
});

test("a pending debounced change is reloaded when watcher ownership moves", async () => {
  const harness = createHarness();
  const first = harness.addWindow();
  await harness.flushAsyncWork();

  harness.setCssFiles(["/profile/chrome/theme.css"]);
  harness.runPollFor(first);
  await harness.flushAsyncWork();
  assert.equal(harness.timeouts.size, 1, "file change should schedule a debounced reload");

  const second = harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(harness.activePollers(), 1);
  assert.equal(harness.timeouts.size, 0, "handoff should cancel the old window's debounce timer");
  assert.equal(second.__userChromeHotReloadLastReloadStatus, "Skipped",
    "handoff should force one reload pass for the pending change");
});

test("an in-flight content reload is retried after ordinary watcher handoff", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-content", true);
  const first = harness.addWindow();
  await harness.flushAsyncWork();

  const pending = [];
  harness.addContentTab(first, {
    sendQuery() {
      const request = deferred();
      pending.push(request);
      return request.promise;
    },
  });
  harness.modifyCssFile("/profile/chrome/content.css", ".content { color: gold; }");
  harness.runPollFor(first);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.equal(pending.length, 1, "the original owner should have an outstanding actor request");

  const second = harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(harness.activePollers(), 1, "handoff must retain exactly one poller");
  assert.equal(pending.length, 2,
    "the new owner must retry the reload even though the debounce timer already fired");

  for (const request of pending) request.resolve({ ok: true });
  await harness.flushAsyncWork();
  assert.equal(second.__userChromeHotReloadLastReloadStatus, "Succeeded");
});

test("closing an owner during an in-flight reload transfers and retries the work", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-content", true);
  const first = harness.addWindow();
  const second = harness.addWindow();
  await harness.flushAsyncWork();

  let firstWindowRequests = 0;
  harness.addContentTab(first, {
    sendQuery() {
      firstWindowRequests += 1;
      return Promise.resolve({ ok: true });
    },
  });
  const closingWindowRequest = deferred();
  harness.addContentTab(second, {
    sendQuery() {
      return closingWindowRequest.promise;
    },
  });

  harness.modifyCssFile("/profile/chrome/content.css", ".content { color: gold; }");
  harness.runPollFor(second);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.equal(firstWindowRequests, 1);
  assert.equal(second.__userChromeHotReloadIsWatcherOwner, true);

  harness.closeWindow(second);
  await harness.flushAsyncWork();
  assert.equal(first.__userChromeHotReloadIsWatcherOwner, true);
  assert.equal(harness.activePollers(), 1);
  assert.equal(firstWindowRequests, 2,
    "the surviving owner must retry after cleanup of the in-flight owner");

  closingWindowRequest.resolve({ ok: true });
  await harness.flushAsyncWork();
});

test("pause, resume, disable, and re-enable keep one watcher across windows", async () => {
  const harness = createHarness();
  const first = harness.addWindow();
  await harness.flushAsyncWork();
  const second = harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(harness.activePollers(), 1);
  assert.equal(second.__userChromeHotReloadIsWatcherOwner, true);

  const pausedPref = "extensions.zen-userchrome-hot-reload.paused";
  harness.setPref(pausedPref, true);
  assert.equal(harness.activePollers(), 0, "pausing should stop the only poller");
  harness.setPref(pausedPref, false);
  await harness.flushAsyncWork();
  assert.equal(harness.activePollers(), 1, "resuming should restore one poller");
  assert.equal(second.__userChromeHotReloadIsWatcherOwner, true);

  const enabledPref = "extensions.zen-userchrome-hot-reload.enabled";
  harness.setPref(enabledPref, false);
  assert.equal(harness.activePollers(), 0, "disabling should stop polling in every window");
  harness.setPref(enabledPref, true);
  await harness.flushAsyncWork();
  assert.equal(harness.activePollers(), 1, "re-enabling should start only one poller");
  assert.equal(second.__userChromeHotReloadIsWatcherOwner, true);
  assert.equal(first.__userChromeHotReloadIsWatcherOwner, false);
});


test("Sine rebuilds only for its tracked styles and never reloads mod JavaScript", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setManager(win);
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-sine-mods", true);
  await harness.flushAsyncWork();

  harness.setCssFiles(["/profile/chrome/theme.css"]);
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.equal(harness.rebuildCalls.length, 0,
    "ordinary profile CSS changes should not rebuild Sine when metadata is available");

  harness.modifySineStyle();
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.deepEqual(harness.rebuildCalls, [[false, true]],
    "Sine stylesheet changes should rebuild styles without reloading mod scripts");
});

test("Sine metadata changes trigger a rebuild and refresh the tracked style paths", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setManager(win);
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-sine-mods", true);
  await harness.flushAsyncWork();

  harness.modifySineMetadata({
    "test-mod": { enabled: true, style: { chrome: "new-theme.css" } },
  });
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.deepEqual(harness.rebuildCalls, [[false, true]],
    "changing Sine's mod metadata should rebuild its generated styles");
});

test("Sine rebuild uses the manager relocated to SineAPI", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setSineApiManager(win);
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-sine-mods", true);
  await harness.flushAsyncWork();

  harness.modifySineStyle();
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.deepEqual(harness.rebuildCalls, [[false, true]],
    "Sine's relocated manager should still rebuild tracked styles");
});

test("content actor is registered for untrusted web processes", async () => {
  const harness = createHarness();
  harness.addWindow();
  await harness.flushAsyncWork();

  const registration = harness.registeredActors.find(({ name }) => name === "UserChromeHotReload");
  assert.ok(registration, "expected the content actor to be registered");
  assert.equal(registration.options.safeForUntrustedWebProcess, true,
    "web processes reject actors that are not marked safe for untrusted content");
  assert.equal(registration.options.remoteTypes, undefined,
    "restricting remote types would exclude in-process frames");
  assert.equal(registration.options.matchesTarget, undefined,
    "the obsolete matchesTarget option must not be used");
});

test("a newly opened about document refreshes enabled scopes without a manual reload", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-content", true);
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(harness.observerCount("document-element-inserted"), 1, "expected an about-document observer");

  const requests = [];
  const makeDoc = (uri) => ({
    documentURI: uri,
    defaultView: {
      browsingContext: {
        currentWindowGlobal: {
          getActor(name) {
            assert.equal(name, "UserChromeHotReload");
            return {
              sendQuery(message, data) {
                requests.push({ message, data });
                return Promise.resolve();
              },
            };
          },
        },
      },
    },
  });

  harness.fireDocumentInserted(makeDoc("about:preferences"));
  await harness.flushAsyncWork();
  assert.equal(requests.length, 1, "a new about document should refresh userContent.css immediately");
  assert.equal(requests[0].message, "update-sheets");
  assert.equal(requests[0].data.uri, "file:///profile/chrome/userContent.css");
  assert.equal(harness.sheetLoads(), 1, "new about documents should also refresh userChrome.css");

  harness.fireDocumentInserted(makeDoc("about:blank"));
  await harness.flushAsyncWork();
  assert.equal(requests.length, 1, "about:blank should not trigger another reload");
  assert.equal(harness.sheetLoads(), 1, "about:blank should not trigger another chrome reload");

  harness.setPref("extensions.zen-userchrome-hot-reload.reload-content", false);
  harness.fireDocumentInserted(makeDoc("about:preferences"));
  await harness.flushAsyncWork();
  assert.equal(requests.length, 1, "a disabled content scope must stay disabled for new documents");
  assert.equal(harness.sheetLoads(), 2, "userChrome.css should still refresh when only the content scope is disabled");

  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", false);
  harness.fireDocumentInserted(makeDoc("about:preferences"));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 2, "no enabled scopes should mean no reload");
});

test("synchronous content actor dispatch failures are reported when every frame fails", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-content", true);
  const win = harness.addWindow();
  await harness.flushAsyncWork();
  harness.addContentTab(win, {
    sendQuery() {
      throw new Error("simulated synchronous sendQuery failure");
    },
  });

  triggerManualReload(win);
  await harness.flushAsyncWork();
  assert.equal(win.__userChromeHotReloadLastReloadStatus, "Failed");
});

test("a synchronous actor lookup failure makes a mixed content reload fail", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-content", true);
  const win = harness.addWindow();
  await harness.flushAsyncWork();
  harness.addContentTab(win, {
    sendQuery() {
      return Promise.resolve({ ok: true });
    },
  });
  harness.addContentTab(win, {
    windowGlobal: {
      getActor() {
        throw new Error("simulated getActor failure");
      },
    },
  });

  triggerManualReload(win);
  await harness.flushAsyncWork();
  assert.equal(win.__userChromeHotReloadLastReloadStatus, "Failed");
});

test("a genuine absence of eligible content documents remains a skipped reload", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-content", true);
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  triggerManualReload(win);
  await harness.flushAsyncWork();
  assert.equal(win.__userChromeHotReloadLastReloadStatus, "Skipped");
});

test("rejected actor promises and negative actor replies remain reload failures", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-content", true);
  const win = harness.addWindow();
  await harness.flushAsyncWork();
  harness.addContentTab(win, {
    sendQuery() {
      return Promise.reject(new Error("simulated actor rejection"));
    },
  });
  harness.addContentTab(win, {
    sendQuery() {
      return Promise.resolve({ ok: false, error: "simulated child failure" });
    },
  });

  triggerManualReload(win);
  await harness.flushAsyncWork();
  assert.equal(win.__userChromeHotReloadLastReloadStatus, "Failed");
});

test("unimported CSS files do not reload active stylesheets", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();

  harness.setCssFiles(["/profile/chrome/unused.css"]);
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();

  assert.equal(harness.sheetLoads(), 0,
    "a tracked CSS file outside both entrypoint import graphs should be ignored");
});

test("CSS imported by userChrome.css reloads only the chrome stylesheet", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();

  harness.modifyCssFile("/profile/chrome/active.css", ".active { color: green; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();

  assert.equal(harness.sheetLoads(), 1,
    "a CSS dependency of userChrome.css should reload the browser chrome stylesheet");
});


test("CSS files with an uppercase .CSS extension are tracked and reload their entrypoint", async () => {
  const harness = createHarness();
  harness.setCssFiles(["/profile/chrome/Theme.CSS"]);
  harness.setCssText("/profile/chrome/userChrome.css", '@import "Theme.CSS";');
  harness.setCssText("/profile/chrome/Theme.CSS", ".theme { color: red; }");
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();

  harness.modifyCssFile("/profile/chrome/Theme.CSS", ".theme { color: green; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();

  assert.equal(harness.sheetLoads(), 1,
    "a change to an imported .CSS file should reload the browser chrome stylesheet");
});

test("unresolved imports retain the conservative full-reload fallback", async () => {
  const harness = createHarness();
  harness.setCssText("/profile/chrome/userChrome.css", '@import "not-tracked.css";');
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();

  harness.setCssFiles(["/profile/chrome/unused.css"]);
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();

  assert.equal(harness.sheetLoads(), 1,
    "an incomplete import graph must not suppress the chrome stylesheet reload");
});

test("escaped @import at-keywords force a conservative full-reload fallback", async () => {
  const harness = createHarness();
  harness.setCssText("/profile/chrome/userChrome.css", '@im\\70ort "active.css";');
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();

  harness.setCssFiles(["/profile/chrome/unrelated.css"]);
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();

  assert.equal(harness.sheetLoads(), 1,
    "an escaped at-keyword must not be mistaken for a complete empty import graph");
});

test("ordinary non-import at-rules do not make the import graph unknown", async () => {
  const harness = createHarness();
  harness.setCssText(
    "/profile/chrome/userChrome.css",
    '@charset "UTF-8"; @media screen { .x { color: red; } } @supports (display: grid) { .y { color: blue; } }'
  );
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();

  harness.setCssFiles(["/profile/chrome/unrelated.css"]);
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();

  assert.equal(harness.sheetLoads(), 0,
    "ordinary at-rules without imports should keep a known empty dependency graph");
});

test("comments and strings are ignored while case-insensitive imports are followed", async () => {
  const harness = createHarness();
  harness.setCssText(
    "/profile/chrome/userChrome.css",
    '/* @import "unused.css"; */ .x { content: "@import \'unused.css\'"; } @IMPORT "active.css";'
  );
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();

  harness.modifyCssFile("/profile/chrome/active.css", ".active { color: green; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();

  assert.equal(harness.sheetLoads(), 1,
    "a real case-insensitive import should be detected without parsing comment/string text");
});

test("userContent-only dependencies do not reload browser chrome", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();

  harness.modifyCssFile("/profile/chrome/content.css", ".content { color: purple; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();

  assert.equal(harness.sheetLoads(), 0,
    "a userContent.css-only dependency should not reload userChrome.css");
});


test("multiple watch roots detect CSS changes outside the profile chrome directory", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-path", '["/profile/chrome", "/external/styles"]');
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  harness.setExtraRoot("/external/styles", ["/external/styles/generated.css"]);
  harness.setCssText("/profile/chrome/userChrome.css", '@import "file:///external/styles/generated.css";');
  await harness.flushAsyncWork();
  harness.modifyCssFile("/external/styles/generated.css", ".generated { color: green; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.equal(harness.sheetLoads(), 1, "a secondary root change should trigger one reload");
});

test("duplicate watch roots do not duplicate a changed CSS path", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-path", '["/profile/chrome", "/profile/chrome"]');
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();
  harness.modifyCssFile("/profile/chrome/active.css", ".active { color: orange; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.equal(harness.sheetLoads(), 1, "the same path must only trigger one reload");
});

test("Sine tracking works when profile chrome is not the first configured root", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setManager(win);
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-path", '["/external/styles", "/profile/chrome"]');
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-sine-mods", true);
  harness.setExtraRoot("/external/styles", ["/external/styles/generated.css"]);
  await harness.flushAsyncWork();
  harness.modifySineStyle();
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.deepEqual(harness.rebuildCalls, [[false, true]], "Sine stylesheet tracking must remain enabled");
});


test("parent and child watch roots scan their overlapping directory only once", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-path", '["/profile/chrome", "/profile/chrome/mods"]');
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  harness.setExtraRoot("/profile/chrome/mods", ["/profile/chrome/mods/theme.css"]);
  harness.setCssText("/profile/chrome/userChrome.css", '@import "mods/theme.css";');
  await harness.flushAsyncWork();
  assert.equal(harness.directoryReads("/profile/chrome/mods"), 1,
    "the child root should be scanned as part of the parent and not scanned a second time");

  harness.modifyCssFile("/profile/chrome/mods/theme.css", ".theme { color: teal; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.equal(harness.sheetLoads(), 1, "the overlapping CSS path should trigger exactly one reload");
  assert.equal(harness.directoryReads("/profile/chrome/mods"), 1,
    "the cached overlapping directory should not be rescanned for the second root");
});

test("removing a tracked CSS file is detected on the next scan", async () => {
  const harness = createHarness();
  harness.setCssFiles(["/profile/chrome/remove-me.css"]);
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  harness.setCssFiles([]);
  harness.runPollFor(win);
  await harness.flushAsyncWork();

  assert.equal(harness.timeouts.size, 1,
    "removing a previously tracked CSS file should be reported as a filesystem change");
});

test("same-size atomic CSS replacements are detected while directory listings stay cached", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  await harness.flushAsyncWork();
  assert.equal(harness.directoryReads("/profile/chrome"), 1);

  harness.replaceCssFile("/profile/chrome/active.css", ".active { color: blue; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();

  assert.equal(harness.directoryReads("/profile/chrome"), 1,
    "an unchanged directory listing should be reused");
  assert.equal(harness.timeouts.size, 1,
    "the per-file metadata check should detect the replacement without a directory rescan");
  await harness.runDebouncedReload();
  assert.equal(harness.sheetLoads(), 1,
    "the changed imported stylesheet should be reloaded");
});

test("periodic directory revalidation discovers renamed CSS entries with unchanged directory metadata", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  await harness.flushAsyncWork();
  assert.equal(harness.directoryReads("/profile/chrome"), 1);

  harness.renameCssFile("/profile/chrome/active.css", "/profile/chrome/renamed.css");
  harness.advanceTime(9_999);
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  assert.equal(harness.directoryReads("/profile/chrome"), 1,
    "the cached listing should remain effective before the revalidation interval");
  await harness.runDebouncedReload();

  harness.advanceTime(1);
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  assert.equal(harness.directoryReads("/profile/chrome"), 2,
    "the directory should be listed again after ten seconds even when its metadata is unchanged");
  assert.equal(harness.timeouts.size, 1,
    "the refreshed listing should discover the newly named CSS file");
});

test("Sine metadata cannot escape its mod directory through traversal paths", async () => {
  const harness = createHarness();
  harness.modifySineMetadata({
    "../outside-mod": { enabled: true, style: { chrome: "theme.css" } },
    "safe-mod": { enabled: true, style: { chrome: "../outside.css" } },
  });
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-sine-mods", true);
  await harness.flushAsyncWork();

  assert.equal(harness.wasStatRequested("/profile/chrome/sine-mods/../outside-mod/theme.css"), false,
    "a mod ID containing traversal segments must be rejected");
  assert.equal(harness.wasStatRequested("/profile/chrome/sine-mods/safe-mod/../outside.css"), false,
    "a stylesheet path containing traversal segments must be rejected");
});

test("path-expanding symlink cycles remain bounded by the recursive scan depth limit", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-nested-directories", true);
  harness.addPathExpandingSymlinkCycle("/profile/chrome/loop");
  harness.addWindow();
  await harness.flushAsyncWork();

  assert.ok(harness.directoryReadTotal() <= 65,
    "the root plus at most 64 nested directory levels should be scanned");
});

test("a directory entry that cannot be stat'd while listing is reported", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-nested-directories", true);
  harness.addSpecialEntry("/profile/chrome/broken", "directory");
  harness.failStatFor("/profile/chrome/broken");
  harness.addWindow();
  await harness.flushAsyncWork();

  assert.ok(
    harness.warnings.some(([message, path]) =>
      String(message).includes("Skipping recursive CSS directory") && String(path).includes("broken")),
    "a failed stat on a directory entry must name the skipped path: " + JSON.stringify(harness.warnings)
  );
});

test("two directories skipped for the same reason are both named in warnings", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-nested-directories", true);
  harness.addSpecialEntry("/profile/chrome/broken-one", "directory");
  harness.addSpecialEntry("/profile/chrome/broken-two", "directory");
  harness.failStatFor("/profile/chrome/broken-one");
  harness.failStatFor("/profile/chrome/broken-two");
  harness.addWindow();
  await harness.flushAsyncWork();

  for (const path of ["/profile/chrome/broken-one", "/profile/chrome/broken-two"]) {
    assert.ok(
      harness.warnings.some(([message, warnedPath]) =>
        String(message).includes("Skipping recursive CSS directory") && String(warnedPath).includes(path)),
      "each skipped directory must be named, missing: " + path + " in " + JSON.stringify(harness.warnings)
    );
  }
});

test("a nested directory that becomes unreadable is skipped with a warning", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-nested-directories", true);
  harness.addSpecialEntry("/profile/chrome/broken", "directory");
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  // The first scan caches the directory entry. On a later scan, stat() of the
  // directory itself fails (as with a deep symlink hitting ELOOP) while the
  // cached entry still references it.
  harness.failStatFor("/profile/chrome/broken");
  harness.runPollFor(win);
  await harness.flushAsyncWork();

  assert.ok(
    harness.warnings.some(([message, path]) =>
      String(message).includes("Skipping recursive CSS directory") && String(path).includes("broken")),
    "the skipped directory path must be reported in the Browser Console: " + JSON.stringify(harness.warnings)
  );
});

test("a transient nested-directory failure does not report its CSS files as removed or re-added", async () => {
  const harness = createHarness();
  harness.setExtraRoot("/profile/chrome/sub", ["/profile/chrome/sub/theme.css"]);
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-nested-directories", true);
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  // The nested directory becomes unreadable for one poll (e.g. ELOOP while a
  // generator swaps a symlink). Its files must keep their last-known
  // fingerprints instead of being reported as removed.
  harness.failStatFor("/profile/chrome/sub");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  assert.equal(harness.timeouts.size, 0,
    "a transient nested-directory failure should not schedule a reload");

  // When the directory recovers, its files must not be reported as added.
  harness.unfailStatFor("/profile/chrome/sub");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  assert.equal(harness.timeouts.size, 0,
    "recovery from a transient failure should not schedule a reload either");
});

test("directory scans ignore non-CSS regular files and unexpected filesystem entry types", async () => {
  const harness = createHarness();
  harness.addSpecialEntry("/profile/chrome/unexpected.css", "symlink");
  harness.addSpecialEntry("/profile/chrome/mod-script.js", "regular");
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  harness.runPollFor(win);
  await harness.flushAsyncWork();
  assert.equal(harness.timeouts.size, 0,
    "non-CSS files and non-regular CSS entries must not trigger stylesheet reloads");
});

test("relative watch roots are rejected and fall back to the profile chrome directory", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-path", "../outside");
  harness.addWindow();
  await harness.flushAsyncWork();

  assert.equal(harness.wasStatRequested("../outside"), false,
    "a relative watch root must never be passed to filesystem scanning");
  assert.ok(harness.wasStatRequested("/profile/chrome"),
    "an invalid custom path should fall back to the profile chrome directory");
});

test("1,000- and 5,000-file trees stay complete with bounded stat concurrency", async () => {
  for (const fileCount of [1_000, 5_000]) {
    const startedAt = Date.now();
    const harness = createHarness();
    const directoryCount = 10;
    const filesPerDirectory = fileCount / directoryCount;
    const directories = Array.from({ length: directoryCount }, (_, index) =>
      `/profile/chrome/generated-${index}`
    );
    const filesByDirectory = directories.map((directory, index) =>
      Array.from({ length: filesPerDirectory }, (_, fileIndex) =>
        `${directory}/theme-${index}-${fileIndex}.css`
      )
    );
    directories.forEach((directory, index) => harness.setExtraRoot(directory, filesByDirectory[index]));
    harness.setPref("extensions.zen-userchrome-hot-reload.watch-nested-directories", true);
    const win = harness.addWindow();
    await harness.flushAsyncWork();

    assert.equal(harness.directoryReads("/profile/chrome"), 1);
    for (const directory of directories) {
      assert.equal(harness.directoryReads(directory), 1,
        "each nested directory should be listed once during the initial scan");
    }
    assert.equal(harness.fileStatCount(filesByDirectory[0][0]), 1);
    assert.equal(harness.fileStatCount(filesByDirectory[9].at(-1)), 1);
    assert.ok(harness.peakConcurrentStats() > 1,
      "the scan should use a small worker pool rather than serial metadata checks");
    assert.ok(harness.peakConcurrentStats() <= 32,
      "metadata operations must stay within the configured concurrency bound");

    harness.runPollFor(win);
    await harness.flushAsyncWork();

    assert.equal(harness.directoryReads("/profile/chrome"), 1,
      "the root listing should be reused on the next poll");
    for (const directory of directories) {
      assert.equal(harness.directoryReads(directory), 1,
        "nested directory listings should remain cached on the next poll");
    }
    assert.equal(harness.fileStatCount(filesByDirectory[0][0]), 2,
      "CSS file metadata should still be refreshed on each poll");
    assert.equal(harness.fileStatCount(filesByDirectory[9].at(-1)), 2,
      "the cache should behave consistently through the complete large tree");
    assert.equal(harness.timeouts.size, 0,
      "an unchanged large tree should not trigger reloads");
    console.info(`[watcher benchmark] ${fileCount} CSS files: ${Date.now() - startedAt} ms; peak stat concurrency ${harness.peakConcurrentStats()}`);
  }
});

test("app-menu action is added when Zen's templated menu first opens", async () => {
  const harness = createHarness();
  const win = harness.addWindow({ withAppMenu: true, lazyAppMenu: true });
  await harness.flushAsyncWork();
  assert.equal(harness.hasMenuItem("zen-userchrome-hot-reload-reload-now"), false);

  harness.showAppMenu(win);
  await harness.flushAsyncWork();
  assert.equal(harness.hasMenuItem("zen-userchrome-hot-reload-reload-now"), true);
});

test("app-menu action is removed when the owning window closes", async () => {
  const harness = createHarness();
  const win = harness.addWindow({ withAppMenu: true });
  await harness.flushAsyncWork();

  assert.equal(harness.hasMenuItem("zen-userchrome-hot-reload-reload-now"), true);

  harness.closeWindow(win);

  assert.equal(harness.hasMenuItem("zen-userchrome-hot-reload-reload-now"), false);
});

function keydownEvent(key, { ctrl = false, shift = false, alt = false, meta = false } = {}) {
  return {
    key,
    ctrlKey: ctrl,
    shiftKey: shift,
    altKey: alt,
    metaKey: meta,
    preventDefault() {},
    stopPropagation() {},
  };
}

test("the documented default hotkey Ctrl+Shift+F5 is registered without a hotkey preference", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  const keydown = win.__listeners.get("keydown");
  assert.equal(typeof keydown, "function",
    "a keydown listener should be registered from the documented default");

  keydown(keydownEvent("F5", { ctrl: true, shift: true }));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 1, "Ctrl+Shift+F5 should trigger a manual reload");

  keydown(keydownEvent("F5", { ctrl: true }));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 1, "missing Shift should not trigger the hotkey");

  keydown(keydownEvent("F6", { ctrl: true, shift: true }));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 1, "a different key should not trigger the hotkey");
});

test("a custom hotkey preference replaces the documented default", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  harness.setPref("extensions.zen-userchrome-hot-reload.hotkey", "Ctrl+Shift+F9");
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  const keydown = win.__listeners.get("keydown");
  assert.equal(typeof keydown, "function");

  keydown(keydownEvent("F5", { ctrl: true, shift: true }));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 0, "the default combo should no longer trigger a reload");

  keydown(keydownEvent("F9", { ctrl: true, shift: true }));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 1, "the custom combo should trigger a reload");
});

test("clearing a user-set hotkey preference restores the documented default", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  harness.setPref("extensions.zen-userchrome-hot-reload.hotkey", "Ctrl+Shift+F9");
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  const keydown = win.__listeners.get("keydown");
  assert.equal(typeof keydown, "function");

  keydown(keydownEvent("F9", { ctrl: true, shift: true }));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 1, "the custom combo should trigger a reload");

  harness.clearPref("extensions.zen-userchrome-hot-reload.hotkey");
  await harness.flushAsyncWork();

  const restored = win.__listeners.get("keydown");
  assert.equal(typeof restored, "function", "a keydown listener should remain registered after clearing the pref");

  restored(keydownEvent("F9", { ctrl: true, shift: true }));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 1, "the cleared custom combo should no longer trigger a reload");

  restored(keydownEvent("F5", { ctrl: true, shift: true }));
  await harness.flushAsyncWork();
  assert.equal(harness.sheetLoads(), 2, "clearing the pref should restore the documented Ctrl+Shift+F5 default");
});

test("a user-set blank hotkey preference disables registration", async () => {
  const harness = createHarness();
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  harness.setPref("extensions.zen-userchrome-hot-reload.hotkey", "");
  const win = harness.addWindow();
  await harness.flushAsyncWork();

  assert.equal(win.__listeners.get("keydown"), undefined,
    "a blank user-set hotkey should not register a keydown listener");

  // Clearing the blank user value (not setting it blank) restores the documented default.
  harness.clearPref("extensions.zen-userchrome-hot-reload.hotkey");
  await harness.flushAsyncWork();
  assert.equal(typeof win.__listeners.get("keydown"), "function",
    "clearing the blank pref should re-register the documented default");
});

test("a legacy single custom watch path remains supported", async () => {
  const harness = createHarness();
  const win = harness.addWindow();
  harness.setPref("extensions.zen-userchrome-hot-reload.watch-path", "/external/styles");
  harness.setPref("extensions.zen-userchrome-hot-reload.reload-chrome", true);
  harness.setExtraRoot("/external/styles", ["/external/styles/generated.css"]);
  harness.setCssText("/profile/chrome/userChrome.css", '@import "file:///external/styles/generated.css";');
  await harness.flushAsyncWork();
  harness.modifyCssFile("/external/styles/generated.css", ".generated { color: navy; }");
  harness.runPollFor(win);
  await harness.flushAsyncWork();
  await harness.runDebouncedReload();
  assert.equal(harness.sheetLoads(), 1, "the original single-path setting should continue to work");
});

// CJS-mock helper for vitest.
//
// vitest's `vi.mock` is implemented via Vite's ESM transform — it does NOT
// intercept `require(...)` calls inside CommonJS modules that vitest loads
// through Node's native CJS loader. app.js, logger.js, and sentry-init.js
// are all CJS, and they pull in axios / @sentry/node / @slack/bolt / ./db
// via require(). To mock those, we pre-populate Node's require.cache with
// stub module records BEFORE the SUT is required. Once cached, Node's
// resolver returns the stub from cache instead of loading the real module.
//
// Use createRequire(import.meta.url) so the path resolution matches what
// app.js sees at require-time (node_modules layout, dedupe, etc.).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const projectRequire = createRequire(resolvePath(here, "../../package.json"));

function installCachedModule(specifier, exports) {
  const filename = projectRequire.resolve(specifier);
  projectRequire.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports,
    children: [],
    parent: null,
    paths: [],
  };
  return filename;
}

export function installMockAxios(impl) {
  const notConfigured = (name) => () =>
    Promise.reject(new Error(`installMockAxios: impl.${name} not configured`));
  const mockAxios = (config) => (impl.request ?? notConfigured("request"))(config);
  mockAxios.post = (url, data, config) => (impl.post ?? notConfigured("post"))(url, data, config);
  mockAxios.get = (url, config) => impl.get?.(url, config);
  mockAxios.isAxiosError = () => false;
  mockAxios.create = () => mockAxios;
  return installCachedModule("axios", mockAxios);
}

// Handlers registered by app.js on the mock Bolt App, keyed `${kind}:${id}`.
// A view registered with {callback_id, type: "view_closed"} is keyed
// `view_closed:<callback_id>`; everything else uses the string id.
const registeredHandlers = new Map();

function handlerKey(kind, id) {
  if (id && typeof id === "object") {
    return `${id.type === "view_closed" ? "view_closed" : kind}:${id.callback_id ?? id.action_id}`;
  }
  return `${kind}:${id}`;
}

export function installMockSlackBolt() {
  const record = (kind) => (id, handler) => registeredHandlers.set(handlerKey(kind, id), handler);
  class MockApp {
    constructor() {}
    command = record("command");
    action = record("action");
    view = record("view");
    event = record("event");
    error(handler) {
      registeredHandlers.set("error:", handler);
    }
    async start() {
      return {};
    }
    async stop() {}
  }
  return installCachedModule("@slack/bolt", { App: MockApp });
}

// Look up a handler app.js registered, e.g. getHandler("action", "wizard_next")
// or getHandler("view_closed", "carrier_wizard_step4").
export function getHandler(kind, id) {
  const handler = registeredHandlers.get(`${kind}:${id ?? ""}`);
  if (!handler) throw new Error(`No ${kind} handler registered for "${id}"`);
  return handler;
}

// Slack WebClient stand-in that records every call as {method, args}.
// Override a method's response with responses["views.open"] = fn | value.
export function fakeClient(responses = {}) {
  const calls = [];
  const method = (name) => async (args) => {
    calls.push({ method: name, args });
    const r = responses[name];
    if (typeof r === "function") return r(args);
    if (r !== undefined) return r;
    return { ok: true, ts: "1700000000.000100", view: { id: "V_TEST", hash: "hash-1" } };
  };
  const client = { calls };
  for (const name of [
    "views.open", "views.update", "views.push",
    "chat.postMessage", "chat.update", "chat.postEphemeral",
    "entity.presentDetails",
  ]) {
    const [ns, fn] = name.split(".");
    client[ns] ??= {};
    client[ns][fn] = method(name);
  }
  client.callsTo = (name) => calls.filter((c) => c.method === name);
  return client;
}

const SENTRY_LOGGER_NOOP = {
  trace: () => {}, debug: () => {}, info: () => {},
  warn: () => {}, error: () => {}, fatal: () => {},
};

export function installMockSentryNode(impl) {
  return installCachedModule("@sentry/node", {
    init: impl.init ?? (() => {}),
    addBreadcrumb: impl.addBreadcrumb ?? (() => {}),
    captureException: impl.captureException ?? (() => {}),
    close: impl.close ?? (() => Promise.resolve(true)),
    logger: impl.logger ?? SENTRY_LOGGER_NOOP,
  });
}

export function installMockSentryInit(impl = {}) {
  return installCachedModule("./sentry-init", {
    sentryConfigured: impl.sentryConfigured ?? (() => false),
    clampSampleRate: impl.clampSampleRate ?? ((v, f = 1.0) => {
      const p = parseFloat(v);
      const n = Number.isFinite(p) ? p : f;
      return Math.max(0, Math.min(1, n));
    }),
  });
}

export function installMockLogger(impl) {
  return installCachedModule("./logger", {
    warn: impl.warn ?? (() => {}),
    error: impl.error ?? (() => {}),
    info: impl.info ?? (() => {}),
    debug: impl.debug ?? (() => {}),
  });
}

export function installMockDb(impl) {
  return installCachedModule("./db", {
    db: impl.db ?? {},
    initDb: impl.initDb ?? (async () => {}),
    getTokens: impl.getTokens ?? (async () => null),
    saveTokens: impl.saveTokens ?? (async () => {}),
    logAuditEntry: impl.logAuditEntry ?? (async () => {}),
  });
}

export function projectResolve(specifier) {
  return projectRequire.resolve(specifier);
}

export function clearCached(filename) {
  delete projectRequire.cache[filename];
}

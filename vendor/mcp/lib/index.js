/**
 * Host side of the MCP manager.
 *
 * Responsibilities:
 *   1. serve the matrix, diff, probe, history and mutation routes the settings
 *      page calls;
 *   2. keep every write guarded, backed up, and recorded in the ledger.
 */

import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { createStore } from './store.js';
import { scanAll } from './scan.js';
import { probeMany, probeServer } from './probe.js';
import { addServers, applyServerToTarget, removeServer, syncServer, snippetFor, updateDshOptions } from './ops.js';
import { CLIENTS, CLIENT_BY_ID } from './adapters.js';
import { redactServer, isSecretKey, isSecretValue, maskValue, dshMountName } from './canonical.js';
import { toggleServer } from './toggle.js';
import { indexLiveTools, liveToolNames, loadRecord } from './load.js';
import { decodeDshEntry, effectiveRowConfig, mcpEntries, validateDshOptionsPatch } from './dsh.js';
import { readDshPatchServers } from './dsh-patch.js';

export const name = 'mcp-manager';

export const inject = ['tools', 'configEditor', 'workspaceRegistry', 'connection'];

const ROUTE = '/api/dsh-mcp-manager';

function json(status, payload) {
  return Response.json(payload, { status, headers: { 'cache-control': 'no-store' } });
}

function errorJson(error) {
  const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  return json(status, {
    ok: false,
    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
    error: String(error?.message ?? error),
    ...(error?.hint ? { hint: error.hint } : {}),
    ...(error?.conflict ? { conflict: error.conflict } : {}),
  });
}

/**
 * Map an operation's failure code onto the HTTP status it deserves.
 *
 * Everything used to be a 400, which hid the one case a caller must handle
 * differently: a compare-and-set conflict means "someone else changed the file
 * since you read it" — that is a 409, and the UI offers a re-scan on it rather
 * than showing a validation error. Unknown code/action stay 400; an unreadable
 * or unwritable file is a 500-class server-side condition.
 */
const STATUS_BY_CODE = new Map([
  ['error.file.conflict', 409],
  ['error.file.read', 500],
  ['error.file.write', 500],
  ['error.file.parse', 422],
  ['error.write.render', 422],
  ['error.target.readOnly', 403],
  ['error.target.transport', 422],
  ['error.secret.projectScope', 422],
  ['error.backup.missing', 404],
  ['error.route.missing', 404],
  ['error.action.unknown', 400],
  ['error.dsh.notMounted', 409],
  ['error.dsh.pending', 409],
  ['error.dsh.noEntry', 409],
  ['error.dsh.noHmr', 501],
  ['error.dsh.retry', 500],
  ['error.dsh.conflict', 409],
  ['error.dsh.unparseablePatch', 422],
  ['error.dsh.backupFailed', 500],
  ['error.dsh.write', 500],
]);

function statusFor(result) {
  if (result && typeof result.code === 'string') {
    return STATUS_BY_CODE.get(result.code) ?? 400;
  }
  return 400;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.body ?? []) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw Object.assign(new Error('request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('body must be JSON'), { statusCode: 400, code: 'error.proto.json' });
  }
}

function registeredWorkspaceRoots(ctx) {
  const out = new Set();
  try {
    const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined;
    if (registry && typeof registry.list === 'function') {
      const environments = registry.environments;
      for (const item of registry.list()) {
        let path;
        // DSH 0.4 workspaces carry defaultEnvironmentId; only their main
        // environment may supply a root. Missing, failing or empty environments
        // are skipped, never replaced by a stale legacy path.
        // Only pre-0.4 workspaces without defaultEnvironmentId may use path/cwd.
        const id = item?.defaultEnvironmentId;
        if (id !== undefined && id !== null) {
          if (typeof id !== 'string' || !id.trim()) continue;
          if (!environments || typeof environments.mainDirectory !== 'function') continue;
          try {
            path = environments.mainDirectory(id);
          } catch { continue; }
        } else {
          path = item?.path ?? item?.cwd;
        }
        if (typeof path === 'string' && path.trim()) out.add(path.trim());
      }
    }
  } catch { /* workspace registry is optional */ }
  return [...out];
}

/**
 * Which profile's composition is this process serving?
 *
 * `profileContext` is the running Host's own answer and therefore the first
 * source consulted: `boot()` provides `{ name, dir, … }` before any profile
 * plugin loads, so it survives every launch shape — including the Desktop app,
 * which exports no `DSH_PROFILE_DIR` into its own process (`dsh-shell-env` only
 * injects that variable into *shell tool* executions, never into the Host).
 *
 * The environment is the second choice, kept for hosts that do export it. The
 * old `'desktop'` fallback was removed because it wrote patch rows into
 * `~/.dsh/profiles/desktop/` — a directory it created, belonging to a profile
 * that never runs — so every added server showed "activating" forever while
 * nothing ever mounted. The rows were real, just invisible to the Loader.
 *
 * So ask the context, then `DSH_PROFILE_DIR`, then the flag the process was
 * started with, then the profile name variable, and only then fall back to "the
 * machine has exactly one profile". When nothing identifies one this returns
 * undefined and the write path refuses with `error.dsh.noProfile`: an honest
 * failure beats configuring a profile that does not exist.
 */
export function resolveProfileDir({ home, argv = process.argv, env = process.env, profile } = {}) {
  const fromContext = profile && typeof profile.dir === 'string' ? profile.dir.trim() : '';
  if (fromContext) return fromContext;
  const contextName = profile && typeof profile.name === 'string' ? profile.name.trim() : '';
  if (contextName) return join(home, 'profiles', contextName);

  const explicit = env.DSH_PROFILE_DIR;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();

  const args = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== 'string') continue;
    if (arg === '--profile') {
      const next = args[index + 1];
      if (typeof next === 'string' && next.trim() && !next.startsWith('-')) return join(home, 'profiles', next.trim());
    }
    if (arg.startsWith('--profile=')) {
      const name = arg.slice('--profile='.length).trim();
      if (name) return join(home, 'profiles', name);
    }
  }

  const named = env.DSH_PROFILE;
  if (typeof named === 'string' && named.trim()) return join(home, 'profiles', named.trim());

  try {
    const dir = join(home, 'profiles');
    const profiles = readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isDirectory() && existsSync(join(dir, item.name, 'cordis.yml')))
      .map((item) => item.name);
    if (profiles.length === 1) return join(dir, profiles[0]);
  } catch { /* no profiles directory at all: nothing identifies a profile */ }
  return undefined;
}

export function apply(ctx, config = {}) {
  const options = {
    probeTimeoutMs: Number.isFinite(config.probeTimeoutMs) ? config.probeTimeoutMs : 20000,
    backupsToKeep: Number.isFinite(config.backupsToKeep) ? config.backupsToKeep : 20,
    includeProjectScope: config.includeProjectScope !== false,
    probeConcurrency: Number.isFinite(config.probeConcurrency) ? config.probeConcurrency : 4,
    retryTimeoutMs: Number.isFinite(config.retryTimeoutMs) ? config.retryTimeoutMs : 25000,
  };

  const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh');
  const store = createStore({ root: join(home, 'mcp-manager'), backupsToKeep: options.backupsToKeep });
  store.ensureDirs();

  /*
   * The patch layer lives in the profile directory. The Host knows that
   * directory as `profileContext.dir`; the environment only carries it for
   * shell tools, which is why a Desktop-launched Host used to fail here. Read
   * the context first and keep the flag/env fallbacks for hosts that have no
   * such service (see `resolveProfileDir`).
   */
  const profileContext = () => (typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined);
  const profileDir = resolveProfileDir({ home, profile: profileContext() });

  const configEditor = () => (typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined);

  /* The tool registry is the only truthful source of "did the connection
     succeed": a connected server has registered `mcp__<mount>__<tool>` names,
     while `@deepseek-ai/dsh-mcp-client` swallows a failed connect. Read lazily
     so a profile without the service still scans (statuses become `unknown`). */
  const toolRegistry = () => (typeof ctx.get === 'function' ? ctx.get('tools') : undefined);

  const projectRoots = () => (options.includeProjectScope ? registeredWorkspaceRoots(ctx) : []);

  const snapshot = (reveal = false) =>
    scanAll({ store, configEditor: configEditor(), projectRoots: projectRoots(), reveal, profileDir, tools: toolRegistry() });

  /* ---------------------------------------------------------- operations -- */

  async function opScan({ reveal = false } = {}) {
    const state = snapshot(reveal);
    return {
      ...state,
      clients: state.clients.map((client) => ({ ...client, canWrite: !client.readOnly || client.managed })),
      history: store.recentWrites(20),
      backups: store.listBackups(20),
    };
  }

  /**
   * The switch: mount or unmount one server in DeepSeek Harness.
   *
   * A server that only exists in another tool is not "off" in any file — it is
   * simply not mounted here. Turning it on therefore mounts it (via the patch
   * layer, which is how a new mcp-client row gets created), and turning it off
   * after that unmounts it. Nothing in the originating tool is ever written.
   */
  async function opToggle(body) {
    const name = body.name;
    if (!name) return { ok: false, code: 'error.input', error: 'name is required' };
    if (typeof body.enabled !== 'boolean') return { ok: false, code: 'error.input', error: 'enabled must be a boolean' };
    const state = snapshot(true);
    const node = state.servers.find((item) => item.name === name);
    const mounted = node?.targets.find((target) => target.clientId === 'dsh');
    /*
     * The composition keys the row by mount name; a CJK or spaced display name
     * is mapped (see `dshMountName`). Use the name the scan actually read off
     * the row when it knows it, and derive the same mapping otherwise, so the
     * row we address, the row we wait for and the row the scan reports are one
     * and the same.
     */
    const mountName = mounted?.mountedAs ?? mounted?.server?.mountName ?? dshMountName(name);
    if (mounted) {
      const result = await toggleServer({ get: (key) => ctx.get(key), profileDir, store }, { name, mountName, enabled: body.enabled, entryId: mounted.entryId ?? node.canonical?.entryId });
      /*
       * A patch-layer flip (an override item added or removed) is picked up by the
       * Loader on its own, so give it the same chance to reconcile. As above, a
       * timeout means "still activating", not "restart required".
       */
      if (result.ok && result.via === 'patch' && body.enabled === true) {
        const reconciled = await waitForRow(mountName, 8000);
        return { ...result, name, mountName, live: reconciled !== null, activating: reconciled === null, restartRequired: false, state: snapshot(body.reveal === true) };
      }
      return { ...result, name, state: snapshot(body.reveal === true) };
    }
    if (body.enabled !== true) {
      return { ok: true, changed: false, enabled: false, name, notMounted: true, state: snapshot(body.reveal === true) };
    }
    if (!node) return { ok: false, code: 'error.server.missing', error: `unknown server ${name}` };
    const applied = await applyServerToTarget({ store, configEditor: configEditor(), profileDir }, { clientId: 'dsh', scope: 'profile', server: node.canonical, force: body.force === true });
    if (!applied.ok) return { ...applied, name, enabled: true };
    /*
     * A row written into the profile patch layer is picked up by the Loader on
     * its own — no restart. Wait for it so the answer reflects what actually
     * happened instead of telling the user to restart a service that already has
     * the server.
     *
     * Measured on this machine a row usually reconciles in 2-4s, but mounting
     * several back to back (each one reloading the composition and doing an MCP
     * handshake) can push past any fixed budget. Bumping the timeout alone did
     * not fix it, so the timeout is no longer allowed to decide the ANSWER:
     *
     *   reconciled inside the window -> live: true
     *   not yet                       -> activating: true  (never "restart")
     *
     * A patch row is only ever written when the Loader can see it, so it always
     * arrives eventually; claiming a restart is needed was simply wrong and sent
     * the user to restart for nothing. `restartRequired` is kept for the caller
     * contract but is now false on this path.
     */
    const reconciled = applied.via === 'patch' ? await waitForRow(mountName, 8000) : null;
    return {
      ...applied,
      name,
      mountName,
      enabled: true,
      via: applied.via ?? 'patch',
      live: reconciled !== null,
      activating: applied.via === 'patch' && reconciled === null,
      restartRequired: false,
      state: snapshot(body.reveal === true),
    };
  }

  /**
   * Poll the composition until the Loader has reconciled a row we just wrote.
   * Returns the entryId, or null when it never showed up inside the budget — in
   * which case the caller reports it as pending rather than claiming it is live.
   */
  async function waitForRow(name, budgetMs) {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const row = mcpEntries(configEditor()).find((item) => {
        const config = effectiveRowConfig(item);
        return (config.serverName ?? item.entry?.id) === name;
      });
      if (row) return row.entry?.id ?? true;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  /**
   * Wait until a reconnected server has registered at least one tool.
   *
   * Polls the tool registry rather than the composition: a rebuilt fiber shows up
   * in the composition immediately, but the connection is only proven by the
   * `mcp__<mount>__*` names it registers. Returns the tool count it last saw, so
   * a 0 after the budget expires is a measured failure, not a guess.
   */
  async function waitForTools(mountName, budgetMs) {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const names = liveToolNames(toolRegistry());
      let ready = false;
      let toolCount = 0;
      if (names) {
        const mountSet = new Set([mountName]);
        const onDemandMounts = new Set();
        const seenLive = new Set();
        for (const row of mcpEntries(configEditor())) {
          const decoded = decodeDshEntry(row.entry, effectiveRowConfig(row));
          if (!decoded.name) continue;
          seenLive.add(decoded.name);
          mountSet.add(decoded.name);
          if (decoded.dshOptions?.toolLoading === 'on-demand') onDemandMounts.add(decoded.name);
        }
        for (const item of readDshPatchServers(profileDir)) {
          if (!item.name || seenLive.has(item.name)) continue;
          mountSet.add(item.name);
          if (item.dshOptions?.toolLoading === 'on-demand') onDemandMounts.add(item.name);
        }
        const counts = indexLiveTools(names, [...mountSet], { onDemandMounts });
        const obs = counts.get(mountName);
        toolCount = obs?.toolCount ?? 0;
        ready = Boolean(obs && (obs.onDemand || obs.toolCount > 0));
      }
      if (ready || Date.now() >= deadline) return { ready, toolCount };
      const waitMs = Math.min(300, Math.max(0, deadline - Date.now()));
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  async function opProbe({ names, timeoutMs } = {}) {
    const state = snapshot(true);
    const wanted = Array.isArray(names) && names.length ? new Set(names) : null;
    const queue = state.servers
      .filter((server) => !wanted || wanted.has(server.name))
      .map((server) => ({ key: server.name, server: server.canonical }));
    const results = await probeMany(queue, { timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : options.probeTimeoutMs, concurrency: options.probeConcurrency });
    return {
      results: Object.fromEntries([...results].map(([key, value]) => [key, {
        ...value,
        tools: (value.tools ?? []).map((tool) => ({ name: tool.name, description: tool.description })),
      }])),
      probedAt: new Date().toISOString(),
    };
  }

  async function opApply(body) {
    /*
     * Resolve the definition from the host-side scan (revealed), never from the
     * request body: what the browser holds is the redacted copy, so writing
     * `body.server` back would persist `abcd••••wxyz` over a real credential.
     * The body is only consulted for servers the scan does not know about.
     */
    const state = snapshot(true);
    const known = state.servers.find((item) => item.name === (body.name ?? body.server?.name));
    let server = known?.canonical ?? body.server;
    if (!server) return { ok: false, code: 'error.server.missing', error: `unknown server ${body.name}` };
    const target = body.target ?? {};
    if (target.clientId === 'dsh') {
      const rawOptions = {
        ...(body.dshOptions && typeof body.dshOptions === 'object' ? body.dshOptions : {}),
        ...(body.toolLoading !== undefined ? { toolLoading: body.toolLoading } : {}),
        ...(body.catalogDescriptionMaxLength !== undefined ? { catalogDescriptionMaxLength: body.catalogDescriptionMaxLength } : {}),
      };
      if (rawOptions.toolLoading !== undefined || rawOptions.catalogDescriptionMaxLength !== undefined) {
        const validated = validateDshOptionsPatch(rawOptions, { requireAny: false });
        if (!validated.ok) return validated;
        const existingDsh = known?.targets?.find((item) => item.clientId === 'dsh')?.dshOptions;
        server = {
          ...server,
          ...(existingDsh ? { toolLoading: existingDsh.toolLoading, catalogDescriptionMaxLength: existingDsh.catalogDescriptionMaxLength } : {}),
          ...validated.options,
        };
      }
    }
    const expectedHash = body.expectedHash ?? state.locations.find((item) => item.clientId === target.clientId && item.scope === target.scope && item.path === target.path)?.hash ?? undefined;
    return applyServerToTarget({ store, configEditor: configEditor(), profileDir }, { ...target, server, expectedHash, force: body.force === true, reuseName: body.reuseName !== false });
  }

  async function opRemove(body) {
    const state = snapshot(true);
    const expectedHash = body.expectedHash ?? state.locations.find((item) => item.clientId === body.clientId && item.scope === body.scope)?.hash ?? undefined;
    return removeServer({ store, configEditor: configEditor(), profileDir }, { ...body, expectedHash });
  }

  /**
   * Create servers from a configuration pasted into the page.
   *
   * This is the one mutation that does not read its definition out of the scan:
   * there is nothing on disk yet. So, unlike apply/sync, the body IS the source
   * of truth — one or more Trae/Cursor-style JSON entries, decoded through the
   * TARGET's dialect before any file or patch is touched. Everything after
   * validation is the ordinary guarded write, one entry at a time.
   */
  async function opAdd(body = {}) {
    const target = body.target ?? { clientId: body.clientId, scope: body.scope, path: body.path };
    if (!target || !target.clientId) return { ok: false, code: 'error.input.target', error: 'clientId is required' };
    const state = snapshot(true);
    const expectedHash = body.expectedHash
      ?? state.locations.find((item) => item.clientId === target.clientId
        && (target.scope === undefined || item.scope === target.scope)
        && (target.path === undefined || item.path === target.path))?.hash
      ?? undefined;
    const deps = { store, configEditor: configEditor(), profileDir };
    /*
     * `projectRoots` travels with the target: a project-scope target has no
     * absolute path until a workspace root is joined to it, and `locateTarget`
     * must resolve the same file the scan read.
     */
    const result = await addServers(deps, {
      config: body.config,
      server: body.server,
      target,
      dshOptions: body.dshOptions,
      projectRoots: projectRoots(),
      expectedHash,
      force: body.force === true,
    });
    if (!result.ok) return result;
    const added = (result.results ?? []).filter((item) => item.ok);
    /*
     * DSH rows written through the patch layer only become live once the Loader
     * reconciles them, so wait for every added row exactly like the mount switch
     * does and report "activating" rather than a restart.
     */
    let live = null;
    if (result.clientId === 'dsh' && added.some((item) => item.via === 'patch')) {
      live = true;
      for (const item of added) {
        const reconciled = await waitForRow(item.name, 8000);
        if (reconciled === null) live = false;
      }
    }
    return {
      ...result,
      names: added.map((item) => item.name),
      ...(live === null ? {} : { live, activating: live === false, restartRequired: false }),
      state: snapshot(body.reveal === true),
    };
  }

  async function opSync(body) {
    /* Same rule as opApply: the host holds the real definition, the client does not. */
    const state = snapshot(true);
    const known = state.servers.find((item) => item.name === (body.name ?? body.server?.name));
    let server = known?.canonical ?? body.server;
    if (!server) return { ok: false, code: 'error.server.missing', error: `unknown server ${body.name}` };
    const rawOptions = {
      ...(body.dshOptions && typeof body.dshOptions === 'object' ? body.dshOptions : {}),
      ...(body.toolLoading !== undefined ? { toolLoading: body.toolLoading } : {}),
      ...(body.catalogDescriptionMaxLength !== undefined ? { catalogDescriptionMaxLength: body.catalogDescriptionMaxLength } : {}),
    };
    if (rawOptions.toolLoading !== undefined || rawOptions.catalogDescriptionMaxLength !== undefined) {
      const validated = validateDshOptionsPatch(rawOptions, { requireAny: false });
      if (!validated.ok) return validated;
      const existingDsh = known?.targets?.find((item) => item.clientId === 'dsh')?.dshOptions;
      server = {
        ...server,
        ...(existingDsh ? { toolLoading: existingDsh.toolLoading, catalogDescriptionMaxLength: existingDsh.catalogDescriptionMaxLength } : {}),
        ...validated.options,
      };
    }
    const expectedHashes = Object.fromEntries(state.locations.map((item) => [`${item.clientId}:${item.scope}:${item.path}`, item.hash]));
    return syncServer({ store, configEditor: configEditor(), profileDir }, { server, targets: body.targets ?? [], expectedHashes, force: body.force === true });
  }

  async function opSnippet(body) {
    const state = snapshot(true);
    const known = state.servers.find((item) => item.name === (body.name ?? body.server?.name));
    const server = known?.canonical ?? body.server;
    if (!server) return { ok: false, code: 'error.server.missing', error: `unknown server ${body.name}` };
    return { ok: true, yaml: snippetFor(server) };
  }

  async function opReveal(body) {
    const state = snapshot(false);
    const server = state.servers.find((item) => item.name === body.name);
    if (!server) return { ok: false, code: 'error.server.missing', error: `unknown server ${body.name}` };
    return { ok: true, server: redactServer(server.canonical, true) };
  }

  function opRestore(body) {
    if (!body.backup || !body.path) return { ok: false, code: 'error.input', error: 'backup and path are required' };
    return store.restore(body.backup, body.path);
  }

  /**
   * Retry a mounted server that never connected.
   *
   * Nothing in the config is wrong when a connection fails — the process was
   * simply not there yet (wrong Node version, a package that had not finished
   * downloading, a laptop that had just woken up). The mcp-client keeps its own
   * backoff timer for that, but once it gives up it registers nothing and waits
   * for a reload that a settings page has no way to deliver.
   *
   * `hmr.reconcileProfile` looks like the right lever and is NOT. It recomposes
   * the profile and re-imports the entry, but a failed mcp-client keeps its fiber
   * `active` (it swallows the connect error under `failOnStartupError: false`),
   * and reconcile only restarts entries that are INACTIVE. Measured against a
   * dead row it returned success and rebuilt nothing — a retry button that lies.
   *
   * The lever that does rebuild the connection is the one the plugin manager
   * itself uses: `setPluginEnabled(id, false)` disposes the mcp-client fiber and
   * `setPluginEnabled(id, true)` recreates it, running `apply()` again — a fresh
   * connection attempt. This does exactly that, then polls the tool registry
   * (the only truthful proof of a successful connect) until tools appear or the
   * budget runs out, so the answer is measured rather than assumed.
   *
   * Failure safety: the row is enabled again even when the enable call throws,
   * because leaving a server switched off would be a worse outcome than a retry
   * that did not help.
   */
  async function opRetry(body) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return { ok: false, code: 'error.input', error: 'name is required' };

    const state = snapshot(false);
    const node = state.servers.find((item) => item.name === name);
    if (!node) return { ok: false, code: 'error.server.missing', error: `unknown server ${name}` };
    const target = node.targets.find((item) => item.clientId === 'dsh');
    if (!target) return { ok: false, code: 'error.dsh.notMounted', error: `${name} is not mounted in DeepSeek Harness` };
    if (target.pending === true) return { ok: false, code: 'error.dsh.pending', error: `${name} is still being mounted; wait for it to appear first` };
    if (!target.entryId) return { ok: false, code: 'error.dsh.noEntry', error: `${name} has no Loader entry id; reload the plugin instead` };

    const manager = typeof ctx.get === 'function' ? ctx.get('pluginManager') : undefined;
    if (!manager || typeof manager.setPluginEnabled !== 'function') {
      return { ok: false, code: 'error.dsh.noManager', error: 'the plugin manager is not available, so the connection cannot be rebuilt' };
    }

    const entryId = target.entryId;
    const mountName = target.mountedAs ?? target.server?.mountName ?? dshMountName(name);
    const before = node.load ?? null;
    const warnings = [];
    let disabled = false;
    let enabled = null;

    try {
      const off = await manager.setPluginEnabled(entryId, false);
      for (const warning of off?.warnings ?? []) warnings.push(warning);
      if (off?.application === 'failed') {
        return {
          ok: false,
          code: 'error.dsh.retry',
          error: `could not dispose the stale connection: ${off?.error?.code ?? 'unknown'}${off?.error?.diagnostic ? ` — ${off.error.diagnostic}` : ''}`,
          before,
          state: snapshot(false),
        };
      }
      disabled = true;
      enabled = await manager.setPluginEnabled(entryId, true);
      for (const warning of enabled?.warnings ?? []) warnings.push(warning);
    } catch (error) {
      /* Put the row back the way the user left it before reporting the failure. */
      if (disabled) {
        try {
          enabled = await manager.setPluginEnabled(entryId, true);
        } catch { /* the retry error below is the one worth reporting */ }
      }
      return {
        ok: false,
        code: 'error.dsh.retry',
        error: String(error && error.message ? error.message : error),
        before,
        state: snapshot(false),
      };
    }

    const waited = await waitForTools(mountName, options.retryTimeoutMs);
    const after = snapshot(false).servers.find((item) => item.name === name);
    const load = after?.load ?? loadRecord({ mountName, mounted: true, enabled: true, pending: false, counts: null, registry: false });

    return {
      ok: true,
      name,
      entryId,
      mountName,
      before,
      load,
      loaded: load?.status === 'loaded',
      toolCount: after?.load?.toolCount ?? waited.toolCount,
      warnings,
      application: enabled?.application ?? null,
      restartReason: enabled?.restartReason ?? null,
      state: snapshot(false),
    };
  }

  async function opDshOptions(body = {}) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return { ok: false, code: 'error.input', error: 'name is required' };
    const rawOptions = {
      ...(body.options && typeof body.options === 'object' ? body.options : {}),
      ...(body.toolLoading !== undefined ? { toolLoading: body.toolLoading } : {}),
      ...(body.catalogDescriptionMaxLength !== undefined ? { catalogDescriptionMaxLength: body.catalogDescriptionMaxLength } : {}),
    };
    const validated = validateDshOptionsPatch(rawOptions);
    if (!validated.ok) return validated;
    const state = snapshot(true);
    const node = state.servers.find((item) => item.name === name);
    if (!node) return { ok: false, code: 'error.server.missing', error: `unknown server ${name}` };
    const dshTarget = node.targets.find((item) => item.clientId === 'dsh');
    if (!dshTarget) return { ok: false, code: 'error.dsh.notMounted', error: `${name} is not mounted in DeepSeek Harness` };
    const mountName = dshTarget.mountedAs ?? dshTarget.server?.mountName ?? dshMountName(name);
    const result = await updateDshOptions(
      { store, configEditor: configEditor(), profileDir },
      { name, mountName, entryId: dshTarget.entryId, ...validated.options },
    );
    if (!result.ok) return result;
    return { ...result, state: snapshot(body.reveal === true) };
  }

  const actions = {
    scan: opScan, probe: opProbe, apply: opApply, add: opAdd,
    remove: opRemove, sync: opSync, snippet: opSnippet, reveal: opReveal,
    toggle: opToggle, restore: opRestore, retry: opRetry, 'dsh-options': opDshOptions,
    history: () => ({ ok: true, writes: store.recentWrites(100), backups: store.listBackups(100) }),
  };

  /* --------------------------------------------------------------- routes -- */

  // Stay inside the authenticated /api channel. Never mount a raw prefix fallback.
  const registry = ctx.connection?.fetch;
  if (!registry?.register) {
    ctx.logger?.warn?.('MCP Manager routes require authenticated connection.fetch');
    return;
  }
  const reads = {
    state: req => opScan({ reveal: new URL(req.url).searchParams.get('reveal') === '1' }),
    clients: () => ({ clients: CLIENTS }),
    history: actions.history,
  };
  for (const action of new Set([...Object.keys(reads), ...Object.keys(actions)])) {
    const read = reads[action];
    const post = actions[action];
    ctx.effect(() => registry.register({
      path: `${ROUTE}/${action}`,
      methods: [...(read ? ['GET', 'HEAD'] : []), ...(post ? ['POST'] : [])],
      requestBody: post ? 'streaming' : 'buffered',
      async fetch(req) {
        try {
          if (req.method !== 'POST') {
            const response = json(200, { ok: true, data: await read(req) });
            return req.method === 'HEAD' ? new Response(null, { headers: response.headers }) : response;
          }
          const type = req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
          if (type !== 'application/json') {
            return json(415, { ok: false, code: 'error.proto.contentType', error: 'expected application/json' });
          }
          if (req.headers.get('x-dsh-mcp-manager') !== '1') {
            return json(403, { ok: false, code: 'error.proto.guard', error: 'missing x-dsh-mcp-manager: 1 header' });
          }
          const result = await post(await readBody(req));
          return result?.ok === false ? json(statusFor(result), result) : json(200, { ok: true, data: result });
        } catch (error) {
          return errorJson(error);
        }
      },
    }));
  }
}

export { maskValue, isSecretKey, isSecretValue, CLIENT_BY_ID };

import { readSetupCode } from './access/setup_code.ts';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join } from 'node:path';
import { PRESETS, resolveModel, findOnnxFile, sha256File, resolveRetrieval, defaultModelsDir } from './retrieval/embedding.ts';
import { IMAGE_SCHEMA } from './config/image_models.ts';
import { createConfigSource, DEFAULTS, WRITABLE, configProblems, type Config, type ConfigOptions, type ConfigSource, type McpServers } from './config/config.ts';
import { declaredProblems, themeFileProblems, DECLARED_ID } from './config/declared.ts';
import { REASONING_REPLAY, LEGACY_TAGS, THINKING_CHOICES, THINKING_SEND } from './config/models.ts';
import { ASSISTANT_MODEL_SCHEMA, AUTH_MODES, CACHE_MODES, CACHE_TTLS, THINKING_LEVELS, THINKING_WORD, TOOL_APPROVALS, hasAccounts } from '../shared/settings.ts';
import {
  validateConfig, fingerprint, featuresFor, modelsFor, resolveAccess, keyClass, passwordProblem,
  FEATURES, BUILTIN_ROLES, ROLE_NAME, roleNames, STATUSES, FILE_ONLY, SECRET_KEYS, CUSTOMIZABLE, MAX_DISPLAY_NAME, nameOf
} from './access/policy.ts';
import { Store, SCHEMA_VERSION, MigrationRequiredError } from './store/index.ts';
import { serversIdentityProblems } from './access/mcp_identity.ts';
import { serveProblems } from './mcp_serve.ts';
import { hiddenToolsProblems } from './mcp_hidden.ts';
import { hashPassword } from './access/auth.ts';
import { normalizeEmail } from './access/email.ts';
import { audit } from './audit.ts';
import { fromFile, toFile, accessProblems, NAME_MAX, DESCRIPTION_MAX, PROMPT_MAX, CHECK_IN_PROMPT_MAX } from './assistant/definition.ts';
import { CONFIG_OWNED } from './store/assistants.ts';
import { ASSISTANT_DEFAULT_KEYS, APPROVAL_PRESETS, ASSISTANT_FILE, AVATAR_COLORS, AVATAR_KINDS, MEMORY_MODES, type AssistantDef } from '../shared/assistant.ts';
import type { UserRole, UserStatus } from './store/users.ts';
import type { ReadableStream } from 'node:stream/web';

/** One `tinywebui <command>`: its arguments after the name, and the exit code. */
type Command = (args: string[], opts: ConfigOptions) => number | Promise<number>;

/**
 * The scriptable side of TinyWebUI: everything an agent (or a person) needs
 * to check, explain and change a deployment from files, without the UI.
 * Each command reads the same layers start() does and never writes a
 * generated sessionSecret as a side effect.
 */

const out = (v: unknown) => process.stdout.write(typeof v === 'string' ? `${v}\n` : `${JSON.stringify(v, null, 2)}\n`);
const flag = (args: string[], name: string) => { const i = args.indexOf(`--${name}`); return i === -1 ? undefined : args[i + 1]; };

function loadAll(opts: ConfigOptions) {
  const source = createConfigSource(opts);
  const cfg = source.load({ persistSecret: false });
  let servers: McpServers | null = null;
  let mcpError: string | null = null;
  try { servers = source.strictMcpServers(); } catch (err) { mcpError = `mcp.json: ${err.message}`; }
  return { source, cfg, servers: servers || {}, mcpError };
}

const mb = (n: number) => (n < 1048576 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/**
 * Streams a response body to disk. On a terminal it redraws one progress
 * line (the model file is ~90 MB and otherwise looks like a hang); piped
 * output gets just the finished line so logs stay clean.
 */
async function download(res: Response, target: string, label: string) {
  const total = Number(res.headers.get('content-length')) || 0;
  const tty = process.stderr.isTTY;
  let done = 0;
  let last = 0;
  const line = () => `  ${label}  ${mb(done)}${total ? ` / ${mb(total)} (${Math.floor((done / total) * 100)}%)` : ''}`;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      done += chunk.length;
      const now = Date.now();
      if (tty && now - last > 100) { last = now; process.stderr.write(`\r${line()}\x1b[K`); }
      cb(null, chunk);
    }
  });
  await pipeline(Readable.fromWeb(res.body as ReadableStream), counter, createWriteStream(target));
  process.stderr.write(tty ? `\r${line()}\x1b[K\n` : `${line()}\n`);
}

/**
 * Downloads a preset bundle into `dest`, via a .partial folder so an
 * interrupted fetch never leaves a half bundle that looks complete.
 */
async function pullPreset(name: string, dest: string) {
  const preset = PRESETS[name];
  const tmp = `${dest}.partial`;
  rmSync(tmp, { recursive: true, force: true });
  process.stderr.write(`[tinywebui] fetching ${preset.repoId} into ${dest} (see its Hugging Face model card for the license)\n`);
  try {
    for (const file of preset.files) {
      const url = `https://huggingface.co/${preset.repoId}/resolve/main/${file}`;
      const res = await fetch(url);
      if (res.status === 404 && file !== preset.onnxPaths[0] && file !== 'tokenizer.json') continue; // companion files are optional
      if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
      const target = join(tmp, file);
      mkdirSync(dirname(target), { recursive: true });
      await download(res, target, file);
    }
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(tmp, dest);
  const onnx = findOnnxFile({ ...preset, dir: dest });
  return { model: name, dir: dest, onnx, sha256: await sha256File(onnx!) };
}

/** The CSS files the config names, checked only once their entries are well formed. */
const themesOf = (source: ConfigSource, cfg: Config) =>
  (declaredProblems({ ...cfg }).length || !Array.isArray(cfg.themes) ? [] : themeFileProblems(cfg.themes, source.dataDir()));

function mcpProblems(servers: McpServers) {
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(servers)) {
    if (!spec || (!spec.command && !spec.url)) problems.push(`mcp server "${name}" needs either "command" or "url"`);
  }
  return [...problems, ...serversIdentityProblems(servers), ...Object.entries(servers).flatMap(([n, s]) => (s ? [...serveProblems(n, s), ...hiddenToolsProblems(n, s)] : []))];
}

/** Server specs with credentials blanked: env values and header values. */
function redactServers(servers: McpServers): McpServers {
  const clean: McpServers = {};
  for (const [name, spec] of Object.entries(servers)) {
    const s = { ...spec };
    if (s.env) s.env = Object.fromEntries(Object.keys(s.env).map((k) => [k, '<redacted>']));
    if (s.headers) s.headers = Object.fromEntries(Object.keys(s.headers).map((k) => [k, '<redacted>']));
    clean[name] = s;
  }
  return clean;
}

const commands: Record<string, Command> = {
  /** Exit 0 with the fingerprint when the files are valid; exit 1 listing every problem. */
  validate(args, opts) {
    const { source, cfg, servers, mcpError } = loadAll(opts);
    // The merged config can be valid while config.json holds a mistake that
    // code happens to shadow today; flag that too, before it surfaces later.
    const raw = source.readFile();
    const shadowed = raw.access === undefined ? []
      : validateConfig({ authMode: 'local', access: raw.access }).map((p) => `config.json: ${p}`);
    const problems = [...configProblems(cfg), ...themesOf(source, cfg), ...shadowed, ...(mcpError ? [mcpError] : mcpProblems(servers))];
    if (problems.length) {
      for (const p of problems) process.stderr.write(`error: ${p}\n`);
      return 1;
    }
    const inFile = source.secretsInFile();
    if (inFile.length) process.stderr.write(`note: ${source.path()} holds ${inFile.join(', ')}; the server moves them to ${source.secretsPath()} when it starts\n`);
    out(`ok ${fingerprint(cfg, servers)}`);
    return 0;
  },

  fingerprint(args, opts) {
    const { cfg, servers } = loadAll(opts);
    out(fingerprint(cfg, servers));
    return 0;
  },

  /**
   * What is actually in effect, and how each setting can change. With
   * --role, just what that role gets. Secrets show only as set/unset.
   */
  effective(args, opts) {
    const { source, cfg, servers } = loadAll(opts);
    const locked = source.lockedKeys();
    const roleFor = (role: UserRole | null) => ({
      features: [...featuresFor(cfg, role)],
      models: modelsFor(cfg, role)
    });
    const role = flag(args, 'role');
    if (role) {
      if (!roleNames(cfg).includes(role)) { process.stderr.write(`error: unknown role "${role}" (known: ${roleNames(cfg).join(', ')})\n`); return 1; }
      out({ role, authMode: cfg.authMode, ...roleFor(role) });
      return 0;
    }
    const settings: Record<string, unknown> = {};
    const values = cfg as unknown as Record<string, unknown>;
    for (const key of Object.keys(cfg).sort()) {
      if (key === 'access') continue;
      const value = SECRET_KEYS.has(key) ? (values[key] ? '<set>' : '<unset>') : values[key];
      settings[key] = { value, change: WRITABLE.has(key) || FILE_ONLY.has(key) ? keyClass(key, locked) : 'file-only' };
    }
    const access = resolveAccess(cfg);
    out({
      fingerprint: fingerprint(cfg, servers),
      files: { config: source.path(), secrets: source.secretsPath(), mcp: source.mcpPath() || '(in code)' },
      authMode: cfg.authMode,
      roles: hasAccounts(cfg.authMode)
        ? Object.fromEntries(roleNames(cfg).map((r) => [r, roleFor(r)]))
        : { you: roleFor(null) },
      access: hasAccounts(cfg.authMode)
        ? { bootstrapAdmins: access.bootstrapAdmins, newUsers: access.newUsers, users: access.users }
        : undefined,
      mcpServers: { locked: source.mcpLocked, servers: redactServers(servers) },
      settings
    });
    return 0;
  },

  /**
   * users list            provisioned users, with any decision pinned in the files
   * users set <id> [--role admin|user|<custom role>] [--status pending|approved|disabled] [--clear]
   *                       records the decision in config.json (a running
   *                       server picks it up through its file watch)
   * users password <email> [--stdin]
   *                       break glass: a new password for a local account,
   *                       generated and printed (or read from stdin), and
   *                       every session of it signed out. Whoever can run
   *                       this on the server already holds the database.
   */
  async users(args, opts) {
    const [sub, externalId] = args;
    const { source, cfg } = loadAll(opts);
    const access = resolveAccess(cfg);
    if (sub === 'list' || !sub) {
      const dbFile = source.dbPath(cfg);
      const rows = dbFile !== ':memory:' && existsSync(dbFile) ? (() => {
        const store = new Store(dbFile);
        try { return store.users.list(); } finally { store.close(); }
      })() : [];
      const seen = new Set();
      const users: Record<string, unknown>[] = rows.map((u) => {
        seen.add(u.external_id);
        return {
          externalId: u.external_id, email: u.email, name: nameOf(cfg, u), role: u.role, status: u.status,
          chats: u.chat_count, lastLoginAt: u.last_login_at ? new Date(u.last_login_at).toISOString() : null,
          pinned: access.bootstrapAdmins.includes(u.external_id as string) ? 'bootstrapAdmins' : access.users[u.external_id as string] || null
        };
      });
      // Decisions for people who have not signed in yet still belong in the list.
      for (const [id, pin] of Object.entries(access.users)) if (!seen.has(id)) users.push({ externalId: id, pinned: pin, provisioned: false });
      for (const id of access.bootstrapAdmins) if (!seen.has(id)) users.push({ externalId: id, pinned: 'bootstrapAdmins', provisioned: false });
      out(users);
      return 0;
    }
    if (sub === 'set') {
      if (!externalId) { process.stderr.write('usage: tinywebui users set <gateway user id> [--role r] [--status s] [--clear]\n'); return 1; }
      if (!source.path()) { process.stderr.write('error: no config file to write to\n'); return 1; }
      if (source.codeAccessUsers()[externalId] || access.bootstrapAdmins.includes(externalId)) {
        process.stderr.write(`error: "${externalId}" is declared in tinywebui.config.js; change it there\n`);
        return 1;
      }
      const role = flag(args, 'role');
      const status = flag(args, 'status');
      const clear = args.includes('--clear');
      if (!clear && role === undefined && status === undefined) { process.stderr.write('error: nothing to set (use --role, --status or --clear)\n'); return 1; }
      if (role !== undefined && !roleNames(cfg).includes(role)) { process.stderr.write(`error: role must be one of ${roleNames(cfg).join(', ')}\n`); return 1; }
      if (status !== undefined && !STATUSES.includes(status as UserStatus)) { process.stderr.write(`error: status must be one of ${STATUSES.join(', ')}\n`); return 1; }
      const file = source.readFile();
      const fileAccess = file.access && typeof file.access === 'object' ? file.access : {};
      const users = { ...(fileAccess.users || {}) };
      if (clear) delete users[externalId];
      else users[externalId] = { ...(users[externalId] || {}), ...(role ? { role } : {}), ...(status ? { status } : {}) };
      source.writeFile({ ...file, access: { ...fileAccess, users } });
      out(clear ? `cleared ${externalId}` : `${externalId}: ${JSON.stringify(users[externalId])}`);
      return 0;
    }
    if (sub === 'setup-code') {
      out(readSetupCode(source.dbPath(cfg)));
      return 0;
    }
    if (sub === 'password') {
      const email = normalizeEmail(externalId);
      if (!email) { process.stderr.write('usage: tinywebui users password <email> [--stdin]\n'); return 1; }
      if (cfg.authMode !== 'multiuser') { process.stderr.write(`error: authMode is ${cfg.authMode}; passwords belong to the sign-in provider or gateway, not TinyWebUI\n`); return 1; }
      const dbFile = source.dbPath(cfg);
      if (dbFile === ':memory:' || !existsSync(dbFile)) { process.stderr.write(`error: no database at ${dbFile}\n`); return 1; }
      let password: string;
      if (args.includes('--stdin')) {
        password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
        const problem = passwordProblem(password);
        if (problem) { process.stderr.write(`error: ${problem}\n`); return 1; }
      } else {
        // Comfortably past the rule, and easy to read out loud or paste.
        password = randomBytes(18).toString('base64url');
      }
      const store = new Store(dbFile);
      try {
        const user = store.users.byEmail(email);
        if (!user?.password_hash) {
          const local = store.users.list().filter((u) => u.has_password).map((u) => `${u.email} (${u.role})`);
          process.stderr.write(`error: no local account with that email${local.length ? `; local accounts: ${local.join(', ')}` : ''}\n`);
          return 1;
        }
        store.users.setPassword(user.id, await hashPassword(password));
        store.users.deleteUserSessions(user.id);
        audit('auth.password_changed', { userId: user.id, by: 'cli' });
        out(args.includes('--stdin') ? `password set for ${user.email}` : `new password for ${user.email}: ${password}`);
        out('Every session of this account was signed out. Sign in, then change it under Settings > Account.');
        if (user.status !== 'approved') out(`note: this account is ${user.status}; it cannot sign in until it is approved.`);
        return 0;
      } finally { store.close(); }
    }
    process.stderr.write(`error: unknown users command "${sub}" (list, set, password, setup-code)\n`);
    return 1;
  },

  /**
   * assistants list
   *   Every assistant: id, name, whose it is, and whether it is shared.
   * assistants create <file> [--shared | --for <email>]
   *   Makes one from an assistant file (what the page's Export writes, or a
   *   bare definition): shared with everyone, or one person's own. A no-login
   *   install's are the one person's.
   * assistants export <id>
   *   Prints its file, to keep or to create again elsewhere.
   * assistants delete <id>
   *   Deletes one (never the built-in); its threads stay as ordinary chats.
   */
  assistants(args, opts) {
    const [sub, target] = args;
    const { source, cfg } = loadAll(opts);
    const dbFile = source.dbPath(cfg);
    if (dbFile === ':memory:') { process.stderr.write('error: an in-memory database keeps no assistants\n'); return 1; }
    const store = new Store(dbFile);
    try {
      if (sub === 'list' || !sub) {
        out(store.assistants.all().map((a) => ({
          id: a.id, name: a.def.name, shared: a.shared, builtin: a.builtin ?? undefined,
          owner: a.userId ? (store.users.get(a.userId)?.email ?? a.userId) : null
        })));
        return 0;
      }
      if (sub === 'create') {
        if (!target) { process.stderr.write('usage: tinywebui assistants create <file> [--shared | --for <email>]\n'); return 1; }
        let raw: unknown;
        try { raw = JSON.parse(readFileSync(target, 'utf8')); }
        catch (err) { process.stderr.write(`error: ${target}: ${err.message}\n`); return 1; }
        const shared = args.includes('--shared');
        const email = flag(args, 'for');
        const multi = cfg.authMode !== 'local';
        if (shared && email) { process.stderr.write('error: --shared and --for are one or the other\n'); return 1; }
        let owner: string | null = null;
        if (email) {
          const user = store.users.byEmail(normalizeEmail(email) || email);
          if (!user) { process.stderr.write(`error: no account with the email ${email}\n`); return 1; }
          owner = user.id;
        } else if (multi && !shared) { process.stderr.write('error: say whose it is: --shared for everyone, or --for <email>\n'); return 1; }
        const { def, problems } = fromFile(raw);
        problems.push(...accessProblems(def, { cfg, role: owner ? store.users.get(owner)?.role : null, canShare: true, shared: shared || !owner }));
        if (problems.length) { for (const p of problems) process.stderr.write(`error: ${p}\n`); return 1; }
        const made = store.assistants.create(def as AssistantDef, { shared }, owner);
        audit('assistant.create', { by: 'cli', id: made.id, name: made.def.name, shared });
        out({ id: made.id, name: made.def.name, shared });
        return 0;
      }
      if (sub === 'export' || sub === 'delete') {
        const found = target ? store.assistants.byId(target) : null;
        if (!found) { process.stderr.write(`error: no assistant with id "${target ?? ''}" (see assistants list)\n`); return 1; }
        if (sub === 'export') { out(toFile(found.def)); return 0; }
        if (found.builtin === CONFIG_OWNED) { process.stderr.write(`error: ${found.def.name} is set in the config file; remove it there\n`); return 1; }
        if (found.builtin) { process.stderr.write(`error: ${found.def.name} is built in; set assistantEnabled to false to turn assistants off\n`); return 1; }
        store.assistants.delete(found.id);
        audit('assistant.delete', { by: 'cli', id: found.id, name: found.def.name });
        out(`deleted ${found.def.name}; its threads stay as ordinary chats`);
        return 0;
      }
      process.stderr.write(`error: unknown assistants command "${sub}" (list, create, export, delete)\n`);
      return 1;
    } finally { store.close(); }
  },

  schema() {
    out(configSchema());
    return 0;
  },

  /**
   * models pull <fast|balanced|quality|multilingual> [--dir path]
   *   Fetches a preset embedding bundle from Hugging Face -- the same repos
   *   and files TinySearch uses (multilingual is TinyWebUI's own) -- into the models folder, then prints the
   *   model's sha256 to pin as retrieval.modelSha256.
   * models ensure
   *   Pulls the configured preset only if it is not there yet; `npm start`
   *   runs it first. Nothing to do under mode 'lexical' or with a custom
   *   modelDir. Under 'auto' a failed pull is a warning and exit 0 -- the
   *   server then starts lexical -- so being offline never blocks a start.
   * models verify
   *   Loads the configured bundle exactly as startup would and embeds a probe.
   *
   * pull and ensure are the only code that downloads a model; the server never does.
   */
  async models(args, opts) {
    const [sub, name] = args;
    const { source, cfg } = loadAll(opts);
    const modelsDir = defaultModelsDir(source.path());
    if (sub === 'pull') {
      const preset = PRESETS[name];
      if (!preset) { process.stderr.write(`usage: tinywebui models pull <${Object.keys(PRESETS).join('|')}> [--dir path]\n`); return 1; }
      const dest = flag(args, 'dir') ? join(flag(args, 'dir')!) : join(modelsDir, preset.localDir);
      try { out(await pullPreset(name, dest)); return 0; } catch (err) { process.stderr.write(`error: ${err.message}\n`); return 1; }
    }
    if (sub === 'ensure') {
      const { mode, model, modelDir } = cfg.retrieval;
      if (mode === 'lexical' || modelDir || !PRESETS[model]) return 0;
      const spec = resolveModel(cfg.retrieval, modelsDir);
      if (findOnnxFile(spec) && existsSync(join(spec.dir, 'tokenizer.json'))) return 0;
      try {
        const pulled = await pullPreset(model, spec.dir);
        process.stderr.write(`[tinywebui] embedding model ${model} ready (sha256 ${pulled.sha256})\n`);
        return 0;
      } catch (err) {
        if (mode !== 'auto') { process.stderr.write(`error: ${err.message}\n`); return 1; }
        process.stderr.write(`[tinywebui] could not fetch embedding model ${model} (${err.message}); starting with lexical search -- set retrieval.mode to 'lexical' to skip this\n`);
        return 0;
      }
    }
    if (sub === 'verify') {
      const r = await resolveRetrieval(cfg.retrieval, modelsDir);
      if (!r.embedder) { out(r.fallback ? `retrieval.mode is auto: lexical, because ${r.fallback}` : 'retrieval.mode is lexical: no embedding model needed'); return 0; }
      const e = r.embedder;
      out({ mode: r.mode, model: e.spec!.name, dir: e.spec!.dir, sha256: e.sha256, pinned: Boolean(cfg.retrieval.modelSha256), dims: e.dim, key: e.key });
      e.close?.();
      return 0;
    }
    process.stderr.write('usage: tinywebui models pull <preset> [--dir path] | models ensure | models verify\n');
    return 1;
  },

  config(args, opts) {
    if (args[0] !== 'show') { process.stderr.write('usage: tinywebui config show [--role user|admin]\n'); return 1; }
    return commands.effective(args.slice(1), opts);
  },

  /**
   * Brings the database to the current schema, as a deliberate deployment
   * step (pair it with autoMigrate: false). --check changes nothing and
   * exits 1 when a migration is due.
   */
  migrate(args, opts) {
    const { source, cfg } = loadAll(opts);
    const file = source.dbPath(cfg);
    if (file === ':memory:') { out('in-memory database: nothing to migrate'); return 0; }
    if (args.includes('--check')) {
      if (!existsSync(file)) { out(`no database yet at ${file}; it will be created at schema ${SCHEMA_VERSION}`); return 0; }
      try {
        new Store(file, { migrate: false }).close();
        out(`up to date: schema ${SCHEMA_VERSION}`);
        return 0;
      } catch (err) {
        if (!(err instanceof MigrationRequiredError)) throw err;
        process.stderr.write(`${err.message}\n`);
        return 1;
      }
    }
    const store = new Store(file);
    try {
      out(store.migratedFrom === null ? `created ${file} at schema ${SCHEMA_VERSION}`
        : store.migratedFrom === SCHEMA_VERSION ? `up to date: schema ${SCHEMA_VERSION}`
        : `migrated ${file} from schema ${store.migratedFrom} to ${SCHEMA_VERSION}`);
    } finally { store.close(); }
    return 0;
  },

  /**
   * Checks everything a deployment depends on, one line per check, and
   * exits 1 if any failed: node version, config, database, the model
   * endpoint, and each enabled MCP server (connected, then closed).
   */
  async doctor(args, opts) {
    const checks: { check: string; ok: boolean; detail?: unknown }[] = [];
    const check = async (name: string, fn: () => unknown) => {
      try { const detail = await fn(); checks.push({ check: name, ok: true, ...(detail ? { detail } : {}) }); }
      catch (err) { checks.push({ check: name, ok: false, detail: err.message }); }
    };
    let loaded: ReturnType<typeof loadAll> | undefined;
    await check('node', () => {
      // node:sqlite is available without a flag from 22.13.
      const [major, minor] = process.versions.node.split('.').map(Number);
      if (major < 22 || (major === 22 && minor < 13)) throw new Error(`node ${process.versions.node}; TinyWebUI needs 22.13 or later`);
      return process.versions.node;
    });
    await check('config', () => {
      loaded = loadAll(opts);
      const problems = [...configProblems(loaded.cfg), ...themesOf(loaded.source, loaded.cfg), ...(loaded.mcpError ? [loaded.mcpError] : mcpProblems(loaded.servers))];
      if (problems.length) throw new Error(problems.join('; '));
      return `fingerprint ${fingerprint(loaded.cfg, loaded.servers)}`;
    });
    if (loaded) {
      const { source, cfg, servers } = loaded;
      await check('database', () => {
        const file = source.dbPath(cfg);
        if (file === ':memory:') return 'in memory';
        if (!existsSync(file)) return `${file} will be created`;
        let store: Store;
        try { store = new Store(file, { migrate: false }); } catch (err) {
          // Behind is fine when startup is allowed to migrate; it is only a
          // failure for deployments that migrate as a separate step.
          if (err instanceof MigrationRequiredError && cfg.autoMigrate !== false && !/newer/.test(err.message)) {
            return `${err.message.split(':')[0]}; will migrate on start (autoMigrate)`;
          }
          throw err;
        }
        try { return `${file} at schema ${store.schemaVersion()}`; } finally { store.close(); }
      });
      const endpoints = [
        ...(cfg.baseUrl ? [{ name: 'model endpoint', baseUrl: cfg.baseUrl, apiKey: cfg.apiKey }] : []),
        ...cfg.connectors.map((c) => ({ name: `connector ${c.id}`, baseUrl: String(c.baseUrl).replace(/\/+$/, ''), apiKey: c.apiKey || '' }))
      ];
      if (!endpoints.length) await check('model endpoint', () => { throw new Error('none: add a connector and its models in Settings'); });
      for (const ep of endpoints) {
        await check(ep.name, async () => {
          const r = await fetch(`${ep.baseUrl}/models`, {
            headers: ep.apiKey ? { authorization: `Bearer ${ep.apiKey}` } : {},
            signal: AbortSignal.timeout(8000)
          });
          // Some OpenAI-compatible servers have no /models; reachable is what counts.
          if (r.status >= 500) throw new Error(`${r.status} from ${ep.baseUrl}/models`);
          if (r.status === 401 || r.status === 403) throw new Error(`${r.status} from ${ep.baseUrl}: check apiKey`);
          return `${ep.baseUrl} answered ${r.status}`;
        });
      }
      await check('retrieval', async () => {
        const r = await resolveRetrieval(cfg.retrieval, defaultModelsDir(source.path()));
        if (r.fallback) return `lexical (SQLite FTS5) -- auto, because ${r.fallback}`;
        if (!r.embedder) return 'lexical (SQLite FTS5)';
        const e = r.embedder;
        e.close?.();
        return `${r.mode} with ${e.spec!.repoId}, ${e.dim} dims${cfg.retrieval.modelSha256 ? ', checksum pinned' : ', checksum NOT pinned (set retrieval.modelSha256)'}`;
      });
      const { McpHub } = await import('./mcp.ts');
      for (const [name, spec] of Object.entries(servers)) {
        if (spec?.disabled) { checks.push({ check: `mcp ${name}`, ok: true, detail: 'disabled' }); continue; }
        await check(`mcp ${name}`, async () => {
          const hub = await new McpHub({ [name]: spec }, { dataDir: source.dataDir(), secret: source.mcpSecret }).connect();
          try {
            if (hub.errors.length) throw new Error(hub.errors.join('; '));
            return `${hub.tools.length} tool(s)`;
          } finally { await hub.close(); }
        });
      }
    }
    for (const c of checks) out(JSON.stringify(c));
    return checks.every((c) => c.ok) ? 0 : 1;
  }
};

/** A JSON Schema for config.json (and the `config` block of tinywebui.config.js). */
export function configSchema() {
  const typeOf = (v: unknown) => (v === null ? ['number', 'null'] : Array.isArray(v) ? 'array' : typeof v);
  const properties: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(DEFAULTS)) {
    properties[k] = {
      type: typeOf(v),
      'x-change': FILE_ONLY.has(k) ? 'file-only' : WRITABLE.has(k) ? 'editable (UI writes it back here)' : 'file-only'
    };
  }
  properties.imageGeneration = IMAGE_SCHEMA;
  properties.authMode = { enum: [...AUTH_MODES], 'x-change': 'file-only' };
  properties.toolApproval = { enum: TOOL_APPROVALS, 'x-change': 'editable (UI writes it back here)' };
  properties.trustedProxyCidrs = { type: 'array', items: { type: 'string' }, 'x-change': 'file-only' };
  const featureList = { oneOf: [{ const: '*' }, { type: 'array', items: { enum: FEATURES }, uniqueItems: true }] };
  const role = {
    type: 'object', additionalProperties: false,
    properties: {
      features: featureList, models: { oneOf: [{ const: '*' }, { type: 'array', items: { type: 'string' } }] },
      customize: { type: 'array', items: { enum: CUSTOMIZABLE }, uniqueItems: true, description: 'What this role may personalise; defaults to access.customize.' },
      settings: {
        type: 'object', additionalProperties: false,
        description: "What this role's people get over the global and per-model values; a key left out inherits.",
        properties: {
          systemPrompt: { type: 'string', description: 'Replaces the system prompt (and a model\'s own) for this role.' },
          model: { type: 'string', description: "The model new chats start with: one of this role's models. A person's own pick still wins." },
          temperature: { type: 'number', minimum: 0, maximum: 2 },
          maxTokens: { type: 'integer', minimum: 1 },
          maxToolRounds: { type: 'integer', minimum: 1, maximum: 50 },
          askUserTimeoutSeconds: { type: 'integer', minimum: 0, maximum: 86400 },
          toolApproval: { enum: TOOL_APPROVALS }
        }
      },
      modelSettings: {
        type: 'object',
        description: "Per model (a catalog id this role may use): what this role's chats on that model run with, over its settings; a key left out inherits.",
        additionalProperties: {
          type: 'object', additionalProperties: false,
          properties: {
            systemPrompt: { type: 'string', description: 'Replaces the system prompt for this role on this model.' },
            temperature: { type: 'number', minimum: 0, maximum: 2 },
            maxTokens: { type: 'integer', minimum: 1 },
            maxToolRounds: { type: 'integer', minimum: 1, maximum: 50 },
            toolApproval: { enum: TOOL_APPROVALS }
          }
        }
      }
    }
  };
  properties.retrieval = {
    type: 'object', additionalProperties: false, 'x-change': 'file-only (restart to apply)',
    properties: {
      mode: { enum: ['auto', 'lexical', 'dense', 'hybrid'], description: 'auto: hybrid when the model is installed, else lexical' },
      model: { type: 'string', description: 'fast | balanced | quality | multilingual, or a name with modelDir' },
      modelDir: { type: 'string' },
      modelSha256: { type: 'string', pattern: '^([0-9a-fA-F]{64})?$' },
      denseWeight: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
      rrfK: { type: 'integer', minimum: 0 },
      queryPrefix: { type: 'string' },
      documentPrefix: { type: 'string' }
    }
  };
  const num = { type: ['number', 'null'] };
  const modelEntry = (nested: boolean) => ({
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string', description: 'Stable handle: what model, roles and prefs name.' },
      model: { type: 'string', description: "Provider model id; defaults to id." },
      label: { type: 'string', description: 'What people see in the picker.' },
      description: { type: 'string' },
      enabled: { type: 'boolean', description: 'false: keep the settings, hide and refuse the model.' },
      ...(nested ? {} : { connector: { type: 'string', description: 'Older flat form: id of an entry in connectors. Prefer listing the model under that connector.' } }),
      images: { type: 'boolean', description: 'false: people cannot send this model images. Default true.' },
      tools: { type: 'boolean', description: 'false: the model is offered no tools. Default true.' },
      mcpServers: { type: 'array', items: { type: 'string' }, description: 'The MCP servers (mcp.json names) this model is offered. Unset: all of them. Built-in tools always stay.' },
      tags: { type: 'array', items: { enum: LEGACY_TAGS }, uniqueItems: true, description: 'Older form of images/tools: listed tags without vision mean images off.' },
      contextWindow: { type: 'integer', minimum: 1, description: "Tokens one request may hold, for the composer's context meter. Unset: read from the endpoint where it says." },
      systemPrompt: { type: 'string', description: 'Replaces the top-level systemPrompt for this model.' },
      temperature: num,
      maxTokens: num,
      maxToolRounds: { type: 'integer', minimum: 0 },
      cacheMode: { enum: CACHE_MODES },
      cacheTtl: { enum: CACHE_TTLS },
      reasoningReplay: { enum: REASONING_REPLAY },
      thinking: {
        type: 'object', additionalProperties: false, description: 'How hard the model thinks; several choices let people switch from the model menu.',
        properties: {
          default: { enum: THINKING_CHOICES, description: "provider: send nothing, so the provider's own default applies (the default)" },
          choices: { type: 'array', items: { enum: THINKING_CHOICES }, uniqueItems: true },
          send: { enum: THINKING_SEND, description: 'auto: guessed from the endpoint' },
          values: {
            type: 'object', additionalProperties: false,
            description: 'The word sent for a level in place of its own name, as is (e.g. { "off": "disabled" } for DeepSeek).',
            properties: Object.fromEntries(THINKING_LEVELS.map((l) => [l, { type: 'string', pattern: THINKING_WORD.source }]))
          }
        }
      },
      extraBody: { type: 'object', description: 'Merged over the global extraBody.' }
    }
  });
  const handle = { type: 'string', pattern: DECLARED_ID.source, description: 'Stable handle: keep it when renaming, so its chats stay with it.' };
  const orDefault = { type: ['boolean', 'null'] };
  properties.themes = {
    type: 'array', 'x-change': 'file-only', description: 'Themes for everyone, from CSS files. Start from the template under Settings > Appearance.',
    items: {
      type: 'object', additionalProperties: false, required: ['id', 'name', 'file'],
      properties: { id: { ...handle, description: 'What `theme` names to make it the default.' }, name: { type: 'string', maxLength: 60 }, file: { type: 'string', description: "Relative to this file's folder." } }
    }
  };
  const assistantSchema = {
    type: 'array', 'x-change': 'file-only', description: "Assistants shared with everyone: an exported assistant file's fields, and an id.",
    items: {
      type: 'object', additionalProperties: false, required: ['id', 'name'],
      properties: {
        id: handle, format: { const: ASSISTANT_FILE }, version: { const: 1 },
        name: { type: 'string', maxLength: NAME_MAX }, description: { type: 'string', maxLength: DESCRIPTION_MAX }, prompt: { type: 'string', maxLength: PROMPT_MAX },
        avatar: {
          type: 'object', additionalProperties: false, required: ['kind'],
          properties: { kind: { enum: AVATAR_KINDS }, color: { anyOf: [{ enum: AVATAR_COLORS }, { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' }] }, emoji: { type: 'string' }, image: { type: 'string', description: 'A data: URL (png, jpeg or webp).' } }
        },
        model: { type: 'string', description: 'A catalog id it always answers with.' },
        imageModel: { type: ['string', 'null'], pattern: '^(?!inherit$)[A-Za-z0-9_-]{1,64}$' },
        modelSettings: ASSISTANT_MODEL_SCHEMA,
        tools: { type: ['array', 'null'], items: { type: 'string' }, description: 'Server names, tool names or built-in tools; null or unset: all.' },
        approval: { enum: APPROVAL_PRESETS }, memory: { enum: MEMORY_MODES },
        chatSearch: {
          type: 'object', additionalProperties: false, description: "What search_chats finds for it: the person's ordinary chats (default true), and conversations with other assistants that are searchable (default false).",
          properties: { chats: { type: 'boolean' }, assistants: { type: 'boolean' } }
        },
        searchable: { type: 'boolean', description: 'true: chats and assistants that may search assistants can find its conversations. Default false.' },
        replyPass: orDefault, noEmDashes: orDefault, screenshots: orDefault,
        checkIn: {
          type: ['object', 'null'], additionalProperties: false, required: ['time'],
          properties: { time: { type: 'string', description: 'HH:MM' }, prompt: { type: 'string', maxLength: CHECK_IN_PROMPT_MAX } }
        }
      } satisfies Record<keyof AssistantDef | 'id' | 'format' | 'version', object>
    }
  };
  properties.assistants = assistantSchema;
  properties.assistantDefaults = {
    type: 'object', additionalProperties: false, 'x-change': 'editable (UI writes it back here)',
    properties: Object.fromEntries(ASSISTANT_DEFAULT_KEYS.map(k => [k, assistantSchema.items.properties[k]]))
  };
  properties.automations = {
    type: 'array', 'x-change': 'file-only', description: 'Prompts run on a schedule, each posting into a chat of its own.',
    items: {
      type: 'object', additionalProperties: false, required: ['id', 'name', 'prompt', 'cron'],
      properties: {
        id: handle, name: { type: 'string', maxLength: 120 }, prompt: { type: 'string', maxLength: 12000 },
        cron: { type: 'string', description: 'minute hour day-of-month month day-of-week' },
        timezone: { type: 'string', description: "IANA zone. Unset: the top-level timezone, else the server's." },
        enabled: { type: 'boolean', description: 'false: paused. Default true.' },
        user: { type: 'string', description: 'Whose it is, by email or gateway user id. Required with accounts; not used without.' }
      }
    }
  };
  properties.connectors = {
    type: 'array', 'x-change': 'editable (UI writes it back here)',
    description: 'Named endpoints, each with the models it serves. apiKey is a secret: prefer an env var in committed config.',
    items: {
      type: 'object', additionalProperties: false, required: ['id', 'baseUrl'],
      properties: {
        id: { type: 'string' }, label: { type: 'string' }, baseUrl: { type: 'string' }, apiKey: { type: 'string' },
        models: { type: 'array', items: modelEntry(true), description: 'Catalog entries served by this connector.' }
      }
    }
  };
  properties.models = {
    type: 'array', 'x-change': 'editable (UI writes it back here)',
    description: 'The model catalog on the default endpoint (models of a connector go under it). Empty everywhere: any model id. Listed: only these can be picked, by id, shown by label. Top-level settings are the defaults each entry may override.',
    items: modelEntry(false)
  };
  properties.access = {
    type: 'object', additionalProperties: false, 'x-change': 'file-only (admins write access.users back)',
    properties: {
      bootstrapAdmins: { type: 'array', items: { type: 'string' }, description: 'Gateway user ids that are always approved admins.' },
      newUsers: { enum: ['approved', 'pending'] },
      allowRequests: { type: 'boolean', description: 'multiuser: people may ask for an account from the sign-in page; an admin approves each. Off unless true.' },
      customize: { type: 'array', items: { enum: CUSTOMIZABLE }, uniqueItems: true, description: 'What a role may personalise, unless it says.' },
      roles: {
        type: 'object', properties: Object.fromEntries(BUILTIN_ROLES.map((r) => [r, role])),
        propertyNames: { pattern: ROLE_NAME.source }, additionalProperties: role,
        description: 'admin and user always exist; any other name is a custom role.'
      },
      users: {
        type: 'object',
        additionalProperties: {
          type: 'object', additionalProperties: false,
          properties: { role: { type: 'string', description: 'admin, user, or a role in access.roles' }, status: { enum: STATUSES } }
        }
      },
      displayNames: {
        type: 'object', additionalProperties: { type: 'string', minLength: 1, maxLength: MAX_DISPLAY_NAME },
        description: 'What people are shown as, by email. Cosmetic: sign-in and access never read it. Wins over the name set under Account or sent by the sign-in provider.'
      }
    }
  };
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'TinyWebUI configuration',
    type: 'object',
    properties
  };
}

export async function runCli(command: string, args: string[], opts: ConfigOptions): Promise<number | null> {
  const fn = commands[command];
  if (!fn) return null;
  return fn(args, opts);
}

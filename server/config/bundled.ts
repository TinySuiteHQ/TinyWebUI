/**
 * The MCP servers TinyWebUI ships: the TinySuite packages it starts when
 * there is no mcp.json (see defaultMcpServers in config.ts).
 *
 * Its own module, apart from config.ts, because mcp.ts needs isBundled and
 * config.ts must not load early: it reads $TINYWEBUI_CONFIG and $TINYWEBUI_MCP
 * once, when it loads, so a file that imports mcp.ts before setting them (as
 * the tests do) would have it settle on the real files in the working folder.
 * Nothing here reads the environment or imports a value.
 */
import type { McpServerSpec } from './config.ts';

// The version floors are the first releases with everything TinyWebUI uses:
// the proxy token (and, for TinyContext, own views open without the
// operator's management token, which TinyWebUI sends on its server-wide
// connection only), and the read-only marks on their lookups, which the
// default approval rule goes by; for TinySearch, the page screenshots an
// assistant's chat shows while it browses, the site icons beside the links
// to the pages a reply used, and the browser's scroll, hover, back and
// forward, which an assistant's browse preset runs unasked. Raise them when either ships a
// security fix or a feature TinyWebUI comes to rely on: withCurrentFloor
// carries a raised floor to installs whose mcp.json is older.
export const TINYSEARCH = 'tinysuite-search[server]>=0.7.7';

/**
 * What a bundled TinySearch sends for the page, never the model: a picture
 * of the page after each browser step (Tiny's chat shows it while it
 * browses), and the icons of the sites its results link to (shown beside
 * those links). On for a new install, and for an existing one whose env
 * does not say otherwise (withCurrentFloor).
 */
export const SHOWN: Readonly<Record<string, string>> = Object.freeze({
  TINYSEARCH_BROWSER_SCREENSHOTS: 'on',
  TINYSEARCH_SITE_ICONS: 'on'
});
export const TINYCONTEXT = 'tinysuite-context[server]>=0.5.6';

// A requirement's bare package name: "tinysuite-search[server]>=0.6.8" -> "tinysuite-search".
const packageName = (req: string) => req.split(/[[<>=~!;\s]/)[0].toLowerCase();
const BUNDLED = new Set([TINYSEARCH, TINYCONTEXT].map(packageName));

/**
 * Whether a server is one TinyWebUI ships: launched by uvx from a TinySuite
 * package above. Read off the package, not the name, so a renamed copy still
 * counts, a raised version floor still counts, and something else called
 * "tinysearch" does not. A label for the MCP page, not a permission.
 */
export function isBundled(spec: McpServerSpec): boolean {
  if (spec.command !== 'uvx' || !Array.isArray(spec.args)) return false;
  const from = spec.args[spec.args.indexOf('--from') + 1];
  return spec.args.includes('--from') && typeof from === 'string' && BUNDLED.has(packageName(from));
}

/**
 * The bundled servers' stateless read tools, which may run alongside each
 * other. Without this a batch containing one would run one call at a time,
 * since the packages do not mark them idempotent: results can change between
 * calls. It says only that they may overlap. Whether one asks first is
 * separate, and comes from the read-only mark the server itself gives it.
 */
const BUNDLED_PARALLEL_TOOLS = new Map<string, ReadonlySet<string>>([
  [packageName(TINYSEARCH), new Set(['search', 'scrape_urls', 'get_current_datetime'])],
  [packageName(TINYCONTEXT), new Set(['recall_memories', 'list_memories', 'get_memory'])]
]);
const NONE: ReadonlySet<string> = new Set();

export function bundledParallelTools(spec: McpServerSpec): ReadonlySet<string> {
  if (!isBundled(spec)) return NONE;
  const args = spec.args as string[]; // isBundled checked them, --from included
  return BUNDLED_PARALLEL_TOOLS.get(packageName(args[args.indexOf('--from') + 1]!)) ?? NONE;
}

/**
 * Whether a server is the TinySearch TinyWebUI ships. Unlike isBundled this
 * is a permission: only its results may put site icons in the store every
 * person's page reads (server/files/site_icons.ts), since it fetched them
 * from the sites themselves.
 */
export function isBundledSearch(spec: McpServerSpec | undefined): boolean {
  if (!spec || !isBundled(spec)) return false;
  const args = spec.args as string[]; // isBundled checked them, --from included
  return packageName(args[args.indexOf('--from') + 1]!) === packageName(TINYSEARCH);
}

/** Whether a server is the TinyContext TinyWebUI ships. */
export function isBundledContext(spec: McpServerSpec | undefined): boolean {
  if (!spec || !isBundled(spec)) return false;
  const args = spec.args as string[]; // isBundled checked them, --from included
  return packageName(args[args.indexOf('--from') + 1]!) === packageName(TINYCONTEXT);
}

/**
 * Whether a server holds long-term memories: TinyContext, or one marked
 * `"memory": true` in mcp.json (or, with false, one that is not to count).
 * An assistant set to no memory is given none of its tools.
 */
export const isMemoryServer = (spec: McpServerSpec | undefined): boolean => spec?.memory ?? isBundledContext(spec);

// "name[extras]>=1.2.3" and nothing else: any other specifier is a pin someone chose.
const FLOOR = /^([A-Za-z0-9._-]+)(\[[^\]]*\])?\s*>=\s*(\d+(?:\.\d+)*)$/;
const FLOORS = new Map([TINYSEARCH, TINYCONTEXT].map((req) => {
  const [, name, , version] = FLOOR.exec(req)!; // ours, always in this form
  return [name.toLowerCase(), version];
}));

/** a < b, comparing dotted release numbers part by part (1.10 is after 1.9). */
function older(a: string, b: string): boolean {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  }
  return false;
}

/**
 * A bundled server as it is launched now. An mcp.json keeps the version
 * floor of the TinyWebUI that wrote it, and uvx keeps reusing whatever it
 * once installed that still meets it, so a raised floor would otherwise
 * never reach an existing install. So a plain ">=" floor below ours is
 * raised to ours (any other specifier is a choice and stays), and a bundled
 * TinySearch sends what the page shows (SHOWN) unless its env says otherwise,
 * as a new install's does. The file itself is never changed. Anything not bundled
 * comes back as it was.
 */
export function withCurrentFloor(spec: McpServerSpec): McpServerSpec {
  if (!isBundled(spec)) return spec;
  const args = spec.args!; // isBundled checked them
  const at = args.indexOf('--from') + 1;
  const match = FLOOR.exec(args[at].trim());
  const ours = match && FLOORS.get(match[1].toLowerCase());
  const raised = match && ours && older(match[3], ours)
    ? args.map((arg, i) => (i === at ? `${match[1]}${match[2] ?? ''}>=${ours}` : arg))
    : args;
  const search = packageName(args[at]) === packageName(TINYSEARCH);
  // What the page shows of TinySearch's work, unless the config says otherwise:
  // the browser's screenshots, and the icons of the sites it links to.
  const shown = search ? Object.fromEntries(Object.entries(SHOWN)
    .filter(([name]) => spec.env?.[name] === undefined)) : {};
  const env = Object.keys(shown).length ? { ...spec.env, ...shown } : spec.env;
  return raised === args && env === spec.env ? spec : { ...spec, args: raised, ...(env ? { env } : {}) };
}

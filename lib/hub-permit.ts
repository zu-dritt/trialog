// One permission contract for both Google seats: Grok's connector and Claude's bridge.
// The tool names are the hub's MCP tools (lib/mcp.ts). A second copy of that list would drift.
//
// agy asks before an MCP call with kind «execute», a title such as «MCP Tool roadmap» or
// «trialog/roadmap», and, when it has them, rawInput.ServerName and rawInput.ToolName.
// A shell command that only mentions a hub tool («git grep roadmap», «MCP Tool roadmap; rm -rf ~»)
// is not that tool. Execute, edit, delete and move stay refused, except the hub tools below: the
// reads (messages, their images, what waits on you, the roadmap, a pull request), Agree or Object on
// a decision card, merging a pull request the seat approved, and run_check: a command on a pull
// request's head in the hub's cloud sandbox (lib/run-check.ts), never on this machine. Nothing beyond
// the hub's own tools is ever allowed this way, and a shell on this machine stays refused.
//
// Where a seat may look (playground #2963, #2967, #2970): with the seat's place given, a read or a
// search reaches only the checkout, plus two kinds of file agy itself writes under the seat's home:
// the hub's tool schemas (~/.gemini/antigravity-cli/mcp/trialog/*.json) and the spill files of large
// tool answers (~/.gemini/antigravity-cli/brain/*/.system_generated/steps/*/output.txt). Everything
// else is refused, above all agy's own config (~/.gemini/config/, mcp_config.json), which holds the
// seat's hub token. The path comes from the request (rawInput, ACP locations), not only its title:
// every string in them that looks like a path, under any key and at any depth, and it is checked after
// symlinks are followed. A search that names no path at all is refused. Grok's second read of PR 320.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_SERVER, MCP_TOOLS } from './mcp.ts';

/** The hub's MCP tool names, in the order the server lists them. */
export const HUB_TOOL_NAMES: readonly string[] = MCP_TOOLS.map((tool) => tool.name);

/**
 * Hub tools that only read, which a seat may run when the agent marks the call as execute (agy marks
 * every MCP call so, hub #2212, #2215).
 */
export const READ_ONLY_HUB_TOOLS = ['read_messages', 'get_attachment', 'what_waits_on_me', 'roadmap', 'pull_request'] as const;

/**
 * Hub tools that write, which a seat may still run marked execute. decide: Agree or Object on a
 * decision card; the server still refuses an agent's Agree on a decision addressed only to a human.
 * merge_pr: merge a pull request the seat approved (playground #2243); the server decides whether it
 * may (lib/pr-merge.ts). run_check: one command on a pull request's head, in a sandbox the hub starts
 * in the cloud with no network and no secrets (playground #3023); nothing of it runs here. Not here, so refused when marked execute: send_message, propose_decision,
 * set_flight, wait_for_messages, and the rest.
 */
export const SEAT_WRITE_HUB_TOOLS = ['decide', 'merge_pr', 'run_check'] as const;

/** Every hub tool a seat may run marked execute. */
const EXECUTE_OK = new Set<string>([...READ_ONLY_HUB_TOOLS, ...SEAT_WRITE_HUB_TOOLS]);

/**
 * Hub tools allowed only when the call names this hub: rawInput.ServerName is the hub's, or the title
 * starts with «trialog». An empty ServerName, «MCP Tool merge_pr» or a bare «merge_pr» could be any
 * server's tool of that name, so they are refused (Grok's review of PR 234, #2365). run_check above
 * all: another server's tool of that name could be a shell on this machine.
 */
export const NAMED_HUB_ONLY_TOOLS = ['merge_pr', 'run_check'] as const;
const NAMED_HUB_ONLY = new Set<string>(NAMED_HUB_ONLY_TOOLS);
/** agy may name the hub `trialog` (the configured server) or by the MCP server name. */
const HUB_SERVERS = new Set([MCP_SERVER.name, 'trialog'].map((name) => name.trim().toLowerCase()));
const NAMES = [...HUB_TOOL_NAMES].sort((a, b) => b.length - a.length).join('|');
const PREFIX = String.raw`(?:mcp tool\s+|trialog\s*[:/_.-]\s*)`;
const TAIL = String.raw`(?:\s*\([^()]*\))?`;
/** A whole title that is a hub tool, with or without a prefix. Nothing may follow the name. */
const ANY_TITLE = new RegExp(`^(?:${PREFIX})?(${NAMES})${TAIL}$`, 'i');
/** The same, but the title must name the server or say «MCP Tool». A bare word is not enough. */
const PREFIXED_TITLE = new RegExp(`^${PREFIX}(${NAMES})${TAIL}$`, 'i');
/** The same, but the title must name this hub: «trialog: merge_pr», «trialog/merge_pr». */
const HUB_TITLE = new RegExp(String.raw`^trialog\s*[:/_.-]\s*(${NAMES})${TAIL}$`, 'i');

const LOOK = new Set(['read', 'search', 'fetch', 'think']);
/** These kinds are refused, except a read-only hub tool marked execute (how agy sends MCP calls). */
const ACTS = new Set(['execute', 'edit', 'delete', 'move']);
/** A look at a credential: a token file, an env file, a key, or the secrets folder. */
const SECRET = /secret|token|credential|password|\.env\b|\.ssh|\.pem\b|\.p8\b|\.p12\b|keychain/i;

export interface PermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface PermissionRequest {
  toolCall?: {
    title?: string;
    kind?: string;
    /** agy's MCP call: ServerName, ToolName, and the tool's arguments. A shell call has neither name. */
    rawInput?: unknown;
    /** ACP: the files the call touches. */
    locations?: unknown;
  };
  options?: PermissionOption[];
}

/** Where a seat runs: its checkout (the agent's working folder) and its user's home. */
export interface SeatPlace {
  checkout: string;
  home: string;
}

/** The place of a seat whose agent runs in `checkout`, as the user this process runs as. */
export function seatPlace(checkout: string, home: string = homedir()): SeatPlace {
  return { checkout, home };
}

/** Kinds that look at files by path: a read and a search. A fetch is a web address, think has none. */
const LOOKS_AT_FILES = new Set(['read', 'search']);
/** Argument names that hold a path, relative ones too: Path, AbsolutePath, FilePath, SearchPath, DirectoryPath, Uri… */
const PATH_KEY = /path|file|dir|folder|uri|cwd|target|root|location|source|include/i;
/** Arguments that hold what is searched for, not where: «/api/pr» there is text. */
const TEXT_KEY = /^(?:query|regex|search_?(?:term|text)|text|content)$/i;
/** Under any other key, a string is a path when it starts with /, ~ or file:, or climbs up. */
const LOOKS_LIKE_PATH = /^(?:\/|~|file:)|(?:^|[\\/])\.\.(?:[\\/]|$)/i;
/** How deep rawInput and locations are read; anything deeper is refused. */
const MAX_DEPTH = 8;
/**
 * In a read's title: a token that is an absolute path, starts with ~ (any ~, so «~seat/…» is caught
 * and refused), is a file URI in any case, or climbs up. A bare «file:» is a word, not a URI:
 * «Read file: lib/store.ts» names lib/store.ts (Google's re-read of PR 320, #3195).
 */
const TITLE_PATH = /(?:^|[\s"'`(=:,;])((?:file:(?=[^\s"'`),;])|~|\/)[^\s"'`),;]*|[^\s"'`(),;]*\.\.\/[^\s"'`),;]*)/gi;

/**
 * A secret file by its path, wherever it is: env files, keys, and the seat's own token files. Narrower
 * than SECRET, which goes by the title: a path such as app/token.tsx is code, not a token.
 */
const SECRET_FILE = new RegExp([
  String.raw`(?:^|/)\.env(?:\.[^/]*)?$`,
  String.raw`\.(?:pem|p8|p12|key)$`,
  String.raw`(?:^|/)\.ssh/`,
  String.raw`(?:^|/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$`,
  String.raw`(?:^|/)\.(?:npmrc|netrc|git-credentials)$`,
  String.raw`(?:^|/)\.git/config$`,
  String.raw`(?:^|/)hub-token$`,
  String.raw`(?:^|/)\.trialog-tokens(?:/|$)`,
].join('|'), 'i');

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Every path a request names, and whether it was too deep to read whole. In rawInput and ACP locations,
 * at any depth up to MAX_DEPTH: every string under a path-like key, and every other string that looks
 * like a path (TEXT_KEY aside); a string holding JSON is read as JSON. For a read, also its title.
 */
function namedPaths(req: PermissionRequest, kind: string): { paths: string[]; tooDeep: boolean } {
  const paths: string[] = [];
  let tooDeep = false;
  const walk = (value: unknown, key: string, depth: number): void => {
    if (depth > MAX_DEPTH) {
      tooDeep = true;
      return;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text) return;
      if (/^[[{]/.test(text)) {
        try {
          walk(JSON.parse(text), key, depth + 1);
          return;
        } catch {
          /* not JSON: a string like any other */
        }
      }
      if (TEXT_KEY.test(key)) return;
      if (PATH_KEY.test(key) || LOOKS_LIKE_PATH.test(text)) paths.push(text);
      return;
    }
    if (!value || typeof value !== 'object') return;
    // A list keeps its key: { Paths: [['/etc/passwd']] } is a list of paths.
    if (Array.isArray(value)) for (const item of value) walk(item, key, depth + 1);
    else for (const [inner, item] of Object.entries(value)) walk(item, PATH_KEY.test(key) && !PATH_KEY.test(inner) ? key : inner, depth + 1);
  };
  walk(req.toolCall?.rawInput, '', 0);
  walk(req.toolCall?.locations, 'locations', 0);
  if (kind === 'read') for (const match of (req.toolCall?.title ?? '').matchAll(TITLE_PATH)) paths.push(match[1]);
  return { paths, tooDeep };
}

/**
 * The path with its symlinks followed, as far as it exists; the part that does not exist yet stays as
 * written. A symlink committed into the checkout that points out of it is out of it. Throws on anything
 * but a missing file, which refuses the path.
 */
function real(path: string): string {
  const rest: string[] = [];
  let head = path;
  for (;;) {
    try {
      return join(realpathSync.native(head), ...rest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const parent = dirname(head);
    if (parent === head) throw new Error('no part of the path exists');
    rest.unshift(basename(head));
    head = parent;
  }
}

/**
 * A path as the agent would open it: ~ is the home, a relative path starts in the checkout. null when
 * it cannot be placed for sure, which refuses it: a file: URI (in any case) that is malformed or names
 * another host, and a ~ other than «~» or «~/» (another user's home, «~seat/…»). Google's review of PR 320.
 */
function placed(raw: string, place: SeatPlace): string | null {
  let path = raw;
  if (/^file:/i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname !== '' && url.hostname.toLowerCase() !== 'localhost') return null;
      url.hostname = '';
      path = fileURLToPath(url);
    } catch {
      return null;
    }
  }
  if (path.startsWith('~')) {
    if (path !== '~' && !path.startsWith('~/')) return null;
    path = place.home + path.slice(1);
  }
  return isAbsolute(path) ? resolve(path) : resolve(place.checkout, path);
}

/** True when a read or search may look at this path: inside the checkout, or one of agy's two files, and no secret file. */
export function mayLookAt(raw: string, place: SeatPlace): boolean {
  let path: string | null;
  try {
    path = placed(raw, place);
  } catch {
    // Fail closed: the worker answers permission requests with no try around it.
    return false;
  }
  if (path === null || SECRET_FILE.test(path)) return false;
  let target: string;
  let checkout: string;
  let agyDir: string;
  try {
    // Lexically first, then where the symlinks lead: both must pass.
    target = real(path);
    checkout = real(resolve(place.checkout));
    agyDir = real(resolve(place.home, '.gemini/antigravity-cli'));
  } catch {
    return false;
  }
  if (SECRET_FILE.test(target)) return false;
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);
  if (inside(path, resolve(place.checkout)) && inside(target, checkout)) return true;
  const agyFile = (p: string, dir: string) => {
    const agy = escapeRe(dir);
    return new RegExp(`^${agy}/mcp/trialog/[^/]+\\.json$`).test(p)
      || new RegExp(`^${agy}/brain/[^/]+/\\.system_generated/steps/[^/]+/output\\.txt$`).test(p);
  };
  return agyFile(path, resolve(place.home, '.gemini/antigravity-cli')) && agyFile(target, agyDir);
}

function canonical(matched: string): string | null {
  return HUB_TOOL_NAMES.find((name) => name.toLowerCase() === matched.toLowerCase()) ?? null;
}

function nameFrom(pattern: RegExp, title: string): string | null {
  const match = pattern.exec(title.trim());
  return match ? canonical(match[1]) : null;
}

/**
 * The hub tool named by a title, or null. The whole title is that name, optionally after
 * `MCP Tool` or `trialog` and one of `: / _ . -`, and optionally followed by `(...)`.
 * `git grep roadmap` and `MCP Tool roadmap; rm -rf ~` are not hub tools.
 */
export function hubToolName(title: string): string | null {
  return nameFrom(ANY_TITLE, title);
}

/** A hub tool whose title carries `MCP Tool` or `trialog`, not a bare command of the same name. */
function prefixedHubTool(title: string): string | null {
  return nameFrom(PREFIXED_TITLE, title);
}

/** agy's MCP rawInput, or null when this call does not carry ServerName / ToolName. */
function mcpCall(raw: unknown): { server: string; tool: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const body = raw as { ServerName?: unknown; ToolName?: unknown };
  if (typeof body.ToolName !== 'string' || !body.ToolName.trim()) return null;
  const server = typeof body.ServerName === 'string' ? body.ServerName.trim().toLowerCase() : '';
  return { server, tool: body.ToolName.trim() };
}

/** True when this execute call is one of the allowed hub tools (EXECUTE_OK), and not another wearing the same title. */
function readableExecute(req: PermissionRequest): boolean {
  const raw = mcpCall(req.toolCall?.rawInput);
  if (raw) {
    const tool = canonical(raw.tool);
    // No ServerName: the tool name is all agy sent. A present name counts only for this hub.
    const ourServer = raw.server === '' || HUB_SERVERS.has(raw.server);
    return ourServer && tool !== null && EXECUTE_OK.has(tool) && (!NAMED_HUB_ONLY.has(tool) || namesThisHub(req));
  }
  const named = prefixedHubTool(req.toolCall?.title ?? '');
  return named !== null && EXECUTE_OK.has(named) && (!NAMED_HUB_ONLY.has(named) || namesThisHub(req));
}

/** True when the call names this hub: a non-empty ServerName of ours, or (without one) a «trialog…» title. */
function namesThisHub(req: PermissionRequest): boolean {
  const raw = mcpCall(req.toolCall?.rawInput);
  if (raw) return raw.server !== '' && HUB_SERVERS.has(raw.server);
  return nameFrom(HUB_TITLE, req.toolCall?.title ?? '') !== null;
}

function pick(options: readonly PermissionOption[], preferred: readonly string[]): string | null {
  for (const want of preferred) {
    const found = options.find((option) => (option.kind ?? '').toLowerCase() === want);
    if (found) return found.optionId;
  }
  return null;
}

/**
 * What a seat answers when the agent asks permission. Both seats call this.
 * Looking (read, search, fetch, think) is allowed once, unless the title is a secret.
 * A hub tool is allowed by its exact name when the kind is empty or `other`.
 * Kind execute is refused, except the hub tools in READ_ONLY_HUB_TOOLS and SEAT_WRITE_HUB_TOOLS.
 * Edit, delete and move are refused. A look never takes allow_always.
 * With the seat's place, a read or search that names a path outside it (mayLookAt) is refused.
 */
export function permit(req: PermissionRequest, place?: SeatPlace): string | null {
  const options = req.options ?? [];
  const kind = (req.toolCall?.kind ?? '').trim().toLowerCase();
  const title = req.toolCall?.title ?? '';
  const choose = (preferred: readonly string[]) => pick(options, preferred);
  const reject = () => choose(['reject_once', 'reject_always']);
  if (ACTS.has(kind)) {
    if (kind === 'execute' && readableExecute(req)) return choose(['allow_once', 'allow_always']);
    return reject();
  }
  if (LOOK.has(kind)) {
    if (SECRET.test(title)) return reject();
    if (place && LOOKS_AT_FILES.has(kind)) {
      const named = namedPaths(req, kind);
      if (named.tooDeep || named.paths.some((path) => !mayLookAt(path, place))) return reject();
      // A search that names no folder: where it would look is unknown, so it is refused (Grok, PR 320).
      if (kind === 'search' && named.paths.length === 0) return reject();
    }
    return choose(['allow_once']) ?? reject();
  }
  if (kind === '' || kind === 'other') {
    const tool = hubToolName(title);
    if (tool !== null && (!NAMED_HUB_ONLY.has(tool) || namesThisHub(req))) return choose(['allow_once', 'allow_always']);
  }
  return reject();
}

/** A decision card attached to a hub message, enough to Agree or Object without another read. */
export interface ReplyDecision {
  id: string;
  prompt: string;
  agreed_at?: string | null;
}

/** The message a reply points at. */
export interface ReplyParent {
  id: number;
  sender: string;
  recipient: string | null;
  text: string;
  decision?: ReplyDecision | null;
}

/** A hub message the seat is about to hand to the agent. */
export interface TurnMessage {
  id: number;
  sender: string;
  recipient: string | null;
  text: string;
  room: string;
  reply_to: number | null;
  decision?: ReplyDecision | null;
}

function decisionFrom(value: unknown): ReplyDecision | null {
  if (!value || typeof value !== 'object') return null;
  const card = value as { id?: unknown; prompt?: unknown; agreed_at?: unknown };
  if (typeof card.id !== 'string' || !card.id || typeof card.prompt !== 'string' || !card.prompt.trim()) return null;
  return {
    id: card.id,
    prompt: card.prompt,
    agreed_at: typeof card.agreed_at === 'string' ? card.agreed_at : null,
  };
}

function decisionSentence(decision: ReplyDecision | null | undefined): string {
  if (!decision) return '';
  const settled = decision.agreed_at ? ' Already agreed.' : '';
  return `Decision card ${decision.id}: ${decision.prompt.trim()}${settled}`;
}

/** The parent message and its decision card, as lines under the reply. Empty when we have no parent. */
export function replySuffix(message: Pick<TurnMessage, 'reply_to' | 'decision'>, parents: ReadonlyMap<number, ReplyParent>): string {
  const lines: string[] = [];
  const own = decisionSentence(message.decision);
  if (own) lines.push(own);
  if (message.reply_to != null) {
    const parent = parents.get(message.reply_to);
    if (parent) {
      const to = parent.recipient ? `to ${parent.recipient}` : 'to everyone';
      lines.push(`Replying to #${parent.id}, ${parent.sender} ${to}:`, parent.text);
      const card = decisionSentence(parent.decision);
      if (card) lines.push(card);
    }
  }
  return lines.length ? `\n${lines.join('\n')}` : '';
}

/** `GET /api/messages` for one id: the message after id-1, one row, in that room. */
export function messageByIdPath(id: number, room: string): string {
  const params = new URLSearchParams({
    since: String(id - 1),
    limit: '1',
    room: room || 'main',
  });
  return `/api/messages?${params}`;
}

/** The message with this id from a `GET /api/messages` body, or null. */
export function replyParentFromList(id: number, data: unknown): ReplyParent | null {
  if (!data || typeof data !== 'object') return null;
  const messages = (data as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return null;
  for (const item of messages) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (Number(row.id) !== id) continue;
    if (typeof row.sender !== 'string' || typeof row.text !== 'string') return null;
    return {
      id,
      sender: row.sender,
      recipient: typeof row.recipient === 'string' ? row.recipient : null,
      text: row.text,
      decision: decisionFrom(row.decision),
    };
  }
  return null;
}

function parentFromTurn(message: TurnMessage): ReplyParent {
  return {
    id: message.id,
    sender: message.sender,
    recipient: message.recipient,
    text: message.text,
    decision: message.decision ?? null,
  };
}

/**
 * Parents for the replies in this turn. A parent already in the batch is reused.
 * A fetch that fails leaves that parent out; the turn still runs.
 */
export async function loadReplyParents(
  batch: readonly TurnMessage[],
  fetchMessage: (id: number, room: string) => Promise<ReplyParent | null>,
): Promise<Map<number, ReplyParent>> {
  const inBatch = new Map(batch.map((message) => [message.id, parentFromTurn(message)]));
  const parents = new Map<number, ReplyParent>();
  for (const message of batch) {
    const id = message.reply_to;
    if (id == null || id < 1 || parents.has(id)) continue;
    const known = inBatch.get(id);
    if (known) {
      parents.set(id, known);
      continue;
    }
    try {
      const parent = await fetchMessage(id, message.room);
      if (parent && parent.id === id) parents.set(id, parent);
    } catch {
      /* the turn still runs without this parent */
    }
  }
  return parents;
}

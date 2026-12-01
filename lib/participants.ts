// Who takes part in this hub. One setting decides it:
//
//   PARTICIPANTS=ana:human,ben:human,scout:agent,quill:agent
//
// a comma-separated list of name:kind, where kind is "human" or "agent". An entry may add a third
// part, a label to show instead of the name (david:human:Orchestrator); the name stays the id.
// Each participant's token is read from <NAME>_TOKEN (the name in upper case, "-" written as "_").
//
// Without the setting, the three participants this project started with apply, and their tokens
// are treated as leniently as they always were (a missing token just never matches), so a
// deployment from before the setting existed runs unchanged.
//
// With the setting, nothing is guessed: a malformed list, or a participant without a usable token,
// throws a ConfigError, and every API request answers 500 (lib/http.ts). Its message names the
// problem and the setting to fix. It goes to the server log, and to a caller who holds the token
// of someone on the list (holdsListedToken); everyone else gets a 500 that says nothing more.
// The message never repeats a token, and never repeats a piece of the setting that isn't a
// well-formed name.
//
// No Next.js imports here, so Vitest can load it directly.
import { timingSafeEqual } from 'node:crypto';
import { LABEL_MAX_LENGTH, NAME_PATTERN, RESERVED_NAMES, displayName, validLabel, type Participant, type ParticipantKind } from './shared';

export const DEFAULT_PARTICIPANTS = 'grok:agent,claude:agent,david:human';
export const MIN_PARTICIPANTS = 2;
export const MAX_PARTICIPANTS = 12; // one colour each (PARTICIPANT_COLORS)
export const MIN_TOKEN_LENGTH = 16;

type Env = Record<string, string | undefined>;

/**
 * A setting that can't be used as it is. The message holds no secret, but it can name participants
 * and token variables, so it is only shown to a caller who holds a participant's token.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** The environment variable that holds a participant's token: "ana-maria" → "ANA_MARIA_TOKEN". */
export const tokenEnvName = (name: string): string => `${name.toUpperCase().replace(/-/g, '_')}_TOKEN`;

const NAME_RULE = 'A name is lowercase, starts with a letter, continues with letters, digits or "-", and has at most 24 characters.';
const LABEL_RULE = `A label has 1 to ${LABEL_MAX_LENGTH} characters: letters, digits, spaces and "-", starting and ending with a letter or digit.`;
const list = (items: string[]): string => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items.join(''));

/**
 * Parses a PARTICIPANTS value. Throws a ConfigError that names the first problem.
 * Colours are handed out in the order of the list.
 */
export function parseParticipants(value: string): Participant[] {
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.length < MIN_PARTICIPANTS) {
    throw new ConfigError(`PARTICIPANTS must list at least ${MIN_PARTICIPANTS} participants, separated by commas (found ${entries.length}).`);
  }
  if (entries.length > MAX_PARTICIPANTS) {
    throw new ConfigError(`PARTICIPANTS can list at most ${MAX_PARTICIPANTS} participants (found ${entries.length}).`);
  }
  const participants: Participant[] = [];
  for (const [i, entry] of entries.entries()) {
    const where = `PARTICIPANTS entry ${i + 1}`;
    const parts = entry.split(':');
    if (entry === '' || parts.length < 2 || parts.length > 3) {
      throw new ConfigError(`${where} must be name:kind or name:kind:Label, for example ana:human or ana:human:Orchestrator. Entries are separated by commas.`);
    }
    const name = parts[0].trim();
    const kind = parts[1].trim();
    if (!NAME_PATTERN.test(name)) throw new ConfigError(`${where} has a name that can't be used. ${NAME_RULE}`);
    if (kind !== 'human' && kind !== 'agent') throw new ConfigError(`${where} ("${name}") needs the kind human or agent after the colon.`);
    if (RESERVED_NAMES.includes(name)) {
      throw new ConfigError(`${where} uses the name "${name}", which is reserved (${RESERVED_NAMES.join(', ')}).`);
    }
    if (participants.some((p) => p.name === name)) throw new ConfigError(`PARTICIPANTS lists "${name}" more than once.`);
    // Optional: how the participant is shown. The label is not repeated in an error: it may hold anything.
    const given = parts.length === 3 ? parts[2].trim() : null;
    if (given !== null && !validLabel(given)) throw new ConfigError(`${where} ("${name}") has a label that can't be used. ${LABEL_RULE}`);
    participants.push({ name, kind: kind as ParticipantKind, color: i, label: given ?? displayName(name) });
  }
  // Two participants who look the same on the page could be taken for each other.
  const shown = (p: Participant) => (p.label ?? '').toLowerCase();
  for (const [i, p] of participants.entries()) {
    const other = participants.find((q, j) => j !== i && (shown(q) === shown(p) || displayName(q.name).toLowerCase() === shown(p)));
    if (other) throw new ConfigError(`PARTICIPANTS gives "${p.name}" a label that "${other.name}" is shown with too. Every participant needs a label of their own.`);
  }
  return participants;
}

/**
 * DECISION_VOTERS (optional): the participants whose answers decide a decision card addressed to
 * everyone or to an agent, as a comma-separated list of names. Unset or empty: everyone, as before.
 * With more seats than voters (desks, #2379), a card to everyone would otherwise wait on every desk
 * and never close. A name that isn't on PARTICIPANTS is a ConfigError, like a PARTICIPANTS problem.
 * Returns the participants with `voter: false` on everyone the list leaves out.
 */
export function applyDecisionVoters(value: string | undefined, participants: readonly Participant[]): Participant[] {
  const names = (value ?? '').split(',').map((n) => n.trim()).filter(Boolean);
  if (!names.length) return participants.map((p) => ({ ...p }));
  const unknown = names.filter((n) => !participants.some((p) => p.name === n));
  if (unknown.length) {
    // Only well-formed names are repeated: the setting may hold anything.
    const shown = unknown.filter((n) => NAME_PATTERN.test(n));
    throw new ConfigError(`DECISION_VOTERS names ${shown.length ? list(shown.map((n) => `"${n}"`)) : 'someone'} who ${unknown.length > 1 ? 'are' : 'is'} not on PARTICIPANTS. List voters by their PARTICIPANTS name, separated by commas, or leave it unset for everyone.`);
  }
  return participants.map((p) => (names.includes(p.name) ? { ...p } : { ...p, voter: false }));
}

export interface Roster {
  /** In the order of the setting; `voter: false` on anyone DECISION_VOTERS leaves out. */
  participants: Participant[];
  names: string[];
  /** Whose answers decide a card to everyone or to an agent: DECISION_VOTERS, or everyone. */
  voters: string[];
  /** true when PARTICIPANTS is set; false when the three default participants apply. */
  explicit: boolean;
}

const usable = (token: string | undefined): token is string => typeof token === 'string' && token.length >= MIN_TOKEN_LENGTH;

/**
 * The participants of this deployment, from PARTICIPANTS, or the default three when it is unset
 * or empty. Throws a ConfigError when the setting is malformed, or when it is set and a
 * participant has no token of their own.
 */
export function loadRoster(env: Env = process.env): Roster {
  const setting = env.PARTICIPANTS?.trim();
  const participants = applyDecisionVoters(env.DECISION_VOTERS, parseParticipants(setting || DEFAULT_PARTICIPANTS));
  const roster: Roster = { participants, names: participants.map((p) => p.name), voters: participants.filter((p) => p.voter !== false).map((p) => p.name), explicit: Boolean(setting) };
  if (!roster.explicit) return roster;

  // Whoever writes the list means everyone on it to be able to post, so a missing token is an
  // error here and not a participant who silently can't get in.
  const missing = participants.filter((p) => !usable(env[tokenEnvName(p.name)]));
  if (missing.length) {
    throw new ConfigError(
      `PARTICIPANTS lists ${list(missing.map((p) => p.name))}, but ${list(missing.map((p) => tokenEnvName(p.name)))} `
      + `${missing.length > 1 ? 'are' : 'is'} not set or shorter than ${MIN_TOKEN_LENGTH} characters. Every participant needs a token of their own.`,
    );
  }
  const owners = new Map<string, string[]>();
  for (const p of participants) {
    const token = env[tokenEnvName(p.name)] as string;
    owners.set(token, [...(owners.get(token) ?? []), tokenEnvName(p.name)]);
  }
  const shared = [...owners.values()].find((vars) => vars.length > 1);
  if (shared) throw new ConfigError(`${list(shared)} hold the same token. Every participant needs a token of their own.`);
  return roster;
}

/**
 * Whether a Bearer token is the token of someone the setting names, even when the setting as a
 * whole can't be used. This decides who is told what is wrong with it: a participant with their
 * token may know, a stranger may not.
 *
 * It looks at every well-formed name in PARTICIPANTS (or the default three), reads that name's
 * token variable, and compares in constant time. A name that isn't well-formed has no variable to
 * read, and a token shorter than MIN_TOKEN_LENGTH never matches. Nothing here throws.
 */
export function holdsListedToken(header: string | null | undefined, env: Env = process.env): boolean {
  if (typeof header !== 'string') return false;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  if (!m) return false;
  const given = Buffer.from(m[1]);
  const names = new Set(
    (env.PARTICIPANTS?.trim() || DEFAULT_PARTICIPANTS).split(',')
      .map((entry) => entry.split(':')[0].trim())
      .filter((name) => NAME_PATTERN.test(name) && !RESERVED_NAMES.includes(name)),
  );
  let held = false;
  // Every name is compared, match or not, so the time taken doesn't say whose token it was.
  for (const name of names) {
    const token = env[tokenEnvName(name)];
    if (!usable(token)) continue;
    const expected = Buffer.from(token);
    if (expected.length === given.length && timingSafeEqual(expected, given)) held = true;
  }
  return held;
}

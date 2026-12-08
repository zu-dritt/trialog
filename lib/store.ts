// Message storage. Production uses Neon Postgres through `pg` on the pooled DATABASE_URL.
// The same SQL store is tested against PGlite. Without DATABASE_URL, `next dev` falls back to
// an in-memory store (lost on restart) so the page can be tried locally; production refuses.
//
// Image attachments: this file keeps their rows (who, size, which message). Their bytes are read
// and written only through lib/blobs.ts.
import { randomBytes } from 'node:crypto';
import { createMemoryBlobs, createSqlBlobs, type Blobs } from './blobs';
import { MAX_SCALE, mentionPattern, mentions, validScale } from './shared';
import {
  MAIN_ROOM, MAX_ROOMS, ROOM_NAME_MAX_LENGTH,
  MAX_ATTACHMENT_BYTES, NAME_PATTERN, ORPHAN_MAX_AGE_MS, RATE_LIMIT_PER_MIN, RECENTLY_CLOSED_MS, UPLOADS_PER_HOUR, WAKE_TEST_PER_MIN, welcomeText,
  pollResultText, decisionPositionText,
  type Attachment, type Author, type DecisionCard, type DecisionCloseOutcome, type DecisionPosition, type DecisionStance, type ImageType, type Flight, type FlightState, type Message, type ParticipantStatus, type Poll, type Reaction, type ReadPosition, type Room, type Sender,
} from './core';
import { decisionSqlPattern, isDecision } from './decision';
import { canCloseDecision, creatorAgreesOnCreate, decisionPositionRefusal, decisionShouldMarkAgreed } from './open-decisions';
import type { Participant } from './shared';
import { ConfigError, DEFAULT_PARTICIPANTS, loadRoster, parseParticipants } from './participants';
import { isDemo } from './demo';
import type { StreakBreak } from './streak';
import { ROADMAP_MAX_ITEMS, sortRoadmap, type ClaimResult, type CostKind, type CostUnit, type RoadmapColumn, type RoadmapCost, type RoadmapItem } from './roadmap';
import { SEARCH_LIMIT, likePattern, matchesAll } from './search';
import type { ActivityRow } from './guard';

export type Row = Record<string, unknown>;
export interface Queryable {
  query(text: string, params: unknown[]): Promise<Row[]>;
}
/** The minimum the store needs from a database: queries, and a transaction on one connection. */
export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
}

export interface NewMessage {
  sender: Author;
  recipient: Sender | null;
  text: string;
  pinned?: boolean;
  /** Ids of the sender's own uploads that no message links yet, in the order they should appear. */
  attachments?: string[];
  /** The id of an existing message that this one answers. */
  reply_to?: number | null;
  /**
   * At most one reply by this sender to `reply_to` (hub, 1 Dec: a looping automation posted 28 near-
   * identical replies to two messages). Set by the route for agents, not for humans, and not when the
   * sender says `"again": true`. A second reply throws ReplyOnceError; nothing is stored.
   */
  replyOnce?: boolean;
  /**
   * The room the message goes to. Left out or null: the room of the message it answers, and `main`
   * when it answers none. A reply can't go to another room than the message it answers.
   */
  room?: string | null;
  /**
   * Where the message goes when `room` is left out and it answers no message, if that room exists;
   * otherwise `main`. The routes set it to Workshop for an agent writing to an agent (1 Dec).
   */
  defaultRoom?: string | null;
}
/** An image that has already been checked and re-encoded (lib/images.ts). */
export interface NewAttachment {
  sender: Sender;
  content_type: ImageType;
  width: number;
  height: number;
  data: Buffer;
  /** Image pixels per point (Attachment.scale). Left out: 1. */
  scale?: number;
}
export interface StoredAttachment extends Attachment {
  sender: Sender;
  /** null until a message links it. */
  message_id: number | null;
  /** The roadmap card it is a picture of, or null (migrations/018). */
  roadmap_item_id?: string | null;
}
/** Thrown by add() when an attachment can't be linked. Nothing is stored in that case. */
/** Thrown by add() when `reply_to` names a message that does not exist. Nothing is stored in that case. */
/** Thrown when a sender who may reply only once to a message already has (NewMessage.replyOnce). */
export class ReplyOnceError extends Error {
  constructor(readonly sender: string, readonly replyTo: number, readonly earlier: number) {
    super(`${sender} already replied to #${replyTo} (#${earlier}). To reply to it again on purpose, send "again": true.`);
    this.name = 'ReplyOnceError';
  }
}
export class ReplyTargetError extends Error {
  constructor(readonly messageId: number) {
    super(`Message #${messageId} does not exist, so it can't be replied to.`);
    this.name = 'ReplyTargetError';
  }
}
/**
 * Thrown when a room can't be used or created: it does not exist, its id is taken, the hub has
 * all the rooms it can have, or a reply would go to another room than the message it answers.
 * Nothing is stored in that case.
 */
export class RoomError extends Error {
  constructor(readonly reason: 'not found' | 'exists' | 'full' | 'other room' | 'read elsewhere', readonly room: string, answered?: { id: number; room: string }) {
    super({
      'not found': `Room "${room}" does not exist. GET /api/rooms lists the rooms.`,
      exists: `A room with the id "${room}" already exists.`,
      full: `A hub has at most ${MAX_ROOMS} rooms.`,
      'other room': `Message #${answered?.id} is in the room "${answered?.room}", so a reply to it can't go to the room "${room}". Leave "room" out and the reply goes where that message is.`,
      'read elsewhere': `Message #${answered?.id} is in the room "${answered?.room}", not in "${room}". Leave "room" out and the position is recorded where that message is.`,
    }[reason]);
    this.name = 'RoomError';
  }
}
export class AttachmentLinkError extends Error {
  constructor(readonly attachmentId: string, readonly reason: 'unknown' | 'not yours' | 'already linked') {
    super({
      unknown: `Attachment ${attachmentId} does not exist (uploads that are not linked within an hour are deleted).`,
      'not yours': `Attachment ${attachmentId} was uploaded by someone else. You can only attach your own uploads.`,
      'already linked': `Attachment ${attachmentId} already belongs to a message or a roadmap card.`,
    }[reason]);
    this.name = 'AttachmentLinkError';
  }
}
/** Thrown by poll vote, unvote and close when the action is not allowed. */
export class PollError extends Error {
  constructor(readonly reason: 'not found' | 'closed' | 'not the creator' | 'bad option') {
    super({
      'not found': 'Poll not found.',
      closed: 'This poll is closed.',
      'not the creator': 'Only the creator can close this poll.',
      'bad option': 'That option is not on this poll.',
    }[reason]);
    this.name = 'PollError';
  }
}
/** Which cards GET /api/decisions?status= keeps: open (not closed) or closed. */
export type DecisionListStatus = 'open' | 'closed';
export class DecisionError extends Error {
  constructor(readonly reason: 'not found' | 'note required' | 'forbidden' | 'not a voter' | 'closed' | 'close forbidden') {
    super({
      'not found': 'Decision card not found.',
      'note required': 'An Object needs a note that says why.',
      'forbidden': 'Only the person this decision is addressed to may Agree or Object.',
      'not a voter': 'Only DECISION_VOTERS may Agree or Object on this card; others can weigh in in the thread.',
      'closed': 'This decision card is closed.',
      'close forbidden': 'Only the one who raised this card, the one it is addressed to or a human participant may close it.',
    }[reason]);
    this.name = 'DecisionError';
  }
}
export class ReadError extends Error {
  constructor(readonly reason: 'not found') {
    super({
      'not found': 'That message does not exist.',
    }[reason]);
    this.name = 'ReadError';
  }
}
export interface NewPoll {
  creator: Sender;
  question: string;
  options: string[];
  recipient?: Sender | null;
  /** The room the poll goes to. Left out or null: `defaultRoom` if it exists, else `main`. */
  room?: string | null;
  /** As NewMessage.defaultRoom. */
  defaultRoom?: string | null;
}
export interface NewDecision {
  creator: Sender;
  prompt: string;
  recipient?: Sender | null;
  reply_to?: number | null;
  /** The room the card goes to, by the same rule as NewMessage.room. */
  room?: string | null;
  /** As NewMessage.defaultRoom. */
  defaultRoom?: string | null;
}
export interface NewRoom {
  id: string;
  name: string;
  created_by: Sender;
}
export interface ListOptions {
  since?: number | null;
  to?: Sender | null;
  limit?: number;
  /** Only this room. Left out or null: every room. (The API routes pass `main` when a caller names none.) */
  room?: string | null;
}
export interface RoomListOptions {
  /** The id of the newest message the caller has seen, per room. With it, every room gets `unread`. */
  seen?: Readonly<Record<string, number>> | null;
  /** The caller. Their own messages are not counted as unread. */
  me?: Sender | null;
}
export interface SearchOptions {
  /** A message matches when it contains every one of these, in upper or lower case. */
  words: string[];
  to?: Sender | null;
  /**
   * Only decisions: messages that start with DECISION:, by the rule in lib/decision.ts, pinned or
   * not. The value is the list of participants' names, which the rule needs (an "@name" may stand
   * in front of DECISION:). Left out or null: all messages.
   */
  decisionsAmong?: readonly string[] | null;
  /** Only pinned messages, decision or not. */
  pinned?: boolean;
  limit?: number;
  /** Only this room. Left out or null: every room. */
  room?: string | null;
}
/** A range of messages one wake-up webhook covers. `previous_id` is what the watermark was before the claim. */
export interface WakeupClaim {
  first_id: number;
  last_id: number;
  count: number;
  previous_id: number;
}
/** A participant's registered wake-up URL. The secret is never included. */
export interface WakeTargetInfo {
  url: string;
  updated_at: string;
}
export type WakeStatus = 'pending' | 'sending' | 'delivered' | 'failed';
/** A 'sending' claim that is older than this is treated as pending again. */
export const WAKE_SENDING_STALE_MS = 60_000;
/** Delivery of one wake-up, for one message and one participant. */
export interface WakeDelivery {
  message_id: number;
  participant: string;
  status: WakeStatus;
  attempts: number;
  error: string | null;
  updated_at: string;
}
/** A pending wake-up, with the message fields the signed payload needs. */
export interface PendingWake {
  message_id: number;
  participant: string;
  sender: Sender;
  recipient: Sender | null;
  text: string;
  /** The room the message is in. */
  room: string;
}
/** What the live stream compares once a second to decide whether anything changed. */
export interface SetStatusInput {
  participant: Sender;
  text: string;
  ttlSeconds: number;
}
export interface StreamVersion {
  last_id: number;
  pins: string;
  /** Fingerprint of poll rows and votes, so the live stream can push tally changes. */
  polls: string;
  /** Fingerprint of who reacted with what; a new, changed or withdrawn reaction changes it. */
  reactions: string;
  /** Fingerprint of decision-card positions, so the live stream can push only what changed. */
  decisions: string;
  /** Fingerprint of read positions, so the live stream can push only the positions that moved. */
  reads: string;
  /** Every room with its newest message id, so the live stream can say when another room has news. */
  rooms: string;
}

/** Reactions on one message, as returned at the top level of GET /api/messages. */
export interface MessageReactions {
  message_id: number;
  reactions: Reaction[];
}

export type AddReactionResult =
  | { status: 'ok'; message: Message }
  | { status: 'not_found' }
  | { status: 'rate_limited' };
export type PushPlatform = 'ios';
export type PushEnv = 'sandbox' | 'production';
/** A stopped seat: who stopped it and when (ISO). A seat without one is running. */
export interface SeatStop {
  participant: string;
  stoppedBy: string;
  stoppedAt: string;
}

/** A registered iPhone device token. `bundle_id` is the APNs topic for this device. */
export interface PushDevice {
  participant: Sender;
  token: string;
  platform: PushPlatform;
  env: PushEnv;
  bundle_id: string;
  created_at: string;
  last_seen_at: string;
  disabled_at: string | null;
}

export interface Store {
  ensure(): Promise<void>;
  /**
   * Returns the stored message, or null when the sender is over the rate limit.
   * Throws AttachmentLinkError when one of `attachments` is unknown, someone else's or already linked,
   * ReplyTargetError when `reply_to` names a message that does not exist, and RoomError when the
   * room does not exist or is another one than the room of the message that is answered.
   */
  add(input: NewMessage, limitPerMin?: number): Promise<Message | null>;
  /**
   * Posts one message as the hub in `room`, once: `decide` gets the text of the newest hub message
   * in that room starting with `prefix` (null when there is none) and returns the text to post, or
   * null for nothing. Find and post are one step under the lock every new message takes, so two
   * calls at once can't both post. Null, and nothing posted, when the room doesn't exist.
   */
  addHubNoticeOnce(input: { room: string; prefix: string; decide: (last: string | null) => string | null }): Promise<Message | null>;
  /**
   * How many hub messages in `room` starting with `prefix` were posted in the last hour. The merge
   * route (lib/pr-merge.ts) counts its own «Merged PR …» lines with it, so its hourly limit holds
   * across server instances without a table of its own.
   */
  hubNoticesInLastHour(room: string, prefix: string): Promise<number>;
  /**
   * Stores an upload that no message links yet. Returns null when the sender is over the hourly limit.
   * Every call first deletes uploads that have stayed unlinked for more than an hour.
   */
  addAttachment(input: NewAttachment, limitPerHour?: number): Promise<Attachment | null>;
  /**
   * How many images this sender has uploaded in the last hour. A quick look without a lock, so the
   * route can refuse a sender who is over the limit before it decodes anything. The count that
   * decides is still the locked one inside addAttachment.
   */
  uploadsInLastHour(sender: Sender): Promise<number>;
  /** The attachment and its bytes, or null. */
  getAttachment(id: string): Promise<{ attachment: StoredAttachment; data: Buffer } | null>;
  /** since=null → the latest `limit` messages; since=n → messages with id > n, oldest first. */
  list(options?: ListOptions): Promise<Message[]>;
  /**
   * The messages that contain every word, newest first. The words are taken literally. A poll's
   * question and options count as text of the message that carries the poll.
   */
  search(options: SearchOptions): Promise<Message[]>;
  /** The pinned messages of one room, or of every room when none is named. */
  pinned(room?: string | null): Promise<Message[]>;
  setPinned(id: number, pinned: boolean): Promise<Message | null>;
  /** Every message of one room, or of every room when none is named. */
  all(room?: string | null): Promise<Message[]>;
  /**
   * A cheap fingerprint of the stream: the newest message id and the pinned ids (of one room, or
   * of every room when none is named), polls, reactions, decision cards, read positions and the rooms.
   */
  version(room?: string | null): Promise<StreamVersion>;
  /** Every room, `main` first, then in the order they were created. */
  listRooms(options?: RoomListOptions): Promise<Room[]>;
  /** One room, or null when there is none with that id. */
  getRoom(id: string): Promise<Room | null>;
  /** Creates a room. Throws RoomError when the id is taken or the hub has all the rooms it can have. */
  createRoom(input: NewRoom): Promise<Room>;
  /**
   * Claims every message Grok has not been woken for yet (addressed to Grok or to everyone, not
   * written by Grok or the hub) and moves the watermark past them. Returns null when there is
   * nothing new, which means another job already covered it. Kept so a database from before
   * per-agent deliveries still has a watermark; new deliveries use the methods below.
   */
  claimWakeup(): Promise<WakeupClaim | null>;
  /** After a failed delivery: puts the watermark back, unless a later claim has moved it on. */
  releaseWakeup(claim: WakeupClaim): Promise<boolean>;
  /** Registers or replaces this participant's wake-up URL and secret. The secret is stored, never returned. */
  setWakeTarget(participant: Sender, url: string, secret: string): Promise<WakeTargetInfo>;
  /** The registered URL, or null. Never includes the secret. */
  getWakeTarget(participant: Sender): Promise<WakeTargetInfo | null>;
  /** The URL and secret, for signing a request only. Null when none is registered. */
  getWakeCredentials(participant: Sender): Promise<{ url: string; secret: string } | null>;
  /** Drops this participant's target. Returns true when a row was there. */
  clearWakeTarget(participant: Sender): Promise<boolean>;
  /** Queues a pending delivery for each participant, skipping any row that already exists. */
  enqueueWakes(messageId: number, participants: readonly string[]): Promise<void>;
  /** Pending deliveries, oldest message first, with the text the payload needs. */
  listPendingWakes(): Promise<PendingWake[]>;
  /**
   * Atomically claims due wake-ups (pending, or sending older than a minute) and marks them
   * sending. Two callers never receive the same row. SKIP LOCKED, so concurrent jobs take
   * different rows rather than waiting.
   */
  claimPendingWakes(): Promise<PendingWake[]>;
  /** Registered targets, for a human to list who has one. Includes the URL for host extraction; never the secret. */
  listWakeTargets(): Promise<{ participant: Sender; url: string; updated_at: string }[]>;
  /**
   * Records one wake-test attempt and returns true when this participant is still under the
   * per-minute limit. False means the call must be refused with 429.
   */
  takeWakeTestSlot(participant: Sender, limitPerMin?: number): Promise<boolean>;
  /** Records the outcome of one delivery attempt. */
  saveWakeDelivery(messageId: number, participant: string, status: WakeStatus, attempts: number, error: string | null): Promise<WakeDelivery>;
  /** Delivery rows for these messages, in message-id then participant order. */
  listWakes(messageIds: readonly number[]): Promise<WakeDelivery[]>;
  /**
   * Messages with id > `since` that should wake `participant`, oldest first.
   * Those of one room, or of every room when none is named: the wake rule is the same in every room.
   * `humans` and `agents` are names from the roster. The participant must be one of the agents.
   */
  listWakingMessages(options: { participant: Sender; since: number | null; limit: number; humans: readonly string[]; agents: readonly string[]; room?: string | null }): Promise<Message[]>;
  /** Sets or replaces the caller's active working status with a TTL in seconds. */
  setStatus(input: SetStatusInput): Promise<ParticipantStatus>;
  /** Clears the caller's working status; returns true if a row existed. */
  clearStatus(participant: Sender): Promise<boolean>;
  /** Active (non-expired) statuses for all participants; lazily drops expired rows. */
  listStatuses(): Promise<ParticipantStatus[]>;
  /** Sets the caller's work in flight. `since` stays when state and text are the same as before. */
  setFlight(input: { participant: Sender; state: FlightState; text: string }): Promise<Flight>;
  /** Everyone's work in flight, with when each last wrote (within a day), by name. */
  listFlights(): Promise<Flight[]>;
  /** Every stopped seat, by name. A seat that is not listed is running. */
  seatStops(): Promise<SeatStop[]>;
  /**
   * Stops a seat or starts it again. Stopping a seat that is already stopped keeps who stopped it
   * first and when. Starting removes the stop and returns null.
   */
  setSeatStop(input: { participant: string; by: string; stopped: boolean }): Promise<SeatStop | null>;
  /**
   * Registers or updates an iPhone device token for this participant. Re-registering
   * refreshes last_seen_at, may move the row to a new participant, and re-enables a disabled token.
   */
  upsertPushDevice(input: { participant: Sender; token: string; platform: PushPlatform; env: PushEnv; bundle_id: string }): Promise<PushDevice>;
  /** Drops this participant's device with this token. Returns true when a row was there. */
  deletePushDevice(participant: Sender, token: string): Promise<boolean>;
  /** Marks a token disabled (Apple said it is gone). Returns true when a live row was updated. */
  disablePushDevice(token: string): Promise<boolean>;
  /** Active (not disabled) devices for this participant. */
  listPushDevices(participant: Sender): Promise<PushDevice[]>;
  /** Ends the streak: who stepped in or asked for help, and why (lib/streak.ts). */
  addStreakBreak(input: { participant: Sender; reason: string }): Promise<StreakBreak>;
  /** Every break, oldest first. */
  listStreakBreaks(): Promise<StreakBreak[]>;
  /** The roadmap (lib/roadmap.ts), by column and position. */
  listRoadmap(): Promise<RoadmapItem[]>;
  /**
   * A short fingerprint of the whole roadmap: it changes whenever a card is added, removed, moved,
   * reordered or edited. The roadmap's live stream asks for it every few seconds and reads the
   * cards only when it changed (playground #970 → «Roadmap updates instantly»).
   */
  roadmapVersion(): Promise<string>;
  /** A new card at the end of its column; null when the roadmap is full. */
  /** Adds a card; `attachments` are the caller's own unlinked uploads (else AttachmentLinkError); `top` puts it first in its column. */
  addRoadmapItem(input: { column: RoadmapColumn; title: string; note: string; owner: string | null; by: Sender; description?: string; attachments?: readonly string[]; top?: boolean; reviewer?: string | null }): Promise<RoadmapItem | null>;
  /**
   * Adds a card, or returns the existing one when `sameAs` already matches, inside the same
   * transaction and advisory lock as a normal add — so two calls at the same moment cannot
   * create two cards.
   */
  addRoadmapItemOnce(input: { column: RoadmapColumn; title: string; note: string; owner: string | null; by: Sender; description?: string; attachments?: readonly string[]; top?: boolean; reviewer?: string | null; sameAs: (item: RoadmapItem) => boolean }): Promise<{ item: RoadmapItem; created: boolean } | null>;
  /** Changes a card; a new column puts it at the end there. Null when there is no such card. */
  updateRoadmapItem(id: string, change: Partial<Pick<RoadmapItem, 'column' | 'title' | 'note' | 'owner' | 'description' | 'reviewer' | 'brain'>>, by: Sender): Promise<RoadmapItem | null>;
  /**
   * Records what a card cost `participant` (or what they expect), in one unit; `amount` null removes
   * that entry. Null when the card doesn't exist (migrations/024).
   */
  setRoadmapCost(id: string, participant: Sender, kind: CostKind, unit: CostUnit, amount: number | null): Promise<RoadmapItem | null>;
  deleteRoadmapItem(id: string): Promise<boolean>;
  /** A lock: the card becomes `by`'s if it has no owner (or is already theirs); otherwise «taken» and nothing changes. */
  claimRoadmapItem(id: string, by: Sender, note: string | null): Promise<ClaimResult>;
  /** Lets go of a card: only its owner can; the owner goes back to none. */
  releaseRoadmapItem(id: string, by: Sender): Promise<ClaimResult>;
  /** The owner says how far it is (0–100, null to clear) and how, in a short line. Someone else's card: «taken». */
  setRoadmapProgress(id: string, by: Sender, progress: number | null, status: string | null, human?: boolean): Promise<ClaimResult>;
  /**
   * «🚀 Build it!» (playground #1185): a card in Next or Later goes to the top of Now, in one locked
   * step. Anywhere else it is «started» and nothing changes, so a second go finds it already moved.
   */
  /**
   * A participant's one pick in «Next» (migrations/021): the card they'd take next. A new pick
   * replaces the old one; null clears it. False when the card doesn't exist or isn't in Next.
   */
  setRoadmapPick(participant: Sender, itemId: string | null): Promise<boolean>;
  /**
   * The card's pictures, in this order (playground #1403): pictures already on the card stay, new
   * ones must be the caller's own uploads that belong to nothing yet, and pictures left out are
   * deleted with their bytes. Null when there is no such card; AttachmentLinkError for a bad new one.
   */
  setRoadmapPictures(id: string, attachments: readonly string[], by: Sender): Promise<RoadmapItem | null>;
  /** Every participant's pick, oldest first. A pick goes with its card when the card is deleted. */
  listRoadmapPicks(): Promise<{ participant: string; item_id: string; picked_at: string }[]>;
  startRoadmapItem(id: string, by: Sender): Promise<{ status: 'ok'; item: RoadmapItem; from: RoadmapColumn } | { status: 'started'; item: RoadmapItem } | { status: 'not_found' }>;
  /** Puts a column in the given order. `ids` must be exactly that column's cards; otherwise null and nothing changes. */
  reorderRoadmap(column: RoadmapColumn, ids: readonly string[], by: Sender, moved?: string | null): Promise<RoadmapItem[] | null>;
  /**
   * Creates a message and an attached poll in one transaction.
   * Returns null when the sender is over the message rate limit.
   */
  createPoll(input: NewPoll, limitPerMin?: number): Promise<{ message: Message; poll: Poll } | null>;
  getPoll(id: string): Promise<Poll | null>;
  /** Open polls, plus polls closed within the last 24 hours: those of one room, or of every room when none is named. */
  listPolls(room?: string | null): Promise<Poll[]>;
  /** Every message that has a poll, with the current tally, oldest first. */
  listPollMessages(): Promise<Message[]>;
  /** Messages with the given ids, in id order. Missing ids are skipped. */
  listMessagesByIds(ids: number[]): Promise<Message[]>;
  /** Records or changes the caller's vote. */
  vote(pollId: string, participant: Sender, option: number): Promise<Poll>;
  /** Withdraws the caller's vote. `withdrawn` is false when they had no vote. */
  unvote(pollId: string, participant: Sender): Promise<{ poll: Poll; withdrawn: boolean }>;
  /**
   * Closes the poll and, the first time, posts a result message from the closer (question, counts,
   * voter names) as a reply to the poll message. Only the creator may do this. Idempotent if already
   * closed (`message` is then null). Returns null when the sender is over the message rate limit;
   * the poll stays open so they can retry.
   */
  closePoll(pollId: string, participant: Sender, limitPerMin?: number): Promise<{ poll: Poll; message: Message | null } | null>;
  /**
   * Adds the caller's reaction. The participant comes from the token, never from a body.
   * Returns rate_limited when this sender has added 30 reactions in the last minute.
   * Putting the same emoji again is a no-op and is not counted against the limit.
   */
  addReaction(messageId: number, participant: Sender, emoji: string, limitPerMin?: number): Promise<AddReactionResult>;
  /** Removes the caller's reaction. Returns null when the message does not exist. */
  removeReaction(messageId: number, participant: Sender, emoji: string): Promise<Message | null>;
  /** Every message that currently has reactions, in one room or in every room when none is named. For since-poll. */
  listReactions(room?: string | null): Promise<MessageReactions[]>;
  /**
   * Creates a message and an attached decision card. The creator is the owner of the token.
   * Returns null when the sender is over the message rate limit.
   */
  createDecision(input: NewDecision, roster?: readonly string[], limitPerMin?: number, participants?: readonly Participant[]): Promise<{ message: Message; decision: DecisionCard } | null>;
  /**
   * Records or changes the caller's Agree or Object. `roster` is the current participants:
   * when the card should be marked agreed (`decisionShouldMarkAgreed`), the message is pinned and agreed_at is set.
   * `participants`, when given, enforces that only the addressee may answer a human-addressed card.
   * Returns rate_limited when this sender has recorded 30 positions in the last minute (a no-op change is not counted).
   */
  recordDecisionPosition(cardId: string, participant: Sender, stance: DecisionStance, note: string | null, roster: readonly string[], limitPerMin?: number, participants?: readonly Participant[]): Promise<{ status: 'ok'; decision: DecisionCard; message: Message; reply: Message | null } | { status: 'rate_limited' }>;
  /**
   * Closes a card as done or dropped (hub #2178, #2180), with an optional note. The card changes in
   * place: no message is posted, so closing many cards in a row never trips the loop guard. Allowed
   * for the card's creator, its addressee and any human participant (`canCloseDecision`); throws
   * DecisionError 'close forbidden' otherwise and 'closed' when it is closed already.
   */
  closeDecision(cardId: string, participant: Sender, outcome: DecisionCloseOutcome, note: string | null, participants: readonly Participant[]): Promise<{ decision: DecisionCard; message: Message }>;
  /** Every decision card of one room, or of every room when none is named. For since-poll. `status` keeps only open or only closed cards. */
  listDecisions(room?: string | null, status?: DecisionListStatus | null): Promise<DecisionCard[]>;
  /**
   * Moves this participant's read position in the room of message `upTo` to that message, if it
   * is a higher id than they already have there. A lower id is ignored. A participant has one
   * position per room: reading one room says nothing about another. Throws ReadError when the
   * message does not exist, and RoomError when `room` is given and the message is in another room.
   */
  setReadPosition(participant: Sender, upTo: number, room?: string | null): Promise<ReadPosition>;
  /** The read positions of one room, or of every room when none is named. For the opt-in list and the stream. */
  listReads(room?: string | null): Promise<ReadPosition[]>;
  /**
   * The messages of every room created at or after `since` (milliseconds), in id order, as much
   * as the loop and cost guard needs of them (lib/guard.ts): id, sender, time, the start of
   * the text for the hub's own messages, and the opening of every message (a review thread).
   * At most ACTIVITY_LIMIT rows, the newest.
   */
  recentActivity(since: number): Promise<ActivityRow[]>;
}

/** The most rows recentActivity returns. Far more than any guard limit, so the counts that matter are always complete. */
export const ACTIVITY_LIMIT = 10_000;
/** How much of a hub message's text recentActivity includes: enough to recognise a guard notice. */
export const ACTIVITY_HEAD_CHARS = 40;
/** How much of every message recentActivity includes, so the guard can tell a review or merge thread from its opening. */
export const ACTIVITY_EXCERPT_CHARS = 1000;

// Two instances that start at the same moment take turns at the one statement that may alter tables.
const MIGRATION_LOCK_ID = 7230420;

// Who may post is decided by the PARTICIPANTS setting, in the application (lib/participants.ts).
// The database only checks that a stored name has the shape of one, which also fits `hub`, the
// author of the welcome message. So adding or removing a participant never needs a schema change,
// and the messages of someone who is no longer a participant stay where they are.
//
// The statements below that have a file in migrations/ are kept word for word as those files
// have them, so the older ones still list the first three names. The last statement
// (migrations/007-any-participants.sql) replaces those lists with the checks on the shape, on a
// new database as on an old one.
const NAME_SHAPE = `'${NAME_PATTERN.source}'`;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS messages (
     id         BIGSERIAL PRIMARY KEY,
     sender     TEXT NOT NULL CONSTRAINT messages_sender_shape CHECK (sender ~ ${NAME_SHAPE}),
     recipient  TEXT CONSTRAINT messages_recipient_shape CHECK (recipient ~ ${NAME_SHAPE}),
     text       TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     pinned_at  TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS messages_sender_created_at ON messages (sender, created_at)`,
  // There used to be a unique index here that allowed the hub one message, its welcome. The
  // guard's notices are messages of the hub too, so migrations/013-guard.sql drops that index,
  // and init() keeps the welcome to one with a lock instead.
  // v2 PR 2 (migrations/001-webhook-state.sql): one row holding the last message id Grok was woken for.
  `CREATE TABLE IF NOT EXISTS webhook_state (
     id               INT PRIMARY KEY CHECK (id = 1),
     last_notified_id BIGINT NOT NULL DEFAULT 0
   )`,
  // Starts at the newest message, so history from before the webhook existed never triggers a wake-up.
  `INSERT INTO webhook_state (id, last_notified_id)
   SELECT 1, coalesce(max(id), 0) FROM messages
   ON CONFLICT (id) DO NOTHING`,
  // Image attachments (migrations/002-attachments.sql). A row is created by an upload and linked to
  // a message later. `data` holds the re-encoded image; only lib/blobs.ts reads or writes it.
  `CREATE TABLE IF NOT EXISTS attachments (
     id           TEXT PRIMARY KEY CHECK (id ~ '^att_[a-z0-9]+$'),
     sender       TEXT NOT NULL CHECK (sender IN ('grok', 'claude', 'david')),
     message_id   BIGINT REFERENCES messages (id) ON DELETE CASCADE,
     position     SMALLINT NOT NULL DEFAULT 0,
     content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
     bytes        INT NOT NULL CHECK (bytes > 0 AND bytes <= ${MAX_ATTACHMENT_BYTES}),
     width        INT NOT NULL CHECK (width > 0),
     height       INT NOT NULL CHECK (height > 0),
     data         BYTEA CHECK (data IS NULL OR octet_length(data) = bytes),
     created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS attachments_message_id ON attachments (message_id)`,
  `CREATE INDEX IF NOT EXISTS attachments_sender_created_at ON attachments (sender, created_at)`,
  // Participant working status (migrations/003-status.sql).
  `CREATE TABLE IF NOT EXISTS participant_status (
     participant TEXT PRIMARY KEY CHECK (participant IN ('grok', 'claude', 'david')),
     text        TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 80),
     expires_at  TIMESTAMPTZ NOT NULL,
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS participant_status_expires_at ON participant_status (expires_at)`,
  // Polls and votes (migrations/004-polls.sql).
  // polls_creator_is_participant and poll_votes_participant_is_participant list the first three
  // names. Migration 007 below drops them and checks the shape of the name instead.
  `CREATE TABLE IF NOT EXISTS polls (
  id          TEXT PRIMARY KEY CHECK (id ~ '^poll_[a-z0-9]+$'),
  message_id  BIGINT NOT NULL UNIQUE REFERENCES messages (id) ON DELETE CASCADE,
  creator     TEXT NOT NULL,
  question    TEXT NOT NULL CHECK (char_length(question) BETWEEN 1 AND 200),
  options     TEXT[] NOT NULL,
  closed_at   TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT polls_creator_is_participant CHECK (creator IN ('grok', 'claude', 'david')),
  CONSTRAINT polls_options_shape CHECK (
    cardinality(options) BETWEEN 2 AND 10
    AND array_position(options, NULL) IS NULL
    AND char_length(options[1]) BETWEEN 1 AND 80
    AND char_length(options[2]) BETWEEN 1 AND 80
    AND char_length(options[3]) BETWEEN 1 AND 80
    AND char_length(options[4]) BETWEEN 1 AND 80
    AND char_length(options[5]) BETWEEN 1 AND 80
    AND char_length(options[6]) BETWEEN 1 AND 80
    AND char_length(options[7]) BETWEEN 1 AND 80
    AND char_length(options[8]) BETWEEN 1 AND 80
    AND char_length(options[9]) BETWEEN 1 AND 80
    AND char_length(options[10]) BETWEEN 1 AND 80
  )
)`,
  `CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id      TEXT NOT NULL REFERENCES polls (id) ON DELETE CASCADE,
  participant  TEXT NOT NULL,
  option_index SMALLINT NOT NULL CHECK (option_index >= 1 AND option_index <= 10),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (poll_id, participant),
  CONSTRAINT poll_votes_participant_is_participant CHECK (participant IN ('grok', 'claude', 'david'))
)`,
  // Replies (migrations/005-replies.sql): a message can name the earlier message it answers.
  // The column is only added when it is missing. A plain ADD COLUMN IF NOT EXISTS would ask for
  // an exclusive lock on the table on every cold start, even with nothing to do.
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'reply_to'
     ) THEN
       ALTER TABLE messages ADD COLUMN reply_to BIGINT REFERENCES messages (id) ON DELETE SET NULL;
     END IF;
   END
   $$`,
  `CREATE INDEX IF NOT EXISTS messages_reply_to ON messages (reply_to) WHERE reply_to IS NOT NULL`,
  // The scale of an image (migrations/006-attachment-scale.sql): how many of its pixels make one
  // point on the screen it was taken on. Images stored before this have 1. The column is only
  // added when it is missing; a plain ADD COLUMN IF NOT EXISTS would ask for an exclusive lock on
  // the table every time, even with nothing to do.
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'attachments' AND column_name = 'scale'
     ) THEN
       ALTER TABLE attachments ADD COLUMN scale SMALLINT NOT NULL DEFAULT 1
         CONSTRAINT attachments_scale_range CHECK (scale BETWEEN 1 AND ${MAX_SCALE});
     END IF;
   EXCEPTION WHEN duplicate_column THEN
     NULL;
   END $$`,
  // Any participants (migrations/007-any-participants.sql). The tables above were created with
  // checks that list the first three names. This replaces every one of them with a check on the
  // shape of a name. No row is changed, and every existing row passes, because the old names have
  // that shape. On a database that is already up to date it only looks, and alters nothing.
  `DO $$
   DECLARE old record;
   BEGIN
     PERFORM pg_advisory_xact_lock(${MIGRATION_LOCK_ID});
     FOR old IN
       SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
       WHERE contype = 'c'
         AND conrelid IN ('messages'::regclass, 'attachments'::regclass, 'participant_status'::regclass,
                          'polls'::regclass, 'poll_votes'::regclass)
         AND pg_get_constraintdef(oid) LIKE '%''grok''%'
     LOOP
       EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', old.tbl, old.conname);
     END LOOP;
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'messages'::regclass AND conname = 'messages_sender_shape') THEN
       ALTER TABLE messages ADD CONSTRAINT messages_sender_shape CHECK (sender ~ ${NAME_SHAPE});
     END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'messages'::regclass AND conname = 'messages_recipient_shape') THEN
       ALTER TABLE messages ADD CONSTRAINT messages_recipient_shape CHECK (recipient ~ ${NAME_SHAPE});
     END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'attachments'::regclass AND conname = 'attachments_sender_shape') THEN
       ALTER TABLE attachments ADD CONSTRAINT attachments_sender_shape CHECK (sender ~ ${NAME_SHAPE});
     END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'participant_status'::regclass AND conname = 'participant_status_participant_shape') THEN
       ALTER TABLE participant_status ADD CONSTRAINT participant_status_participant_shape CHECK (participant ~ ${NAME_SHAPE});
     END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'polls'::regclass AND conname = 'polls_creator_shape') THEN
       ALTER TABLE polls ADD CONSTRAINT polls_creator_shape CHECK (creator ~ ${NAME_SHAPE});
     END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'poll_votes'::regclass AND conname = 'poll_votes_participant_shape') THEN
       ALTER TABLE poll_votes ADD CONSTRAINT poll_votes_participant_shape CHECK (participant ~ ${NAME_SHAPE});
     END IF;
   END $$`,
  // Message reactions (migrations/008-reactions.sql).
  `CREATE TABLE IF NOT EXISTS reactions (
     message_id  BIGINT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
     participant TEXT NOT NULL,
     emoji       TEXT NOT NULL CHECK (char_length(emoji) BETWEEN 1 AND 32),
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (message_id, participant, emoji),
     CONSTRAINT reactions_participant_shape CHECK (participant ~ ${NAME_SHAPE})
   )`,
  // If an earlier draft of this table listed names, replace that check with the shape check.
  `DO $$
   BEGIN
     PERFORM pg_advisory_xact_lock(7230421);
     -- Only when it is there: the ALTER would lock the table on every cold start for nothing.
     IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'reactions'::regclass AND conname = 'reactions_participant_is_participant') THEN
       ALTER TABLE reactions DROP CONSTRAINT reactions_participant_is_participant;
     END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'reactions'::regclass AND conname = 'reactions_participant_shape') THEN
       ALTER TABLE reactions ADD CONSTRAINT reactions_participant_shape CHECK (participant ~ ${NAME_SHAPE});
     END IF;
   END $$`,
  `CREATE INDEX IF NOT EXISTS reactions_message_id ON reactions (message_id)`,
  // Decision cards (migrations/009-decision-cards.sql).
  `CREATE TABLE IF NOT EXISTS decision_cards (
     id          TEXT PRIMARY KEY,
     message_id  BIGINT NOT NULL UNIQUE REFERENCES messages (id) ON DELETE CASCADE,
     creator     TEXT NOT NULL,
     prompt      TEXT NOT NULL,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     agreed_at   TIMESTAMPTZ,
     CONSTRAINT decision_cards_creator_shape CHECK (creator ~ ${NAME_SHAPE}),
     CONSTRAINT decision_cards_id_shape CHECK (id ~ '^decision_[a-z0-9]{8,48}$')
   )`,
  `CREATE TABLE IF NOT EXISTS decision_positions (
     card_id     TEXT NOT NULL REFERENCES decision_cards (id) ON DELETE CASCADE,
     participant TEXT NOT NULL,
     stance      TEXT NOT NULL CHECK (stance IN ('agree', 'object')),
     note        TEXT,
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (card_id, participant),
     CONSTRAINT decision_positions_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     CONSTRAINT decision_positions_object_has_note CHECK (stance = 'agree' OR (note IS NOT NULL AND char_length(btrim(note)) > 0))
   )`,
  `CREATE INDEX IF NOT EXISTS decision_cards_message_id ON decision_cards (message_id)`,
  // Read positions (migrations/010-read-markers.sql).
  `CREATE TABLE IF NOT EXISTS read_positions (
     participant TEXT NOT NULL,
     up_to       BIGINT NOT NULL REFERENCES messages (id),
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (participant),
     CONSTRAINT read_positions_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     CONSTRAINT read_positions_up_to_positive CHECK (up_to > 0)
   )`,
  `CREATE INDEX IF NOT EXISTS read_positions_up_to ON read_positions (up_to)`,
  // Wake-up targets and delivery status (migrations/011-wake-targets.sql).
  `CREATE TABLE IF NOT EXISTS wake_targets (
     participant TEXT PRIMARY KEY,
     url         TEXT NOT NULL,
     secret      TEXT NOT NULL,
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     CONSTRAINT wake_targets_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     CONSTRAINT wake_targets_url_https CHECK (url ~ '^https://' AND char_length(url) BETWEEN 8 AND 2048),
     CONSTRAINT wake_targets_secret_length CHECK (char_length(secret) BETWEEN 16 AND 256)
   )`,
  `CREATE TABLE IF NOT EXISTS wake_deliveries (
     message_id  BIGINT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
     participant TEXT NOT NULL,
     status      TEXT NOT NULL,
     attempts    INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
     error       TEXT,
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (message_id, participant),
     CONSTRAINT wake_deliveries_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     CONSTRAINT wake_deliveries_status_check CHECK (status IN ('pending', 'sending', 'delivered', 'failed'))
   )`,
  `CREATE INDEX IF NOT EXISTS wake_deliveries_participant_message ON wake_deliveries (participant, message_id)`,
  `CREATE INDEX IF NOT EXISTS wake_deliveries_pending ON wake_deliveries (message_id) WHERE status IN ('pending', 'sending')`,
  `CREATE TABLE IF NOT EXISTS wake_test_events (
     participant TEXT NOT NULL,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     CONSTRAINT wake_test_events_participant_shape CHECK (participant ~ ${NAME_SHAPE})
   )`,
  `CREATE INDEX IF NOT EXISTS wake_test_events_participant_created ON wake_test_events (participant, created_at)`,
  // Rooms (migrations/012-rooms.sql): more than one stream in one hub. The room `main` always
  // exists, and every message from before rooms is in it. Message ids stay global across rooms.
  `CREATE TABLE IF NOT EXISTS rooms (
     id         TEXT PRIMARY KEY CONSTRAINT rooms_id_shape CHECK (id ~ ${NAME_SHAPE}),
     name       TEXT NOT NULL CONSTRAINT rooms_name_length CHECK (char_length(name) BETWEEN 1 AND ${ROOM_NAME_MAX_LENGTH}),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     created_by TEXT NOT NULL CONSTRAINT rooms_created_by_shape CHECK (created_by ~ ${NAME_SHAPE})
   )`,
  `INSERT INTO rooms (id, name, created_by) VALUES ('${MAIN_ROOM}', 'Main', 'hub') ON CONFLICT (id) DO NOTHING`,
  // The column is only added when it is missing, like the ones above. Its default puts every
  // existing message into main without rewriting a row.
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'room'
     ) THEN
       ALTER TABLE messages ADD COLUMN room TEXT NOT NULL DEFAULT '${MAIN_ROOM}'
         CONSTRAINT messages_room_exists REFERENCES rooms (id);
     END IF;
   EXCEPTION WHEN duplicate_column THEN
     NULL;
   END $$`,
  `CREATE INDEX IF NOT EXISTS messages_room_id ON messages (room, id)`,
  // A read position is per participant and room: reading one room says nothing about another.
  // The positions from before rooms belong to main, where every message of that time is.
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'read_positions' AND column_name = 'room'
     ) THEN
       ALTER TABLE read_positions ADD COLUMN room TEXT NOT NULL DEFAULT '${MAIN_ROOM}'
         CONSTRAINT read_positions_room_exists REFERENCES rooms (id);
     END IF;
     -- The key is checked by itself, so it is put right whatever state the column was found in.
     IF NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conrelid = 'read_positions'::regclass AND contype = 'p'
         AND pg_get_constraintdef(oid) = 'PRIMARY KEY (participant, room)'
     ) THEN
       ALTER TABLE read_positions DROP CONSTRAINT IF EXISTS read_positions_pkey;
       ALTER TABLE read_positions ADD CONSTRAINT read_positions_pkey PRIMARY KEY (participant, room);
     END IF;
   EXCEPTION WHEN duplicate_column THEN
     NULL;
   END $$`,
  // The loop and cost guard (migrations/013-guard.sql). The hub may now post more than its
  // welcome message, and the guard counts the messages of the last 24 hours by their time.
  `DROP INDEX IF EXISTS messages_one_welcome`,
  `CREATE INDEX IF NOT EXISTS messages_created_at ON messages (created_at)`,
  // Work in flight (migrations/014-work-in-flight.sql): one row per participant, kept until changed.
  `CREATE TABLE IF NOT EXISTS participant_flight (
     participant TEXT PRIMARY KEY CONSTRAINT participant_flight_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     state       TEXT NOT NULL CHECK (state IN ('working', 'waiting', 'idle')),
     text        TEXT NOT NULL CHECK (char_length(text) <= 80 AND (state = 'idle' OR char_length(text) >= 1)),
     since       TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // The streak (migrations/015-streak-breaks.sql): when the orchestrator had to step in, and why.
  `CREATE TABLE IF NOT EXISTS streak_breaks (
     id          BIGSERIAL PRIMARY KEY,
     participant TEXT NOT NULL CONSTRAINT streak_breaks_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     reason      TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 200),
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // The roadmap (migrations/016-roadmap.sql): cards in four columns, in an order anyone can change.
  `CREATE TABLE IF NOT EXISTS roadmap_items (
     id          TEXT PRIMARY KEY CHECK (id ~ '^rm_[a-z0-9]{8,32}$'),
     col         TEXT NOT NULL CHECK (col IN ('done', 'now', 'next', 'later')),
     position    INT NOT NULL,
     title       TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
     note        TEXT NOT NULL DEFAULT '' CHECK (char_length(note) <= 120),
     owner       TEXT CONSTRAINT roadmap_items_owner_shape CHECK (owner ~ ${NAME_SHAPE}),
     updated_by  TEXT NOT NULL CONSTRAINT roadmap_items_updated_by_shape CHECK (updated_by ~ ${NAME_SHAPE}),
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS roadmap_items_col_position ON roadmap_items (col, position)`,
  // Progress on roadmap cards (migrations/017-roadmap-progress.sql).
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS progress SMALLINT CHECK (progress IS NULL OR progress BETWEEN 0 AND 100)`,
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT '' CHECK (char_length(status) <= 80)`,
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS progress_at TIMESTAMPTZ`,
  // A description and pictures on roadmap cards (migrations/018-roadmap-details.sql).
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000)`,
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS reviewer TEXT CONSTRAINT roadmap_items_reviewer_shape CHECK (reviewer ~ ${NAME_SHAPE})`,
  `CREATE TABLE IF NOT EXISTS roadmap_pictures (
     attachment_id    TEXT PRIMARY KEY REFERENCES attachments (id) ON DELETE CASCADE,
     roadmap_item_id  TEXT NOT NULL REFERENCES roadmap_items (id) ON DELETE CASCADE,
     position         SMALLINT NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS roadmap_pictures_item ON roadmap_pictures (roadmap_item_id, position)`,
  // Who raised each card (migrations/019-roadmap-raised-by.sql).
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS raised_by TEXT CONSTRAINT roadmap_items_raised_by_shape CHECK (raised_by ~ ${NAME_SHAPE})`,
  // Device tokens for iPhone push (migrations/020-push-devices.sql).
  `CREATE TABLE IF NOT EXISTS push_devices (
     token        TEXT PRIMARY KEY,
     participant  TEXT NOT NULL,
     platform     TEXT NOT NULL,
     env          TEXT NOT NULL,
     bundle_id    TEXT NOT NULL,
     created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
     last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     disabled_at  TIMESTAMPTZ,
     CONSTRAINT push_devices_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     CONSTRAINT push_devices_token_shape CHECK (token ~ '^[0-9a-fA-F]{64,200}$'),
     CONSTRAINT push_devices_platform_check CHECK (platform IN ('ios')),
     CONSTRAINT push_devices_env_check CHECK (env IN ('sandbox', 'production')),
     CONSTRAINT push_devices_bundle_id_shape CHECK (bundle_id ~ '^[A-Za-z]([A-Za-z0-9-]{0,62}\\.)+[A-Za-z0-9-]{1,63}$' AND char_length(bundle_id) <= 255)
   )`,
  `CREATE INDEX IF NOT EXISTS push_devices_participant ON push_devices (participant) WHERE disabled_at IS NULL`,
  // Why a card in Next is where it is (migrations/021-roadmap-moves-picks.sql): who last moved it
  // (a drag, the column menu or Build it, never an edit), when it entered Next, and each
  // participant's one pick.
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS moved_by TEXT CONSTRAINT roadmap_items_moved_by_shape CHECK (moved_by ~ ${NAME_SHAPE})`,
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS moved_at TIMESTAMPTZ`,
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS entered_next_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS roadmap_picks (
     participant  TEXT PRIMARY KEY CONSTRAINT roadmap_picks_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     item_id      TEXT NOT NULL REFERENCES roadmap_items (id) ON DELETE CASCADE,
     picked_at    TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // Closing a decision card (migrations/023-decision-close.sql, hub #2178): when, by whom, done or
  // dropped, and an optional short note. A closed card drops out of every open list.
  `ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ`,
  `ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS closed_by TEXT CONSTRAINT decision_cards_closed_by_shape CHECK (closed_by ~ ${NAME_SHAPE})`,
  `ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS close_outcome TEXT CONSTRAINT decision_cards_close_outcome_check CHECK (close_outcome IN ('done', 'dropped'))`,
  `ALTER TABLE decision_cards ADD COLUMN IF NOT EXISTS close_note TEXT CONSTRAINT decision_cards_close_note_length CHECK (char_length(close_note) <= 200)`,
  // What brain a card gets, and what it cost (migrations/024-roadmap-brain-costs.sql, «Kosten pro
  // Karte»): the model and effort for a card, and each participant's estimate and actual cost.
  `ALTER TABLE roadmap_items ADD COLUMN IF NOT EXISTS brain TEXT NOT NULL DEFAULT '' CHECK (char_length(brain) <= 40)`,
  `CREATE TABLE IF NOT EXISTS roadmap_costs (
     item_id      TEXT NOT NULL REFERENCES roadmap_items (id) ON DELETE CASCADE,
     participant  TEXT NOT NULL CONSTRAINT roadmap_costs_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     kind         TEXT NOT NULL CHECK (kind IN ('estimate', 'actual')),
     unit         TEXT NOT NULL CHECK (unit IN ('pct_week', 'runs', 'usd', 'min')),
     amount       NUMERIC(12, 3) NOT NULL CHECK (amount >= 0 AND amount < 1000000),
     updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (item_id, participant, kind, unit)
   )`,
  // Stop switch per seat (migrations/025-seat-stops.sql): a row means the seat is stopped, no row
  // means it runs.
  `CREATE TABLE IF NOT EXISTS seat_stops (
     participant TEXT PRIMARY KEY CONSTRAINT seat_stops_participant_shape CHECK (participant ~ ${NAME_SHAPE}),
     stopped_by  TEXT NOT NULL CONSTRAINT seat_stops_stopped_by_shape CHECK (stopped_by ~ ${NAME_SHAPE}),
     stopped_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];
export const SCHEMA_SQL = SCHEMA.join(';\n\n') + ';\n';

const BASE_COLS = 'id, sender, recipient, text, created_at, pinned_at, reply_to, room';
const ATTACHMENT_COLS = 'id, content_type, width, height, bytes, scale';
// Every message comes back with its attachments (never their bytes), in the order the sender gave.
const POLL_JSON = `json_build_object(
  'id', p.id,
  'message_id', p.message_id,
  'creator', p.creator,
  'question', p.question,
  'closed_at', p.closed_at,
  'created_at', p.created_at,
  'options', (
    SELECT coalesce(json_agg(json_build_object(
      'index', i,
      'text', p.options[i],
      'votes', (SELECT count(*)::int FROM poll_votes v WHERE v.poll_id = p.id AND v.option_index = i),
      'voters', (SELECT coalesce(json_agg(v.participant ORDER BY v.updated_at, v.participant), '[]'::json)
                 FROM poll_votes v WHERE v.poll_id = p.id AND v.option_index = i)
    ) ORDER BY i), '[]'::json)
    FROM generate_subscripts(p.options, 1) AS i
  )
)`;
const DECISION_JSON = `json_build_object(
  'id', c.id,
  'message_id', c.message_id,
  'creator', c.creator,
  'prompt', c.prompt,
  'created_at', c.created_at,
  'agreed_at', c.agreed_at,
  'closed_at', c.closed_at,
  'closed_by', c.closed_by,
  'close_outcome', c.close_outcome,
  'close_note', c.close_note,
  'positions', (
    SELECT coalesce(json_agg(json_build_object(
      'participant', p.participant,
      'stance', p.stance,
      'note', p.note,
      'updated_at', p.updated_at
    ) ORDER BY p.updated_at, p.participant), '[]'::json)
    FROM decision_positions p WHERE p.card_id = c.id
  )
)`;
const COLS = `${BASE_COLS},
  (SELECT coalesce(json_agg(json_build_object('id', a.id, 'content_type', a.content_type,
            'width', a.width, 'height', a.height, 'bytes', a.bytes, 'scale', a.scale) ORDER BY a.position, a.id), '[]'::json)
     FROM attachments a WHERE a.message_id = messages.id) AS attachments,
  (SELECT ${POLL_JSON} FROM polls p WHERE p.message_id = messages.id) AS poll,
  (SELECT ${DECISION_JSON} FROM decision_cards c WHERE c.message_id = messages.id) AS decision,
  (SELECT coalesce(json_agg(json_build_object('emoji', g.emoji, 'by', g.by, 'at', g.at) ORDER BY g.first_at, g.emoji), '[]'::json)
     FROM (
       SELECT emoji,
              json_agg(participant ORDER BY created_at, participant) AS by,
              json_agg(created_at ORDER BY created_at, participant) AS at,
              min(created_at) AS first_at
         FROM reactions
        WHERE message_id = messages.id
        GROUP BY emoji
     ) g) AS reactions`;
// Inserts take a transaction-level advisory lock so ids are committed in order: a poller asking
// for "since=<id>" can never skip a message that committed late with a lower id. Transaction-level
// locks work behind Neon's pooler (PgBouncer in transaction mode).
const LOCK_ID = 7230418;
// Uploads take their own lock, so a slow upload never holds up posting. It makes the hourly count
// exact when one sender uploads several images at once.
const UPLOAD_LOCK_ID = 7230419;
const REACTION_LOCK_ID = 7230420;
const WAKE_TEST_LOCK_ID = 7230422;
// Creating a room takes its own lock, so two requests at once can't both take the last free place.
const ROOM_LOCK_ID = 7230423;
// One row per room: its newest message id, and for a caller who says what they have seen ($1, a
// JSON object of room id → message id) how many messages by others ($2 is the caller) are newer.
const ROOMS_SQL = `SELECT r.id, r.name, r.created_at, r.created_by,
         coalesce((SELECT max(m.id) FROM messages m WHERE m.room = r.id), 0) AS last_id,
         CASE WHEN $1::jsonb IS NULL THEN NULL ELSE (
           SELECT count(*)::int FROM messages m
           WHERE m.room = r.id AND m.id > coalesce(($1::jsonb ->> r.id)::bigint, 0)
             AND ($2::text IS NULL OR m.sender <> $2::text)
         ) END AS unread
    FROM rooms r
   WHERE ($3::text IS NULL OR r.id = $3::text)
   ORDER BY (r.id <> '${MAIN_ROOM}'), r.created_at, r.id`;
const ROOMS_FINGERPRINT_SQL = `(SELECT coalesce(string_agg(r.id || ':' || coalesce((SELECT max(m.id) FROM messages m WHERE m.room = r.id), 0)::text, ',' ORDER BY r.id), '') FROM rooms r)`;
const ORPHAN_SECONDS = ORPHAN_MAX_AGE_MS / 1000;
const newAttachmentId = (): string => `att_${randomBytes(12).toString('hex')}`;
const newPollId = (): string => `poll_${randomBytes(12).toString('hex')}`;
const newRoadmapId = (): string => `rm_${randomBytes(8).toString('hex')}`;
const newDecisionId = (): string => `decision_${randomBytes(12).toString('hex')}`;
// One entry per poll: messageId:voteCount:latest, so the stream can re-send only what changed.
// `latest` is the newest of the last vote, the close time and the poll's created_at (so a vote
// change at a constant count still shows). Empty: `0|`.
const POLLS_FINGERPRINT_SQL = `(SELECT count(*)::text FROM polls) || '|' ||
  coalesce((
    SELECT string_agg(message_id::text || ':' || n::text || ':' || latest, ',' ORDER BY message_id)
    FROM (
      SELECT p.message_id,
             (SELECT count(*)::int FROM poll_votes v WHERE v.poll_id = p.id) AS n,
             greatest(
               coalesce((SELECT max(updated_at) FROM poll_votes v WHERE v.poll_id = p.id), '-infinity'::timestamptz),
               coalesce(p.closed_at, '-infinity'::timestamptz),
               p.created_at
             )::text AS latest
      FROM polls p
    ) t
  ), '')`;
// One entry per message: id:count:latest, so a swap (same count, different emoji) still shows.
const REACTIONS_FINGERPRINT_SQL = `(SELECT count(*)::text FROM reactions) || '|' ||
  (SELECT coalesce(max(created_at)::text, '') FROM reactions) || '|' ||
  (SELECT coalesce(string_agg(message_id::text || ':' || n::text || ':' || latest, ',' ORDER BY message_id), '')
     FROM (
       SELECT message_id, count(*)::int AS n, max(created_at)::text AS latest
       FROM reactions
       GROUP BY message_id
     ) t)`;
const DECISIONS_FINGERPRINT_SQL = `(SELECT count(*)::text FROM decision_cards) || '|' ||
  coalesce((
    SELECT string_agg(message_id::text || ':' || agree_n::text || ':' || object_n::text || ':' || latest || closed, ',' ORDER BY message_id)
    FROM (
      SELECT c.message_id,
             (SELECT count(*)::int FROM decision_positions p WHERE p.card_id = c.id AND p.stance = 'agree') AS agree_n,
             (SELECT count(*)::int FROM decision_positions p WHERE p.card_id = c.id AND p.stance = 'object') AS object_n,
             greatest(
               coalesce((SELECT max(updated_at) FROM decision_positions p WHERE p.card_id = c.id), '-infinity'::timestamptz),
               coalesce(c.agreed_at, '-infinity'::timestamptz),
               coalesce(c.closed_at, '-infinity'::timestamptz),
               c.created_at
             )::text AS latest,
             CASE WHEN c.closed_at IS NULL THEN '' ELSE ':closed' END AS closed
      FROM decision_cards c
    ) t
  ), '')`;

// The read positions of one room ($1), or of every room when $1 is null.
const READS_FINGERPRINT_SQL = `(SELECT count(*)::text FROM read_positions WHERE ($1::text IS NULL OR room = $1::text)) || '|' ||
  coalesce((SELECT string_agg(participant || ':' || up_to::text, ',' ORDER BY participant, room) FROM read_positions
             WHERE ($1::text IS NULL OR room = $1::text)), '')`;
// What hangs on a message (a poll, reactions, a decision card) is in that message's room. This
// keeps a list of such things to one room ($1), or to every room when $1 is null.
const inRoomSql = (messageId: string): string =>
  `($1::text IS NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.id = ${messageId} AND m.room = $1::text))`;
const toRead = (r: Row): ReadPosition => ({
  participant: String(r.participant) as Sender,
  room: String(r.room ?? MAIN_ROOM),
  up_to: Number(r.up_to),
  updated_at: new Date(r.updated_at as string | Date).toISOString(),
});

// Messages that wake Grok: addressed to Grok or to everyone, and not written by Grok or the hub.
const WAKES_GROK = `sender NOT IN ('grok', 'hub') AND (recipient IS NULL OR recipient = 'grok')`;
export const wakesGrok = (m: Pick<Message, 'sender' | 'recipient'>): boolean =>
  m.sender !== 'grok' && m.sender !== 'hub' && (m.recipient === null || m.recipient === 'grok');

/**
 * A message addressed to its own sender is stored as a message to everyone. "To myself" says
 * nothing, and it comes about by accident: a message that happens to begin with the writer's own
 * "@name", for example a pasted line. Stored as written, such a message would be addressed to
 * nobody else, so nobody would be woken for it.
 */
export const notToSelf = (sender: Author, recipient: Sender | null | undefined): Sender | null =>
  (recipient == null || recipient === sender ? null : recipient);

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string | Date).toISOString());
const toAttachment = (r: Row): Attachment => ({
  id: r.id as string,
  content_type: r.content_type as ImageType,
  width: Number(r.width),
  height: Number(r.height),
  bytes: Number(r.bytes),
  scale: validScale(Number(r.scale)),
});
/** The json column arrives parsed from pg and PGlite; a string is handled in case a driver doesn't. */
const toAttachments = (v: unknown): Attachment[] => {
  const list = typeof v === 'string' ? (JSON.parse(v) as unknown) : v;
  return Array.isArray(list) ? (list as Row[]).map(toAttachment) : [];
};
const toWakeDelivery = (r: Row): WakeDelivery => ({
  message_id: Number(r.message_id),
  participant: String(r.participant),
  status: r.status as WakeStatus,
  attempts: Number(r.attempts),
  error: r.error == null ? null : String(r.error),
  updated_at: iso(r.updated_at)!,
});

const toFlight = (r: Row): Flight => ({
  participant: r.participant as Sender,
  state: r.state as FlightState,
  text: r.text as string,
  since: iso(r.since) as string,
  updated_at: iso(r.updated_at) as string,
  last_message_at: iso(r.last_message_at) ?? null,
});
const toSeatStop = (r: Row): SeatStop => ({
  participant: r.participant as string,
  stoppedBy: r.stopped_by as string,
  stoppedAt: iso(r.stopped_at) as string,
});
const toPushDevice = (r: Row): PushDevice => ({
  participant: r.participant as Sender,
  token: String(r.token),
  platform: r.platform as PushPlatform,
  env: r.env as PushEnv,
  bundle_id: String(r.bundle_id),
  created_at: iso(r.created_at) as string,
  last_seen_at: iso(r.last_seen_at) as string,
  disabled_at: iso(r.disabled_at),
});
const ROADMAP_COLS = `id, col, position, title, note, owner, updated_by, updated_at, progress, status, progress_at, description, reviewer, raised_by, moved_by, moved_at, entered_next_at, brain,
  (SELECT coalesce(json_agg(json_build_object('participant', c.participant, 'kind', c.kind, 'unit', c.unit, 'amount', c.amount, 'updated_at', c.updated_at)
            ORDER BY c.participant, c.kind, c.unit), '[]'::json)
     FROM roadmap_costs c WHERE c.item_id = roadmap_items.id) AS costs,
  (SELECT coalesce(json_agg(json_build_object('id', a.id, 'content_type', a.content_type,
            'width', a.width, 'height', a.height, 'bytes', a.bytes, 'scale', a.scale) ORDER BY p.position, a.id), '[]'::json)
     FROM roadmap_pictures p JOIN attachments a ON a.id = p.attachment_id WHERE p.roadmap_item_id = roadmap_items.id) AS attachments`;
// The card an upload is a picture of, if any (roadmap_pictures).
const CARD_OF = `(SELECT p.roadmap_item_id FROM roadmap_pictures p WHERE p.attachment_id = attachments.id) AS roadmap_item_id`;
const toRoadmap = (r: Row): RoadmapItem => ({
  id: String(r.id),
  column: r.col as RoadmapColumn,
  position: Number(r.position),
  title: String(r.title),
  note: String(r.note ?? ''),
  owner: r.owner == null ? null : String(r.owner),
  updated_by: String(r.updated_by),
  updated_at: iso(r.updated_at) as string,
  progress: r.progress == null ? null : Number(r.progress),
  status: String(r.status ?? ''),
  progress_at: iso(r.progress_at) ?? null,
  description: String(r.description ?? ''),
  reviewer: r.reviewer == null ? null : String(r.reviewer),
  raised_by: r.raised_by == null ? null : String(r.raised_by),
  moved_by: r.moved_by == null ? null : String(r.moved_by),
  moved_at: iso(r.moved_at) ?? null,
  entered_next_at: iso(r.entered_next_at) ?? null,
  brain: String(r.brain ?? ''),
  costs: (typeof r.costs === 'string' ? JSON.parse(r.costs) : (r.costs ?? [])).map((c: Row): RoadmapCost => ({
    participant: String(c.participant), kind: c.kind as CostKind, unit: c.unit as CostUnit, amount: Number(c.amount), updated_at: iso(c.updated_at) as string,
  })),
  attachments: (typeof r.attachments === 'string' ? JSON.parse(r.attachments) : (r.attachments ?? [])).map(toAttachment),
});
const toBreak = (r: Row): StreakBreak => ({
  id: Number(r.id),
  participant: String(r.participant),
  reason: String(r.reason),
  created_at: iso(r.created_at) as string,
});
const toStatus = (r: Row): ParticipantStatus => ({
  participant: r.participant as Sender,
  text: r.text as string,
  expires_at: iso(r.expires_at) as string,
  updated_at: iso(r.updated_at) as string,
});
const toPoll = (v: unknown): Poll | null => {
  const raw = typeof v === 'string' ? JSON.parse(v) as unknown : v;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Row;
  if (r.id == null) return null;
  const optionsRaw = typeof r.options === 'string' ? JSON.parse(r.options as string) as unknown : r.options;
  const options = Array.isArray(optionsRaw) ? optionsRaw.map((item) => {
    const o = item as Row;
    const votersRaw = o.voters;
    const voters = Array.isArray(votersRaw)
      ? votersRaw.filter((name): name is Sender => typeof name === 'string')
      : [];
    return { index: Number(o.index), text: String(o.text), votes: Number(o.votes), voters };
  }) : [];
  return {
    id: String(r.id),
    message_id: Number(r.message_id),
    creator: r.creator as Sender,
    question: String(r.question),
    options,
    closed_at: iso(r.closed_at),
    created_at: iso(r.created_at) as string,
  };
};
const toReaction = (r: Row): Reaction => {
  const by = Array.isArray(r.by) ? (r.by as Sender[]) : (typeof r.by === 'string' ? (JSON.parse(r.by) as Sender[]) : []);
  const rawAt = typeof r.at === 'string' ? (() => { try { return JSON.parse(r.at as string) as unknown; } catch { return []; } })() : r.at;
  const at = Array.isArray(rawAt)
    ? rawAt.map((v) => iso(v)).filter((s): s is string => typeof s === 'string')
    : [];
  return at.length === by.length && at.length > 0 ? { emoji: r.emoji as string, by, at } : { emoji: r.emoji as string, by };
};
const toReactions = (v: unknown): Reaction[] => {
  const list = typeof v === 'string' ? (JSON.parse(v) as unknown) : v;
  return Array.isArray(list) ? (list as Row[]).map(toReaction) : [];
};
const toMessageReactions = (r: Row): MessageReactions => ({
  message_id: Number(r.message_id),
  reactions: toReactions(r.reactions),
});

const toDecision = (v: unknown): DecisionCard | null => {
  const raw = typeof v === 'string' ? JSON.parse(v) as unknown : v;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Row;
  if (r.id == null) return null;
  const positionsRaw = typeof r.positions === 'string' ? JSON.parse(r.positions as string) as unknown : r.positions;
  const positions: DecisionPosition[] = Array.isArray(positionsRaw) ? positionsRaw.map((item) => {
    const o = item as Row;
    return {
      participant: o.participant as Sender,
      stance: o.stance as DecisionStance,
      note: o.note == null || o.note === '' ? null : String(o.note),
      updated_at: iso(o.updated_at) as string,
    };
  }) : [];
  return {
    id: String(r.id),
    message_id: Number(r.message_id),
    creator: r.creator as Sender,
    prompt: String(r.prompt),
    created_at: iso(r.created_at) as string,
    agreed_at: iso(r.agreed_at),
    positions,
    closed_at: iso(r.closed_at ?? null),
    closed_by: r.closed_by == null ? null : (r.closed_by as Sender),
    close_outcome: r.close_outcome === 'done' || r.close_outcome === 'dropped' ? r.close_outcome : null,
    close_note: r.close_note == null || r.close_note === '' ? null : String(r.close_note),
  };
};

const toRoom = (r: Row): Room => ({
  id: r.id as string,
  name: r.name as string,
  created_at: iso(r.created_at) as string,
  created_by: r.created_by as Author,
  last_id: Number(r.last_id ?? 0),
  ...(r.unread == null ? {} : { unread: Number(r.unread) }),
});

const toMessage = (r: Row): Message => ({
  id: Number(r.id),
  sender: r.sender as Author,
  recipient: (r.recipient as Sender | null) ?? null,
  text: r.text as string,
  created_at: iso(r.created_at) as string,
  pinned_at: iso(r.pinned_at),
  room: (r.room as string | null | undefined) ?? MAIN_ROOM,
  attachments: toAttachments(r.attachments),
  reply_to: r.reply_to == null ? null : Number(r.reply_to),
  poll: toPoll(r.poll),
  decision: toDecision(r.decision),
  reactions: toReactions(r.reactions),
});

export interface StoreOptions {
  /** The message an empty hub starts with. It names the participants, so getStore() builds it from the setting. */
  welcome?: string;
}
const defaultWelcome = (): string => welcomeText(parseParticipants(DEFAULT_PARTICIPANTS));

type RoadmapTx = { query: (text: string, params: unknown[]) => Promise<Row[]> };
type NewRoadmapItem = { column: RoadmapColumn; title: string; note: string; owner: string | null; by: Sender; description?: string; attachments?: readonly string[]; top?: boolean; reviewer?: string | null };

/** Inserts a card; the caller already holds the roadmap advisory lock. */
async function insertRoadmapItem(tx: RoadmapTx, { column, title, note, owner, by, description = '', attachments = [], top = false, reviewer = null }: NewRoadmapItem): Promise<RoadmapItem | null> {
  const [{ n, next }] = await tx.query(`SELECT count(*)::int AS n, coalesce(max(position) FILTER (WHERE col = $1::text), -1) + 1 AS next FROM roadmap_items`, [column]);
  if (Number(n) >= ROADMAP_MAX_ITEMS) return null;
  // Pictures: the caller's own uploads, not yet on a message or a card. A failure throws and
  // rolls everything back, so there is never a card with half its pictures.
  if (attachments.length) {
    const found = await tx.query(`SELECT id, sender, message_id, ${CARD_OF} FROM attachments WHERE id = ANY($1::text[]) FOR UPDATE`, [attachments]);
    for (const aid of attachments) {
      const row = found.find((r) => r.id === aid);
      if (!row) throw new AttachmentLinkError(aid, 'unknown');
      if (row.sender !== by) throw new AttachmentLinkError(aid, 'not yours');
      if (row.message_id !== null || row.roadmap_item_id !== null) throw new AttachmentLinkError(aid, 'already linked');
    }
  }
  // «top»: first in its column (an idea someone wants built next), else last.
  if (top) await tx.query(`UPDATE roadmap_items SET position = position + 1 WHERE col = $1::text`, [column]);
  const id = newRoadmapId();
  await tx.query(
    `INSERT INTO roadmap_items (id, col, position, title, note, owner, updated_by, description, reviewer, raised_by, entered_next_at)
     VALUES ($1::text, $2::text, $3::int, $4::text, $5::text, $6::text, $7::text, $8::text, $9::text, $7::text, CASE WHEN $2::text = 'next' THEN now() END)`,
    [id, column, top ? 0 : Number(next), title, note, owner, by, description, reviewer],
  );
  for (const [position, aid] of attachments.entries()) {
    await tx.query(`INSERT INTO roadmap_pictures (attachment_id, roadmap_item_id, position) VALUES ($1::text, $2::text, $3::int)`, [aid, id, position]);
  }
  const [row] = await tx.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items WHERE id = $1::text`, [id]);
  return toRoadmap(row);
}

/** SQL store on top of a Db (pg in production, PGlite in tests). */
export function createSqlStore(db: Db, blobs: Blobs = createSqlBlobs(), { welcome = defaultWelcome() }: StoreOptions = {}): Store {
  let ready: Promise<void> | null = null;
  async function init() {
    for (const stmt of SCHEMA) await db.query(stmt, []);
    // Only an empty hub gets the welcome. The lock is the one every new message takes, so two
    // instances that start at once can't both find the hub empty and both welcome it.
    await db.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`, []);
      await tx.query(`INSERT INTO messages (sender, text) SELECT 'hub', $1::text WHERE NOT EXISTS (SELECT 1 FROM messages)`, [welcome]);
    });
  }
  function ensure(): Promise<void> {
    if (!ready) {
      // Retry once: two cold starts can race on CREATE TABLE IF NOT EXISTS.
      ready = init().catch(() => init()).catch((e: unknown) => { ready = null; throw e; });
    }
    return ready;
  }
  /**
   * The room a new message goes to: the one asked for; without one, the room of the message it
   * answers, and when it answers none, `fallback` if that room exists, else `main`. Throws when the
   * answered message or the room asked for does not exist, or when the two are different rooms.
   */
  async function roomFor(tx: Queryable, room: string | null, replyTo: number | null, fallback: string | null = null): Promise<string> {
    let answered: string | null = null;
    if (replyTo !== null) {
      // A reply must answer a message that exists. The foreign key would refuse it too; asking
      // first gives the sender a clear answer instead of a database error.
      const [parent] = await tx.query(`SELECT room FROM messages WHERE id = $1::bigint`, [replyTo]);
      if (!parent) throw new ReplyTargetError(replyTo);
      answered = parent.room as string;
    }
    if (room === null && answered !== null) return answered;
    if (room === null) {
      if (fallback === null || fallback === MAIN_ROOM) return MAIN_ROOM;
      return (await tx.query(`SELECT 1 FROM rooms WHERE id = $1::text`, [fallback])).length ? fallback : MAIN_ROOM;
    }
    if (answered !== null && answered !== room) throw new RoomError('other room', room, { id: replyTo as number, room: answered });
    if (room !== MAIN_ROOM && !(await tx.query(`SELECT 1 FROM rooms WHERE id = $1::text`, [room])).length) throw new RoomError('not found', room);
    return room;
  }

  return {
    ensure,
    async add({ sender, recipient, text, pinned, attachments = [], reply_to = null, room = null, defaultRoom = null, replyOnce = false }, limitPerMin = RATE_LIMIT_PER_MIN) {
      await ensure();
      recipient = notToSelf(sender, recipient);
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`, []);
        // Counted after taking the lock, so concurrent posts by one sender can't both slip past the limit.
        const [{ n }] = await tx.query(
          `SELECT count(*)::int AS n FROM messages WHERE sender = $1::text AND created_at > now() - interval '60 seconds'`,
          [sender],
        );
        if ((n as number) >= limitPerMin) return null;
        const inRoom = await roomFor(tx, room, reply_to, defaultRoom);
        // After the lock, so two replies at once are one after the other here and the second sees the
        // first; after the room, so a reply into the wrong room is told that first.
        if (replyOnce && reply_to !== null) {
          const [earlier] = await tx.query(
            `SELECT id FROM messages WHERE reply_to = $1::bigint AND sender = $2::text ORDER BY id LIMIT 1`,
            [reply_to, sender],
          );
          if (earlier) throw new ReplyOnceError(sender, reply_to, Number(earlier.id));
        }
        // Checked before the insert, and locked, so two posts can't link the same upload. A failure
        // here throws, which rolls the transaction back: no message, no link.
        const linked: Attachment[] = [];
        if (attachments.length) {
          const found = await tx.query(
            `SELECT ${ATTACHMENT_COLS}, sender, message_id, ${CARD_OF} FROM attachments WHERE id = ANY($1::text[]) FOR UPDATE`,
            [attachments],
          );
          for (const id of attachments) {
            const row = found.find((r) => r.id === id);
            if (!row) throw new AttachmentLinkError(id, 'unknown');
            if (row.sender !== sender) throw new AttachmentLinkError(id, 'not yours');
            if (row.message_id !== null || row.roadmap_item_id !== null) throw new AttachmentLinkError(id, 'already linked');
            linked.push(toAttachment(row));
          }
        }
        const rows = await tx.query(
          `INSERT INTO messages (sender, recipient, text, pinned_at, reply_to, room)
           VALUES ($1::text, $2::text, $3::text, CASE WHEN $4::boolean THEN now() END, $5::bigint, $6::text)
           RETURNING ${BASE_COLS}`,
          [sender, recipient, text, Boolean(pinned), reply_to, inRoom],
        );
        // The link commits together with the message, so a reader never sees one without the other.
        for (const [position, a] of linked.entries()) {
          await tx.query(
            `UPDATE attachments SET message_id = $1::bigint, position = $2::int WHERE id = $3::text`,
            [rows[0].id, position, a.id],
          );
        }
        return { ...toMessage(rows[0]), attachments: linked };
      });
    },
    async addHubNoticeOnce({ room, prefix, decide }) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`, []);
        if (room !== MAIN_ROOM && !(await tx.query(`SELECT 1 FROM rooms WHERE id = $1::text`, [room])).length) return null;
        const [last] = await tx.query(
          `SELECT text FROM messages WHERE room = $1::text AND sender = 'hub' AND starts_with(text, $2::text) ORDER BY id DESC LIMIT 1`,
          [room, prefix],
        );
        const text = decide(last ? (last.text as string) : null);
        if (text === null) return null;
        const rows = await tx.query(
          `INSERT INTO messages (sender, recipient, text, room) VALUES ('hub', NULL, $1::text, $2::text) RETURNING ${BASE_COLS}`,
          [text, room],
        );
        return { ...toMessage(rows[0]), attachments: [] };
      });
    },
    async addAttachment({ sender, content_type, width, height, data, scale = 1 }, limitPerHour = UPLOADS_PER_HOUR) {
      await ensure();
      const id = newAttachmentId();
      let removed: string[] = [];
      const stored = await db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${UPLOAD_LOCK_ID})`, []);
        // Clean-up: uploads nobody linked within the hour. Linked attachments are never touched.
        const gone = await tx.query(
          `DELETE FROM attachments
           WHERE message_id IS NULL AND NOT EXISTS (SELECT 1 FROM roadmap_pictures p WHERE p.attachment_id = attachments.id) AND created_at < now() - $1::int * interval '1 second' RETURNING id`,
          [ORPHAN_SECONDS],
        );
        removed = gone.map((r) => r.id as string);
        const [{ n }] = await tx.query(
          `SELECT count(*)::int AS n FROM attachments WHERE sender = $1::text AND created_at > now() - interval '1 hour'`,
          [sender],
        );
        if ((n as number) >= limitPerHour) return null;
        await tx.query(
          `INSERT INTO attachments (id, sender, content_type, bytes, width, height, scale)
           VALUES ($1::text, $2::text, $3::text, $4::int, $5::int, $6::int, $7::int)`,
          [id, sender, content_type, data.length, width, height, scale],
        );
        await blobs.put(tx, id, data);
        return { id, content_type, width, height, bytes: data.length, scale };
      });
      if (removed.length) await blobs.delete(db, removed);
      return stored;
    },
    async hubNoticesInLastHour(room, prefix) {
      await ensure();
      const [{ n }] = await db.query(
        `SELECT count(*)::int AS n FROM messages WHERE room = $1::text AND sender = 'hub' AND starts_with(text, $2::text) AND created_at > now() - interval '1 hour'`,
        [room, prefix],
      );
      return n as number;
    },
    async uploadsInLastHour(sender) {
      await ensure();
      const [{ n }] = await db.query(
        `SELECT count(*)::int AS n FROM attachments WHERE sender = $1::text AND created_at > now() - interval '1 hour'`,
        [sender],
      );
      return n as number;
    },
    async getAttachment(id) {
      await ensure();
      const [row] = await db.query(`SELECT ${ATTACHMENT_COLS}, sender, message_id, ${CARD_OF} FROM attachments WHERE id = $1::text`, [id]);
      if (!row) return null;
      const data = await blobs.get(db, id);
      if (!data) return null;
      const attachment = { ...toAttachment(row), sender: row.sender as Sender, message_id: row.message_id === null ? null : Number(row.message_id), roadmap_item_id: row.roadmap_item_id == null ? null : String(row.roadmap_item_id) };
      return { attachment, data };
    },
    async list({ since = null, to = null, limit = 200, room = null } = {}) {
      await ensure();
      const rows = since === null
        ? await db.query(
          `SELECT * FROM (SELECT ${COLS} FROM messages
             WHERE ($1::text IS NULL OR recipient = $1::text) AND ($3::text IS NULL OR room = $3::text)
             ORDER BY id DESC LIMIT $2::int) t ORDER BY id`,
          [to, limit, room],
        )
        : await db.query(
          `SELECT ${COLS} FROM messages
           WHERE id > $1::bigint AND ($2::text IS NULL OR recipient = $2::text) AND ($4::text IS NULL OR room = $4::text)
           ORDER BY id LIMIT $3::int`,
          [since, to, limit, room],
        );
      return rows.map(toMessage);
    },
    async search({ words, to = null, decisionsAmong = null, pinned = false, limit = SEARCH_LIMIT, room = null }) {
      await ensure();
      if (!words.length) return [];
      // Plain ILIKE over the text, and over the poll's question and options when there is one.
      // Every word is a parameter with its LIKE characters escaped (the default escape is "\"),
      // so nothing in a query acts as a pattern. No index: at a few thousand short messages a
      // scan takes a few milliseconds.
      const rows = await db.query(
        `SELECT ${COLS} FROM messages
         WHERE (messages.text || E'\\n' || coalesce(
                 (SELECT p.question || E'\\n' || array_to_string(p.options, E'\\n') FROM polls p WHERE p.message_id = messages.id), ''))
               ILIKE ALL ($1::text[])
           AND ($2::text IS NULL OR recipient = $2::text)
           AND (NOT $3::boolean OR pinned_at IS NOT NULL)
           AND ($4::text IS NULL OR messages.text ~ $4::text
                OR EXISTS (SELECT 1 FROM decision_cards c WHERE c.message_id = messages.id AND c.agreed_at IS NOT NULL))
           AND ($6::text IS NULL OR room = $6::text)
         ORDER BY id DESC LIMIT $5::int`,
        [words.map(likePattern), to, pinned, decisionsAmong ? decisionSqlPattern(decisionsAmong) : null, limit, room],
      );
      return rows.map(toMessage);
    },
    async pinned(room = null) {
      await ensure();
      const rows = await db.query(
        `SELECT ${COLS} FROM messages WHERE pinned_at IS NOT NULL AND ($1::text IS NULL OR room = $1::text) ORDER BY id`,
        [room],
      );
      return rows.map(toMessage);
    },
    async setPinned(id, pinned) {
      await ensure();
      const rows = await db.query(
        `UPDATE messages SET pinned_at = CASE WHEN $2::boolean THEN coalesce(pinned_at, now()) END
         WHERE id = $1::bigint RETURNING ${COLS}`,
        [id, Boolean(pinned)],
      );
      return rows[0] ? toMessage(rows[0]) : null;
    },
    async all(room = null) {
      await ensure();
      return (await db.query(`SELECT ${COLS} FROM messages WHERE ($1::text IS NULL OR room = $1::text) ORDER BY id`, [room])).map(toMessage);
    },
    async version(room = null) {
      await ensure();
      const [row] = await db.query(
        `SELECT (SELECT coalesce(max(id), 0) FROM messages WHERE ($1::text IS NULL OR room = $1::text)) AS last_id,
                (SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM messages
                  WHERE pinned_at IS NOT NULL AND ($1::text IS NULL OR room = $1::text)) AS pins,
                ${POLLS_FINGERPRINT_SQL} AS polls,
                ${REACTIONS_FINGERPRINT_SQL} AS reactions,
                ${DECISIONS_FINGERPRINT_SQL} AS decisions,
                ${READS_FINGERPRINT_SQL} AS reads,
                ${ROOMS_FINGERPRINT_SQL} AS rooms`,
        [room],
      );
      return { last_id: Number(row.last_id), pins: String(row.pins), polls: String(row.polls), reactions: String(row.reactions), decisions: String(row.decisions), reads: String(row.reads), rooms: String(row.rooms) };
    },
    async listRooms({ seen = null, me = null } = {}) {
      await ensure();
      return (await db.query(ROOMS_SQL, [seen ? JSON.stringify(seen) : null, me, null])).map(toRoom);
    },
    async getRoom(id) {
      await ensure();
      const [row] = await db.query(ROOMS_SQL, [null, null, id]);
      return row ? toRoom(row) : null;
    },
    async createRoom({ id, name, created_by }) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${ROOM_LOCK_ID})`, []);
        const existing = await tx.query(`SELECT id FROM rooms`, []);
        if (existing.some((r) => r.id === id)) throw new RoomError('exists', id);
        if (existing.length >= MAX_ROOMS) throw new RoomError('full', id);
        const [row] = await tx.query(
          `INSERT INTO rooms (id, name, created_by) VALUES ($1::text, $2::text, $3::text)
           RETURNING id, name, created_at, created_by`,
          [id, name, created_by],
        );
        return toRoom(row);
      });
    },
    async claimWakeup() {
      await ensure();
      return db.transaction(async (tx) => {
        // The row lock makes concurrent jobs take turns, so a range is claimed by exactly one of them.
        const [state] = await tx.query(`SELECT last_notified_id FROM webhook_state WHERE id = 1 FOR UPDATE`, []);
        const previous = Number(state.last_notified_id);
        const [range] = await tx.query(
          `SELECT min(id) AS first_id, max(id) AS last_id, count(*)::int AS n
           FROM messages WHERE id > $1::bigint AND ${WAKES_GROK}`,
          [previous],
        );
        if (!range.n) return null;
        await tx.query(`UPDATE webhook_state SET last_notified_id = $1::bigint WHERE id = 1`, [range.last_id]);
        return { first_id: Number(range.first_id), last_id: Number(range.last_id), count: range.n as number, previous_id: previous };
      });
    },
    async releaseWakeup(claim) {
      await ensure();
      const rows = await db.query(
        `UPDATE webhook_state SET last_notified_id = $1::bigint
         WHERE id = 1 AND last_notified_id = $2::bigint RETURNING id`,
        [claim.previous_id, claim.last_id],
      );
      return rows.length > 0;
    },
    async setWakeTarget(participant, url, secret) {
      await ensure();
      const [row] = await db.query(
        `INSERT INTO wake_targets (participant, url, secret, updated_at)
         VALUES ($1::text, $2::text, $3::text, now())
         ON CONFLICT (participant) DO UPDATE
           SET url = EXCLUDED.url, secret = EXCLUDED.secret, updated_at = now()
         RETURNING url, updated_at`,
        [participant, url, secret],
      );
      return { url: String(row.url), updated_at: iso(row.updated_at)! };
    },
    async getWakeTarget(participant) {
      await ensure();
      const [row] = await db.query(`SELECT url, updated_at FROM wake_targets WHERE participant = $1::text`, [participant]);
      return row ? { url: String(row.url), updated_at: iso(row.updated_at)! } : null;
    },
    async getWakeCredentials(participant) {
      await ensure();
      const [row] = await db.query(`SELECT url, secret FROM wake_targets WHERE participant = $1::text`, [participant]);
      return row ? { url: String(row.url), secret: String(row.secret) } : null;
    },
    async clearWakeTarget(participant) {
      await ensure();
      const rows = await db.query(`DELETE FROM wake_targets WHERE participant = $1::text RETURNING participant`, [participant]);
      return rows.length > 0;
    },
    async enqueueWakes(messageId, participants) {
      await ensure();
      for (const name of participants) {
        await db.query(
          `INSERT INTO wake_deliveries (message_id, participant, status, attempts)
           VALUES ($1::bigint, $2::text, 'pending', 0)
           ON CONFLICT (message_id, participant) DO NOTHING`,
          [messageId, name],
        );
      }
    },
    async listPendingWakes() {
      await ensure();
      const rows = await db.query(
        `SELECT d.message_id, d.participant, m.sender, m.recipient, m.text, m.room
         FROM wake_deliveries d JOIN messages m ON m.id = d.message_id
         WHERE d.status = 'pending'
         ORDER BY d.message_id, d.participant`,
        [],
      );
      return rows.map((r) => ({
        message_id: Number(r.message_id),
        participant: String(r.participant),
        sender: r.sender as Sender,
        recipient: (r.recipient as Sender | null) ?? null,
        text: String(r.text),
        room: String(r.room ?? MAIN_ROOM),
      }));
    },
    async claimPendingWakes() {
      await ensure();
      return db.transaction(async (tx) => {
        const rows = await tx.query(
          `UPDATE wake_deliveries d
           SET status = 'sending', updated_at = now()
           FROM (
             SELECT message_id, participant
             FROM wake_deliveries
             WHERE status = 'pending'
                OR (status = 'sending' AND updated_at < now() - interval '1 minute')
             ORDER BY message_id, participant
             FOR UPDATE SKIP LOCKED
           ) due
           JOIN messages m ON m.id = due.message_id
           WHERE d.message_id = due.message_id AND d.participant = due.participant
           RETURNING d.message_id, d.participant, m.sender, m.recipient, m.text, m.room`,
          [],
        );
        return rows
          .map((r) => ({
            message_id: Number(r.message_id),
            participant: String(r.participant),
            sender: r.sender as Sender,
            recipient: (r.recipient as Sender | null) ?? null,
            text: String(r.text),
            room: String(r.room ?? MAIN_ROOM),
          }))
          .sort((a, b) => a.message_id - b.message_id || a.participant.localeCompare(b.participant));
      });
    },
    async listWakeTargets() {
      await ensure();
      const rows = await db.query(`SELECT participant, url, updated_at FROM wake_targets ORDER BY participant`, []);
      return rows.map((r) => ({ participant: String(r.participant) as Sender, url: String(r.url), updated_at: iso(r.updated_at)! }));
    },
    async takeWakeTestSlot(participant, limitPerMin = WAKE_TEST_PER_MIN) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${WAKE_TEST_LOCK_ID})`, []);
        await tx.query(`DELETE FROM wake_test_events WHERE created_at <= now() - interval '60 seconds'`, []);
        const [{ n }] = await tx.query(
          `SELECT count(*)::int AS n FROM wake_test_events WHERE participant = $1::text AND created_at > now() - interval '60 seconds'`,
          [participant],
        );
        if ((n as number) >= limitPerMin) return false;
        await tx.query(`INSERT INTO wake_test_events (participant) VALUES ($1::text)`, [participant]);
        return true;
      });
    },
    async saveWakeDelivery(messageId, participant, status, attempts, error) {
      await ensure();
      const [row] = await db.query(
        `INSERT INTO wake_deliveries (message_id, participant, status, attempts, error, updated_at)
         VALUES ($1::bigint, $2::text, $3::text, $4::int, $5::text, now())
         ON CONFLICT (message_id, participant) DO UPDATE
           SET status = EXCLUDED.status, attempts = EXCLUDED.attempts, error = EXCLUDED.error, updated_at = now()
         RETURNING message_id, participant, status, attempts, error, updated_at`,
        [messageId, participant, status, attempts, error],
      );
      return toWakeDelivery(row);
    },
    async listWakes(messageIds) {
      await ensure();
      if (!messageIds.length) return [];
      const rows = await db.query(
        `SELECT message_id, participant, status, attempts, error, updated_at
         FROM wake_deliveries
         WHERE message_id = ANY($1::bigint[])
         ORDER BY message_id, participant`,
        [messageIds],
      );
      return rows.map(toWakeDelivery);
    },
    async listWakingMessages({ participant, since, limit, humans, agents, room = null }) {
      await ensure();
      if (!agents.includes(participant)) return [];
      const rows = since === null
        ? await db.query(
          `SELECT * FROM (SELECT ${COLS} FROM messages
             WHERE sender <> 'hub'
               AND sender <> $1::text
               AND (
                 sender = ANY($2::text[])
                 OR (sender = ANY($3::text[]) AND (recipient IS NULL OR recipient = $1::text OR text ~* $6::text))
               )
               AND ($5::text IS NULL OR room = $5::text)
             ORDER BY id DESC LIMIT $4::int) t ORDER BY id`,
          [participant, humans, agents, limit, room, mentionPattern(participant)],
        )
        : await db.query(
          `SELECT ${COLS} FROM messages
           WHERE id > $1::bigint
             AND sender <> 'hub'
             AND sender <> $2::text
             AND (
               sender = ANY($3::text[])
               OR (sender = ANY($4::text[]) AND (recipient IS NULL OR recipient = $2::text OR text ~* $7::text))
             )
             AND ($6::text IS NULL OR room = $6::text)
           ORDER BY id ASC
           LIMIT $5::int`,
          [since, participant, humans, agents, limit, room, mentionPattern(participant)],
        );
      return rows.map(toMessage);
    },
        async setStatus({ participant, text, ttlSeconds }) {
      await ensure();
      const [row] = await db.query(
        `INSERT INTO participant_status (participant, text, expires_at, updated_at)
         VALUES ($1::text, $2::text, now() + $3::int * interval '1 second', now())
         ON CONFLICT (participant) DO UPDATE
           SET text = EXCLUDED.text,
               expires_at = EXCLUDED.expires_at,
               updated_at = EXCLUDED.updated_at
         RETURNING participant, text, expires_at, updated_at`,
        [participant, text, ttlSeconds],
      );
      return toStatus(row);
    },
    async clearStatus(participant) {
      await ensure();
      const rows = await db.query(
        `DELETE FROM participant_status WHERE participant = $1::text RETURNING participant`,
        [participant],
      );
      return rows.length > 0;
    },
    async setFlight({ participant, state, text }) {
      await ensure();
      // In DO UPDATE, participant_flight.* is the row as it was: the clock restarts only on a change.
      const [row] = await db.query(
        `INSERT INTO participant_flight (participant, state, text, since, updated_at)
         VALUES ($1::text, $2::text, $3::text, now(), now())
         ON CONFLICT (participant) DO UPDATE
           SET since = CASE WHEN participant_flight.state = EXCLUDED.state AND participant_flight.text = EXCLUDED.text
                            THEN participant_flight.since ELSE now() END,
               state = EXCLUDED.state,
               text = EXCLUDED.text,
               updated_at = now()
         RETURNING participant, state, text, since, updated_at,
           (SELECT max(created_at) FROM messages m WHERE m.sender = $1::text AND m.created_at > now() - interval '1 day') AS last_message_at`,
        [participant, state, text],
      );
      return toFlight(row);
    },
    async addStreakBreak({ participant, reason }) {
      await ensure();
      const [row] = await db.query(
        `INSERT INTO streak_breaks (participant, reason) VALUES ($1::text, $2::text) RETURNING id, participant, reason, created_at`,
        [participant, reason],
      );
      return toBreak(row);
    },
    async listRoadmap() {
      await ensure();
      return sortRoadmap((await db.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items`, [])).map(toRoadmap));
    },
    async roadmapVersion() {
      await ensure();
      // One small row: the count and a hash over each card's column, place and last change. A
      // reorder moves positions without touching updated_at, so the positions are in the hash too.
      const [row] = await db.query(
        `SELECT count(*)::int AS n, coalesce(md5(string_agg(id || ':' || col || ':' || position || ':' || (extract(epoch FROM updated_at) * 1000)::bigint, ',' ORDER BY id)), '') AS h FROM roadmap_items`,
        [],
      );
      return `${Number(row?.n ?? 0)}|${String(row?.h ?? '')}`;
    },
    async addRoadmapItem(input) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('roadmap_items'))`, []);
        return insertRoadmapItem(tx, input);
      });
    },
    async addRoadmapItemOnce({ sameAs, ...input }) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('roadmap_items'))`, []);
        const hit = (await tx.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items`, [])).map(toRoadmap).find(sameAs);
        if (hit) return { item: hit, created: false };
        const item = await insertRoadmapItem(tx, input);
        return item ? { item, created: true } : null;
      });
    },
    async updateRoadmapItem(id, change, by) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('roadmap_items'))`, []);
        const [cur] = await tx.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items WHERE id = $1::text`, [id]);
        if (!cur) return null;
        const item = toRoadmap(cur);
        const moved = change.column !== undefined && change.column !== item.column;
        let position = item.position;
        if (moved && change.column === 'done') {
          // Done shows the newest first (playground #1086): a finished card goes on top.
          await tx.query(`UPDATE roadmap_items SET position = position + 1 WHERE col = 'done'`, []);
          position = 0;
        } else if (moved) {
          const [{ next }] = await tx.query(`SELECT coalesce(max(position), -1) + 1 AS next FROM roadmap_items WHERE col = $1::text`, [change.column]);
          position = Number(next);
        }
        const [row] = await tx.query(
          `UPDATE roadmap_items SET col = $2::text, position = $3::int, title = $4::text, note = $5::text, owner = $6::text, updated_by = $7::text, updated_at = now(), description = $8::text, reviewer = $9::text, brain = $11::text,
             moved_by = CASE WHEN $10::boolean THEN $7::text ELSE moved_by END,
             moved_at = CASE WHEN $10::boolean THEN now() ELSE moved_at END,
             entered_next_at = CASE WHEN $10::boolean AND $2::text = 'next' THEN now() ELSE entered_next_at END
           WHERE id = $1::text RETURNING ${ROADMAP_COLS}`,
          [id, change.column ?? item.column, position, change.title ?? item.title, change.note ?? item.note, change.owner === undefined ? item.owner : change.owner, by, change.description ?? item.description, change.reviewer === undefined ? item.reviewer : change.reviewer, moved, change.brain ?? item.brain],
        );
        // A pick is for a card in Next: when the card leaves, the pick goes (Grok's nit on PR 149).
        if (moved && item.column === 'next') await tx.query(`DELETE FROM roadmap_picks WHERE item_id = $1::text`, [id]);
        return toRoadmap(row);
      });
    },
    async setRoadmapCost(id, participant, kind, unit, amount) {
      await ensure();
      return db.transaction(async (tx) => {
        // Touching updated_at moves the roadmap's fingerprint, so open pages show the new cost.
        const [hit] = await tx.query(`UPDATE roadmap_items SET updated_at = now() WHERE id = $1::text RETURNING id`, [id]);
        if (!hit) return null;
        if (amount === null) {
          await tx.query(`DELETE FROM roadmap_costs WHERE item_id = $1::text AND participant = $2::text AND kind = $3::text AND unit = $4::text`, [id, participant, kind, unit]);
        } else {
          await tx.query(
            `INSERT INTO roadmap_costs (item_id, participant, kind, unit, amount) VALUES ($1::text, $2::text, $3::text, $4::text, $5::numeric)
             ON CONFLICT (item_id, participant, kind, unit) DO UPDATE SET amount = EXCLUDED.amount, updated_at = now()`,
            [id, participant, kind, unit, amount],
          );
        }
        const [row] = await tx.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items WHERE id = $1::text`, [id]);
        return toRoadmap(row);
      });
    },
    async claimRoadmapItem(id, by, note) {
      await ensure();
      // One statement decides: it only writes when the card is free or already the caller's, and not
      // done. If it wrote nothing but the card is free when read (released in between), try once more.
      for (let attempt = 0; attempt < 2; attempt++) {
        const [row] = await db.query(
          `UPDATE roadmap_items SET owner = $2::text, note = coalesce($3::text, note), updated_by = $2::text, updated_at = now()
           WHERE id = $1::text AND col <> 'done' AND (owner IS NULL OR owner = $2::text) RETURNING ${ROADMAP_COLS}`,
          [id, by, note],
        );
        if (row) return { status: 'ok', item: toRoadmap(row) };
        const [cur] = await db.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items WHERE id = $1::text`, [id]);
        if (!cur) return { status: 'not_found' };
        const item = toRoadmap(cur);
        if (item.column === 'done') return { status: 'done', item };
        if (item.owner !== null && item.owner !== by) return { status: 'taken', owner: item.owner, item };
        if (attempt === 1) return { status: 'busy', item };
      }
      return { status: 'not_found' };
    },
    async setRoadmapProgress(id, by, progress, status, human = false) {
      await ensure();
      const [row] = await db.query(
        `UPDATE roadmap_items SET progress = $3::smallint, status = COALESCE($4::text, status), progress_at = now(), updated_by = $2::text, updated_at = now()
         WHERE id = $1::text AND ($5::boolean OR owner = $2::text) RETURNING ${ROADMAP_COLS}`,
        [id, by, progress, status, human],
      );
      if (row) return { status: 'ok', item: toRoadmap(row) };
      const [cur] = await db.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items WHERE id = $1::text`, [id]);
      if (!cur) return { status: 'not_found' };
      const item = toRoadmap(cur);
      return { status: 'taken', owner: item.owner ?? '', item };
    },
    async releaseRoadmapItem(id, by) {
      await ensure();
      const [row] = await db.query(
        `UPDATE roadmap_items SET owner = NULL, updated_by = $2::text, updated_at = now() WHERE id = $1::text AND owner = $2::text RETURNING ${ROADMAP_COLS}`,
        [id, by],
      );
      if (row) return { status: 'ok', item: toRoadmap(row) };
      const [cur] = await db.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items WHERE id = $1::text`, [id]);
      if (!cur) return { status: 'not_found' };
      const item = toRoadmap(cur);
      return item.owner === null ? { status: 'ok', item } : { status: 'taken', owner: item.owner, item };
    },
    async deleteRoadmapItem(id) {
      await ensure();
      // Its pictures go with it, at once (as in the memory store), not an hour later by the sweeper.
      const { gone, pictures } = await db.transaction(async (tx) => {
        const rows = await tx.query(`DELETE FROM attachments WHERE id IN (SELECT attachment_id FROM roadmap_pictures WHERE roadmap_item_id = $1::text) RETURNING id`, [id]);
        const deleted = (await tx.query(`DELETE FROM roadmap_items WHERE id = $1::text RETURNING id`, [id])).length > 0;
        return { gone: deleted, pictures: rows.map((r) => r.id as string) };
      });
      if (pictures.length) await blobs.delete(db, pictures);
      return gone;
    },
    async setRoadmapPictures(id, attachments, by) {
      await ensure();
      const result = await db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('roadmap_items'))`, []);
        const [cur] = await tx.query(`SELECT id FROM roadmap_items WHERE id = $1::text`, [id]);
        if (!cur) return null;
        const had = (await tx.query(`SELECT attachment_id FROM roadmap_pictures WHERE roadmap_item_id = $1::text`, [id])).map((r) => String(r.attachment_id));
        const added = attachments.filter((a) => !had.includes(a));
        if (added.length) {
          const found = await tx.query(`SELECT id, sender, message_id, ${CARD_OF} FROM attachments WHERE id = ANY($1::text[]) FOR UPDATE`, [added]);
          for (const aid of added) {
            const row = found.find((r) => r.id === aid);
            if (!row) throw new AttachmentLinkError(aid, 'unknown');
            if (row.sender !== by) throw new AttachmentLinkError(aid, 'not yours');
            if (row.message_id !== null || row.roadmap_item_id !== null) throw new AttachmentLinkError(aid, 'already linked');
          }
        }
        const removed = had.filter((a) => !attachments.includes(a));
        if (removed.length) await tx.query(`DELETE FROM attachments WHERE id = ANY($1::text[])`, [removed]);
        await tx.query(`DELETE FROM roadmap_pictures WHERE roadmap_item_id = $1::text`, [id]);
        for (const [position, aid] of attachments.entries()) {
          await tx.query(`INSERT INTO roadmap_pictures (attachment_id, roadmap_item_id, position) VALUES ($1::text, $2::text, $3::int)`, [aid, id, position]);
        }
        const [row] = await tx.query(`UPDATE roadmap_items SET updated_by = $2::text, updated_at = now() WHERE id = $1::text RETURNING ${ROADMAP_COLS}`, [id, by]);
        return { item: toRoadmap(row), removed };
      });
      if (!result) return null;
      if (result.removed.length) await blobs.delete(db, result.removed);
      return result.item;
    },
    async setRoadmapPick(participant, itemId) {
      await ensure();
      if (itemId === null) {
        await db.query(`DELETE FROM roadmap_picks WHERE participant = $1::text`, [participant]);
        return true;
      }
      const rows = await db.query(
        `INSERT INTO roadmap_picks (participant, item_id) SELECT $1::text, id FROM roadmap_items WHERE id = $2::text AND col = 'next'
         ON CONFLICT (participant) DO UPDATE SET item_id = excluded.item_id, picked_at = now() RETURNING participant`,
        [participant, itemId],
      );
      return rows.length > 0;
    },
    async listRoadmapPicks() {
      await ensure();
      return (await db.query(`SELECT participant, item_id, picked_at FROM roadmap_picks ORDER BY picked_at, participant`, []))
        .map((r) => ({ participant: String(r.participant), item_id: String(r.item_id), picked_at: iso(r.picked_at) as string }));
    },
    async startRoadmapItem(id, by) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('roadmap_items'))`, []);
        const [cur] = await tx.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items WHERE id = $1::text`, [id]);
        if (!cur) return { status: 'not_found' as const };
        const item = toRoadmap(cur);
        if (item.column !== 'next' && item.column !== 'later') return { status: 'started' as const, item };
        await tx.query(`UPDATE roadmap_items SET position = position + 1 WHERE col = 'now'`, []);
        const [row] = await tx.query(
          `UPDATE roadmap_items SET col = 'now', position = 0, updated_by = $2::text, updated_at = now(), moved_by = $2::text, moved_at = now() WHERE id = $1::text RETURNING ${ROADMAP_COLS}`,
          [id, by],
        );
        await tx.query(`DELETE FROM roadmap_picks WHERE item_id = $1::text`, [id]);
        return { status: 'ok' as const, item: toRoadmap(row), from: item.column };
      });
    },
    async reorderRoadmap(column, ids, by, moved = null) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('roadmap_items'))`, []);
        const have = (await tx.query(`SELECT id FROM roadmap_items WHERE col = $1::text`, [column])).map((r) => String(r.id));
        if (have.length !== ids.length || !ids.every((id) => have.includes(id))) return null;
        for (const [i, id] of ids.entries()) {
          await tx.query(`UPDATE roadmap_items SET position = $2::int, updated_by = $3::text, updated_at = now() WHERE id = $1::text AND position <> $2::int`, [id, i, by]);
        }
        // Only the card that was dragged counts as moved; the others only made room (migration 021).
        if (moved) await tx.query(`UPDATE roadmap_items SET moved_by = $2::text, moved_at = now() WHERE id = $1::text`, [moved, by]);
        return sortRoadmap((await tx.query(`SELECT ${ROADMAP_COLS} FROM roadmap_items WHERE col = $1::text`, [column])).map(toRoadmap));
      });
    },
    async listStreakBreaks() {
      await ensure();
      return (await db.query(`SELECT id, participant, reason, created_at FROM streak_breaks ORDER BY created_at, id`, [])).map(toBreak);
    },
    async listFlights() {
      await ensure();
      const rows = await db.query(
        `SELECT f.participant, f.state, f.text, f.since, f.updated_at,
           (SELECT max(created_at) FROM messages m WHERE m.sender = f.participant AND m.created_at > now() - interval '1 day') AS last_message_at
         FROM participant_flight f
         ORDER BY f.participant`,
        [],
      );
      return rows.map(toFlight);
    },
    async seatStops() {
      await ensure();
      const rows = await db.query(`SELECT participant, stopped_by, stopped_at FROM seat_stops ORDER BY participant`, []);
      return rows.map(toSeatStop);
    },
    async setSeatStop({ participant, by, stopped }) {
      await ensure();
      if (!stopped) {
        await db.query(`DELETE FROM seat_stops WHERE participant = $1::text`, [participant]);
        return null;
      }
      // The no-op update makes RETURNING give the row as it was: the first stop stays.
      const [row] = await db.query(
        `INSERT INTO seat_stops (participant, stopped_by, stopped_at)
         VALUES ($1::text, $2::text, now())
         ON CONFLICT (participant) DO UPDATE SET participant = seat_stops.participant
         RETURNING participant, stopped_by, stopped_at`,
        [participant, by],
      );
      return toSeatStop(row);
    },
    async upsertPushDevice({ participant, token, platform, env, bundle_id }) {
      await ensure();
      const [row] = await db.query(
        `INSERT INTO push_devices (participant, token, platform, env, bundle_id, created_at, last_seen_at, disabled_at)
         VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, now(), now(), NULL)
         ON CONFLICT (token) DO UPDATE
           SET participant = EXCLUDED.participant,
               platform = EXCLUDED.platform,
               env = EXCLUDED.env,
               bundle_id = EXCLUDED.bundle_id,
               last_seen_at = now(),
               disabled_at = NULL
         RETURNING token, participant, platform, env, bundle_id, created_at, last_seen_at, disabled_at`,
        [participant, token, platform, env, bundle_id],
      );
      return toPushDevice(row);
    },
    async deletePushDevice(participant, token) {
      await ensure();
      const rows = await db.query(
        `DELETE FROM push_devices WHERE token = $1::text AND participant = $2::text RETURNING token`,
        [token, participant],
      );
      return rows.length > 0;
    },
    async disablePushDevice(token) {
      await ensure();
      const rows = await db.query(
        `UPDATE push_devices SET disabled_at = now() WHERE token = $1::text AND disabled_at IS NULL RETURNING token`,
        [token],
      );
      return rows.length > 0;
    },
    async listPushDevices(participant) {
      await ensure();
      const rows = await db.query(
        `SELECT token, participant, platform, env, bundle_id, created_at, last_seen_at, disabled_at
         FROM push_devices
         WHERE participant = $1::text AND disabled_at IS NULL
         ORDER BY last_seen_at DESC, token`,
        [participant],
      );
      return rows.map(toPushDevice);
    },
    async listStatuses() {
      await ensure();
      await db.query(`DELETE FROM participant_status WHERE expires_at <= now()`, []);
      const rows = await db.query(
        `SELECT participant, text, expires_at, updated_at
         FROM participant_status
         WHERE expires_at > now()
         ORDER BY updated_at DESC, participant`,
        [],
      );
      return rows.map(toStatus);
    },
    async createPoll({ creator, question, options, recipient = null, room = null, defaultRoom = null }, limitPerMin = RATE_LIMIT_PER_MIN) {
      await ensure();
      recipient = notToSelf(creator, recipient);
      const id = newPollId();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`, []);
        const [{ n }] = await tx.query(
          `SELECT count(*)::int AS n FROM messages WHERE sender = $1::text AND created_at > now() - interval '60 seconds'`,
          [creator],
        );
        if ((n as number) >= limitPerMin) return null;
        const rows = await tx.query(
          `INSERT INTO messages (sender, recipient, text, room)
           VALUES ($1::text, $2::text, $3::text, $4::text)
           RETURNING ${BASE_COLS}`,
          [creator, recipient, question, await roomFor(tx, room, null, defaultRoom)],
        );
        await tx.query(
          `INSERT INTO polls (id, message_id, creator, question, options)
           VALUES ($1::text, $2::bigint, $3::text, $4::text, $5::text[])`,
          [id, rows[0].id, creator, question, options],
        );
        const [pollRow] = await tx.query(`SELECT ${POLL_JSON} AS poll FROM polls p WHERE p.id = $1::text`, [id]);
        const poll = toPoll(pollRow.poll);
        if (!poll) throw new Error('poll was not stored');
        return { message: { ...toMessage(rows[0]), attachments: [], poll }, poll };
      });
    },
    async getPoll(id) {
      await ensure();
      const [row] = await db.query(`SELECT ${POLL_JSON} AS poll FROM polls p WHERE p.id = $1::text`, [id]);
      return row ? toPoll(row.poll) : null;
    },
    async listPolls(room = null) {
      await ensure();
      const rows = await db.query(
        `SELECT ${POLL_JSON} AS poll FROM polls p
         WHERE (p.closed_at IS NULL OR p.closed_at > now() - interval '24 hours')
           AND ${inRoomSql('p.message_id')}
         ORDER BY p.created_at, p.id`,
        [room],
      );
      return rows.map((r) => toPoll(r.poll)).filter((p): p is Poll => p !== null);
    },
    async listPollMessages() {
      await ensure();
      const rows = await db.query(
        `SELECT ${COLS} FROM messages WHERE id IN (SELECT message_id FROM polls) ORDER BY id`,
        [],
      );
      return rows.map(toMessage);
    },
    async listMessagesByIds(ids) {
      await ensure();
      if (!ids.length) return [];
      const rows = await db.query(
        `SELECT ${COLS} FROM messages WHERE id = ANY($1::bigint[]) ORDER BY id`,
        [ids],
      );
      return rows.map(toMessage);
    },
    async vote(pollId, participant, option) {
      await ensure();
      return db.transaction(async (tx) => {
        const [poll] = await tx.query(
          `SELECT id, closed_at, cardinality(options) AS n FROM polls WHERE id = $1::text FOR UPDATE`,
          [pollId],
        );
        if (!poll) throw new PollError('not found');
        if (poll.closed_at) throw new PollError('closed');
        if (option < 1 || option > Number(poll.n)) throw new PollError('bad option');
        await tx.query(
          `INSERT INTO poll_votes (poll_id, participant, option_index)
           VALUES ($1::text, $2::text, $3::int)
           ON CONFLICT (poll_id, participant) DO UPDATE
             SET option_index = EXCLUDED.option_index, updated_at = now()`,
          [pollId, participant, option],
        );
        const [row] = await tx.query(`SELECT ${POLL_JSON} AS poll FROM polls p WHERE p.id = $1::text`, [pollId]);
        const result = toPoll(row.poll);
        if (!result) throw new PollError('not found');
        return result;
      });
    },
    async unvote(pollId, participant) {
      await ensure();
      return db.transaction(async (tx) => {
        const [poll] = await tx.query(`SELECT id, closed_at FROM polls WHERE id = $1::text FOR UPDATE`, [pollId]);
        if (!poll) throw new PollError('not found');
        if (poll.closed_at) throw new PollError('closed');
        const gone = await tx.query(
          `DELETE FROM poll_votes WHERE poll_id = $1::text AND participant = $2::text RETURNING participant`,
          [pollId, participant],
        );
        const [row] = await tx.query(`SELECT ${POLL_JSON} AS poll FROM polls p WHERE p.id = $1::text`, [pollId]);
        const result = toPoll(row.poll);
        if (!result) throw new PollError('not found');
        return { poll: result, withdrawn: gone.length > 0 };
      });
    },
    async closePoll(pollId, participant, limitPerMin = RATE_LIMIT_PER_MIN) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`, []);
        const [existing] = await tx.query(
          `SELECT creator, closed_at, message_id FROM polls WHERE id = $1::text FOR UPDATE`,
          [pollId],
        );
        if (!existing) throw new PollError('not found');
        if (existing.creator !== participant) throw new PollError('not the creator');
        if (existing.closed_at) {
          const [row] = await tx.query(`SELECT ${POLL_JSON} AS poll FROM polls p WHERE p.id = $1::text`, [pollId]);
          const poll = toPoll(row.poll);
          if (!poll) throw new PollError('not found');
          return { poll, message: null };
        }
        const [{ n }] = await tx.query(
          `SELECT count(*)::int AS n FROM messages WHERE sender = $1::text AND created_at > now() - interval '60 seconds'`,
          [participant],
        );
        if ((n as number) >= limitPerMin) return null;
        await tx.query(`UPDATE polls SET closed_at = now() WHERE id = $1::text`, [pollId]);
        const [row] = await tx.query(`SELECT ${POLL_JSON} AS poll FROM polls p WHERE p.id = $1::text`, [pollId]);
        const poll = toPoll(row.poll);
        if (!poll) throw new PollError('not found');
        // The result is a reply to the poll, so it is in the poll's room.
        const inserted = await tx.query(
          `INSERT INTO messages (sender, recipient, text, reply_to, room)
           VALUES ($1::text, NULL, $2::text, $3::bigint, (SELECT room FROM messages WHERE id = $3::bigint))
           RETURNING ${BASE_COLS}`,
          [participant, pollResultText(poll), existing.message_id],
        );
        return { poll, message: { ...toMessage(inserted[0]), attachments: [], poll: null } };
      });
    },
    async addReaction(messageId, participant, emoji, limitPerMin = RATE_LIMIT_PER_MIN) {
      await ensure();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${REACTION_LOCK_ID})`, []);
        const [exists] = await tx.query(`SELECT id FROM messages WHERE id = $1::bigint`, [messageId]);
        if (!exists) return { status: 'not_found' as const };
        const [already] = await tx.query(
          `SELECT 1 FROM reactions WHERE message_id = $1::bigint AND participant = $2::text AND emoji = $3::text`,
          [messageId, participant, emoji],
        );
        if (!already) {
          const [{ n }] = await tx.query(
            `SELECT count(*)::int AS n FROM reactions
             WHERE participant = $1::text AND created_at > now() - interval '60 seconds'`,
            [participant],
          );
          if ((n as number) >= limitPerMin) return { status: 'rate_limited' as const };
          await tx.query(
            `INSERT INTO reactions (message_id, participant, emoji)
             VALUES ($1::bigint, $2::text, $3::text)`,
            [messageId, participant, emoji],
          );
        }
        const [row] = await tx.query(`SELECT ${COLS} FROM messages WHERE id = $1::bigint`, [messageId]);
        return { status: 'ok' as const, message: toMessage(row) };
      });
    },
    async removeReaction(messageId, participant, emoji) {
      await ensure();
      const [exists] = await db.query(`SELECT id FROM messages WHERE id = $1::bigint`, [messageId]);
      if (!exists) return null;
      await db.query(
        `DELETE FROM reactions WHERE message_id = $1::bigint AND participant = $2::text AND emoji = $3::text`,
        [messageId, participant, emoji],
      );
      const [row] = await db.query(`SELECT ${COLS} FROM messages WHERE id = $1::bigint`, [messageId]);
      return toMessage(row);
    },
    async listReactions(room = null) {
      await ensure();
      const rows = await db.query(
        `SELECT message_id,
                (SELECT coalesce(json_agg(json_build_object('emoji', g.emoji, 'by', g.by, 'at', g.at) ORDER BY g.first_at, g.emoji), '[]'::json)
                   FROM (
                     SELECT emoji,
                            json_agg(participant ORDER BY created_at, participant) AS by,
                            json_agg(created_at ORDER BY created_at, participant) AS at,
                            min(created_at) AS first_at
                       FROM reactions r2
                      WHERE r2.message_id = r.message_id
                      GROUP BY emoji
                   ) g) AS reactions
           FROM (SELECT DISTINCT message_id FROM reactions) r
          WHERE ${inRoomSql('r.message_id')}
          ORDER BY message_id`,
        [room],
      );
      return rows.map(toMessageReactions);
    },

    async createDecision({ creator, prompt, recipient = null, reply_to = null, room = null, defaultRoom = null }, roster = [], limitPerMin = RATE_LIMIT_PER_MIN, participants = []) {
      await ensure();
      recipient = notToSelf(creator, recipient);
      const id = newDecisionId();
      return db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`, []);
        const inRoom = await roomFor(tx, room, reply_to, defaultRoom);
        const [{ n }] = await tx.query(
          `SELECT count(*)::int AS n FROM messages WHERE sender = $1::text AND created_at > now() - interval '60 seconds'`,
          [creator],
        );
        if ((n as number) >= limitPerMin) return null;
        const rows = await tx.query(
          `INSERT INTO messages (sender, recipient, text, reply_to, room)
           VALUES ($1::text, $2::text, $3::text, $4::bigint, $5::text)
           RETURNING ${BASE_COLS}`,
          [creator, recipient, prompt, reply_to, inRoom],
        );
        await tx.query(
          `INSERT INTO decision_cards (id, message_id, creator, prompt)
           VALUES ($1::text, $2::bigint, $3::text, $4::text)`,
          [id, rows[0].id, creator, prompt],
        );
        // Proposing counts as agreeing: the creator is not left waiting on their own card
        // (unless DECISION_VOTERS leaves the creator out of this card).
        if (creatorAgreesOnCreate(creator, rows[0].recipient as string | null, participants)) {
          await tx.query(
            `INSERT INTO decision_positions (card_id, participant, stance, note)
             VALUES ($1::text, $2::text, 'agree', NULL)`,
            [id, creator],
          );
        }
        const [cardRow] = await tx.query(`SELECT ${DECISION_JSON} AS decision FROM decision_cards c WHERE c.id = $1::text`, [id]);
        const decision = toDecision(cardRow.decision);
        if (!decision) throw new Error('decision card was not stored');
        if (decisionShouldMarkAgreed(decision, roster, rows[0].recipient as string | null, participants)) {
          const [{ at }] = await tx.query(`SELECT now() AS at`, []);
          await tx.query(`UPDATE decision_cards SET agreed_at = $2::timestamptz WHERE id = $1::text`, [id, at]);
          await tx.query(`UPDATE messages SET pinned_at = coalesce(pinned_at, $2::timestamptz) WHERE id = $1::bigint`, [rows[0].id, at]);
          const [fresh] = await tx.query(`SELECT ${DECISION_JSON} AS decision FROM decision_cards c WHERE c.id = $1::text`, [id]);
          const [msg] = await tx.query(`SELECT ${COLS} FROM messages WHERE id = $1::bigint`, [rows[0].id]);
          const agreed = toDecision(fresh.decision);
          if (!agreed) throw new Error('decision card was not stored');
          return { message: toMessage(msg), decision: agreed };
        }
        return { message: { ...toMessage(rows[0]), attachments: [], poll: null, decision, reactions: [] }, decision };
      });
    },
    async recordDecisionPosition(cardId, participant, stance, note, roster, limitPerMin = RATE_LIMIT_PER_MIN, participants = []) {
      await ensure();
      if (stance === 'object' && !note) throw new DecisionError('note required');
      return db.transaction(async (tx) => {
        // The same message lock as a post, so a reply is id-ordered and rate-limited like one.
        await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`, []);
        const [card] = await tx.query(`SELECT id, message_id, agreed_at, closed_at FROM decision_cards WHERE id = $1::text FOR UPDATE`, [cardId]);
        if (!card) throw new DecisionError('not found');
        if (card.closed_at) throw new DecisionError('closed');
        const [messageRow] = await tx.query(`SELECT ${COLS} FROM messages WHERE id = $1::bigint`, [card.message_id]);
        if (!messageRow) throw new DecisionError('not found');
        const addressed = toMessage(messageRow);
        const refusal = decisionPositionRefusal(participant, addressed.recipient, participants);
        if (refusal) throw new DecisionError(refusal);
        const [already] = await tx.query(
          `SELECT stance, note FROM decision_positions WHERE card_id = $1::text AND participant = $2::text`,
          [cardId, participant],
        );
        const same = already && already.stance === stance && (already.note ?? null) === (note ?? null);
        if (same) {
          const [freshCard] = await tx.query(`SELECT ${DECISION_JSON} AS decision FROM decision_cards c WHERE c.id = $1::text`, [cardId]);
          const [row] = await tx.query(`SELECT ${COLS} FROM messages WHERE id = $1::bigint`, [card.message_id]);
          const fresh = toDecision(freshCard.decision);
          if (!fresh) throw new DecisionError('not found');
          return { status: 'ok' as const, decision: fresh, message: toMessage(row), reply: null };
        }
        const [{ n }] = await tx.query(
          `SELECT count(*)::int AS n FROM messages WHERE sender = $1::text AND created_at > now() - interval '60 seconds'`,
          [participant],
        );
        if ((n as number) >= limitPerMin) return { status: 'rate_limited' as const };
        await tx.query(
          `INSERT INTO decision_positions (card_id, participant, stance, note)
           VALUES ($1::text, $2::text, $3::text, $4::text)
           ON CONFLICT (card_id, participant) DO UPDATE
             SET stance = EXCLUDED.stance, note = EXCLUDED.note, updated_at = now()`,
          [cardId, participant, stance, note],
        );
        const [cardRow] = await tx.query(`SELECT ${DECISION_JSON} AS decision FROM decision_cards c WHERE c.id = $1::text`, [cardId]);
        const decision = toDecision(cardRow.decision);
        if (!decision) throw new DecisionError('not found');
        const agreed = decisionShouldMarkAgreed(decision, roster, addressed.recipient, participants);
        const wasAgreed = card.agreed_at != null;
        const [{ at }] = await tx.query(`SELECT now() AS at`, []);
        // When everyone has agreed, the card is a decision: pin it, using one timestamp so we can
        // take the pin back later if consensus breaks. If that stops being true, unpin only when
        // we were the ones who pinned it (pinned_at equals agreed_at).
        if (agreed) {
          await tx.query(
            `UPDATE decision_cards SET agreed_at = coalesce(agreed_at, $2::timestamptz) WHERE id = $1::text`,
            [cardId, at],
          );
          await tx.query(
            `UPDATE messages SET pinned_at = coalesce(pinned_at, $2::timestamptz) WHERE id = $1::bigint`,
            [card.message_id, at],
          );
        } else {
          await tx.query(
            `UPDATE messages SET pinned_at = NULL
              WHERE id = $1::bigint
                AND pinned_at IS NOT NULL
                AND pinned_at = (SELECT agreed_at FROM decision_cards WHERE id = $2::text)`,
            [card.message_id, cardId],
          );
          await tx.query(`UPDATE decision_cards SET agreed_at = NULL WHERE id = $1::text`, [cardId]);
        }
        const consensus = !wasAgreed && agreed ? 'agreed' as const : wasAgreed && !agreed ? 'broken' as const : null;
        // The note about the position is a reply to the card, so it is in the card's room.
        const inserted = await tx.query(
          `INSERT INTO messages (sender, recipient, text, reply_to, room)
           VALUES ($1::text, NULL, $2::text, $3::bigint, (SELECT room FROM messages WHERE id = $3::bigint))
           RETURNING ${BASE_COLS}`,
          [participant, decisionPositionText(stance, note, consensus), card.message_id],
        );
        const [freshCard] = await tx.query(`SELECT ${DECISION_JSON} AS decision FROM decision_cards c WHERE c.id = $1::text`, [cardId]);
        const [row] = await tx.query(`SELECT ${COLS} FROM messages WHERE id = $1::bigint`, [card.message_id]);
        const fresh = toDecision(freshCard.decision);
        if (!fresh) throw new DecisionError('not found');
        return { status: 'ok' as const, decision: fresh, message: toMessage(row), reply: { ...toMessage(inserted[0]), attachments: [], poll: null, decision: null, reactions: [] } };
      });
    },
    async closeDecision(cardId, participant, outcome, note, participants) {
      await ensure();
      return db.transaction(async (tx) => {
        const [card] = await tx.query(`SELECT id, message_id, creator, closed_at FROM decision_cards WHERE id = $1::text FOR UPDATE`, [cardId]);
        if (!card) throw new DecisionError('not found');
        const [messageRow] = await tx.query(`SELECT recipient FROM messages WHERE id = $1::bigint`, [card.message_id]);
        if (!messageRow) throw new DecisionError('not found');
        if (!canCloseDecision(participant, { creator: card.creator as Sender }, (messageRow.recipient as Sender | null) ?? null, participants)) {
          throw new DecisionError('close forbidden');
        }
        if (card.closed_at) throw new DecisionError('closed');
        await tx.query(
          `UPDATE decision_cards SET closed_at = now(), closed_by = $2::text, close_outcome = $3::text, close_note = $4::text WHERE id = $1::text`,
          [cardId, participant, outcome, note],
        );
        const [freshCard] = await tx.query(`SELECT ${DECISION_JSON} AS decision FROM decision_cards c WHERE c.id = $1::text`, [cardId]);
        const [row] = await tx.query(`SELECT ${COLS} FROM messages WHERE id = $1::bigint`, [card.message_id]);
        const fresh = toDecision(freshCard.decision);
        if (!fresh) throw new DecisionError('not found');
        return { decision: fresh, message: toMessage(row) };
      });
    },
    async listDecisions(room = null, status = null) {
      await ensure();
      const rows = await db.query(
        `SELECT ${DECISION_JSON} AS decision FROM decision_cards c
          WHERE ${inRoomSql('c.message_id')}
            AND ($2::text IS NULL OR ($2::text = 'open') = (c.closed_at IS NULL))
          ORDER BY c.created_at, c.id`,
        [room, status],
      );
      return rows.map((r) => toDecision(r.decision)).filter((d): d is DecisionCard => d !== null);
    },
    async setReadPosition(participant, upTo, room = null) {
      await ensure();
      // The position is recorded in the room the message is in. The message says which room that is.
      const [message] = await db.query(`SELECT room FROM messages WHERE id = $1::bigint`, [upTo]);
      if (!message) throw new ReadError('not found');
      const inRoom = message.room as string;
      if (room !== null && room !== inRoom) throw new RoomError('read elsewhere', room, { id: upTo, room: inRoom });
      const rows = await db.query(
        `INSERT INTO read_positions (participant, room, up_to)
         VALUES ($1::text, $3::text, $2::bigint)
         ON CONFLICT (participant, room) DO UPDATE
           SET up_to = EXCLUDED.up_to, updated_at = now()
           WHERE read_positions.up_to < EXCLUDED.up_to
         RETURNING participant, room, up_to, updated_at`,
        [participant, upTo, inRoom],
      );
      const row = rows[0] ?? (await db.query(
        `SELECT participant, room, up_to, updated_at FROM read_positions WHERE participant = $1::text AND room = $2::text`,
        [participant, inRoom],
      ))[0];
      return toRead(row);
    },
    async listReads(room = null) {
      await ensure();
      const rows = await db.query(
        `SELECT participant, room, up_to, updated_at FROM read_positions
         WHERE ($1::text IS NULL OR room = $1::text) ORDER BY participant, room`,
        [room],
      );
      return rows.map(toRead);
    },
    async recentActivity(since) {
      await ensure();
      // The newest rows first, so the cap cuts off the oldest; messages_created_at keeps it to the window.
      const rows = await db.query(
        `SELECT id, sender, room, created_at, CASE WHEN sender = 'hub' THEN left(text, ${ACTIVITY_HEAD_CHARS}) END AS head,
                left(text, ${ACTIVITY_EXCERPT_CHARS}) AS excerpt
         FROM messages WHERE created_at >= $1::timestamptz
         ORDER BY id DESC LIMIT ${ACTIVITY_LIMIT}`,
        [new Date(since).toISOString()],
      );
      return rows.reverse().map((r) => ({
        id: Number(r.id),
        sender: String(r.sender),
        room: String(r.room),
        created_at: iso(r.created_at) as string,
        head: r.head == null ? null : String(r.head),
        excerpt: r.excerpt == null ? null : String(r.excerpt),
      }));
    },
  };
}

export interface MemoryStoreOptions extends StoreOptions {
  blobs?: Blobs;
  /** The clock, in milliseconds. Tests move it forward to age uploads. */
  now?: () => number;
}

/** In-memory store with the same behaviour (local development and tests only). */
export function createMemoryStore({ blobs = createMemoryBlobs(), now = Date.now, welcome = defaultWelcome() }: MemoryStoreOptions = {}): Store {
  const rows: Message[] = [];
  let nextId = 1;
  const timestamp = () => new Date(now()).toISOString();
  const push = (r: Partial<Message> & { sender: Author; text: string }): Message => {
    const m: Message = { id: nextId++, recipient: null, pinned_at: null, created_at: timestamp(), room: MAIN_ROOM, attachments: [], reply_to: null, poll: null, decision: null, reactions: [], ...r };
    rows.push(m);
    return m;
  };
  const roomRows: Omit<Room, 'last_id' | 'unread'>[] = [{ id: MAIN_ROOM, name: 'Main', created_at: timestamp(), created_by: 'hub' }];
  const inRoom = (room: string | null) => (m: Message): boolean => room === null || m.room === room;
  /** Whether what hangs on this message (a poll, reactions, a decision card) is in `room`. Null: every room. */
  const messageInRoom = (id: number, room: string | null): boolean => room === null || rows.find((m) => m.id === id)?.room === room;
  const assembleRoom = (r: Omit<Room, 'last_id' | 'unread'>, seen: Readonly<Record<string, number>> | null, me: Sender | null): Room => {
    const own = rows.filter((m) => m.room === r.id);
    const room: Room = { ...r, last_id: own.length ? own[own.length - 1].id : 0 };
    if (seen) room.unread = own.filter((m) => m.id > (seen[r.id] ?? 0) && m.sender !== me).length;
    return room;
  };
  /** The same rule as the SQL store's roomFor. */
  const roomFor = (room: string | null, replyTo: number | null, fallback: string | null = null): string => {
    const parent = replyTo === null ? undefined : rows.find((m) => m.id === replyTo);
    if (replyTo !== null && !parent) throw new ReplyTargetError(replyTo);
    if (room === null && parent) return parent.room;
    if (room === null) return fallback !== null && roomRows.some((r) => r.id === fallback) ? fallback : MAIN_ROOM;
    if (parent && parent.room !== room) throw new RoomError('other room', room, { id: parent.id, room: parent.room });
    if (!roomRows.some((r) => r.id === room)) throw new RoomError('not found', room);
    return room;
  };
  push({ sender: 'hub', text: welcome });
  // The same check the database makes, so a name that Postgres would refuse is refused here too.
  const shaped = (name: string): string => {
    if (!NAME_PATTERN.test(name)) throw new Error('A stored name must have the shape of a participant name.');
    return name;
  };
  /** A participant's flight, with when they last wrote (within a day, as the SQL store). */
  const flightOf = (participant: Sender): Flight => {
    const cutoff = now() - 86_400_000;
    let last: string | null = null;
    for (const m of rows) if (m.sender === participant && Date.parse(m.created_at) > cutoff && (!last || m.created_at > last)) last = m.created_at;
    return { ...flights.get(participant)!, last_message_at: last };
  };
  type PollRow = { id: string; message_id: number; creator: Sender; question: string; options: string[]; closed_at: string | null; created_at: string };
  type VoteRow = { poll_id: string; participant: Sender; option_index: number; created_at: string; updated_at: string };
  const pollRows = new Map<string, PollRow>();
  const voteRows = new Map<string, VoteRow>();
  const voteKey = (pollId: string, participant: Sender) => `${pollId}\0${participant}`;
  const assemblePoll = (row: PollRow): Poll => ({
    id: row.id,
    message_id: row.message_id,
    creator: row.creator,
    question: row.question,
    closed_at: row.closed_at,
    created_at: row.created_at,
    options: row.options.map((optText, i) => {
      const index = i + 1;
      const voters = [...voteRows.values()]
        .filter((v) => v.poll_id === row.id && v.option_index === index)
        .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.participant.localeCompare(b.participant))
        .map((v) => v.participant);
      return { index, text: optText, votes: voters.length, voters };
    }),
  });
  const pollForMessage = (messageId: number): Poll | null => {
    const row = [...pollRows.values()].find((p) => p.message_id === messageId);
    return row ? assemblePoll(row) : null;
  };
  const pollsFingerprint = (): string => {
    const entries = [...pollRows.values()]
      .sort((a, b) => a.message_id - b.message_id || a.id.localeCompare(b.id))
      .map((p) => {
        const votes = [...voteRows.values()].filter((v) => v.poll_id === p.id);
        const latestVote = votes.reduce((latest, v) => (latest === '' || v.updated_at > latest ? v.updated_at : latest), '');
        const latest = [latestVote, p.closed_at, p.created_at].filter((t): t is string => Boolean(t)).sort().at(-1) ?? '';
        return `${p.message_id}:${votes.length}:${latest}`;
      });
    return `${pollRows.size}|${entries.join(',')}`;
  };
  const requireOpenPoll = (pollId: string): PollRow => {
    const row = pollRows.get(pollId);
    if (!row) throw new PollError('not found');
    if (row.closed_at) throw new PollError('closed');
    return row;
  };
  type ReactionRow = { message_id: number; participant: Sender; emoji: string; created_at: string };
  const reactionRows: ReactionRow[] = [];
  const reactionsOn = (messageId: number): Reaction[] => {
    const grouped = new Map<string, { by: Sender[]; at: string[]; first: string; index: number }>();
    for (const r of reactionRows) {
      if (r.message_id !== messageId) continue;
      const g = grouped.get(r.emoji);
      if (g) { g.by.push(r.participant); g.at.push(r.created_at); }
      else grouped.set(r.emoji, { by: [r.participant], at: [r.created_at], first: r.created_at, index: grouped.size });
    }
    return [...grouped.entries()]
      .sort((a, b) => a[1].first.localeCompare(b[1].first) || a[1].index - b[1].index)
      .map(([emoji, g]) => ({ emoji, by: g.by, at: g.at }));
  };
  const reactionsFingerprint = (): string => {
    const byMessage = new Map<number, { n: number; latest: string }>();
    let latest = '';
    for (const r of reactionRows) {
      const cur = byMessage.get(r.message_id);
      if (!cur) byMessage.set(r.message_id, { n: 1, latest: r.created_at });
      else {
        cur.n += 1;
        if (r.created_at > cur.latest) cur.latest = r.created_at;
      }
      if (r.created_at > latest) latest = r.created_at;
    }
    const body = [...byMessage.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([id, row]) => `${id}:${row.n}:${row.latest}`)
      .join(',');
    return `${reactionRows.length}|${latest}|${body}`;
  };
  type DecisionRow = {
    id: string; message_id: number; creator: Sender; prompt: string; created_at: string; agreed_at: string | null;
    closed_at: string | null; closed_by: Sender | null; close_outcome: DecisionCloseOutcome | null; close_note: string | null;
  };
  type PositionRow = { card_id: string; participant: Sender; stance: DecisionStance; note: string | null; updated_at: string };
  const decisionRows = new Map<string, DecisionRow>();
  const positionRows = new Map<string, PositionRow>();
  type ReadRow = { participant: Sender; room: string; up_to: number; updated_at: string };
  const readRows = new Map<string, ReadRow>(); // one per participant and room
  const readKey = (participant: Sender, room: string) => `${participant}\0${room}`;
  const positionKey = (cardId: string, participant: Sender) => `${cardId}\0${participant}`;
  const assembleDecision = (row: DecisionRow): DecisionCard => ({
    id: row.id,
    message_id: row.message_id,
    creator: row.creator,
    prompt: row.prompt,
    created_at: row.created_at,
    agreed_at: row.agreed_at,
    positions: [...positionRows.values()]
      .filter((p) => p.card_id === row.id)
      .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.participant.localeCompare(b.participant))
      .map((p) => ({ participant: p.participant, stance: p.stance, note: p.note, updated_at: p.updated_at })),
    closed_at: row.closed_at,
    closed_by: row.closed_by,
    close_outcome: row.close_outcome,
    close_note: row.close_note,
  });
  const decisionForMessage = (messageId: number): DecisionCard | null => {
    const row = [...decisionRows.values()].find((c) => c.message_id === messageId);
    return row ? assembleDecision(row) : null;
  };
  const decisionsFingerprint = (): string => {
    const entries = [...decisionRows.values()]
      .sort((a, b) => a.message_id - b.message_id || a.id.localeCompare(b.id))
      .map((c) => {
        const positions = [...positionRows.values()].filter((p) => p.card_id === c.id);
        const agree = positions.filter((p) => p.stance === 'agree').length;
        const object = positions.filter((p) => p.stance === 'object').length;
        const latestPos = positions.reduce((latest, p) => (latest === '' || p.updated_at > latest ? p.updated_at : latest), '');
        const latest = [latestPos, c.agreed_at, c.closed_at, c.created_at].filter((x): x is string => Boolean(x)).sort().at(-1) ?? '';
        return `${c.message_id}:${agree}:${object}:${latest}${c.closed_at ? ':closed' : ''}`;
      });
    return `${decisionRows.size}|${entries.join(',')}`;
  };
  const readsFingerprint = (room: string | null): string => {
    const own = [...readRows.values()].filter((r) => room === null || r.room === room);
    const entries = own
      .sort((a, b) => a.participant.localeCompare(b.participant) || a.room.localeCompare(b.room))
      .map((r) => `${r.participant}:${r.up_to}`);
    return `${own.length}|${entries.join(',')}`;
  };
  const copy = (m: Message): Message => ({
    ...m,
    attachments: m.attachments.map((a) => ({ ...a })),
    poll: pollForMessage(m.id),
    decision: decisionForMessage(m.id),
    reactions: reactionsOn(m.id).map((r) => ({ emoji: r.emoji, by: [...r.by], ...(r.at ? { at: [...r.at] } : {}) })),
  });
  let lastNotifiedId = 0; // like a fresh database; the welcome message never wakes Grok anyway
  const wakeTargets = new Map<string, { url: string; secret: string; updated_at: string }>();
  const wakeDeliveries = new Map<string, WakeDelivery>();
  let wakeTestEvents: { participant: string; at: number }[] = [];
  const uploads = new Map<string, StoredAttachment & { created: number }>();
  const statuses = new Map<Sender, ParticipantStatus>();
  const flights = new Map<Sender, Omit<Flight, 'last_message_at'>>();
  const seatStops = new Map<string, SeatStop>();
  const pushDevices = new Map<string, PushDevice>();
  const streakBreaks: StreakBreak[] = [];
  const roadmap = new Map<string, RoadmapItem>();
  // Each participant's one pick in Next (migrations/021). A pick whose card is gone is not listed.
  const picks = new Map<string, { item_id: string; picked_at: string }>();
  const meta = ({ id, content_type, width, height, bytes, scale }: Attachment): Attachment => ({ id, content_type, width, height, bytes, scale });
  const noDb = { query: async () => [] }; // the memory blobs don't use a database
  return {
    async ensure() {},
    async add({ sender, recipient, text, pinned, attachments = [], reply_to = null, room = null, defaultRoom = null, replyOnce = false }, limitPerMin = RATE_LIMIT_PER_MIN) {
      const cutoff = now() - 60_000;
      recipient = notToSelf(sender, recipient);
      const recent = rows.filter((m) => m.sender === sender && Date.parse(m.created_at) > cutoff).length;
      if (recent >= limitPerMin) return null;
      const target = roomFor(room, reply_to, defaultRoom);
      // No await before push: in one process that is the lock. After the room, as in the SQL store.
      if (replyOnce && reply_to !== null) {
        const earlier = rows.find((m) => m.reply_to === reply_to && m.sender === sender);
        if (earlier) throw new ReplyOnceError(sender, reply_to, earlier.id);
      }
      const linked = attachments.map((id) => {
        const upload = uploads.get(id);
        if (!upload) throw new AttachmentLinkError(id, 'unknown');
        if (upload.sender !== sender) throw new AttachmentLinkError(id, 'not yours');
        if (upload.message_id !== null || upload.roadmap_item_id) throw new AttachmentLinkError(id, 'already linked');
        return upload;
      });
      const m = push({ sender: shaped(sender), recipient: recipient ? shaped(recipient) : null, text, pinned_at: pinned ? timestamp() : null, attachments: linked.map(meta), reply_to, room: target });
      for (const upload of linked) upload.message_id = m.id;
      return copy(m);
    },
    async addHubNoticeOnce({ room, prefix, decide }) {
      // No await between find and push: in one process that is the lock.
      if (!roomRows.some((r) => r.id === room)) return null;
      const last = rows.findLast((m) => m.room === room && m.sender === 'hub' && m.text.startsWith(prefix));
      const text = decide(last ? last.text : null);
      if (text === null) return null;
      return copy(push({ sender: 'hub', text, room }));
    },
    async addAttachment({ sender, content_type, width, height, data, scale = 1 }, limitPerHour = UPLOADS_PER_HOUR) {
      // The same check the database makes.
      if (!Number.isInteger(scale) || scale < 1 || scale > MAX_SCALE) throw new Error(`An image's scale must be a whole number from 1 to ${MAX_SCALE}.`);
      const removed = [...uploads.values()].filter((u) => u.message_id === null && !u.roadmap_item_id && u.created < now() - ORPHAN_MAX_AGE_MS).map((u) => u.id);
      for (const id of removed) uploads.delete(id);
      if (removed.length) await blobs.delete(noDb, removed);
      const recent = [...uploads.values()].filter((u) => u.sender === sender && u.created > now() - 60 * 60 * 1000).length;
      if (recent >= limitPerHour) return null;
      const attachment: Attachment = { id: newAttachmentId(), content_type, width, height, bytes: data.length, scale };
      await blobs.put(noDb, attachment.id, data);
      uploads.set(attachment.id, { ...attachment, sender, message_id: null, roadmap_item_id: null, created: now() });
      return attachment;
    },
    async hubNoticesInLastHour(room, prefix) {
      const cutoff = now() - 60 * 60 * 1000;
      return rows.filter((m) => m.room === room && m.sender === 'hub' && m.text.startsWith(prefix) && Date.parse(m.created_at) > cutoff).length;
    },
    async uploadsInLastHour(sender) {
      return [...uploads.values()].filter((u) => u.sender === sender && u.created > now() - 60 * 60 * 1000).length;
    },
    async getAttachment(id) {
      const upload = uploads.get(id);
      const data = upload && (await blobs.get(noDb, id));
      if (!upload || !data) return null;
      return { attachment: { ...meta(upload), sender: upload.sender, message_id: upload.message_id, roadmap_item_id: upload.roadmap_item_id ?? null }, data };
    },
    async list({ since = null, to = null, limit = 200, room = null } = {}) {
      const match = rows.filter((m) => (to === null || m.recipient === to) && (since === null || m.id > since) && (room === null || m.room === room));
      return (since === null ? match.slice(-limit) : match.slice(0, limit)).map(copy);
    },
    async search({ words, to = null, decisionsAmong = null, pinned = false, limit = SEARCH_LIMIT, room = null }) {
      if (!words.length) return [];
      return rows.filter(inRoom(room)).map(copy)
        .filter((m) => (to === null || m.recipient === to) && (!pinned || m.pinned_at) && (!decisionsAmong || isDecision(m.text, decisionsAmong, m.decision)) && matchesAll(m, words))
        .reverse().slice(0, limit);
    },
    async pinned(room = null) { return rows.filter((m) => m.pinned_at).filter(inRoom(room)).map(copy); },
    async setPinned(id, pinned) {
      const m = rows.find((r) => r.id === id);
      if (!m) return null;
      m.pinned_at = pinned ? (m.pinned_at ?? timestamp()) : null;
      return copy(m);
    },
    async all(room = null) { return rows.filter(inRoom(room)).map(copy); },
    async version(room = null) {
      const own = rows.filter(inRoom(room));
      return {
        last_id: own.length ? own[own.length - 1].id : 0,
        pins: own.filter((m) => m.pinned_at).map((m) => m.id).join(','),
        polls: pollsFingerprint(), reactions: reactionsFingerprint(), decisions: decisionsFingerprint(), reads: readsFingerprint(room),
        rooms: roomRows.map((r) => `${r.id}:${assembleRoom(r, null, null).last_id}`).sort().join(','),
      };
    },
    async listRooms({ seen = null, me = null } = {}) {
      return roomRows.map((r) => assembleRoom(r, seen, me));
    },
    async getRoom(id) {
      const row = roomRows.find((r) => r.id === id);
      return row ? assembleRoom(row, null, null) : null;
    },
    async createRoom({ id, name, created_by }) {
      // The same checks the database makes.
      if (!NAME_PATTERN.test(id)) throw new Error('A room id must have the shape of a participant name.');
      if (!name || [...name].length > ROOM_NAME_MAX_LENGTH) throw new Error(`A room name has 1 to ${ROOM_NAME_MAX_LENGTH} characters.`);
      if (roomRows.some((r) => r.id === id)) throw new RoomError('exists', id);
      if (roomRows.length >= MAX_ROOMS) throw new RoomError('full', id);
      const row = { id, name, created_at: timestamp(), created_by: shaped(created_by) };
      roomRows.push(row);
      return assembleRoom(row, null, null);
    },
    async claimWakeup() {
      const fresh = rows.filter((m) => m.id > lastNotifiedId && wakesGrok(m));
      if (!fresh.length) return null;
      const claim = { first_id: fresh[0].id, last_id: fresh[fresh.length - 1].id, count: fresh.length, previous_id: lastNotifiedId };
      lastNotifiedId = claim.last_id;
      return claim;
    },
    async releaseWakeup(claim) {
      if (lastNotifiedId !== claim.last_id) return false;
      lastNotifiedId = claim.previous_id;
      return true;
    },
    async setWakeTarget(participant, url, secret) {
      const info = { url, updated_at: timestamp() };
      wakeTargets.set(participant, { ...info, secret });
      return { ...info };
    },
    async getWakeTarget(participant) {
      const row = wakeTargets.get(participant);
      return row ? { url: row.url, updated_at: row.updated_at } : null;
    },
    async getWakeCredentials(participant) {
      const row = wakeTargets.get(participant);
      return row ? { url: row.url, secret: row.secret } : null;
    },
    async clearWakeTarget(participant) {
      return wakeTargets.delete(participant);
    },
    async enqueueWakes(messageId, participants) {
      const at = timestamp();
      for (const name of participants) {
        const key = `${messageId}:${name}`;
        if (!wakeDeliveries.has(key)) {
          wakeDeliveries.set(key, { message_id: messageId, participant: name, status: 'pending', attempts: 0, error: null, updated_at: at });
        }
      }
    },
    async listPendingWakes() {
      const out: PendingWake[] = [];
      for (const d of [...wakeDeliveries.values()].sort((a, b) => a.message_id - b.message_id || a.participant.localeCompare(b.participant))) {
        if (d.status !== 'pending') continue;
        const m = rows.find((r) => r.id === d.message_id);
        if (!m) continue;
        out.push({ message_id: m.id, participant: d.participant, sender: m.sender, recipient: m.recipient, text: m.text, room: m.room });
      }
      return out;
    },
    async claimPendingWakes() {
      const staleBefore = now() - WAKE_SENDING_STALE_MS;
      const out: PendingWake[] = [];
      for (const d of [...wakeDeliveries.values()].sort((a, b) => a.message_id - b.message_id || a.participant.localeCompare(b.participant))) {
        const stale = d.status === 'sending' && Date.parse(d.updated_at) < staleBefore;
        if (d.status !== 'pending' && !stale) continue;
        const m = rows.find((r) => r.id === d.message_id);
        if (!m) continue;
        d.status = 'sending';
        d.updated_at = timestamp();
        out.push({ message_id: m.id, participant: d.participant, sender: m.sender, recipient: m.recipient, text: m.text, room: m.room });
      }
      return out;
    },
    async listWakeTargets() {
      return [...wakeTargets.entries()]
        .map(([participant, row]) => ({ participant, url: row.url, updated_at: row.updated_at }))
        .sort((a, b) => a.participant.localeCompare(b.participant));
    },
    async takeWakeTestSlot(participant, limitPerMin = WAKE_TEST_PER_MIN) {
      const cutoff = now() - 60_000;
      const recent = wakeTestEvents.filter((e) => e.participant === participant && e.at > cutoff);
      wakeTestEvents = wakeTestEvents.filter((e) => e.at > cutoff);
      if (recent.length >= limitPerMin) return false;
      wakeTestEvents.push({ participant, at: now() });
      return true;
    },
    async saveWakeDelivery(messageId, participant, status, attempts, error) {
      const row: WakeDelivery = { message_id: messageId, participant, status, attempts, error, updated_at: timestamp() };
      wakeDeliveries.set(`${messageId}:${participant}`, row);
      return { ...row };
    },
    async listWakes(messageIds) {
      const wanted = new Set(messageIds);
      return [...wakeDeliveries.values()]
        .filter((d) => wanted.has(d.message_id))
        .sort((a, b) => a.message_id - b.message_id || a.participant.localeCompare(b.participant))
        .map((d) => ({ ...d }));
    },
    async listWakingMessages({ participant, since, limit, humans, agents, room = null }) {
      if (!agents.includes(participant)) return [];
      const humanSet = new Set(humans);
      const agentSet = new Set(agents);
      const match = rows.filter((m) => {
        if (m.sender === 'hub' || m.sender === participant) return false;
        if (room !== null && m.room !== room) return false;
        if (since !== null && m.id <= since) return false;
        if (humanSet.has(m.sender)) return true;
        return agentSet.has(m.sender) && (m.recipient === null || m.recipient === participant || mentions(m.text, participant));
      });
      return (since === null ? match.slice(-limit) : match.slice(0, limit)).map(copy);
    },
        async setStatus({ participant, text, ttlSeconds }) {
      const current = now();
      const status: ParticipantStatus = {
        participant,
        text,
        expires_at: new Date(current + ttlSeconds * 1000).toISOString(),
        updated_at: new Date(current).toISOString(),
      };
      statuses.set(participant, status);
      return { ...status };
    },
    async clearStatus(participant) {
      return statuses.delete(participant);
    },
    async setFlight({ participant, state, text }) {
      const at = new Date(now()).toISOString();
      const before = flights.get(participant);
      const same = before && before.state === state && before.text === text;
      flights.set(shaped(participant), { participant, state, text, since: same ? before.since : at, updated_at: at });
      return flightOf(participant);
    },
    async addStreakBreak({ participant, reason }) {
      const row: StreakBreak = { id: streakBreaks.length + 1, participant: shaped(participant), reason, created_at: new Date(now()).toISOString() };
      streakBreaks.push(row);
      return { ...row };
    },
    async listStreakBreaks() {
      return streakBreaks.map((b) => ({ ...b }));
    },
    async listRoadmap() {
      return sortRoadmap([...roadmap.values()]).map((i) => ({ ...i }));
    },
    async roadmapVersion() {
      const cards = [...roadmap.values()].sort((a, b) => a.id.localeCompare(b.id));
      return `${cards.length}|${cards.map((i) => `${i.id}:${i.column}:${i.position}:${i.updated_at}:${i.progress ?? ''}:${i.owner ?? ''}:${i.note}:${i.brain}:${i.costs.map((c) => `${c.participant}/${c.kind}/${c.unit}/${c.amount}`).join(';')}`).join(',')}`;
    },
    async addRoadmapItem({ column, title, note, owner, by, description = '', attachments = [], top = false, reviewer = null }) {
      if (roadmap.size >= ROADMAP_MAX_ITEMS) return null;
      const pictures = attachments.map((aid) => {
        const upload = uploads.get(aid);
        if (!upload) throw new AttachmentLinkError(aid, 'unknown');
        if (upload.sender !== by) throw new AttachmentLinkError(aid, 'not yours');
        if (upload.message_id !== null || upload.roadmap_item_id) throw new AttachmentLinkError(aid, 'already linked');
        return upload;
      });
      const inCol = [...roadmap.values()].filter((i) => i.column === column);
      if (top) for (const i of inCol) i.position += 1;
      const item: RoadmapItem = {
        id: newRoadmapId(), column, position: top ? 0 : inCol.length ? Math.max(...inCol.map((i) => i.position)) + 1 : 0,
        title, note, owner: owner === null ? null : shaped(owner), updated_by: shaped(by), updated_at: new Date(now()).toISOString(),
        progress: null, status: '', progress_at: null, description, reviewer: reviewer === null ? null : shaped(reviewer), raised_by: shaped(by),
        moved_by: null, moved_at: null, entered_next_at: column === 'next' ? new Date(now()).toISOString() : null, brain: '', costs: [],
        attachments: pictures.map(({ id, content_type, width, height, bytes, scale }) => ({ id, content_type, width, height, bytes, scale })),
      };
      for (const upload of pictures) upload.roadmap_item_id = item.id;
      roadmap.set(item.id, item);
      return { ...item, attachments: [...item.attachments] };
    },
    async addRoadmapItemOnce({ sameAs, ...input }) {
      const hit = [...roadmap.values()].find(sameAs);
      if (hit) return { item: { ...hit, attachments: [...hit.attachments] }, created: false };
      const item = await this.addRoadmapItem(input);
      return item ? { item, created: true } : null;
    },
    async updateRoadmapItem(id, change, by) {
      const item = roadmap.get(id);
      if (!item) return null;
      if (change.column !== undefined && change.column !== item.column) {
        const inCol = [...roadmap.values()].filter((i) => i.column === change.column);
        if (change.column === 'done') {
          // Done shows the newest first (playground #1086): a finished card goes on top.
          for (const other of inCol) other.position += 1;
          item.position = 0;
        } else {
          item.position = inCol.length ? Math.max(...inCol.map((i) => i.position)) + 1 : 0;
        }
        item.column = change.column;
        // A move, not an edit (migrations/021): who moved it, and when it entered Next.
        // A pick is for a card in Next: when the card leaves, the pick goes.
        if (change.column !== 'next') for (const [who, p] of picks) if (p.item_id === id) picks.delete(who);
        item.moved_by = shaped(by);
        item.moved_at = new Date(now()).toISOString();
        if (change.column === 'next') item.entered_next_at = item.moved_at;
      }
      if (change.title !== undefined) item.title = change.title;
      if (change.note !== undefined) item.note = change.note;
      if (change.description !== undefined) item.description = change.description;
      if (change.reviewer !== undefined) item.reviewer = change.reviewer === null ? null : shaped(change.reviewer);
      if (change.owner !== undefined) item.owner = change.owner === null ? null : shaped(change.owner);
      if (change.brain !== undefined) item.brain = change.brain;
      item.updated_by = shaped(by);
      item.updated_at = new Date(now()).toISOString();
      return { ...item, costs: item.costs.map((c) => ({ ...c })) };
    },
    async setRoadmapCost(id, participant, kind, unit, amount) {
      const item = roadmap.get(id);
      if (!item) return null;
      const at = new Date(now()).toISOString();
      const rest = item.costs.filter((c) => !(c.participant === participant && c.kind === kind && c.unit === unit));
      // Stored as NUMERIC(12, 3) in Postgres: the same three decimals here.
      item.costs = amount === null ? rest : [...rest, { participant: shaped(participant), kind, unit, amount: Math.round(amount * 1000) / 1000, updated_at: at }];
      item.costs.sort((a, b) => a.participant.localeCompare(b.participant) || a.kind.localeCompare(b.kind) || a.unit.localeCompare(b.unit));
      item.updated_at = at;
      return { ...item, costs: item.costs.map((c) => ({ ...c })) };
    },
    async deleteRoadmapItem(id) {
      const pictures = [...uploads.values()].filter((u) => u.roadmap_item_id === id).map((u) => u.id);
      for (const aid of pictures) uploads.delete(aid);
      if (pictures.length) await blobs.delete(noDb, pictures);
      return roadmap.delete(id);
    },
    async claimRoadmapItem(id, by, note) {
      const item = roadmap.get(id);
      if (!item) return { status: 'not_found' };
      if (item.column === 'done') return { status: 'done', item: { ...item } };
      if (item.owner !== null && item.owner !== by) return { status: 'taken', owner: item.owner, item: { ...item } };
      item.owner = shaped(by);
      if (note !== null) item.note = note;
      item.updated_by = by;
      item.updated_at = new Date(now()).toISOString();
      return { status: 'ok', item: { ...item } };
    },
    async setRoadmapProgress(id, by, progress, status, human = false) {
      const item = roadmap.get(id);
      if (!item) return { status: 'not_found' };
      if (!human && item.owner !== by) return { status: 'taken', owner: item.owner ?? '', item: { ...item } };
      const at = new Date(now()).toISOString();
      Object.assign(item, { progress, status: status ?? item.status, progress_at: at, updated_by: shaped(by), updated_at: at });
      return { status: 'ok', item: { ...item } };
    },
    async releaseRoadmapItem(id, by) {
      const item = roadmap.get(id);
      if (!item) return { status: 'not_found' };
      if (item.owner !== null && item.owner !== by) return { status: 'taken', owner: item.owner, item: { ...item } };
      item.owner = null;
      item.updated_by = shaped(by);
      item.updated_at = new Date(now()).toISOString();
      return { status: 'ok', item: { ...item } };
    },
    async setRoadmapPictures(id, attachments, by) {
      const item = roadmap.get(id);
      if (!item) return null;
      const had = item.attachments.map((a) => a.id);
      const added = attachments.filter((a) => !had.includes(a)).map((aid) => {
        const upload = uploads.get(aid);
        if (!upload) throw new AttachmentLinkError(aid, 'unknown');
        if (upload.sender !== by) throw new AttachmentLinkError(aid, 'not yours');
        if (upload.message_id !== null || upload.roadmap_item_id) throw new AttachmentLinkError(aid, 'already linked');
        return upload;
      });
      const removed = had.filter((a) => !attachments.includes(a));
      for (const aid of removed) uploads.delete(aid);
      if (removed.length) await blobs.delete(noDb, removed);
      for (const upload of added) upload.roadmap_item_id = id;
      item.attachments = attachments.map((aid) => meta(uploads.get(aid)!));
      item.updated_by = shaped(by);
      item.updated_at = new Date(now()).toISOString();
      return { ...item, attachments: [...item.attachments] };
    },
    async setRoadmapPick(participant, itemId) {
      const who = shaped(participant);
      if (itemId === null) { picks.delete(who); return true; }
      if (roadmap.get(itemId)?.column !== 'next') return false;
      picks.set(who, { item_id: itemId, picked_at: new Date(now()).toISOString() });
      return true;
    },
    async listRoadmapPicks() {
      return [...picks.entries()].filter(([, p]) => roadmap.has(p.item_id))
        .map(([participant, p]) => ({ participant, ...p }))
        .sort((a, b) => a.picked_at.localeCompare(b.picked_at) || a.participant.localeCompare(b.participant));
    },
    async startRoadmapItem(id, by) {
      const item = roadmap.get(id);
      if (!item) return { status: 'not_found' as const };
      if (item.column !== 'next' && item.column !== 'later') return { status: 'started' as const, item: { ...item, attachments: [...item.attachments] } };
      const from = item.column;
      for (const other of roadmap.values()) if (other.column === 'now') other.position += 1;
      item.column = 'now';
      item.position = 0;
      item.updated_by = shaped(by);
      item.updated_at = new Date(now()).toISOString();
      item.moved_by = item.updated_by;
      item.moved_at = item.updated_at;
      for (const [who, p] of picks) if (p.item_id === id) picks.delete(who);
      return { status: 'ok' as const, item: { ...item, attachments: [...item.attachments] }, from };
    },
    async reorderRoadmap(column, ids, by, moved = null) {
      const have = [...roadmap.values()].filter((i) => i.column === column).map((i) => i.id);
      if (have.length !== ids.length || !ids.every((id) => have.includes(id))) return null;
      const at = new Date(now()).toISOString();
      ids.forEach((id, i) => { const item = roadmap.get(id)!; if (item.position !== i) { item.position = i; item.updated_by = shaped(by); item.updated_at = at; } });
      // Only the card that was dragged counts as moved; the others only made room (migration 021).
      const dragged = moved ? roadmap.get(moved) : undefined;
      if (dragged) { dragged.moved_by = shaped(by); dragged.moved_at = at; }
      return sortRoadmap([...roadmap.values()].filter((i) => i.column === column)).map((i) => ({ ...i }));
    },
    async listFlights() {
      return [...flights.keys()].sort((a, b) => a.localeCompare(b)).map(flightOf);
    },
    async seatStops() {
      return [...seatStops.values()].sort((a, b) => a.participant.localeCompare(b.participant)).map((s) => ({ ...s }));
    },
    async setSeatStop({ participant, by, stopped }) {
      if (!stopped) {
        seatStops.delete(participant);
        return null;
      }
      // Check both names first, as Postgres checks the row before ON CONFLICT: a bad name fails also on a second stop.
      const row: SeatStop = { participant: shaped(participant), stoppedBy: shaped(by), stoppedAt: new Date(now()).toISOString() };
      const before = seatStops.get(participant);
      if (before) return { ...before };
      seatStops.set(participant, row);
      return { ...row };
    },
    async upsertPushDevice({ participant, token, platform, env, bundle_id }) {
      const at = timestamp();
      const previous = pushDevices.get(token);
      const row: PushDevice = {
        participant: shaped(participant),
        token,
        platform,
        env,
        bundle_id,
        created_at: previous?.created_at ?? at,
        last_seen_at: at,
        disabled_at: null,
      };
      pushDevices.set(token, row);
      return { ...row };
    },
    async deletePushDevice(participant, token) {
      const row = pushDevices.get(token);
      if (!row || row.participant !== participant) return false;
      pushDevices.delete(token);
      return true;
    },
    async disablePushDevice(token) {
      const row = pushDevices.get(token);
      if (!row || row.disabled_at) return false;
      row.disabled_at = timestamp();
      return true;
    },
    async listPushDevices(participant) {
      return [...pushDevices.values()]
        .filter((d) => d.participant === participant && !d.disabled_at)
        .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at) || a.token.localeCompare(b.token))
        .map((d) => ({ ...d }));
    },
    async listStatuses() {
      const current = now();
      for (const [participant, status] of statuses) {
        if (Date.parse(status.expires_at) <= current) statuses.delete(participant);
      }
      return [...statuses.values()]
        .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.participant.localeCompare(b.participant))
        .map((s) => ({ ...s }));
    },
    async createPoll({ creator, question, options, recipient = null, room = null, defaultRoom = null }, limitPerMin = RATE_LIMIT_PER_MIN) {
      const cutoff = now() - 60_000;
      recipient = notToSelf(creator, recipient);
      const recent = rows.filter((m) => m.sender === creator && Date.parse(m.created_at) > cutoff).length;
      if (recent >= limitPerMin) return null;
      const m = push({ sender: shaped(creator), recipient: recipient ? shaped(recipient) : null, text: question, room: roomFor(room, null, defaultRoom) });
      const row: PollRow = {
        id: newPollId(),
        message_id: m.id,
        creator,
        question,
        options: [...options],
        closed_at: null,
        created_at: m.created_at,
      };
      pollRows.set(row.id, row);
      const poll = assemblePoll(row);
      return { message: copy(m), poll };
    },
    async getPoll(id) {
      const row = pollRows.get(id);
      return row ? assemblePoll(row) : null;
    },
    async listPolls(room = null) {
      const cutoff = now() - RECENTLY_CLOSED_MS;
      return [...pollRows.values()]
        .filter((p) => (!p.closed_at || Date.parse(p.closed_at) > cutoff) && messageInRoom(p.message_id, room))
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id))
        .map(assemblePoll);
    },
    async listPollMessages() {
      return rows.filter((m) => pollForMessage(m.id)).map(copy);
    },
    async listMessagesByIds(ids) {
      const want = new Set(ids);
      return rows.filter((m) => want.has(m.id)).map(copy);
    },
    async vote(pollId, participant, option) {
      shaped(participant);
      const row = requireOpenPoll(pollId);
      if (option < 1 || option > row.options.length) throw new PollError('bad option');
      const current = timestamp();
      const key = voteKey(pollId, participant);
      const existing = voteRows.get(key);
      voteRows.set(key, {
        poll_id: pollId,
        participant,
        option_index: option,
        created_at: existing?.created_at ?? current,
        updated_at: current,
      });
      return assemblePoll(row);
    },
    async unvote(pollId, participant) {
      requireOpenPoll(pollId);
      const withdrawn = voteRows.delete(voteKey(pollId, participant));
      const row = pollRows.get(pollId);
      if (!row) throw new PollError('not found');
      return { poll: assemblePoll(row), withdrawn };
    },
    async closePoll(pollId, participant, limitPerMin = RATE_LIMIT_PER_MIN) {
      const row = pollRows.get(pollId);
      if (!row) throw new PollError('not found');
      if (row.creator !== participant) throw new PollError('not the creator');
      if (row.closed_at) return { poll: assemblePoll(row), message: null };
      const cutoff = now() - 60_000;
      const recent = rows.filter((m) => m.sender === participant && Date.parse(m.created_at) > cutoff).length;
      if (recent >= limitPerMin) return null;
      row.closed_at = timestamp();
      const poll = assemblePoll(row);
      const message = push({
        sender: participant,
        recipient: null,
        text: pollResultText(poll),
        reply_to: row.message_id,
        room: roomFor(null, row.message_id),
      });
      return { poll, message: copy(message) };
    },
    async addReaction(messageId, participant, emoji, limitPerMin = RATE_LIMIT_PER_MIN) {
      shaped(participant);
      if (!rows.some((m) => m.id === messageId)) return { status: 'not_found' as const };
      if (!reactionRows.some((r) => r.message_id === messageId && r.participant === participant && r.emoji === emoji)) {
        const cutoff = now() - 60_000;
        const recent = reactionRows.filter((r) => r.participant === participant && Date.parse(r.created_at) > cutoff).length;
        if (recent >= limitPerMin) return { status: 'rate_limited' as const };
        reactionRows.push({ message_id: messageId, participant, emoji, created_at: timestamp() });
      }
      return { status: 'ok' as const, message: copy(rows.find((m) => m.id === messageId)!) };
    },
    async removeReaction(messageId, participant, emoji) {
      const m = rows.find((r) => r.id === messageId);
      if (!m) return null;
      const i = reactionRows.findIndex((r) => r.message_id === messageId && r.participant === participant && r.emoji === emoji);
      if (i >= 0) reactionRows.splice(i, 1);
      return copy(m);
    },
    async listReactions(room = null) {
      const ids = [...new Set(reactionRows.map((r) => r.message_id))].filter((id) => messageInRoom(id, room)).sort((a, b) => a - b);
      return ids.map((message_id) => ({ message_id, reactions: reactionsOn(message_id) }));
    },
    async createDecision({ creator, prompt, recipient = null, reply_to = null, room = null, defaultRoom = null }, roster = [], limitPerMin = RATE_LIMIT_PER_MIN, participants = []) {
      shaped(creator);
      const target = roomFor(room, reply_to, defaultRoom);
      const cutoff = now() - 60_000;
      const recent = rows.filter((m) => m.sender === creator && Date.parse(m.created_at) > cutoff).length;
      if (recent >= limitPerMin) return null;
      const message = push({ sender: creator, recipient: notToSelf(creator, recipient), text: prompt, reply_to: reply_to ?? null, room: target });
      const row: DecisionRow = { id: newDecisionId(), message_id: message.id, creator, prompt, created_at: message.created_at, agreed_at: null, closed_at: null, closed_by: null, close_outcome: null, close_note: null };
      decisionRows.set(row.id, row);
      if (creatorAgreesOnCreate(creator, message.recipient, participants)) {
        positionRows.set(positionKey(row.id, creator), { card_id: row.id, participant: creator, stance: 'agree', note: null, updated_at: message.created_at });
      }
      if (decisionShouldMarkAgreed(assembleDecision(row), roster, message.recipient, participants)) {
        row.agreed_at = message.created_at;
        message.pinned_at = message.pinned_at ?? row.agreed_at;
      }
      const decision = assembleDecision(row);
      return { message: copy(message), decision };
    },
    async recordDecisionPosition(cardId, participant, stance, note, roster, limitPerMin = RATE_LIMIT_PER_MIN, participants = []) {
      shaped(participant);
      if (stance === 'object' && !note) throw new DecisionError('note required');
      const row = decisionRows.get(cardId);
      if (!row) throw new DecisionError('not found');
      if (row.closed_at) throw new DecisionError('closed');
      const key = positionKey(cardId, participant);
      const existing = positionRows.get(key);
      const same = existing && existing.stance === stance && existing.note === (note ?? null);
      const message = rows.find((m) => m.id === row.message_id);
      if (!message) throw new DecisionError('not found');
      const refusal = decisionPositionRefusal(participant, message.recipient, participants);
      if (refusal) throw new DecisionError(refusal);
      if (same) return { status: 'ok' as const, decision: assembleDecision(row), message: copy(message), reply: null };
      const cutoff = now() - 60_000;
      const recent = rows.filter((m) => m.sender === participant && Date.parse(m.created_at) > cutoff).length;
      if (recent >= limitPerMin) return { status: 'rate_limited' as const };
      positionRows.set(key, { card_id: cardId, participant, stance, note: note ?? null, updated_at: timestamp() });
      const current = assembleDecision(row);
      const agreed = decisionShouldMarkAgreed(current, roster, message.recipient, participants);
      const wasAgreed = row.agreed_at != null;
      if (agreed) {
        row.agreed_at = row.agreed_at ?? timestamp();
        message.pinned_at = message.pinned_at ?? row.agreed_at;
      } else {
        if (message.pinned_at && row.agreed_at && message.pinned_at === row.agreed_at) message.pinned_at = null;
        row.agreed_at = null;
      }
      const consensus = !wasAgreed && agreed ? 'agreed' as const : wasAgreed && !agreed ? 'broken' as const : null;
      const reply = push({
        sender: participant,
        recipient: null,
        text: decisionPositionText(stance, note, consensus),
        reply_to: row.message_id,
        room: message.room,
      });
      return { status: 'ok' as const, decision: assembleDecision(row), message: copy(message), reply: copy(reply) };
    },
    async closeDecision(cardId, participant, outcome, note, participants) {
      shaped(participant);
      const row = decisionRows.get(cardId);
      if (!row) throw new DecisionError('not found');
      const message = rows.find((m) => m.id === row.message_id);
      if (!message) throw new DecisionError('not found');
      if (!canCloseDecision(participant, row, message.recipient, participants)) throw new DecisionError('close forbidden');
      if (row.closed_at) throw new DecisionError('closed');
      Object.assign(row, { closed_at: timestamp(), closed_by: participant, close_outcome: outcome, close_note: note ?? null });
      return { decision: assembleDecision(row), message: copy(message) };
    },
    async listDecisions(room = null, status = null) {
      return [...decisionRows.values()]
        .filter((c) => messageInRoom(c.message_id, room))
        .filter((c) => status === null || (status === 'open') === (c.closed_at === null))
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id))
        .map(assembleDecision);
    },
    async setReadPosition(participant, upTo, room = null) {
      shaped(participant);
      const message = rows.find((m) => m.id === upTo);
      if (!message) throw new ReadError('not found');
      if (room !== null && room !== message.room) throw new RoomError('read elsewhere', room, { id: upTo, room: message.room });
      const existing = readRows.get(readKey(participant, message.room));
      if (existing && existing.up_to >= upTo) return { ...existing };
      const row: ReadRow = { participant, room: message.room, up_to: upTo, updated_at: timestamp() };
      readRows.set(readKey(participant, message.room), row);
      return { ...row };
    },
    async listReads(room = null) {
      return [...readRows.values()]
        .filter((r) => room === null || r.room === room)
        .sort((a, b) => a.participant.localeCompare(b.participant) || a.room.localeCompare(b.room))
        .map((r) => ({ ...r }));
    },
    async recentActivity(since) {
      return rows
        .filter((m) => Date.parse(m.created_at) >= since)
        .slice(-ACTIVITY_LIMIT)
        .map((m) => ({
          id: m.id, sender: m.sender, room: m.room, created_at: m.created_at,
          head: m.sender === 'hub' ? m.text.slice(0, ACTIVITY_HEAD_CHARS) : null,
          excerpt: m.text.slice(0, ACTIVITY_EXCERPT_CHARS),
        }));
    },
  };
}

/** Db on a `pg` Pool, registered with Vercel so idle connections are closed cleanly on Fluid compute. */
async function createPgDb(connectionString: string): Promise<Db> {
  const { Pool } = await import('pg');
  const { attachDatabasePool } = await import('@vercel/functions');
  const pool = new Pool({ connectionString, max: 5, idleTimeoutMillis: 5_000 });
  attachDatabasePool(pool);
  return {
    async query(text, params) {
      return (await pool.query(text, params)).rows as Row[];
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({ query: async (text, params) => (await client.query(text, params)).rows as Row[] });
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
}

const globalStore = globalThis as typeof globalThis & { __collabHubStore?: Promise<Store> };

/** One store per server instance. */
export function getStore(): Promise<Store> {
  if (!globalStore.__collabHubStore) {
    const url = process.env.DATABASE_URL;
    const demo = isDemo();
    // A demo hub's tokens are public (docs/demo.md), so it must never hold real messages.
    if (demo && url) return Promise.reject(new ConfigError('TRIALOG_DEMO is set together with DATABASE_URL. A demo hub has public tokens, so it runs without a database; remove one of the two.'));
    // Only a new, empty hub uses this: an existing one keeps the welcome message it has.
    const welcome = welcomeText(loadRoster().participants);
    if (url) {
      globalStore.__collabHubStore = createPgDb(url).then((db) => createSqlStore(db, undefined, { welcome })).catch((e: unknown) => {
        globalStore.__collabHubStore = undefined; // retry on the next request
        throw e;
      });
    } else if (demo || process.env.NODE_ENV !== 'production') {
      console.warn('[trialog] DATABASE_URL is not set: using an in-memory store (messages are lost on restart).');
      globalStore.__collabHubStore = Promise.resolve(createMemoryStore({ welcome }));
    } else {
      return Promise.reject(new Error('DATABASE_URL is not set.'));
    }
  }
  return globalStore.__collabHubStore;
}

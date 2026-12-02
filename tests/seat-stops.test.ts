// Stop switch per seat, the storage: both stores (memory and PGlite) and what the table refuses.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createMemoryStore, createSqlStore, type Db, type Row, type SeatStop, type Store } from '../lib/store';

function pgliteDb(pg: PGlite): Db {
  return {
    query: async (text, params) => (await pg.query(text, params)).rows as Row[],
    transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params)).rows as Row[] })),
  };
}

async function stopListStopAgainStart(store: Store, tick: () => Promise<void>) {
  assert.deepEqual(await store.seatStops(), [], 'no row: every seat runs');
  assert.equal(await store.setSeatStop({ participant: 'grok', by: 'orchestrator', stopped: false }), null, 'starting a running seat is fine');

  const first = (await store.setSeatStop({ participant: 'grok', by: 'orchestrator', stopped: true })) as SeatStop;
  assert.deepEqual(Object.keys(first).sort(), ['participant', 'stoppedAt', 'stoppedBy']);
  assert.equal(first.participant, 'grok');
  assert.equal(first.stoppedBy, 'orchestrator');
  assert.equal(new Date(first.stoppedAt).toISOString(), first.stoppedAt, 'an ISO time');

  await tick();
  const again = await store.setSeatStop({ participant: 'grok', by: 'claude', stopped: true });
  assert.deepEqual(again, first, 'stopped twice: the first time and the first name stay');

  await store.setSeatStop({ participant: 'quill', by: 'orchestrator', stopped: true });
  await store.setSeatStop({ participant: 'claude', by: 'grok', stopped: true });
  const list = await store.seatStops();
  assert.deepEqual(list.map((s) => [s.participant, s.stoppedBy]), [['claude', 'grok'], ['grok', 'orchestrator'], ['quill', 'orchestrator']], 'all of them, by name');
  assert.deepEqual(list.find((s) => s.participant === 'grok'), first);

  assert.equal(await store.setSeatStop({ participant: 'grok', by: 'claude', stopped: false }), null);
  assert.deepEqual((await store.seatStops()).map((s) => s.participant), ['claude', 'quill'], 'started: the row is gone');

  await tick();
  const later = (await store.setSeatStop({ participant: 'grok', by: 'claude', stopped: true })) as SeatStop;
  assert.equal(later.stoppedBy, 'claude', 'a new stop after a start is a new row');
  assert.ok(later.stoppedAt > first.stoppedAt);
}

test('memory store: stop, list, stop twice keeps the first, start removes', async () => {
  let nowMs = Date.parse('2026-12-02T07:30:00.000Z');
  const store = createMemoryStore({ now: () => nowMs });
  await stopListStopAgainStart(store, async () => { nowMs += 60_000; });
  await assert.rejects(store.setSeatStop({ participant: 'Not A Name', by: 'orchestrator', stopped: true }));
  await assert.rejects(store.setSeatStop({ participant: 'quill-2', by: 'Not A Name', stopped: true }));
  // The same on a second stop, as Postgres does (Google's review, hub #2797).
  await store.setSeatStop({ participant: 'quill-3', by: 'orchestrator', stopped: true });
  await assert.rejects(store.setSeatStop({ participant: 'quill-3', by: 'Not A Name', stopped: true }));
  await store.setSeatStop({ participant: 'quill-3', by: 'orchestrator', stopped: false });
  assert.ok(!(await store.seatStops()).some((s) => s.participant === 'quill-2'), 'a refused stop leaves nothing behind');
});

test('sql (PGlite): the same rules, and the table refuses a name of the wrong shape', async () => {
  const pg = new PGlite();
  const store = createSqlStore(pgliteDb(pg));
  await store.ensure();
  await stopListStopAgainStart(store, () => new Promise((r) => setTimeout(r, 15)));
  await assert.rejects(store.setSeatStop({ participant: 'Not A Name', by: 'orchestrator', stopped: true }), /seat_stops_participant_shape/);
  await assert.rejects(store.setSeatStop({ participant: 'quill-2', by: 'Not A Name', stopped: true }), /seat_stops_stopped_by_shape/);
  for (const [participant, by] of [['Grok', 'orchestrator'], ['2fast', 'orchestrator'], ['', 'orchestrator'], ['x'.repeat(25), 'orchestrator'], ['quill-2', 'Orchestrator'], ['quill-2', '']]) {
    await assert.rejects(pg.query(`INSERT INTO seat_stops (participant, stopped_by) VALUES ($1, $2)`, [participant, by]), `${participant} / ${by}`);
  }
  await assert.rejects(pg.query(`INSERT INTO seat_stops (participant) VALUES ('quill-2')`), 'who stopped it is needed');
  // A real-shaped row goes in, with the time filled in by the database.
  await pg.query(`INSERT INTO seat_stops (participant, stopped_by) VALUES ('quill-2', 'google-desk-1')`);
  const quill = (await store.seatStops()).find((s) => s.participant === 'quill-2');
  assert.equal(quill?.stoppedBy, 'google-desk-1');
  assert.ok(quill && !Number.isNaN(Date.parse(quill.stoppedAt)));
  await assert.rejects(pg.query(`INSERT INTO seat_stops (participant, stopped_by) VALUES ('quill-2', 'orchestrator')`), 'one row per seat');
  await pg.close();
});

test('the migration file alone creates the same table, and running it twice is fine', async () => {
  const migration = await readFile(new URL('../migrations/025-seat-stops.sql', import.meta.url), 'utf8');
  const pg = new PGlite();
  await pg.exec(migration);
  await pg.exec(migration);
  await pg.query(`INSERT INTO seat_stops (participant, stopped_by) VALUES ('grok', 'orchestrator')`);
  await assert.rejects(pg.query(`INSERT INTO seat_stops (participant, stopped_by) VALUES ('Not A Name', 'orchestrator')`), /seat_stops_participant_shape/);
  await assert.rejects(pg.query(`INSERT INTO seat_stops (participant, stopped_by) VALUES ('claude', 'Not A Name')`), /seat_stops_stopped_by_shape/);
  await pg.close();
});

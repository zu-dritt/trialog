'use client';

// «Kosten pro Karte» on the board (playground #2740, the orchestrator's go): what brain a card gets
// and what it cost. Two chips on a card, 🧠 the brain and the cost; hover or tap the cost chip for who
// spent what; the card window shows it all in a Brain/Cost box. The data is the card's own (brain,
// costs[]; migrations/024, set with `hub.js roadmap brain|cost`). Units are never converted: Claude
// counts in % of the week, Google in runs, Grok in dollars, anyone in minutes, each summed on its own.
import { useEffect, useRef, useState } from 'react';
import { COST_UNITS, type CostUnit, type RoadmapCost, type RoadmapItem } from '../lib/roadmap';
import { colorOf, labelOf, type Participant } from '../lib/shared';

/** The colour of a brain's family, so Opus, Sonnet, Haiku and Gemini cards tell apart at a glance. */
export function brainColor(brain: string): string {
  const b = brain.toLowerCase();
  if (b.includes('opus')) return '#e3a33b';
  if (b.includes('sonnet')) return '#b58cf5';
  if (b.includes('haiku')) return '#3fd0a5';
  if (b.includes('gemini') || b.includes('agy')) return '#5aa9ff';
  return '#8b91a0';
}

/** Up to two decimals, no trailing zeros: 3, 1.5, 0.25. */
const num = (a: number): string => String(Math.round(a * 100) / 100);

/** One amount in its own unit: «3 % week», «1 run», «$0.40», «15 min». */
export function costText(unit: CostUnit, amount: number): string {
  switch (unit) {
    case 'pct_week': return `${num(amount)} % week`;
    case 'runs': return `${num(amount)} ${amount === 1 ? 'run' : 'runs'}`;
    case 'usd': return `$${amount.toFixed(2)}`;
    case 'min': return `${num(amount)} min`;
  }
}

/** The words for a unit in the «estimate → actual» line. */
const UNIT_WORDS: Record<CostUnit, string> = { pct_week: '% of the week', runs: 'runs', usd: 'US dollars', min: 'minutes' };

export interface CostSummary {
  /** True when anyone reported what they spent: then the chip shows actuals only, in green. */
  actual: boolean;
  /** Each unit summed on its own, in the order of COST_UNITS. */
  sums: { unit: CostUnit; amount: number }[];
  /** «est. ≈ 3 % week · $0.30» or «2.1 % week · 3 runs · $0.40». */
  text: string;
}

/** Sums per unit, kept to three decimals (as stored) so 0.1 + 0.2 reads 0.3. */
function sumByUnit(costs: readonly RoadmapCost[]): { unit: CostUnit; amount: number }[] {
  return COST_UNITS.filter((u) => costs.some((c) => c.unit === u))
    .map((unit) => ({ unit, amount: Math.round(costs.filter((c) => c.unit === unit).reduce((s, c) => s + c.amount, 0) * 1000) / 1000 }));
}

/** What the cost chip says: the actuals when there are any, else the estimates; null when neither. */
export function costSummary(costs: readonly RoadmapCost[] | undefined): CostSummary | null {
  const all = costs ?? [];
  const actuals = all.filter((c) => c.kind === 'actual');
  const use = actuals.length ? actuals : all.filter((c) => c.kind === 'estimate');
  if (!use.length) return null;
  const sums = sumByUnit(use);
  const words = sums.map((s) => costText(s.unit, s.amount)).join(' · ');
  return { actual: actuals.length > 0, sums, text: actuals.length ? words : `est. ≈ ${words}` };
}

/** For each unit with both an estimate and an actual: «% of the week: est. 1.5 % week → 2.1 % week». */
export function estimateVsActual(costs: readonly RoadmapCost[] | undefined): string[] {
  const all = costs ?? [];
  const est = sumByUnit(all.filter((c) => c.kind === 'estimate'));
  const act = sumByUnit(all.filter((c) => c.kind === 'actual'));
  return est.flatMap((e) => {
    const a = act.find((x) => x.unit === e.unit);
    return a ? [`${UNIT_WORDS[e.unit]}: est. ${costText(e.unit, e.amount)} → ${costText(a.unit, a.amount)}`] : [];
  });
}

/** The lines in reading order: estimates first, then what was spent; by participant within each. */
export const costLines = (costs: readonly RoadmapCost[] | undefined): RoadmapCost[] =>
  [...(costs ?? [])].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'estimate' ? -1 : 1));

/** «2 h ago»: when a line was last set. */
function age(iso: string, now: number): string {
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (!Number.isFinite(min)) return '';
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

const CHIP = 'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-[3px] text-[11.5px] font-semibold leading-none';

/** 🧠 Opus 5.5 · High, in the colour of its family. */
export function BrainChip({ brain }: { brain: string }) {
  const c = brainColor(brain);
  return (
    <span data-brain-chip="" title="Brain: the model and effort to work this card with" className={CHIP}
      style={{ color: c, borderColor: `${c}8c`, background: `${c}24` }}>🧠 {brain}</span>
  );
}

const chipLook = (actual: boolean) => (actual
  ? 'border-[#3fb950]/70 bg-[#3fb950]/15 text-[#56d364]'
  : 'border-dashed border-[#353b47] bg-transparent font-medium text-muted');

/** Who spent what: one line per participant, kind and unit, then the sum. */
export function CostLines({ card, participants, now }: { card: Pick<RoadmapItem, 'costs'>; participants: readonly Participant[]; now: number }) {
  const sum = costSummary(card.costs);
  if (!sum) return null;
  const evA = estimateVsActual(card.costs);
  return (
    <>
      <div className="mb-1.5 text-xs font-semibold tracking-wide text-muted">WHO SPENT WHAT</div>
      <div className="grid grid-cols-[auto_auto_1fr] items-baseline gap-x-2.5 gap-y-[3px]">
        {costLines(card.costs).map((c) => (
          <div key={`${c.participant}/${c.kind}/${c.unit}`} data-cost-line={`${c.participant}/${c.kind}/${c.unit}`} className="contents">
            <span className="font-semibold" style={{ color: colorOf(c.participant, participants) }}>{labelOf(c.participant, participants)}</span>
            <span className="text-muted">{c.kind === 'actual' ? 'spent' : 'expects'}{age(c.updated_at, now) && ` · ${age(c.updated_at, now)}`}</span>
            <span className={`text-right tabular-nums ${c.kind === 'actual' ? 'font-semibold text-[#56d364]' : ''}`}>{costText(c.unit, c.amount)}</span>
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex justify-between gap-2 border-t border-line pt-1.5">
        <span>{sum.actual ? 'Spent' : 'Expected'}</span>
        <span className={`text-right font-bold ${sum.actual ? 'text-[#56d364]' : 'text-fg'}`}>{sum.text.replace(/^est\. ≈ /, '')}</span>
      </div>
      {evA.length > 0 && <div className="mt-1.5 text-[11px] leading-snug text-muted">{evA.map((l) => <div key={l}>{l}</div>)}</div>}
    </>
  );
}

export type PopState = 'hover' | 'pinned' | null;
/**
 * The cost lines' popover: hover opens it and leaving closes it, unless a tap pinned it; a second
 * tap, a tap elsewhere or Esc closes a pinned one.
 */
export function nextPop(state: PopState, event: 'enter' | 'leave' | 'tap' | 'away'): PopState {
  switch (event) {
    case 'enter': return state ?? 'hover';
    case 'leave': return state === 'hover' ? null : state;
    case 'tap': return state === 'pinned' ? null : 'pinned';
    case 'away': return null;
  }
}

/**
 * The cost chip: grey and dashed for an estimate, green once anyone reported what they spent. Hover
 * shows who spent what; a tap (or Enter) keeps it open until a tap elsewhere or Esc.
 */
export function CostChip({ card, participants, now }: { card: Pick<RoadmapItem, 'id' | 'costs'>; participants: readonly Participant[]; now: number }) {
  const [open, setOpen] = useState<PopState>(null);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen((o) => nextPop(o, 'away')); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen((o) => nextPop(o, 'away')); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  const sum = costSummary(card.costs);
  if (!sum) return null;
  return (
    <span ref={box} className="relative inline-flex"
      onMouseEnter={() => setOpen((o) => nextPop(o, 'enter'))} onMouseLeave={() => setOpen((o) => nextPop(o, 'leave'))}>
      <button type="button" data-cost-chip={card.id} data-cost-kind={sum.actual ? 'actual' : 'estimate'} draggable={false}
        aria-expanded={open !== null} aria-label={`Cost: ${sum.text}. Show who spent what`}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => nextPop(o, 'tap')); }}
        className={`${CHIP} cursor-pointer tabular-nums hover:brightness-125 focus-visible:outline-2 focus-visible:outline-accent ${chipLook(sum.actual)}`}>
        {sum.text}
      </button>
      {open && (
        <div role="dialog" aria-label="Cost lines" data-cost-pop={card.id}
          className="absolute left-0 top-[calc(100%+6px)] z-30 w-[min(300px,78vw)] rounded-[10px] border border-[#353b47] bg-panel px-3 py-2.5 text-xs shadow-[0_10px_30px_rgb(0_0_0/0.5)]">
          <CostLines card={card} participants={participants} now={now} />
        </div>
      )}
    </span>
  );
}

/** The chips on a card; nothing at all when it has neither brain nor cost, so the board stays quiet. */
export function CardChips({ card, participants, now }: { card: Pick<RoadmapItem, 'id' | 'brain' | 'costs'>; participants: readonly Participant[]; now: number }) {
  const brain = card.brain ?? '';
  if (!brain && !costSummary(card.costs)) return null;
  return (
    <div data-card-chips={card.id} className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {brain && <BrainChip brain={brain} />}
      <CostChip card={card} participants={participants} now={now} />
    </div>
  );
}

/** The Brain/Cost box in the card window; it says what's missing when nothing is set yet. */
export function CostBox({ card, participants, now }: { card: Pick<RoadmapItem, 'brain' | 'costs'>; participants: readonly Participant[]; now: number }) {
  const sum = costSummary(card.costs);
  const evA = estimateVsActual(card.costs);
  return (
    <div data-cost-box="" className="flex flex-col gap-2 rounded-[10px] bg-[#1d212a] px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-[54px] text-xs text-muted">Brain</span>
        {card.brain ? <BrainChip brain={card.brain} /> : <span className="text-xs text-muted">No brain set yet. It is set when the card is planned.</span>}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        <span className="min-w-[54px] text-xs text-muted">Cost</span>
        {sum ? (
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <table className="w-full border-collapse text-[12.5px]">
              <thead><tr className="text-left text-muted">
                <th className="border-b border-line pb-1 pr-1.5 font-medium">Who</th><th className="border-b border-line pb-1 pr-1.5 font-medium">What</th>
                <th className="border-b border-line pb-1 pr-1.5 font-medium">When</th><th className="border-b border-line pb-1 text-right font-medium">Amount</th>
              </tr></thead>
              <tbody>
                {costLines(card.costs).map((c) => (
                  <tr key={`${c.participant}/${c.kind}/${c.unit}`} data-cost-row={`${c.participant}/${c.kind}/${c.unit}`} className="tabular-nums">
                    <td className="border-b border-line py-1 pr-1.5 font-semibold" style={{ color: colorOf(c.participant, participants) }}>{labelOf(c.participant, participants)}</td>
                    <td className="border-b border-line py-1 pr-1.5 text-muted">{c.kind === 'actual' ? 'spent' : 'expects'}</td>
                    <td className="border-b border-line py-1 pr-1.5 text-muted">{age(c.updated_at, now)}</td>
                    <td className={`border-b border-line py-1 text-right ${c.kind === 'actual' ? 'font-semibold text-[#56d364]' : ''}`}>{costText(c.unit, c.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted">{sum.actual ? 'Spent' : 'Expected'}</span>
              <span data-cost-kind={sum.actual ? 'actual' : 'estimate'} className={`${CHIP} tabular-nums ${chipLook(sum.actual)}`}>{sum.text}</span>
            </div>
            {evA.length > 0 && <div className="text-xs text-muted">{evA.join(' · ')}</div>}
          </div>
        ) : (
          <span className="min-w-0 flex-1 text-xs text-muted">No cost yet. Before the work, the owner adds an estimate; when the card moves to Done, each agent adds what it spent, in its own unit.</span>
        )}
      </div>
    </div>
  );
}

import { inferAgentProvider, type AgentProvider } from '../shared/agentProvider';
import { commandEngineConflict } from '../shared/godCommand';
import { commandWithModel, modelInCommand } from '../shared/liveModel';
import type { RosterSnapshot, RosterWriteResult } from './roster';

type Provider = 'codex' | 'claude';
interface Recipe { command: string; args?: string[]; model?: string }
interface Seat { provider?: AgentProvider; isGod?: boolean }
interface SaveDeps {
  godId?: string | null;
  caller?: string;
  seat?: Seat;
  models: string[];
  snapshot: RosterSnapshot | null;
  runs: { provider: AgentProvider; opts: Recipe }[];
  liveModel?: string;
  write(snapshot: RosterSnapshot): RosterWriteResult;
}

export function cachedWakeRecipe<T extends Recipe>(saved: T) {
  return { ...saved, resume: true, isolate: false };
}

/** Already-tokenized spawn arguments may hold prompts, empty values and quotes.
 * Preserve each argument verbatim outside the CLI model flag. */
export function seatModelArgs(args: readonly string[], model: string, provider: Provider): string[] {
  const split = args.indexOf('--');
  const end = split < 0 ? args.length : split;
  const result: string[] = [];
  let written = false;
  for (let i = 0; i < end; i++) {
    const arg = args[i];
    if (arg === '--model' || (provider === 'codex' && arg === '-m')) {
      if (i + 1 < end && !args[i + 1].startsWith('-')) i++;
    } else if (!arg.startsWith('--model=')) {
      result.push(arg);
      continue;
    }
    if (!written) result.push('--model', model);
    written = true;
  }
  if (!written) result.push('--model', model);
  return result.concat(args.slice(end));
}

export function rewriteSeatCards(snap: RosterSnapshot, id: string, provider: Provider, model: string): RosterSnapshot {
  const rewrite = (rows: unknown[]) => rows.map(row => {
    const card = row as { id?: string; provider?: AgentProvider; command?: string } | null;
    if (card?.id !== id || inferAgentProvider(card.command, card.provider ?? provider) !== provider) return row;
    return card.command?.trim() ? { ...card, command: commandWithModel(card.command, model, provider), model } : { ...card, model };
  });
  return { ...snap, agents: rewrite(snap.agents), archived: rewrite(snap.archived), restorable: rewrite(snap.restorable) };
}

export function saveSeatModel(d: SaveDeps, id: string, model: string) {
  const fail = (status: number, error: string) => ({ status, body: { error } });
  if (!d.godId || d.caller !== d.godId) return fail(403, 'Only the registered orchestrator can set a seat model.');
  if (id === d.godId || d.seat?.isGod) return fail(403, 'The orchestrator model is chosen by the human.');
  if (!d.seat || !d.snapshot) return fail(404, 'Unknown seat or missing roster.');
  const cards = [...d.snapshot.agents, ...d.snapshot.restorable, ...d.snapshot.archived]
    .filter((r): r is { id: string; command?: string; provider?: AgentProvider; model?: string } => !!r && (r as { id?: string }).id === id);
  if (!cards.length) return fail(404, 'The seat has no saved roster card.');
  const provider = inferAgentProvider(cards[0].command, cards[0].provider ?? d.seat.provider);
  if ((provider !== 'codex' && provider !== 'claude') || (d.seat.provider && provider !== d.seat.provider)
    || !d.models.includes(model) || d.runs.some(run => run.provider !== provider)) return fail(400, 'Model must belong to the seat’s current Claude or Codex provider.');
  if (cards.some(c => inferAgentProvider(c.command, c.provider ?? provider) !== provider || commandEngineConflict(c.command || provider, provider) ||
    (!!c.command?.trim() && modelInCommand(commandWithModel(c.command, model, provider), provider) !== model))) return fail(409, 'Cannot preserve the saved launch command.');
  if (cards.some(c => c.model !== model || (!!c.command?.trim() && c.command !== commandWithModel(c.command, model, provider)))) {
    const saved = d.write(rewriteSeatCards(d.snapshot, id, provider, model));
    if (!saved.ok) return fail(500, saved.error ?? 'Roster write declined.');
  }
  for (const run of d.runs) run.opts = { ...run.opts, args: seatModelArgs(run.opts.args ?? [], model, provider), model };
  const liveModel = d.liveModel ?? null;
  return { status: 200, body: { seat: id, provider, model, liveModel,
    text: id + ': saved ' + model + ' (' + provider + '); current live model: ' + (liveModel ?? 'unreported') + '; takes effect at the next start.' } };
}

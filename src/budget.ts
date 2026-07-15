/**
 * ── LAYER 4 (continued): GUARDRAILS / BUDGET ─────────────────────────────
 * A run-away agent loop is the classic failure mode of naive harnesses:
 * the model keeps calling tools, never converges, and either burns your
 * API budget or gets stuck in a self-correction loop. This class enforces
 * a hard ceiling independent of what the model "wants" to do.
 *
 * In production this would also track token counts / dollar cost per
 * call; here it's simplified to a call-count ceiling so it's easy to
 * reason about while you're learning the pattern.
 */
export class Budget {
  private calls = 0;
  constructor(private readonly maxCalls: number) {}

  canProceed(): boolean {
    return this.calls < this.maxCalls;
  }

  recordCall(): void {
    this.calls += 1;
  }

  get used(): number {
    return this.calls;
  }

  get remaining(): number {
    return Math.max(0, this.maxCalls - this.calls);
  }
}

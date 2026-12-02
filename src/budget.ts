import { readJson, writeJson } from "./state.ts";
import { delay } from "./runs/context.ts";

const PER_MINUTE = 20;
const WINDOW_MS = 60_000;

export class BudgetExhausted extends Error {
  constructor(detail = "Harness daily request budget reached. Increase DAILY_REQUEST_LIMIT and restart the harness, or wait until midnight UTC.") {
    super(detail);
    this.name = "BudgetExhausted";
  }
}

interface Usage { day: string; count: number; recent: number[] }

/** Counts model requests per UTC day and spaces them to the per-minute limit. */
export class Budget {
  constructor(private file: string, readonly limit: number, private now: () => number = () => Date.now()) {}

  private read(): Usage {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const saved = readJson<Usage>(this.file);
    const recent = (saved?.recent ?? []).filter((t) => this.now() - t < WINDOW_MS);
    return { day, count: saved?.day === day ? saved.count : 0, recent };
  }

  used(): number {
    return this.read().count;
  }

  async take(signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const usage = this.read();
      if (usage.count >= this.limit) throw new BudgetExhausted();
      if (usage.recent.length < PER_MINUTE) {
        writeJson(this.file, { day: usage.day, count: usage.count + 1, recent: [...usage.recent, this.now()] });
        return;
      }
      await delay(usage.recent[0]! + WINDOW_MS - this.now(), signal);
    }
  }
}

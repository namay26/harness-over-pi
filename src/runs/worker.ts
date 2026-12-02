import { randomUUID } from "node:crypto";
import { RunStore, type Lease } from "./store.ts";

// Treat permission errors and reused process IDs as live owners rather than risking takeover.
function processAlive(pid: number | undefined): boolean {
  if (!pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export class ProjectWorker {
  private lease: Lease;
  private heartbeatTimer: NodeJS.Timeout;
  private lost?: Error;
  readonly recovered: boolean;
  onLost?: (error: Error) => void;

  constructor(readonly store: RunStore, private ttlMs = 30_000) {
    const previous = store.currentLease();
    if (previous && processAlive(previous.pid)) throw new Error(`Project is owned by process ${previous.pid}; use its review page or stop it before starting another worker.`);
    this.recovered = !!previous || store.pending().some((run) => run.status === "running" || run.status === "interrupted");
    if (previous && previous.expiresAt > Date.now()) store.release(previous);
    this.lease = store.acquire(randomUUID(), ttlMs, process.pid);
    this.heartbeatTimer = setInterval(() => {
      try { this.lease = store.renewOwnedLease(this.lease, ttlMs); }
      catch (error) {
        this.lost = error as Error;
        clearInterval(this.heartbeatTimer);
        this.onLost?.(this.lost);
      }
    }, Math.max(100, Math.floor(ttlMs / 3)));
    this.heartbeatTimer.unref();
  }

  token(): Lease {
    this.assert();
    return this.lease;
  }

  assert(): void {
    if (this.lost) throw this.lost;
    if (this.lease.expiresAt <= Date.now() + this.ttlMs / 3) {
      this.lease = this.store.renewOwnedLease(this.lease, this.ttlMs);
    }
    this.store.assertLease(this.lease);
  }

  recover(): void {
    this.store.recover(this.token());
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    try { this.store.release(this.lease); } catch {}
  }
}

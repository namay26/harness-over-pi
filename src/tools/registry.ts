import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import type { Role } from "../config.ts";

export type Environment = "development" | "test";

export interface Capability {
  id: string;
  description: string;
  roles: Role[];
  environments: Environment[];
  effects: ("read" | "write" | "external")[];
  prerequisites: string[];
  timeoutMs: number;
  cost: "low" | "medium";
}

export interface ToolScope {
  role: Role;
  project: string;
  run: string;
  resource: string;
  environment: Environment;
}

export interface ToolEvent {
  type: "tool.started" | "tool.completed" | "tool.failed" | "capability.granted" | "capability.denied" | "capability.selected" | "capability.requested";
  tool?: string;
  capability: string;
  project: string;
  run: string;
  role: Role;
  durationMs?: number;
  route?: "discussion" | "small-change" | "feature";
  reason?: string;
}

interface Registration {
  capability: Capability;
  tool: ToolDefinition<any, any>;
  available?: () => string | undefined;
  authorize?: (params: Record<string, unknown>) => void;
}

interface Grant {
  scope: ToolScope;
  expiresAt: number;
}

const MAX_OUTPUT = 16_000;

// Limit returned context while retaining tool completion flags.
function boundedResult(result: Awaited<ReturnType<ToolDefinition<any, any>["execute"]>>) {
  let remaining = MAX_OUTPUT;
  const content = result.content.map((item) => {
    if (item.type !== "text") return item;
    const text = item.text.slice(0, remaining);
    remaining -= text.length;
    return { ...item, text: text.length < item.text.length ? `${text}\n[output truncated]` : text };
  });
  const details = JSON.stringify(result.details ?? {}).length > MAX_OUTPUT ? {} : result.details;
  return { ...result, content, details };
}

export class ToolRegistry {
  private registrations = new Map<string, Registration>();
  private grants = new Map<string, Grant>();

  constructor(
    readonly scope: Readonly<ToolScope>,
    private emit: (event: ToolEvent) => void = () => {},
    private now = Date.now,
    private policy: (capability: Capability) => boolean = () => true,
  ) {
    this.scope = Object.freeze({ ...scope });
  }

  register(registration: Registration): void {
    const { tool, capability } = registration;
    if (this.registrations.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    const existing = [...this.registrations.values()].find((r) => r.capability.id === capability.id);
    if (existing && JSON.stringify(existing.capability) !== JSON.stringify(capability)) {
      throw new Error(`Conflicting capability: ${capability.id}`);
    }
    this.registrations.set(tool.name, registration);
  }

  catalog(): { id: string; description: string; tools: string[]; unavailable?: string }[] {
    const capabilities = new Map<string, ReturnType<ToolRegistry["catalog"]>[number]>();
    for (const { capability, tool, available } of this.registrations.values()) {
      if (!this.allowed(capability)) continue;
      const entry = capabilities.get(capability.id) ?? {
        id: capability.id, description: capability.description, tools: [],
      };
      entry.tools.push(tool.name);
      entry.unavailable ??= available?.();
      capabilities.set(capability.id, entry);
    }
    return [...capabilities.values()];
  }

  grant(ids: string[], ttlMs = 60 * 60_000): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("Invalid grant lifetime");
    for (const id of ids) {
      const entries = [...this.registrations.values()].filter((r) => r.capability.id === id);
      if (!entries.length || entries.some((r) => !this.allowed(r.capability))) {
        this.event("capability.denied", id, undefined, undefined, "Role, environment, or task policy does not permit this capability.");
        throw new Error(`Capability is not permitted: ${id}`);
      }
      const missing = entries.map((r) => r.available?.()).find(Boolean);
      if (missing) {
        this.event("capability.denied", id, undefined, undefined, missing);
        throw new Error(missing);
      }
    }
    for (const id of ids) {
      this.grants.set(id, { scope: { ...this.scope }, expiresAt: this.now() + ttlMs });
      this.event("capability.granted", id);
    }
  }

  revoke(id: string): void {
    this.grants.delete(id);
  }

  activeNames(): string[] {
    return [...this.registrations.values()]
      .filter(({ capability }) => this.permitted(capability))
      .map(({ tool }) => tool.name);
  }

  definitions(): ToolDefinition<any, any>[] {
    return [...this.registrations.values()]
      .filter(({ capability }) => this.allowed(capability))
      .map((registration) => this.wrap(registration));
  }

  private allowed(capability: Capability): boolean {
    return capability.roles.includes(this.scope.role) && capability.environments.includes(this.scope.environment) && this.policy(capability);
  }

  private permitted(capability: Capability): boolean {
    const grant = this.grants.get(capability.id);
    return this.allowed(capability) && !!grant && grant.expiresAt > this.now()
      && Object.entries(this.scope).every(([key, value]) => grant.scope[key as keyof ToolScope] === value);
  }

  private event(type: ToolEvent["type"], capability: string, tool?: string, durationMs?: number, reason?: string): void {
    this.emit({ type, capability, tool, durationMs, reason, project: this.scope.project, run: this.scope.run, role: this.scope.role });
  }

  private wrap({ capability, tool, available, authorize }: Registration): ToolDefinition<any, any> {
    return {
      ...tool,
      execute: async (id, params, signal, update, context) => {
        const started = this.now();
        try {
          if (!this.permitted(capability)) throw new Error(`Capability not granted or expired: ${capability.id}`);
          const missing = available?.();
          if (missing) throw new Error(missing);
          if (!Value.Check(tool.parameters, params)) throw new Error(`Invalid parameters for ${tool.name}`);
          authorize?.(params as Record<string, unknown>);
          const timeout = AbortSignal.timeout(capability.timeoutMs);
          const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
          combined.throwIfAborted();
          this.event("tool.started", capability.id, tool.name);
          const result = await new Promise<Awaited<ReturnType<typeof tool.execute>>>((resolve, reject) => {
            const aborted = () => reject(combined.reason);
            combined.addEventListener("abort", aborted, { once: true });
            Promise.resolve().then(() => tool.execute(id, params, combined,
              update ? (partial) => update(boundedResult(partial)) : undefined, context))
              .then(resolve, reject).finally(() => combined.removeEventListener("abort", aborted));
          });
          combined.throwIfAborted();
          const bounded = boundedResult(result);
          this.event(result.isError ? "tool.failed" : "tool.completed", capability.id, tool.name, this.now() - started);
          return bounded;
        } catch (error) {
          this.event("tool.failed", capability.id, tool.name, this.now() - started);
          throw error;
        }
      },
    };
  }
}

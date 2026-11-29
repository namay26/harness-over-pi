import { describe, expect, it, vi } from "vitest";
import { InteractionBroker } from "../src/review/interactions.ts";

describe("interaction broker", () => {
  it("publishes a pending question and clears it exactly once after the viewed ID is answered", async () => {
    const onChange = vi.fn();
    const broker = new InteractionBroker({ onChange });
    const answer = broker.ask({ text: "Which database?", kind: "question" });
    const current = broker.snapshot()!;
    expect(current.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(onChange).toHaveBeenCalledWith(current);
    current.text = "mutated";
    expect(broker.snapshot()?.text).toBe("Which database?");
    broker.answer(current.id, "Postgres");
    await expect(answer).resolves.toBe("Postgres");
    expect(broker.snapshot()).toBeUndefined();
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    expect(() => broker.answer(current.id, "duplicate")).toThrow("stale");
  });

  it("rejects concurrent questions and stale IDs without consuming the actual question", async () => {
    const broker = new InteractionBroker();
    const first = broker.ask({ text: "First", kind: "approval" });
    const firstId = broker.snapshot()!.id;
    await expect(broker.ask({ text: "Second", kind: "question" })).rejects.toThrow("already pending");
    expect(() => broker.answer("stale", "yes")).toThrow("stale");
    broker.answer(firstId, "no");
    await expect(first).resolves.toBe("no");
    const second = broker.ask({ text: "Second", kind: "confirmation" });
    expect(broker.snapshot()!.id).not.toBe(firstId);
    expect(() => broker.answer(firstId, "yes")).toThrow("stale");
    expect(broker.answerCurrent("yes")).toBe(true);
    await expect(second).resolves.toBe("yes");
    expect(broker.answerCurrent("unrelated input")).toBe(false);
  });

  it("uses only explicit fallbacks and never invents an approval for a blank answer", async () => {
    const broker = new InteractionBroker();
    const approval = broker.ask({ text: "Approve?", kind: "approval" });
    broker.answerCurrent("   ");
    await expect(approval).resolves.toBe("");
    const fallback = broker.ask({ text: "Use default?", fallback: "no", kind: "confirmation" });
    broker.answerCurrent("");
    await expect(fallback).resolves.toBe("no");
  });

  it("clears immediately on abort, rejects the pending promise, and permits a fresh question", async () => {
    const broker = new InteractionBroker();
    const controller = new AbortController();
    const pending = broker.ask({ text: "Wait", kind: "question", signal: controller.signal });
    const rejection = expect(pending).rejects.toThrow("cancelled run");
    const staleId = broker.snapshot()!.id;
    controller.abort(new Error("cancelled run"));
    expect(broker.snapshot()).toBeUndefined();
    expect(() => broker.answer(staleId, "yes")).toThrow("stale");
    await rejection;
    const next = broker.ask({ text: "Again?", kind: "question" });
    broker.answerCurrent("ready");
    await expect(next).resolves.toBe("ready");
    await expect(broker.ask({ text: "Already aborted", kind: "question", signal: controller.signal })).rejects.toThrow("cancelled run");
    expect(broker.snapshot()).toBeUndefined();
  });

  it("rejects pending and future questions on close without treating the fallback as an answer", async () => {
    const broker = new InteractionBroker();
    const answer = broker.ask({ text: "Approve?", fallback: "yes", kind: "approval" });
    const rejection = expect(answer).rejects.toThrow("closed");
    broker.close();
    broker.close();
    expect(broker.snapshot()).toBeUndefined();
    await rejection;
    await expect(broker.ask({ text: "After close", kind: "question" })).rejects.toThrow("closed");
  });

  it("bounds input and preserves a pending question after an invalid answer", async () => {
    const broker = new InteractionBroker();
    await expect(broker.ask({ text: "x".repeat(4001), kind: "question" })).rejects.toThrow("4000");
    await expect(broker.ask({ text: "Question", fallback: "x".repeat(4001), kind: "question" })).rejects.toThrow("4000");
    const answer = broker.ask({ text: "Question", kind: "question" });
    expect(() => broker.answerCurrent("x".repeat(4001))).toThrow("4000");
    expect(broker.snapshot()).toBeDefined();
    broker.answerCurrent("valid");
    await expect(answer).resolves.toBe("valid");
  });

  it("does not strand pending promises when an observer throws", async () => {
    const broker = new InteractionBroker({ onChange: () => { throw new Error("observer failed"); } });
    const answer = broker.ask({ text: "Question", kind: "question" });
    broker.answerCurrent("answer");
    await expect(answer).resolves.toBe("answer");
  });
});

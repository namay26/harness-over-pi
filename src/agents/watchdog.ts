/** Calls `onStall` if no session event arrives for `idleMs` while no tool is running. */
export function watchStall(idleMs: number, onStall: () => void) {
  const tools = new Set<string>();
  let anonymousTools = 0;
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    if (tools.size === 0 && anonymousTools === 0) timer = setTimeout(onStall, idleMs);
  };
  arm();
  return {
    see(eventType: string, toolCallId?: string): void {
      if (eventType === "tool_execution_start") {
        if (toolCallId) tools.add(toolCallId);
        else anonymousTools++;
      }
      if (eventType === "tool_execution_end") {
        if (toolCallId) tools.delete(toolCallId);
        else anonymousTools = Math.max(0, anonymousTools - 1);
      }
      arm();
    },
    stop: () => clearTimeout(timer),
  };
}

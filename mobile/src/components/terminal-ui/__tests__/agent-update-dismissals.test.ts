import {
  agentUpdateRunKey,
  dismissAgentUpdate,
  isAgentUpdateDismissed,
  resetAgentUpdateDismissals,
} from "@/components/terminal-ui/agent-update-dismissals";

describe("agent update dismissals", () => {
  beforeEach(() => resetAgentUpdateDismissals());

  test("the same instant in two spellings is one run", () => {
    expect(agentUpdateRunKey("session-a", "2026-12-01T00:00:00")).toBe(
      agentUpdateRunKey("session-a", "2026-12-01T00:00:00Z"),
    );
    dismissAgentUpdate(agentUpdateRunKey("session-a", "2026-12-01T00:00:00+00:00"));
    expect(isAgentUpdateDismissed(agentUpdateRunKey("session-a", "2026-12-01T00:00:00"))).toBe(
      true,
    );
  });

  test("another start of the same session is another run", () => {
    dismissAgentUpdate(agentUpdateRunKey("session-a", "2026-12-01T00:00:00Z"));
    expect(isAgentUpdateDismissed(agentUpdateRunKey("session-a", "2026-12-02T00:00:00Z"))).toBe(
      false,
    );
  });
});

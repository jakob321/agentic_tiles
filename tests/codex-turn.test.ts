import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  codexRequest: vi.fn(),
  codexRespond: vi.fn(),
}));

vi.mock("../src/api", () => api);

import { answerUserInput, handleCodexEvent, loadChat, enqueueMessage, proposedPlan, startTurn, steerQueuedMessage } from "../src/codex";
import { useAppStore } from "../src/store";
import type { ThreadDetail } from "../src/types";

const thread: ThreadDetail = {
  id: "thread-a",
  preview: "Conversation",
  cwd: "/tmp/project",
  model: "model-a",
  reasoningEffort: "medium",
  createdAt: 1,
  updatedAt: 1,
  status: { type: "idle" },
  turns: [],
};

beforeEach(() => {
  api.codexRequest.mockReset();
  useAppStore.setState({
    threads: [thread],
    chats: {
      [thread.id]: {
        thread,
        liveItems: {},
        loading: false,
        loaded: true,
        resumed: false,
        running: false,
      },
    },
    threadSettings: {},
    queues: {},
    userInputRequests: {},
  });
});

describe("starting a turn", () => {
  it("resumes a read-only thread before sending and applies chat-specific settings", async () => {
    useAppStore.getState().setThreadSettings(thread.id, {
      model: "model-b",
      effort: "high",
      sandbox: "read-only",
      approvalPolicy: "never",
      networkAccess: true,
    });
    api.codexRequest
      .mockResolvedValueOnce({ thread })
      .mockResolvedValueOnce({ turn: { id: "turn-a" } });

    await startTurn(thread.id, "hello");

    expect(api.codexRequest).toHaveBeenNthCalledWith(1, "thread/resume", {
      threadId: thread.id,
    });
    expect(api.codexRequest).toHaveBeenNthCalledWith(
      2,
      "turn/start",
      expect.objectContaining({
        threadId: thread.id,
        model: "model-b",
        effort: "high",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: true },
      }),
    );
  });

  it("reports another client's active-writer ownership clearly", async () => {
    api.codexRequest.mockRejectedValueOnce(
      new Error(`thread ${thread.id} already has an active writer`),
    );

    await expect(startTurn(thread.id, "hello")).rejects.toThrow("read-only");
    expect(useAppStore.getState().chats[thread.id].error).toContain("another Codex client");
  });

  it("adds follow-up messages to the durable thread queue", async () => {
    api.codexRequest.mockResolvedValueOnce({
      queuedSubmission: {
        id: "queue-a",
        input: [{ type: "text", text: "follow up" }],
        clientUserMessageId: "client-a",
      },
    });

    await enqueueMessage(thread.id, "follow up");

    expect(api.codexRequest).toHaveBeenCalledWith(
      "thread/queue/add",
      expect.objectContaining({
        threadId: thread.id,
        input: [{ type: "text", text: "follow up" }],
        clientUserMessageId: expect.any(String),
      }),
    );
    expect(useAppStore.getState().queues[thread.id]).toHaveLength(1);
  });

  it("steers a queued message into the active turn before deleting it", async () => {
    const submission = {
      id: "queue-a",
      input: [{ type: "text", text: "change direction" }],
      clientUserMessageId: "client-a",
    };
    useAppStore.setState({
      chats: {
        [thread.id]: {
          thread: {
            ...thread,
            turns: [{ id: "turn-a", status: "inProgress", items: [] }],
          },
          liveItems: {},
          loading: false,
          loaded: true,
          resumed: true,
          running: true,
        },
      },
      queues: { [thread.id]: [submission] },
    });
    api.codexRequest.mockResolvedValueOnce({ turnId: "turn-a" }).mockResolvedValueOnce({});

    await steerQueuedMessage(thread.id, submission);

    expect(api.codexRequest).toHaveBeenNthCalledWith(1, "turn/steer", {
      threadId: thread.id,
      input: submission.input,
      clientUserMessageId: submission.clientUserMessageId,
      expectedTurnId: "turn-a",
    });
    expect(api.codexRequest).toHaveBeenNthCalledWith(2, "thread/queue/delete", {
      threadId: thread.id,
      queuedSubmissionId: submission.id,
    });
    expect(useAppStore.getState().queues[thread.id]).toEqual([]);
  });
});

describe("proposed plans", () => {
  it("only offers a plan when the latest turn completed with one", () => {
    const plan = { id: "plan-a", type: "plan", text: "1. Do it" };
    expect(proposedPlan([{ id: "t1", status: "completed", items: [plan] }])).toBe(plan);
    expect(proposedPlan([{ id: "t1", status: "inProgress", items: [plan] }])).toBeNull();
    expect(
      proposedPlan([
        { id: "t1", status: "completed", items: [plan] },
        { id: "t2", status: "completed", items: [{ id: "m", type: "agentMessage" }] },
      ]),
    ).toBeNull();
  });
});

describe("questions attached to Codex messages", () => {
  const item = {
    type: "agentMessage", id: "message-a", delivery: "async",
    text: "I need two decisions.",
    questions: [
      { title: "Which storage?", options: ["SQLite", "Files"] },
      { title: "Which path?", options: null },
    ],
  };
  const event = {
    method: "item/completed",
    params: { threadId: thread.id, turnId: "turn-a", item },
  };
  const answers = { "0": ["SQLite"], "1": ["db/local"] };
  const input = [{ type: "text", text: "Which storage?\nSQLite\n\nWhich path?\ndb/local" }];

  it("steers the originating turn, retaining both answers on failure", async () => {
    useAppStore.getState().setRunning(thread.id, true);
    handleCodexEvent(event);
    handleCodexEvent(event);
    const pending = () => useAppStore.getState().userInputRequests[thread.id];
    expect(pending()).toHaveLength(1);
    expect(pending()[0].questions).toMatchObject([
      { isOther: true, options: [{ label: "SQLite" }, { label: "Files" }] },
      { isOther: false, options: [] },
    ]);
    api.codexRequest.mockRejectedValueOnce(new Error("Disconnected"));
    await expect(answerUserInput(thread.id, pending()[0], answers)).rejects.toThrow("Disconnected");
    await answerUserInput(thread.id, pending()[0], answers);
    expect(api.codexRequest).toHaveBeenCalledWith("turn/steer", {
      threadId: thread.id, expectedTurnId: "turn-a", input,
    });
    expect(api.codexRespond).not.toHaveBeenCalled();
    expect(pending()).toEqual([]);
  });

  it("keeps a draft answerable when the agent finishes, clearing it on a new turn", () => {
    vi.stubGlobal("window", { setTimeout: vi.fn() });
    try {
      handleCodexEvent(event);
      handleCodexEvent({
        method: "turn/completed",
        params: { threadId: thread.id, turn: { id: "turn-a", status: "completed" } },
      });
      expect(useAppStore.getState().userInputRequests[thread.id]).toHaveLength(1);
      handleCodexEvent({
        method: "turn/started",
        params: { threadId: thread.id, turn: { id: "turn-b", status: "inProgress" } },
      });
      expect(useAppStore.getState().userInputRequests[thread.id]).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restores only unanswered questions and continues a completed plan in plan mode", async () => {
    useAppStore.setState({ chats: {} });
    useAppStore.getState().setThreadSettings(thread.id, { collaborationMode: "plan" });
    api.codexRequest.mockResolvedValueOnce({
      thread: { ...thread, turns: [{
        id: "turn-a", status: "completed",
        items: [{ ...item, id: "earlier" }, { id: "reply", type: "userMessage" }, item],
      }] },
    });
    await loadChat(thread.id);
    const pending = useAppStore.getState().userInputRequests[thread.id];
    expect(pending).toHaveLength(1);
    await answerUserInput(thread.id, pending[0], answers);
    expect(api.codexRequest).toHaveBeenLastCalledWith("turn/start", expect.objectContaining({
      threadId: thread.id, collaborationMode: expect.objectContaining({ mode: "plan" }), input,
    }));
  });
});

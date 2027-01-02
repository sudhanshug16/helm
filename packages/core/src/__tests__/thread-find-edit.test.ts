import { describe, expect, test } from "bun:test";
import { HelmCore } from "../core";

describe("threads.find and threads.editMessage", () => {
  test("threads.find locates matching messages inside one thread including older messages beyond page 1", () => {
    const core = new HelmCore({ seedDefaults: true });
    const a = core.createThread({ title: "Billing audit" });
    const b = core.createThread({ title: "Other thread" });

    // Post 60 messages in thread A so the earliest ones are beyond the default 50-message page.
    const oldest = core.replyToThread(a.id, { authorType: "owner", authorId: "owner", content: "Check vintage-needle invoice #1001" });
    for (let i = 0; i < 55; i++) {
      core.replyToThread(a.id, { authorType: "agent", authorId: core.getDefaultRoleId()!, content: `Routine reply ${i}` });
    }
    const newest = core.replyToThread(a.id, { authorType: "owner", authorId: "owner", content: "Re-check vintage-needle invoice #1002" });
    core.replyToThread(b.id, { authorType: "owner", authorId: "owner", content: "Unrelated vintage-needle in thread B" });

    // First page (50 newest) does not contain `oldest`.
    const page1 = core.listThreadMessages(a.id, { limit: 50 });
    expect(page1.items.some((m) => m.id === oldest.id)).toBe(false);

    // `threads.find` returns both matches in thread A in chronological order, and nothing from thread B.
    const found = core.findInThread({ threadId: a.id, query: "vintage-needle" });
    expect(found.total).toBe(2);
    expect(found.items.map((h) => h.messageId)).toEqual([oldest.id, newest.id]);
    expect(found.items[0]!.snippet).toContain("vintage-needle");
  });

  test("threads.editMessage edits only the last own message, keeps old versions readable, and starts a new run", () => {
    const core = new HelmCore({ seedDefaults: true });
    const thread = core.createThread({ title: "Draft email" });

    const first = core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", content: "Summarise Q2 numbers" });
    const reply = core.replyToThread(thread.id, { authorType: "agent", authorId: core.getDefaultRoleId()!, content: "Here is Q2." });

    // Agent messages cannot be edited.
    expect(() => core.editThreadMessage(thread.id, reply.id, "Tampered")).toThrow(/own messages/i);

    // First owner message IS still the last owner message -> editable!
    const edited = core.editThreadMessage(thread.id, first.message.id, "Summarise Q3 numbers", { wake: true });
    expect(edited.message.content).toBe("Summarise Q3 numbers");
    expect(edited.message.editedAt).toBeDefined();
    expect(edited.message.previousVersions).toHaveLength(1);
    expect(edited.message.previousVersions![0]!.content).toBe("Summarise Q2 numbers");
    expect(edited.runId).toBeDefined();
    // Prior run was cancelled when re-sending.
    expect(core.runs.require(first.runId!).status).toBe("cancelled");

    // Search index updated for the edited text.
    expect(core.findInThread({ threadId: thread.id, query: "Q3" }).items.map((h) => h.messageId)).toEqual([first.message.id]);

    // Once a newer owner message is sent, the earlier owner message can no longer be edited.
    const second = core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", content: "Now check Q4" });
    expect(() => core.editThreadMessage(thread.id, first.message.id, "Too late")).toThrow(/last message/i);

    // The newest owner message CAN be edited, and the older edited message keeps its previous version readable.
    const secondEdited = core.editThreadMessage(thread.id, second.message.id, "Now check Q4 forecast", { wake: false });
    expect(secondEdited.message.content).toBe("Now check Q4 forecast");
    expect(secondEdited.message.previousVersions?.[0]?.content).toBe("Now check Q4");
    expect(core.threads.getMessage(first.message.id)?.previousVersions?.[0]?.content).toBe("Summarise Q2 numbers");
  });
});

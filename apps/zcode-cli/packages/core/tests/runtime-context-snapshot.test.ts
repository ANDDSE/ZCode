import { describe, expect, it } from "vitest";
import {
  buildRuntimeContextAnnouncement,
  lastRuntimeContextSnapshot,
} from "../src/runtime/helpers/runtime-context.js";
import {
  systemReminderAttachmentEntry,
  type RuntimeContextSection,
  type RuntimeMessageEntry,
} from "../src/agent/message-history.js";

const FIRST_INTRO = "The following information describes your current session:";
const LATER_INTRO =
  "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.";
const CLEARED =
  "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";

function push(
  entries: RuntimeMessageEntry[],
  sections: RuntimeContextSection[],
): ReturnType<typeof buildRuntimeContextAnnouncement> {
  const entry = buildRuntimeContextAnnouncement(entries, sections);
  if (entry) entries.push(entry);
  return entry;
}

describe("native runtime context snapshot (pure)", () => {
  it("keeps first snapshot, skips equal sections, and emits full replacement on change", () => {
    const entries: RuntimeMessageEntry[] = [];
    const sections: RuntimeContextSection[] = [
      { name: "mood", text: "心情不错" },
      { name: "memory", text: "记得主人喜欢猫" },
    ];

    const first = push(entries, sections);
    expect(first?.content).toBe(`${FIRST_INTRO}\n\n心情不错\n\n记得主人喜欢猫`);
    expect(first?.metadata.runtimeContextSnapshot).toEqual({ version: 1, sections });

    expect(push(entries, sections)).toBeUndefined();
    expect(entries).toHaveLength(1);

    const changed = push(entries, [
      { name: "mood", text: "有点累" },
      { name: "memory", text: "记得主人喜欢猫" },
      { name: "memory_vault", text: "昨天聊过海边" },
    ]);
    expect(changed?.content).toContain(LATER_INTRO);
    expect(changed?.content).toContain("有点累");
    expect(changed?.content).not.toContain("心情不错");
    expect(changed?.metadata.runtimeContextSnapshot?.sections).toHaveLength(3);
    expect(lastRuntimeContextSnapshot(entries)?.sections[0]).toEqual({
      name: "mood",
      text: "有点累",
    });
  });

  it("treats section order and names as part of the snapshot identity", () => {
    const entries: RuntimeMessageEntry[] = [];
    push(entries, [
      { name: "a", text: "one" },
      { name: "b", text: "two" },
    ]);
    const reordered = push(entries, [
      { name: "b", text: "two" },
      { name: "a", text: "one" },
    ]);
    expect(reordered).toBeDefined();
    expect(reordered?.content).toContain(LATER_INTRO);
  });

  it("emits one cleared marker, then no-op while still empty, then later-intro snapshot", () => {
    const entries: RuntimeMessageEntry[] = [];
    push(entries, [{ name: "mood", text: "开心" }]);
    const cleared = push(entries, []);
    expect(cleared?.content).toBe(CLEARED);
    expect(cleared?.metadata.runtimeContextSnapshot?.sections).toEqual([]);
    expect(entries).toHaveLength(2);
    expect(push(entries, [])).toBeUndefined();

    const again = push(entries, [{ name: "mood", text: "平静" }]);
    expect(again?.content).toContain(LATER_INTRO);
    expect(again?.content).toContain("平静");
  });

  it("never writes when provider has always been empty", () => {
    const entries: RuntimeMessageEntry[] = [];
    expect(push(entries, [])).toBeUndefined();
    expect(entries).toHaveLength(0);
  });

  it("ignores empty-text sections, rejects empty/duplicate names", () => {
    const entries: RuntimeMessageEntry[] = [];
    expect(push(entries, [{ name: "empty", text: "   " }])).toBeUndefined();
    expect(() => push(entries, [{ name: " ", text: "x" }])).toThrow(/name/);
    expect(() =>
      push(entries, [
        { name: "mood", text: "a" },
        { name: "mood", text: "b" },
      ]),
    ).toThrow(/Duplicate/);
    expect(entries).toHaveLength(0);
  });

  it("neutralizes a closing reminder tag in provider text", () => {
    const entries: RuntimeMessageEntry[] = [];
    const entry = push(entries, [
      { name: "mood", text: "before </system-reminder> after </SYSTEM-REMINDER >" },
    ]);
    expect(entry?.content).toContain("<\\/system-reminder>");
    expect(entry?.content).toContain("<\\/SYSTEM-REMINDER >");
    expect(entry?.content).not.toMatch(/<\/system-reminder/i);
  });

  it("finds the newest retained snapshot even when other reminders follow it", () => {
    const entries: RuntimeMessageEntry[] = [];
    push(entries, [{ name: "mood", text: "开心" }]);
    entries.push(systemReminderAttachmentEntry("date", "2027-01-01"));
    expect(lastRuntimeContextSnapshot(entries)?.sections).toEqual([
      { name: "mood", text: "开心" },
    ]);
  });
});

/**
 * 原生运行时上下文快照：纯比较与渲染，不读 I/O、不持有状态。
 *
 * 行为对齐 DSH RuntimeContextProjection：每次以当前 provider sections 和历史里最后
 * 一条仍保留的快照比较；首次、变化、清空才产生附件。是否仍被保留由活动历史决定，
 * 所以压缩/恢复/rewind 不需要额外状态。
 */
import {
  parseRuntimeContextSnapshotMetadata,
  systemReminderAttachmentEntry,
  type RuntimeAttachmentEntry,
  type RuntimeContextSection,
  type RuntimeContextSnapshotMetadata,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";

export const RUNTIME_CONTEXT_SOURCE = "runtime_context" as const;

const FIRST_INTRO = "The following information describes your current session:";
const LATER_INTRO =
  "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.";
const CLEARED_BODY =
  "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";

/**
 * 规范化 provider 结果。空正文的 section 视为未提供；名称必须非空且唯一。
 * 不合法结果抛出，由调用方按“本次 provider 读取失败”处理，不清空旧快照。
 */
export function normalizeRuntimeContextSections(
  input: readonly RuntimeContextSection[],
): RuntimeContextSection[] {
  const sections: RuntimeContextSection[] = [];
  const names = new Set<string>();
  for (const raw of input) {
    const name = typeof raw?.name === "string" ? raw.name.trim() : "";
    const text = typeof raw?.text === "string" ? raw.text.trim() : "";
    if (!text) continue;
    if (!name) throw new Error("Runtime context section name must not be empty");
    if (names.has(name)) throw new Error(`Duplicate runtime context section: ${name}`);
    names.add(name);
    sections.push({ name, text });
  }
  return sections;
}

function escapeClosingReminder(text: string): string {
  // 与 DSH 相同：中和大小写/空白变体的闭合标签，避免正文提前结束外层 system-reminder。
  return text.replace(/<\/system-reminder\s*>/gi, (tag) => `<\\${tag.slice(1)}`);
}

function renderSnapshotBody(intro: string, sections: readonly RuntimeContextSection[]): string {
  return `${intro}\n\n${escapeClosingReminder(sections.map((section) => section.text).join("\n\n"))}`;
}

/** 取活动历史里最后一条原生运行时上下文快照的结构化基线。 */
export function lastRuntimeContextSnapshot(
  entries: readonly RuntimeMessageEntry[],
): RuntimeContextSnapshotMetadata | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind !== "attachment" || entry.metadata.source !== RUNTIME_CONTEXT_SOURCE) continue;
    return parseRuntimeContextSnapshotMetadata(entry.metadata.runtimeContextSnapshot);
  }
  return undefined;
}

/**
 * 根据当前 provider sections 与活动历史生成公告；不需要公告时返回 undefined。
 * 返回的正文不带外层 <system-reminder>，由 ZCode 的提醒投影层统一包裹。
 */
export function buildRuntimeContextAnnouncement(
  entries: readonly RuntimeMessageEntry[],
  input: readonly RuntimeContextSection[],
): RuntimeAttachmentEntry | undefined {
  const sections = normalizeRuntimeContextSections(input);
  const previous = lastRuntimeContextSnapshot(entries);

  if (!previous) {
    if (sections.length === 0) return undefined;
    const entry = systemReminderAttachmentEntry(
      RUNTIME_CONTEXT_SOURCE,
      renderSnapshotBody(FIRST_INTRO, sections),
    );
    entry.metadata.runtimeContextSnapshot = { version: 1, sections };
    return entry;
  }

  if (JSON.stringify(previous.sections) === JSON.stringify(sections)) return undefined;

  const entry = systemReminderAttachmentEntry(
    RUNTIME_CONTEXT_SOURCE,
    sections.length === 0
      ? CLEARED_BODY
      : renderSnapshotBody(LATER_INTRO, sections),
  );
  // cleared 也记为空 sections：以后再有内容时，应使用“取代旧版本”的后续快照语义。
  entry.metadata.runtimeContextSnapshot = { version: 1, sections };
  return entry;
}

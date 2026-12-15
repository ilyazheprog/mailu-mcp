import type { Email } from "./model.js";
import { hash } from "./approval.js";
export function normalizeSubject(subject: string): string {
  return subject
    .replace(/^(?:(?:re|fw|fwd|ответ|пересл)\s*:\s*)+/i, "")
    .trim()
    .toLocaleLowerCase();
}
function participants(message: Email): Set<string> {
  return new Set(
    [...message.from, ...message.to, ...message.cc].map((address) =>
      address.toLowerCase(),
    ),
  );
}
export function threadFor(
  messages: Email[],
  seed: Email,
): { messages: Email[]; inferred: boolean; conversation_id: string } {
  const matched = new Set<Email>([seed]),
    linked = new Set<string>(),
    subjects = normalizeSubject(seed.subject);
  const seedParticipants = participants(seed);
  let inferred = false;
  function include(message: Email) {
    matched.add(message);
    for (const id of [
      message.message_id,
      message.in_reply_to,
      ...message.references,
    ])
      if (id) linked.add(id);
  }
  include(seed);
  let changed = true;
  while (changed) {
    changed = false;
    for (const message of messages) {
      if (matched.has(message)) continue;
      const ids = [
        message.message_id,
        message.in_reply_to,
        ...message.references,
      ].filter(Boolean);
      const connected = ids.some((id) => linked.has(id));
      // Conservative fallback: only a missing Message-ID or linkage; matching subject and >=2 shared participants.
      const shared = [...participants(message)].filter((address) =>
        seedParticipants.has(address),
      ).length;
      const fallback =
        (!message.message_id ||
          (!message.in_reply_to && !message.references.length)) &&
        subjects.length > 0 &&
        normalizeSubject(message.subject) === subjects &&
        shared >= 2;
      if (connected || fallback) {
        include(message);
        changed = true;
        if (!connected) inferred = true;
      }
    }
  }
  const unique = new Map<string, Email>();
  for (const message of matched) {
    const key =
      message.message_id ||
      `${message.folder}:${message.uid_validity}:${message.uid}`;
    const location = {
      folder: message.folder,
      uid: message.uid,
      uid_validity: message.uid_validity,
    };
    const existing = unique.get(key);
    if (existing) {
      if (
        !existing.locations!.some(
          (item) =>
            item.folder === location.folder &&
            item.uid === location.uid &&
            item.uid_validity === location.uid_validity,
        )
      )
        existing.locations!.push(location);
    } else unique.set(key, { ...message, locations: [location] });
  }
  const ordered = [...unique.values()].sort(
    (a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.uid - b.uid,
  );
  return {
    messages: ordered,
    inferred,
    conversation_id: hash(
      [...linked].sort().length
        ? [...linked].sort()
        : [subjects, [...seedParticipants].sort()],
    ),
  };
}

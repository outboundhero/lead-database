// The AI Ark tab's sections (2026-12-12): every AI Ark pull starts there.
//   pull-people     today's people pulls, each into a table of its own (the default)
//   pull-companies  company pulls into the client's Companies table on the Clay tab
//   find-people     people runs into the client's People table on the Clay tab
// ?section= opens one, for the client in ?client=. The Clay tab's old
// ?pull=companies|people links come here (src/app/(app)/leads/clay/page.tsx).
// No imports, so pages, components and the tests can all read it.

export type AiArkSection = "pull-people" | "pull-companies" | "find-people";
export const AI_ARK_SECTIONS: AiArkSection[] = ["pull-people", "pull-companies", "find-people"];

/** ?section= as the tab reads it: anything else is Pull people. */
export function sectionOf(value: string | null | undefined): AiArkSection {
  return value === "pull-companies" || value === "find-people" ? value : "pull-people";
}

/** A link to the AI Ark tab: the client (if any), then the section (Pull people needs none). */
export function aiArkHref(tag: string | null | undefined, section: AiArkSection = "pull-people") {
  const sp = new URLSearchParams();
  if (tag) sp.set("client", tag);
  if (section !== "pull-people") sp.set("section", section);
  const qs = sp.toString();
  return `/leads/ai-ark${qs ? `?${qs}` : ""}`;
}

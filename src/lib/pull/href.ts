// Where the one pull lives: the Clay tab's one section (C2, the user 2026-12-17:
// "move it to the clay section"), beside its Find Companies (Clay) and Find
// People (Clay) sheets, for the client in ?client=. ?clay=pull opens it, as
// ?clay=companies|people open the two sheets. The run page, the history and
// the needs-attention lines link here. No imports, so pages, components and
// the tests can all read it.

/** A link to a client's one section (the Pull card, its Maps pull and its history) on the Clay tab. */
export function pullHref(tag: string | null | undefined): string {
  const sp = new URLSearchParams();
  if (tag) sp.set("client", tag);
  sp.set("clay", "pull");
  return `/leads/clay?${sp.toString()}`;
}

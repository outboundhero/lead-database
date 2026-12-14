"use client";

import Link from "next/link";
import { FullList } from "@/components/companies/list-parts";
import type { LinkedinKeywordsView, LinkedinSettingsView, NarrowedPlace, PlaceView } from "@/lib/linkedin/types";

// Every list a client's LinkedIn (AI Ark data) search uses, in full (2026-12-12;
// the client: the filter summary "says 'and 7 more' without showing them"). The
// AI Ark tab's LinkedIn card shows them beside the lists it edits; the pull
// panels' box for that search shows them under "Show the lists", read from GET
// /api/aiark/linkedin-settings (no AI Ark call). Clay values that are not sent
// come first, each group under its own reason: AI Ark has no value for some,
// and some Clay settings are not carried over at all.
//   LinkedinLists  the whole set; `onCard` leaves out what the card shows or
//                  edits itself (its own places and keywords, the places not
//                  searched, the keywords checked after the pull)
//   NotSearched, CheckedAfter  the card's live parts: it passes the lists of its
//                  unsaved preview, so they follow its edits

const fmt = (n: number) => n.toLocaleString("en-US");
const firstUp = (t: string) => (t ? t[0].toUpperCase() + t.slice(1) : t);
const bandsText = (bands: LinkedinSettingsView["standard"]["bands"]) =>
  bands.length ? `${bands.map((b) => (b.end ? `${fmt(b.start ?? 1)} to ${fmt(b.end)}` : `${fmt(b.start ?? 1)}+`)).join(", ")} employees` : "any size";

/** The Clay values not sent, one group per reason, values once each in their order. */
export function notSentGroups(list: LinkedinSettingsView["standard"]["notSent"]): Array<{ why: string; values: string[] }> {
  const by = new Map<string, string[]>();
  for (const x of list) {
    const values = by.get(x.why) ?? [];
    if (!values.includes(x.value)) values.push(x.value);
    by.set(x.why, values);
  }
  return [...by].map(([why, values]) => ({ why, values }));
}

/** Where a search's titles, sizes and industries come from (the one list order: saved, Clay, standard), in a few words. */
export function listsFromWords(from: LinkedinSettingsView["standard"]["from"] | string | null | undefined): string {
  if (from === "clay") return "this client's own Clay search lists";
  if (from === "saved") return "this client's filters saved in the People filters, which come before its Clay lists";
  return "the standard lists, the same for every client";
}

/** The Clay search's values that are not sent to AI Ark, under their reasons. */
export function NotSent({ notSent }: { notSent: LinkedinSettingsView["standard"]["notSent"] }) {
  const groups = notSentGroups(notSent);
  if (!groups.length) return null;
  const total = groups.reduce((n, g) => n + g.values.length, 0);
  return (
    <div className="space-y-1.5 rounded-xl bg-[var(--warning)]/10 px-3 py-2">
      <p className="text-[12.5px] font-medium text-[var(--warning)]">Not sent to AI Ark ({fmt(total)})</p>
      {groups.map((g) => (
        <FullList key={g.why} label={firstUp(g.why)} items={g.values} tone="warn" />
      ))}
    </div>
  );
}

/** The client's places a search leaves out because its sending rules don't reach them, and the states or countries it narrows. */
export function NotSearched({ notSearched, narrowed, rules }: { notSearched: PlaceView[]; narrowed: NarrowedPlace[]; rules: LinkedinSettingsView["rules"] }) {
  if (!rules.places) {
    return <p className="text-[12.5px] text-muted-foreground">The client&apos;s sending rules hold no places, so its places here are searched as they are.</p>;
  }
  if (!notSearched.length && !narrowed.length) {
    return <p className="text-[12.5px] text-muted-foreground">Every place is inside the client&apos;s sending rules.</p>;
  }
  return (
    <div className="space-y-2">
      {notSearched.length > 0 && (
        <div>
          <FullList label="Not searched: outside the client's sending rules" items={notSearched.map((p) => p.text)} tone="warn" />
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            Nobody is searched for there, so nothing is paid for that could never be sent. Adding them to the client&apos;s rules (the{" "}
            <Link className="underline" href="/clients">
              Clients page
            </Link>{" "}
            or the onboarding sheet) brings them in. The client&apos;s own list here stays as it is.
          </p>
        </div>
      )}
      {narrowed.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[12.5px] font-medium">Searched only where the client&apos;s rules reach inside them ({fmt(narrowed.length)})</p>
          {narrowed.map((n) => (
            <FullList key={n.entry.text} label={n.entry.text} items={n.into.map((x) => x.text)} />
          ))}
        </div>
      )}
    </div>
  );
}

/** The excluded keywords: how many, what AI Ark is sent, and the ones we check after the pull because its request can't hold them. */
export function CheckedAfter({ keywords }: { keywords: LinkedinKeywordsView }) {
  const n = keywords.checkedAfter.length;
  return (
    <div>
      <p className="text-[12.5px]">
        Excluded keywords: {fmt(keywords.union)} in all, sent to AI Ark as {fmt(keywords.sent)} phrases
        {n ? `; ${fmt(n)} more checked by us after the pull.` : ", all of them in the request."}
      </p>
      {n > 0 && (
        <div className="mt-1">
          <FullList label="Checked by us after the pull, because AI Ark's request can't hold them" items={keywords.checkedAfter} />
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            Every company and person the search finds is checked against all of the client&apos;s keywords before anything more is spent on it or it is
            listed, and a match is left out.
          </p>
        </div>
      )}
    </div>
  );
}

/** Every list the search uses. On the LinkedIn card (`onCard`), what the card edits or shows live is left out. */
export function LinkedinLists({ view, onCard = false }: { view: LinkedinSettingsView; onCard?: boolean }) {
  const s = view.standard;
  const f = s.filters;
  const people = view.kind === "people";
  return (
    <div className="space-y-3">
      <NotSent notSent={s.notSent} />
      <div className="space-y-2">
        <p className="text-[12px] text-muted-foreground">Titles, sizes and industries: {listsFromWords(s.from)}.</p>
        {people && <FullList label="Job titles" items={f.titles} from={`${s.titleMode.toLowerCase()} match`} empty="Any title" />}
        {people && <FullList label="Titles left out" items={f.exclude_titles} empty="None" />}
        {people && f.seniority.length > 0 && <FullList label="Seniority" items={f.seniority} />}
        <p className="text-[12px] text-muted-foreground">
          <span className="font-medium">Company sizes:</span> {bandsText(s.bands)}
          {people && s.peoplePerCompany ? `. At most ${fmt(s.peoplePerCompany)} people a company` : ""}.
        </p>
        {f.industries.length > 0 && <FullList label="Industries to find" items={f.industries} />}
        <FullList label="Industries left out" items={f.exclude_industries} empty="None" />
        {s.renamed.length > 0 && <FullList label="Sent under AI Ark's name for the same industry" items={s.renamed.map((r) => `${r.from} = ${r.to}`)} />}
        <p className="text-[12px] text-muted-foreground">
          <span className="font-medium">Company types left out:</span> {s.companyTypes.map((t) => t.replace(/_/g, " ").toLowerCase()).join(", ") || "none"}.
        </p>
      </div>
      {!onCard && (
        <div className="space-y-2">
          <FullList label="Places searched" items={view.placesSent.map((p) => p.text)} empty="None" />
          {view.notSearched.length > 0 && (
            <FullList label="Not searched: outside the client's sending rules" items={view.notSearched.map((p) => p.text)} tone="warn" />
          )}
          {view.narrowed.map((n) => (
            <FullList key={n.entry.text} label={`${n.entry.text}: searched only where the client's rules reach inside it`} items={n.into.map((x) => x.text)} />
          ))}
          <FullList label="Places left out" items={view.own.exclude_locations.map((p) => p.text)} empty="None" />
          {view.own.unplaced.length > 0 && (
            <FullList label="Places from Clay we could not match (never searched)" items={view.own.unplaced.map((u) => `${u.value}: ${u.why}`)} tone="warn" />
          )}
        </div>
      )}
      <div className="space-y-2">
        {!onCard && <FullList label="This client's excluded keywords" items={view.own.exclude_keywords} empty="None" />}
        <FullList label="Standard keywords, sent first" items={s.keywords} empty="None" />
        <FullList
          label={`The built-in list “${s.competitors.name}”`}
          items={s.competitors.terms}
          from={
            <Link href={s.competitors.editHref} className="underline">
              edit it on the Lists page
            </Link>
          }
          empty="None"
        />
        {!onCard && view.keywords.checkedAfter.length > 0 && (
          <FullList label="Checked by us after the pull, because AI Ark's request can't hold them" items={view.keywords.checkedAfter} />
        )}
      </div>
    </div>
  );
}

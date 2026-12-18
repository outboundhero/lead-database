// OpenAI's chat completions for the onboarding-sheet sync
// (scripts/sync-client-targeting-from-sheet.mjs), from a stub, for
// scripts/test-client-location.mjs and scripts/test-target-categories.mjs.
// installChatStub() replaces fetch for the whole process: it answers the
// sync's three passes at api.openai.com/v1/chat/completions, and refuses and
// counts every other address. Nothing here reaches a network or reads a key.
//
// The passes, told apart by their messages:
//   categories  (Pass B) a call with a system message: {tag: {include, exclude}}
//               for every "TAG:" line of the user message
//   location    (Pass A) a user message holding "inclusion-location list"
//   exclusion   (Pass C) anything else: one comma list
// Every answer is {choices: [{finish_reason, message: {content}}], usage}.
//
// The returned state steers and records it:
//   calls                   each pass's calls
//   locationAsked           every location prompt sent, in order
//   onLocation              awaited with each location prompt before the answer
//   locationReply           the location pass's answer
//   exclusionReply          the exclusion pass's answer when set
//   categoriesDrop          a Set of tags the categories answer leaves out (a failed pass for them)
//   categoriesReply         an object of tag -> the answer for that tag (any JSON: a reply that is
//                           not one too); a tag it lacks gets {include: [], exclude: []}
//   categoriesStatus        an HTTP status that fails the categories call (400 fails at once; never
//                           429 or 5xx, which the sync waits 2, 8 and 30 seconds on before it retries)
//   categoriesFinish        a finish_reason for the categories answer ("length": cut short)
//   categoriesBody          the last categories request body
//   categoriesAsked         each categories call's clients as sent: [{tag, include, exclude}]
//   onCategories            awaited with each categories call's clients before the answer (another
//                           writer can act while the sync waits on its reply)
//   keyed                   calls whose Authorization header carried a key (the tests drop every key)
//   refused                 calls to any other address

/** Replaces fetch with the stub; returns its state (above). */
export function installChatStub() {
  const ai = {
    calls: { location: 0, categories: 0, exclusion: 0 },
    locationAsked: [], refused: 0, onLocation: null, locationReply: "illinois: decatur, peoria", exclusionReply: null, categoriesDrop: null,
    categoriesReply: null, categoriesStatus: null, categoriesFinish: null, categoriesBody: undefined, categoriesAsked: [], onCategories: null, keyed: 0,
  };
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    if (u.hostname === "api.openai.com" && u.pathname === "/v1/chat/completions") {
      const auth = String(new Headers(init.headers ?? {}).get("authorization") ?? "");
      if (!/^Bearer (undefined)?$/.test(auth)) ai.keyed++;
      const body = JSON.parse(String(init.body ?? "{}"));
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      let content;
      let finish = "stop";
      if (msgs[0]?.role === "system") {
        ai.calls.categories++;
        ai.categoriesBody = body;
        const user = String(msgs[1]?.content ?? "");
        ai.categoriesAsked.push(user.split("\n===\n").map((block) => {
          const m = /^([A-Z0-9_&-]+):\nINCLUDE: ([\s\S]*)\nEXCLUDE: ([\s\S]*)$/.exec(block);
          return m ? { tag: m[1], include: m[2], exclude: m[3] } : { tag: null, block };
        }));
        await ai.onCategories?.(ai.categoriesAsked.at(-1));
        if (ai.categoriesStatus) {
          return new Response(JSON.stringify({ error: { message: "a made-up failure" } }), { status: ai.categoriesStatus, headers: { "content-type": "application/json" } });
        }
        const tags = [...user.matchAll(/^([A-Z0-9_&-]+):$/gm)].map((m) => m[1]);
        content = JSON.stringify(Object.fromEntries(tags.filter((t) => !ai.categoriesDrop?.has(t))
          .map((t) => [t, ai.categoriesReply && t in ai.categoriesReply ? ai.categoriesReply[t] : { include: [], exclude: [] }])));
        finish = ai.categoriesFinish ?? "stop";
      } else if (String(msgs[0]?.content ?? "").includes("inclusion-location list")) {
        ai.calls.location++;
        ai.locationAsked.push(String(msgs[0].content));
        await ai.onLocation?.(String(msgs[0].content));
        content = ai.locationReply;
      } else {
        ai.calls.exclusion++;
        content = ai.exclusionReply ?? "restaurant, restaurants, xq2 diner";
      }
      return new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    ai.refused++;
    throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
  };
  return ai;
}

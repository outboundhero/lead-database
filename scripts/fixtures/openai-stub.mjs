// OpenAI's chat completions from a stub, for a script a test runs as a child
// process: node --import ./scripts/fixtures/openai-stub.mjs <script>. It
// replaces fetch before the script loads: api.openai.com/v1/chat/completions
// answers {"results": [...]} from OPENAI_STUB (JSON), every other address is
// refused (and said on stderr: "[openai-stub] refused <host>"). Nothing here
// reaches a network or reads a key. Used by scripts/test-lead-places.mjs for
// the company inference's AI pass (scripts/infer-company-locations.mjs) and the
// Unresolved queue's AI resolver (scripts/resolve-unresolved-locations.mjs).
//
// The request's user message is a JSON list of items, each with its index i;
// an item gets the answer OPENAI_STUB names for it, with that i, else none
// (so the script reads it as unknown):
//   byText     the resolver's first pass, by the item's text: {kind, country, state_code, city}
//   byCompany  the resolver's per-lead pass, by the item's company: {country, state_code, confidence}
//   byName     the inference's AI pass, by the item's company name: {city, state_code, country, confidence}

const spec = JSON.parse(process.env.OPENAI_STUB || "{}");
let calls = 0;

globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  if (u.hostname !== "api.openai.com" || u.pathname !== "/v1/chat/completions") {
    console.error(`[openai-stub] refused ${u.hostname}`);
    throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
  }
  calls++;
  const body = JSON.parse(String(init.body ?? "{}"));
  const user = (Array.isArray(body.messages) ? body.messages : []).find((m) => m?.role === "user")?.content ?? "[]";
  let items = [];
  try {
    items = JSON.parse(String(user));
  } catch {
    items = [];
  }
  const results = (Array.isArray(items) ? items : []).flatMap((it) => {
    const a = spec.byText?.[it?.text] ?? spec.byCompany?.[it?.company] ?? spec.byName?.[it?.name];
    return a ? [{ i: it.i, ...a }] : [];
  });
  return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ results }) } }], usage: {} }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

process.on("exit", () => console.error(`[openai-stub] ${calls} call(s) answered`));

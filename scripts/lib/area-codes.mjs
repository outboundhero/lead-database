// The North American Numbering Plan's geographic area codes: a phone number's
// first three digits (after the 1) to the US state or Canadian province that
// owns them. A leaf module, no imports: scripts/infer-company-locations.mjs
// places a company by its phone with it (its C2 tier), and the Facebook steps
// (C8, scripts/lib/enrich/facebook.mjs phoneRegion) read whether a page's phone
// is a local number of the row's state. Geographic codes only: toll-free codes
// (800, 833, 844, 855, 866, 877, 888) and the other non-geographic ones (500,
// 900 and the like) are in no list. Moved here unchanged from
// infer-company-locations.mjs (the C8 fix, 2026-12-22).

/** The US states' (and DC's) area codes. */
export const US_AREA_CODES = Object.freeze({
  AL:["205","251","256","334","659","938"], AK:["907"], AZ:["480","520","602","623","928"],
  AR:["327","479","501","870"], CA:["209","213","279","310","323","341","350","408","415","424","442","510","530","559","562","619","626","628","650","657","661","669","707","714","747","760","805","818","820","831","840","858","909","916","925","949","951"],
  CO:["303","719","720","970","983"], CT:["203","475","860","959"], DE:["302"],
  DC:["202","771"], FL:["239","305","321","352","386","407","448","561","645","656","689","727","754","772","786","813","850","863","904","941","954"],
  GA:["229","404","470","478","678","706","762","770","912","943"], HI:["808"],
  ID:["208","986"], IL:["217","224","309","312","331","447","618","630","708","773","779","815","847","861","872"],
  IN:["219","260","317","463","574","765","812","930"], IA:["319","515","563","641","712"],
  KS:["316","620","785","913"], KY:["270","364","502","606","859"],
  LA:["225","318","337","504","985"], ME:["207"], MD:["240","301","410","443","667"],
  MA:["339","351","413","508","617","774","781","857","978"],
  MI:["231","248","269","313","517","586","616","679","734","810","906","947","989"],
  MN:["218","320","507","612","651","763","924","952"], MS:["228","601","662","769"],
  MO:["314","417","557","573","636","660","816","975"], MT:["406"],
  NE:["308","402","531"], NV:["702","725","775"], NH:["603"],
  NJ:["201","551","609","640","732","848","856","862","908","973"],
  NM:["505","575"], NY:["212","315","329","332","347","363","516","518","585","607","624","631","646","680","716","718","838","845","914","917","929","934"],
  NC:["252","336","472","704","743","828","910","919","980","984"], ND:["701"],
  OH:["216","220","234","283","326","330","380","419","440","513","567","614","740","937"],
  OK:["405","539","572","580","918"], OR:["458","503","541","971"],
  PA:["215","223","267","272","412","445","484","570","582","610","717","724","814","835","878"],
  RI:["401"], SC:["803","821","839","843","854","864"], SD:["605"],
  TN:["423","615","629","731","865","901","931"],
  TX:["210","214","254","281","325","346","361","409","430","432","469","512","682","713","726","737","806","817","830","903","915","936","940","945","956","972","979"],
  UT:["385","435","801"], VT:["802"], VA:["276","434","540","571","686","703","757","804","826","948"],
  WA:["206","253","360","425","509","564"], WV:["304","681"],
  WI:["262","274","414","534","608","715","920"], WY:["307"],
});

/** Canada's provinces' and territories' area codes (867, 902 and 782 are shared by two or three of them). */
export const CA_AREA_CODES = Object.freeze({
  AB:["368","403","587","780","825"], BC:["236","250","257","604","672","778"],
  MB:["204","431","584"], NB:["428","506"], NL:["709","879"], NS:["782","902"],
  ON:["226","249","289","343","365","382","416","437","519","548","613","647","683","705","742","753","807","905","942"],
  PE:["782","902"], QC:["263","354","367","418","438","450","468","514","579","581","819","873"],
  SK:["306","474","639"], YT:["867"], NT:["867"], NU:["867"],
});

/**
 * An area code to { state, country }: a US code to its state ("US"), a Canadian one to its province ("CA"); a code two
 * or three provinces share (867, 902, 782) to its country alone (state null).
 *
 * @type {Map<string, { state: string | null, country: "US" | "CA" }>}
 */
export const AREA_TO_STATE = new Map();
for (const [st, codes] of Object.entries(US_AREA_CODES)) for (const c of codes) AREA_TO_STATE.set(c, { state: st, country: "US" });
for (const [st, codes] of Object.entries(CA_AREA_CODES)) for (const c of codes) {
  if (!AREA_TO_STATE.has(c)) AREA_TO_STATE.set(c, { state: st, country: "CA" });
  else if (AREA_TO_STATE.get(c)?.country === "CA") AREA_TO_STATE.delete(c); // shared CA codes (867/902/782) ambiguous province -> keep country-level
}
for (const c of ["867", "902", "782"]) AREA_TO_STATE.set(c, { state: null, country: "CA" });

/** The toll-free area codes: a number with one is nobody's place. */
export const TOLL_FREE_AREA_CODES = Object.freeze(["800", "833", "844", "855", "866", "877", "888"]);

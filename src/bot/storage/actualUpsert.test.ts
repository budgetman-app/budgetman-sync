import {
  computeCardKey,
  computeStableKey,
  isPlaceholderPayee,
  merchantsConflict,
  planActualUpsert,
  PENDING_NOTE,
  type ExistingActualTx,
  type IncomingTx,
} from "./actualUpsert.js";

describe("computeStableKey", () => {
  const charge = {
    originalAmount: 20,
    originalCurrency: "USD",
    account: "0041",
  };

  it("is a signature independent of date and description (only amount+currency+account)", () => {
    // The key no longer bakes date/description, so FIBI re-stamping either does
    // not spawn a new key -> no duplicate.
    expect(computeStableKey(charge)).toBe(computeStableKey({ ...charge }));
    expect(computeStableKey(charge).startsWith("pend:sig_")).toBe(true);
  });

  it("keys on the SIGNED amount: +X and -X get different keys (no debit/credit collapse)", () => {
    expect(computeStableKey(charge)).not.toBe(
      computeStableKey({ ...charge, originalAmount: -20 }),
    );
  });

  it("differs when amount, currency, or account differ", () => {
    expect(computeStableKey(charge)).not.toBe(
      computeStableKey({ ...charge, originalCurrency: "EUR" }),
    );
    expect(computeStableKey(charge)).not.toBe(
      computeStableKey({ ...charge, originalAmount: 21 }),
    );
    expect(computeStableKey(charge)).not.toBe(
      computeStableKey({ ...charge, account: "9999" }),
    );
  });
});

describe("signature-key drift tolerance (non-card pending)", () => {
  // Two real production bugs this fixes: a +₪890 reserve credit re-duplicating
  // when its pending date shifted 08-02->08-03, and a +₪48 reserve credit not
  // collapsing pending->settled because FIBI reported a slightly different
  // description on settle.
  const SIG = computeStableKey({
    originalAmount: 890,
    originalCurrency: "ILS",
    account: "900100",
  });
  const sigPending = (over: Partial<IncomingTx> = {}): IncomingTx => ({
    baseKey: SIG,
    settledImportedId: "settled-890",
    isPending: true,
    amount: 89000, // +₪890 credit
    date: "2026-08-02",
    matchDate: "2026-08-02",
    payeeName: "ביטוח לאומי מיל",
    notes: "",
    ...over,
  });
  const existingSig = (
    over: Partial<ExistingActualTx> = {},
  ): ExistingActualTx => ({
    id: "e1",
    imported_id: SIG,
    amount: 89000,
    cleared: false,
    notes: PENDING_NOTE,
    date: "2026-08-02",
    ...over,
  });

  it("(a) collapses a pending credit whose date shifts 08-02 -> 08-03 into ONE row", () => {
    const plan = planActualUpsert(
      [sigPending({ date: "2026-08-03", matchDate: "2026-08-03" })],
      [existingSig()],
    );
    expect(plan.adds).toHaveLength(0); // no duplicate
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0].id).toBe("e1");
    expect(plan.updates[0].fields.date).toBe("2026-08-03"); // window tracks the drift
    expect("amount" in plan.updates[0].fields).toBe(false); // amount unchanged
  });

  it("(b) collapses pending -> settled despite a mutated description", () => {
    const SIG48 = computeStableKey({
      originalAmount: 48,
      originalCurrency: "ILS",
      account: "900100",
    });
    const existing: ExistingActualTx[] = [
      {
        id: "p48",
        imported_id: SIG48,
        amount: 4800,
        cleared: false,
        notes: PENDING_NOTE,
        date: "2026-08-02",
      },
    ];
    const settledDrift: IncomingTx = {
      baseKey: SIG48, // same signature — description is NOT in the key
      settledImportedId: "s48",
      isPending: false,
      amount: 4800,
      date: "2026-08-03", // a day later, within the window
      matchDate: "2026-08-03",
      payeeName: '081מופ"ת מילואי', // differs from the pending "081 מופ"ת מילואים"
      notes: "",
    };
    const plan = planActualUpsert([settledDrift], existing);
    expect(plan.adds).toHaveLength(0); // collapses, no duplicate
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0].id).toBe("p48");
    expect(plan.updates[0].fields).toMatchObject({
      cleared: true,
      imported_id: "s48",
    });
  });

  it("(c) does not over-collapse two distinct same-amount transactions weeks apart", () => {
    const existing: ExistingActualTx[] = [
      existingSig({ id: "old", date: "2026-07-10" }), // weeks before
    ];
    const plan = planActualUpsert(
      [sigPending({ date: "2026-08-02", matchDate: "2026-08-02" })],
      existing,
    );
    expect(plan.updates).toHaveLength(0); // the 07-10 row is out of window
    expect(plan.adds).toHaveLength(1); // a new, distinct pending row
    expect(plan.adds[0].imported_id).toBe(`${SIG}#1`); // coexists, no id collision
  });

  it("is idempotent: re-scraping an unchanged pending row does nothing", () => {
    const plan = planActualUpsert([sigPending()], [existingSig()]);
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates).toHaveLength(0);
  });

  it("does NOT collapse a -890 debit onto the +890 credit within the window", () => {
    // Same currency+account+day, opposite sign: signed key keeps them distinct.
    const debitKey = computeStableKey({
      originalAmount: -890,
      originalCurrency: "ILS",
      account: "900100",
    });
    expect(debitKey).not.toBe(SIG);
    const plan = planActualUpsert(
      [
        sigPending({
          baseKey: debitKey,
          amount: -89000, // -₪890 debit, same day as the +890 credit row
          payeeName: "חיוב כלשהו",
        }),
      ],
      [existingSig()], // the +₪890 credit
    );
    expect(plan.updates).toHaveLength(0); // credit untouched
    expect(plan.adds).toHaveLength(1); // debit added as its own row
    expect(plan.adds[0].imported_id).toBe(debitKey);
  });
});

describe("account-wide imported_id collision (takenImportedIds)", () => {
  // Production bug: October's rent (-₪3850, 10-04) shares the date-independent
  // `sig_` key with September's rent (09-03). The Sep row sat outside the scrape
  // window, so slot 0 looked free; the add was minted with Sep's imported_id and
  // Actual (which matches imported_id account-wide) silently ignored it.
  const RENT = computeStableKey({
    originalAmount: -3850,
    originalCurrency: "ILS",
    account: "900100",
  });
  const rent = (over: Partial<IncomingTx> = {}): IncomingTx => ({
    baseKey: RENT,
    settledImportedId: "settled-rent-oct",
    isPending: true,
    cleared: true,
    amount: -385000,
    date: "2026-10-04",
    matchDate: "2026-10-04",
    payeeName: "העברת שכר דירה",
    notes: "",
    ...over,
  });

  it("(a) a same-amount row a month later skips the out-of-window holder of slot 0", () => {
    // The Sep row is NOT in the windowed `existing`, only in the taken set.
    const plan = planActualUpsert([rent()], [], {
      takenImportedIds: new Set([RENT, "unrelated-id"]),
    });
    expect(plan.updates).toHaveLength(0);
    expect(plan.adds).toHaveLength(1);
    expect(plan.adds[0].imported_id).toBe(`${RENT}#1`);
    expect(plan.adds[0]).toMatchObject({ amount: -385000, cleared: true });
  });

  it("(b) slots 0 and #1 both taken account-wide -> #2", () => {
    const plan = planActualUpsert([rent({ date: "2026-11-03" })], [], {
      takenImportedIds: new Set([RENT, `${RENT}#1`]),
    });
    expect(plan.adds).toHaveLength(1);
    expect(plan.adds[0].imported_id).toBe(`${RENT}#2`);
  });

  it("(c) a within-window pending -> settled collapse still collapses", () => {
    const existing: ExistingActualTx[] = [
      {
        id: "oct",
        imported_id: `${RENT}#1`,
        amount: -385000,
        cleared: false,
        notes: null,
        date: "2026-10-04",
      },
    ];
    const plan = planActualUpsert(
      [
        rent({
          isPending: false,
          cleared: undefined,
          date: "2026-10-05",
          matchDate: "2026-10-05",
        }),
      ],
      existing,
      { takenImportedIds: new Set([RENT, `${RENT}#1`]) },
    );
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0].id).toBe("oct");
    expect(plan.updates[0].fields).toMatchObject({
      cleared: true,
      imported_id: "settled-rent-oct",
    });
  });

  it("is idempotent: the next run updates/no-ops the #1 row instead of adding again", () => {
    const existing: ExistingActualTx[] = [
      {
        id: "oct",
        imported_id: `${RENT}#1`,
        amount: -385000,
        cleared: true,
        notes: null,
        date: "2026-10-04",
      },
    ];
    const plan = planActualUpsert([rent()], existing, {
      takenImportedIds: new Set([RENT, `${RENT}#1`]),
    });
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates).toHaveLength(0);
  });

  it("does not re-add a pending row whose settled id is already posted outside the window", () => {
    const plan = planActualUpsert([rent()], [], {
      takenImportedIds: new Set(["settled-rent-oct"]),
    });
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates).toHaveLength(0);
  });

  it("without the option, allocation is windowed-only (unchanged default)", () => {
    const plan = planActualUpsert([rent()], []);
    expect(plan.adds[0].imported_id).toBe(RENT);
  });
});

const BASE = "pend:123";
const SETTLED_ID = "settled-abc";

function pending(over: Partial<IncomingTx> = {}): IncomingTx {
  return {
    baseKey: BASE,
    settledImportedId: SETTLED_ID,
    isPending: true,
    amount: -6004, // -₪60.04
    date: "2026-07-03",
    payeeName: "UPSTASH",
    notes: "",
    ...over,
  };
}
function settled(over: Partial<IncomingTx> = {}): IncomingTx {
  return { ...pending(over), isPending: false, ...over };
}
function existingPending(
  over: Partial<ExistingActualTx> = {},
): ExistingActualTx {
  return {
    id: "row1",
    imported_id: BASE,
    amount: -6004,
    cleared: false,
    notes: PENDING_NOTE,
    ...over,
  };
}

describe("planActualUpsert", () => {
  it("adds a new pending charge as uncleared with the base key", () => {
    const { adds, updates } = planActualUpsert([pending()], []);
    expect(updates).toHaveLength(0);
    expect(adds).toHaveLength(1);
    expect(adds[0]).toMatchObject({
      imported_id: BASE,
      amount: -6004,
      cleared: false,
      notes: "", // owner-only field — sync writes empty
      payee_name: "UPSTASH",
    });
  });

  it("settles a pending twin in place: no duplicate, upgraded id, notes untouched", () => {
    const existing = [existingPending({ amount: -29500 })]; // pending estimate ₪295.00
    const { adds, updates } = planActualUpsert(
      [settled({ amount: -29644 })], // final ₪296.44
      existing,
    );
    expect(adds).toHaveLength(0); // never a duplicate
    expect(updates).toHaveLength(1);
    expect(updates[0].id).toBe("row1");
    expect(updates[0].fields).toEqual({
      amount: -29644,
      cleared: true,
      imported_id: SETTLED_ID,
    });
    expect("notes" in updates[0].fields).toBe(false); // never overwrites owner notes
  });

  it("preserves the owner's own note through a settle (never in the update)", () => {
    const existing = [
      existingPending({ amount: -29500, notes: "my receipt #42" }),
    ];
    const { updates } = planActualUpsert(
      [settled({ amount: -29644 })],
      existing,
    );
    expect(updates).toHaveLength(1);
    expect("notes" in updates[0].fields).toBe(false); // owner's "my receipt #42" untouched
    // category is never part of an update
    expect("category" in updates[0].fields).toBe(false);
  });

  it("is idempotent once settled (settled id already present)", () => {
    const existing = [
      {
        id: "row1",
        imported_id: SETTLED_ID,
        amount: -29644,
        cleared: true,
        notes: "",
      },
    ];
    const { adds, updates } = planActualUpsert(
      [settled({ amount: -29644 })],
      existing,
    );
    expect(adds).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it("(stuck-row a) finalizes a row imported UNCLEARED under the settled id: cleared+date only", () => {
    // A card charge imported uncleared under an id that equals its later
    // settledImportedId used to hit `continue` forever and never clear.
    const existing = [
      {
        id: "r",
        imported_id: SETTLED_ID,
        amount: -5131,
        cleared: false,
        notes: "keep me",
        date: "2026-08-20", // future monthly placeholder it got stuck on
      },
    ];
    const { adds, updates } = planActualUpsert(
      [settled({ amount: -5131, date: "2026-08-04" })], // real charge date
      existing,
      { updateDateOnSettle: true },
    );
    expect(adds).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0].id).toBe("r");
    expect(updates[0].fields).toEqual({ cleared: true, date: "2026-08-04" });
    // amount/notes/imported_id/category are left untouched
    expect("amount" in updates[0].fields).toBe(false);
    expect("notes" in updates[0].fields).toBe(false);
    expect("imported_id" in updates[0].fields).toBe(false);
    expect("category" in updates[0].fields).toBe(false);
  });

  it("(stuck-row b) no-op once the row is cleared and on the charge date", () => {
    const existing = [
      {
        id: "r",
        imported_id: SETTLED_ID,
        amount: -5131,
        cleared: true,
        notes: "",
        date: "2026-08-04",
      },
    ];
    const { adds, updates } = planActualUpsert(
      [settled({ amount: -5131, date: "2026-08-04" })],
      existing,
      { updateDateOnSettle: true },
    );
    expect(adds).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it("(stuck-row c) clears but does NOT move the date when updateDateOnSettle is off", () => {
    const existing = [
      {
        id: "r",
        imported_id: SETTLED_ID,
        amount: -5131,
        cleared: false,
        notes: "",
        date: "2026-08-20",
      },
    ];
    const { adds, updates } = planActualUpsert(
      [settled({ amount: -5131, date: "2026-08-04" })],
      existing,
    );
    expect(adds).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0].fields).toEqual({ cleared: true });
    expect("date" in updates[0].fields).toBe(false);
  });

  it("(stuck-row d) unchanged when no row has that settled id (still matches a pending twin)", () => {
    const existing = [existingPending({ amount: -5131 })]; // imported_id BASE, not SETTLED_ID
    const { adds, updates } = planActualUpsert(
      [settled({ amount: -5131 })],
      existing,
    );
    expect(adds).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0].id).toBe("row1");
    expect(updates[0].fields).toMatchObject({
      cleared: true,
      imported_id: SETTLED_ID,
    });
  });

  it("does nothing when a pending charge re-appears unchanged", () => {
    const { adds, updates } = planActualUpsert(
      [pending({ amount: -6004 })],
      [existingPending({ amount: -6004 })],
    );
    expect(adds).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it("updates a pending charge whose estimate changed (amount only, no note)", () => {
    const { adds, updates } = planActualUpsert(
      [pending({ amount: -6100 })],
      [existingPending({ amount: -6004 })],
    );
    expect(adds).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0].fields).toEqual({ amount: -6100 });
    expect("notes" in updates[0].fields).toBe(false); // owner-only field
    expect(updates[0].fields.cleared).toBeUndefined();
  });

  it("adds a settled charge that never had a pending twin", () => {
    const { adds, updates } = planActualUpsert(
      [settled({ amount: -5000 })],
      [],
    );
    expect(updates).toHaveLength(0);
    expect(adds).toHaveLength(1);
    expect(adds[0]).toMatchObject({
      imported_id: SETTLED_ID,
      cleared: true,
    });
  });

  it("disambiguates two identical same-day charges (base-key collision)", () => {
    // two ₪19 charges, same merchant/day/currency -> same base key
    const two = [pending({ amount: -1900 }), pending({ amount: -1900 })];
    const { adds } = planActualUpsert(two, []);
    expect(adds.map((a) => a.imported_id)).toEqual([BASE, `${BASE}#1`]);

    // now both settle -> each updates a distinct pending row, no duplicates
    const existing: ExistingActualTx[] = [
      {
        id: "a",
        imported_id: BASE,
        amount: -1900,
        cleared: false,
        notes: PENDING_NOTE,
      },
      {
        id: "b",
        imported_id: `${BASE}#1`,
        amount: -1900,
        cleared: false,
        notes: PENDING_NOTE,
      },
    ];
    const settledBatch = [
      settled({ amount: -1900, settledImportedId: "s1" }),
      settled({ amount: -1900, settledImportedId: "s2" }),
    ];
    const plan = planActualUpsert(settledBatch, existing);
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates.map((u) => u.id).sort()).toEqual(["a", "b"]);
    expect(plan.updates.map((u) => u.fields.imported_id).sort()).toEqual([
      "s1",
      "s2",
    ]);
  });
});

describe("planActualUpsert updateDateOnSettle (card charge date, #14)", () => {
  it("moves the settled row's date to the charge date when enabled", () => {
    const existing = [existingPending({ amount: -2800 })];
    const { updates } = planActualUpsert(
      // pending was dated on the purchase date; settled carries the charge date
      [settled({ amount: -2800, date: "2026-07-31" })],
      existing,
      { updateDateOnSettle: true },
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].fields.date).toBe("2026-07-31");
    expect(updates[0].fields.cleared).toBe(true);
    // category is still never touched
    expect("category" in updates[0].fields).toBe(false);
  });

  it("omits the date field by default (path unchanged when off)", () => {
    const existing = [existingPending({ amount: -2800 })];
    const { updates } = planActualUpsert(
      [settled({ amount: -2800, date: "2026-07-31" })],
      existing,
    );
    expect(updates).toHaveLength(1);
    expect("date" in updates[0].fields).toBe(false);
  });
});

describe("computeCardKey", () => {
  it("matches a bank pending authorization to the card issuer's settled row", () => {
    // Same domestic amount + purchase date, different descriptions/accounts.
    const auth = computeCardKey({ date: "2026-07-19", amountMinor: -16990 });
    const settledRow = computeCardKey({
      date: "2026-07-19",
      amountMinor: -16990,
    });
    expect(auth).toBe(settledRow);
    expect(auth.startsWith("pend:")).toBe(true); // reuses the base-key/slot machinery
  });

  it("is sign-insensitive but distinguishes amount and date", () => {
    const k = computeCardKey({ date: "2026-07-19", amountMinor: -16990 });
    expect(computeCardKey({ date: "2026-07-19", amountMinor: 16990 })).toBe(k);
    expect(
      computeCardKey({ date: "2026-07-19", amountMinor: -16991 }),
    ).not.toBe(k);
    expect(
      computeCardKey({ date: "2026-07-20", amountMinor: -16990 }),
    ).not.toBe(k);
  });
});

describe("card pending -> settled reconciliation (domestic, cross-source)", () => {
  const CARD = computeCardKey({ date: "2026-07-19", amountMinor: -16990 });
  const auth = (over: Partial<IncomingTx> = {}): IncomingTx => ({
    baseKey: CARD,
    settledImportedId: "auth-hash", // never used for a pending row
    isPending: true,
    amount: -16990,
    date: "2026-07-19",
    payeeName: "דירקט אושר-ישראכרט",
    notes: "",
    ...over,
  });
  const granular = (over: Partial<IncomingTx> = {}): IncomingTx => ({
    ...auth(),
    isPending: false,
    settledImportedId: "isracard-hash",
    payeeName: "UPAPP",
    ...over,
  });

  it("day 1 — authorization alone imports as a persistent pending placeholder", () => {
    const { adds, updates } = planActualUpsert([auth()], []);
    expect(updates).toHaveLength(0);
    expect(adds).toHaveLength(1);
    expect(adds[0]).toMatchObject({
      imported_id: CARD,
      amount: -16990,
      cleared: false,
      notes: "", // owner-only field
      payee_name: "דירקט אושר-ישראכרט",
    });
  });

  it("re-scraping the still-pending authorization changes nothing", () => {
    const existing: ExistingActualTx[] = [
      {
        id: "p",
        imported_id: CARD,
        amount: -16990,
        cleared: false,
        notes: PENDING_NOTE,
      },
    ];
    const plan = planActualUpsert([auth()], existing);
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates).toHaveLength(0);
  });

  it("later day — settled granular supersedes the placeholder in place, category intact", () => {
    const existing: ExistingActualTx[] = [
      {
        id: "p",
        imported_id: CARD,
        amount: -16990,
        cleared: false,
        notes: PENDING_NOTE,
      },
    ];
    const plan = planActualUpsert([granular()], existing);
    expect(plan.adds).toHaveLength(0); // no duplicate
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0]).toMatchObject({
      id: "p",
      fields: { cleared: true, imported_id: "isracard-hash", amount: -16990 },
    });
    // category is never in the update fields
    expect("category" in plan.updates[0].fields).toBe(false);
  });

  it("SAME batch — authorization + settled both present: settled wins, no duplicate", () => {
    // The critical case: once the charge settles, the bank pending authorization
    // is still in the same scrape. Without same-batch dedup the pending would
    // re-add a placeholder alongside the settled row.
    const existing: ExistingActualTx[] = [
      {
        id: "p",
        imported_id: CARD,
        amount: -16990,
        cleared: false,
        notes: PENDING_NOTE,
      },
    ];
    const plan = planActualUpsert([auth(), granular()], existing);
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0].fields.imported_id).toBe("isracard-hash");
  });

  it("same-batch authorization + settled with NO prior placeholder: one settled row only", () => {
    const plan = planActualUpsert([auth(), granular()], []);
    expect(plan.updates).toHaveLength(0);
    expect(plan.adds).toHaveLength(1);
    expect(plan.adds[0]).toMatchObject({
      imported_id: "isracard-hash",
      cleared: true,
      payee_name: "UPAPP",
    });
  });

  it("idempotent once settled: re-scraping the granular is a no-op", () => {
    const existing: ExistingActualTx[] = [
      {
        id: "p",
        imported_id: "isracard-hash",
        amount: -16990,
        cleared: true,
        notes: "",
      },
    ];
    const plan = planActualUpsert([granular()], existing);
    expect(plan.adds).toHaveLength(0);
    expect(plan.updates).toHaveLength(0);
  });
});

describe("placeholder payee refresh (טרם נקלט)", () => {
  const settledRow = (over = {}) => ({
    id: "r",
    imported_id: SETTLED_ID,
    amount: -1050,
    cleared: true,
    notes: "",
    date: "2026-08-11",
    imported_payee: "טרם נקלט",
    ...over,
  });

  it("isPlaceholderPayee matches only the טרם נקלט placeholder", () => {
    expect(isPlaceholderPayee("טרם נקלט")).toBe(true);
    expect(isPlaceholderPayee("  טרם נקלט  ")).toBe(true);
    expect(isPlaceholderPayee("מקס פראם")).toBe(false);
    expect(isPlaceholderPayee("")).toBe(false);
    expect(isPlaceholderPayee(null)).toBe(false);
  });

  it("refreshes a settled row's stale placeholder to the resolved merchant", () => {
    const { adds, updates } = planActualUpsert(
      [settled({ amount: -1050, payeeName: "מקס פראם מקס איט ניכ" })],
      [settledRow()],
    );
    expect(adds).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0].fields).toEqual({ payeeName: "מקס פראם מקס איט ניכ" });
  });

  it("does NOT touch a real (already-resolved) payee — stays a no-op", () => {
    const { updates } = planActualUpsert(
      [settled({ amount: -1050, payeeName: "מקס פראם מקס איט ניכ" })],
      [settledRow({ imported_payee: "מקס פראם" })],
    );
    expect(updates).toHaveLength(0);
  });

  it("keys on the CURRENT payee: refreshes while it is still the placeholder", () => {
    const { updates } = planActualUpsert(
      [settled({ amount: -1050, payeeName: "סופר חנקין" })],
      [settledRow({ payee_name: "טרם נקלט" })],
    );
    expect(updates).toEqual([{ id: "r", fields: { payeeName: "סופר חנקין" } }]);
  });

  it("is idempotent: once refreshed (imported_payee still the placeholder) it is a no-op", () => {
    // The live bug: the refresh sets the payee, not imported_payee, so keying on
    // imported_payee re-sent "payee resolved" on every run.
    const { updates, report } = planActualUpsert(
      [settled({ amount: -1050, payeeName: "סופר חנקין" })],
      [settledRow({ payee_name: "סופר חנקין" })],
    );
    expect(updates).toHaveLength(0);
    expect(report.some((l) => l.startsWith("payee resolved"))).toBe(false);
  });

  it("never overrides an owner-edited payee on a placeholder-imported row", () => {
    const { updates } = planActualUpsert(
      [settled({ amount: -1050, payeeName: "סופר חנקין" })],
      [settledRow({ payee_name: "הסופר של השכונה" })],
    );
    expect(updates).toHaveLength(0);
  });

  it("a stuck (uncleared) row clears without a payee refresh once the payee is real", () => {
    const { updates } = planActualUpsert(
      [settled({ amount: -1050, payeeName: "סופר חנקין" })],
      [settledRow({ cleared: false, payee_name: "סופר חנקין" })],
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].fields.cleared).toBe(true);
    expect(updates[0].fields.payeeName).toBeUndefined();
  });

  it("does not refresh when the incoming name is itself the placeholder", () => {
    const { updates } = planActualUpsert(
      [settled({ amount: -1050, payeeName: "טרם נקלט" })],
      [settledRow()],
    );
    expect(updates).toHaveLength(0);
  });
});

describe("redateCleared: a cleared row's date moves only on confirmed evidence", () => {
  const SIG = "pend:sig_fx1";
  const opts = { updateDateOnSettle: true };

  it("settled row whose cleared prior sits on another date: no re-date when redateCleared=false", () => {
    // The FIBI-empty / drill-down-miss churn: prior cleared on the FIBI charge
    // date (07-06); the age fallback now offers the purchase date (07-03).
    const plan = planActualUpsert(
      [settled({ date: "2026-07-03", redateCleared: false })],
      [
        existingPending({
          imported_id: SETTLED_ID,
          cleared: true,
          date: "2026-07-06",
        }),
      ],
      opts,
    );
    expect(plan.updates).toHaveLength(0); // true no-op
    expect(plan.adds).toHaveLength(0);
  });

  it("the same prior IS re-dated when the incoming row carries a confirmed settlement", () => {
    const plan = planActualUpsert(
      [settled({ date: "2026-07-06", redateCleared: true })],
      [
        existingPending({
          imported_id: SETTLED_ID,
          cleared: true,
          date: "2026-07-03",
        }),
      ],
      opts,
    );
    expect(plan.updates).toEqual([
      { id: "row1", fields: { cleared: true, date: "2026-07-06" } },
    ]);
  });

  it("an UNCLEARED stuck prior still gets cleared AND re-dated even with redateCleared=false", () => {
    const plan = planActualUpsert(
      [settled({ date: "2026-07-06", redateCleared: false })],
      [
        existingPending({
          imported_id: SETTLED_ID,
          cleared: false,
          date: "2026-07-03",
        }),
      ],
      opts,
    );
    expect(plan.updates).toEqual([
      { id: "row1", fields: { cleared: true, date: "2026-07-06" } },
    ]);
  });

  it("finalizing a CLEARED twin without a confirmed settlement keeps the twin's date", () => {
    // e.g. an FX charge cleared while FIBI held it; it settles via the age
    // fallback (no drill-down attribution): amount/id finalize, date stays.
    const plan = planActualUpsert(
      [
        settled({
          baseKey: SIG,
          date: "2026-07-04",
          amount: -9004,
          redateCleared: false,
        }),
      ],
      [
        existingPending({
          imported_id: SIG,
          cleared: true,
          amount: -9207,
          date: "2026-07-03",
        }),
      ],
      opts,
    );
    expect(plan.updates).toEqual([
      {
        id: "row1",
        fields: { amount: -9004, cleared: true, imported_id: SETTLED_ID },
      },
    ]);
  });

  it("finalizing a cleared twin on a confirmed settlement (FX residual / hold -> settlement) moves it to the charge date", () => {
    const plan = planActualUpsert(
      [settled({ baseKey: SIG, date: "2026-07-06", redateCleared: true })],
      [
        existingPending({
          imported_id: SIG,
          cleared: true,
          date: "2026-07-03",
        }),
      ],
      opts,
    );
    expect(plan.updates[0].fields.date).toBe("2026-07-06");
  });

  it("pending signature drift does not re-date a cleared card twin, but still re-dates an uncleared one", () => {
    const tx = pending({
      baseKey: SIG,
      date: "2026-07-04",
      matchDate: "2026-07-04",
      redateCleared: false,
    });
    const cleared = planActualUpsert(
      [tx],
      [
        existingPending({
          imported_id: SIG,
          cleared: true,
          date: "2026-07-03",
        }),
      ],
    );
    expect(cleared.updates).toHaveLength(0);
    const uncleared = planActualUpsert(
      [tx],
      [
        existingPending({
          imported_id: SIG,
          cleared: false,
          date: "2026-07-03",
        }),
      ],
    );
    expect(uncleared.updates).toEqual([
      { id: "row1", fields: { date: "2026-07-04" } },
    ]);
  });
});

describe("freezeExisting (bank side returned no data this run)", () => {
  const SIG = "pend:sig_fx1";

  it("touches no existing row, still adds a genuinely new one, never duplicates a matched twin", () => {
    const plan = planActualUpsert(
      [
        // FX row cleared at FIBI's hold amount; Isracard now reports its own.
        pending({ baseKey: SIG, amount: -9004, settledImportedId: "s-fx" }),
        // An already-settled cleared row the age fallback would re-date.
        settled({ settledImportedId: "s-0041", date: "2026-07-03" }),
        // A brand-new charge.
        pending({
          baseKey: "pend:sig_new",
          settledImportedId: "s-new",
          payeeName: "NEW SHOP",
          amount: -1500,
        }),
      ],
      [
        existingPending({
          id: "fx",
          imported_id: SIG,
          cleared: true,
          amount: -9207,
          date: "2026-07-03",
        }),
        existingPending({
          id: "c41",
          imported_id: "s-0041",
          cleared: true,
          date: "2026-07-06",
        }),
      ],
      { updateDateOnSettle: true, freezeExisting: true },
    );
    expect(plan.updates).toHaveLength(0);
    expect(plan.adds).toHaveLength(1);
    expect(plan.adds[0]).toMatchObject({
      imported_id: "pend:sig_new",
      payee_name: "NEW SHOP",
      cleared: false,
    });
    expect(plan.report).toContain(
      "frozen: 2 update(s) to existing rows suppressed (freezeExisting)",
    );
  });

  it("still refreshes a placeholder payee (issuer evidence), without clearing/re-dating", () => {
    const plan = planActualUpsert(
      [settled({ payeeName: "REAL MERCHANT", date: "2026-07-03" })],
      [
        existingPending({
          imported_id: SETTLED_ID,
          cleared: false,
          date: "2026-07-06",
          payee_name: "טרם נקלט",
        }),
      ],
      { updateDateOnSettle: true, freezeExisting: true },
    );
    expect(plan.updates).toEqual([
      { id: "row1", fields: { payeeName: "REAL MERCHANT" } },
    ]);
  });

  it("off by default: the same inputs produce the normal updates", () => {
    const plan = planActualUpsert(
      [pending({ baseKey: SIG, amount: -9004 })],
      [existingPending({ imported_id: SIG, cleared: true, amount: -9207 })],
    );
    expect(plan.updates).toEqual([{ id: "row1", fields: { amount: -9004 } }]);
  });
});

describe("card-twin guards: same-amount charges on one card (the ₪6 Scoot swallow)", () => {
  // Every ₪6 charge on card 0041 shares ONE `pend:sig_` key (|amount|+currency+
  // card). Production 2026-12: a settled ₪6 "קיוסק הדוגמה" (12-14) supersedes a new
  // ₪6 Scoot pending (12-18) in the same batch -> the Scoot never got a row (Actual
  // cleared 6.00 above FIBI); and earlier the same settled row finalized a
  // different Scoot pending row (12-11), which kept the Scoot payee.
  // Dummy ids throughout.
  const SIG6 = computeStableKey({
    originalAmount: -6,
    originalCurrency: "ILS",
    account: "0041",
  });
  const card = (
    merchant: string,
    date: string,
    over: Partial<IncomingTx> = {},
  ): IncomingTx => ({
    baseKey: SIG6,
    settledImportedId: `settled-${merchant}-${date}`,
    isPending: false,
    amount: -600,
    date,
    matchDate: date,
    payeeName: merchant,
    notes: "",
    cardMerchant: merchant,
    ...over,
  });
  const pending = (merchant: string, date: string, over = {}) =>
    card(merchant, date, {
      isPending: true,
      cleared: true, // FIBI-held pending 0041 charge (cardClearedWhilePending)
      settledImportedId: `pending-${merchant}-${date}`,
      ...over,
    });
  const KIOSK = 'קיוסק הדוגמה בע"מ';
  const existingRow = (
    over: Partial<ExistingActualTx> = {},
  ): ExistingActualTx => ({
    id: "row",
    imported_id: SIG6,
    amount: -600,
    cleared: true,
    notes: "",
    date: "2026-12-11",
    imported_payee: "Scoot* Ride Acme", // Actual title-cases the imported payee
    ...over,
  });

  it("merchantsConflict: only clearly different businesses conflict", () => {
    expect(merchantsConflict("SCOOT* RIDE ACME", KIOSK)).toBe(true);
    expect(merchantsConflict("SCOOT* RIDE ACME", "Scoot  Ride Acme")).toBe(
      false,
    );
    expect(merchantsConflict("SCOOT*2 RIDES ACME", "SCOOT 2 RIDES ACME")).toBe(
      false,
    );
    expect(
      merchantsConflict('סופר דוגמה בכיכר העיר בע"מ', "סופר דוגמה בכיכר העי"),
    ).toBe(false);
    expect(merchantsConflict("PAYPAL *NETFLIX", "NETFLIX.COM")).toBe(false);
    expect(merchantsConflict("פז גז", "פז גז רמת גן")).toBe(false); // prefix
    expect(merchantsConflict("טרם נקלט", "תנובת השדה")).toBe(false); // placeholder
    expect(merchantsConflict("", KIOSK)).toBe(false); // unknown
    expect(merchantsConflict(null, KIOSK)).toBe(false);
    expect(merchantsConflict("UPSTASH.COM", "RAILWAY.COM")).toBe(true);
  });

  it("(incident) a settled ₪6 at another merchant 4 days earlier no longer swallows the new ₪6 pending", () => {
    // The 12-18 20:00 run: both settled rows already in Actual, the new Scoot
    // pending (FIBI-held -> cleared) must be ADDED.
    const incoming = [
      card("SCOOT  RIDE ACME", "2026-12-13", {
        settledImportedId: "s-scoot",
        date: "2026-12-15", // FIBI charge date (row date); matchDate = purchase
      }),
      card(KIOSK, "2026-12-14", {
        settledImportedId: "s-kav",
        date: "2026-12-15",
      }),
      pending("SCOOT* RIDE ACME", "2026-12-18"),
    ];
    const existing = [
      existingRow({
        id: "r-scoot",
        imported_id: "s-scoot",
        date: "2026-12-15",
      }),
      existingRow({ id: "r-kav", imported_id: "s-kav", date: "2026-12-15" }),
    ];
    const plan = planActualUpsert(incoming, existing, {
      updateDateOnSettle: true,
    });
    expect(plan.adds).toEqual([
      expect.objectContaining({
        imported_id: SIG6,
        date: "2026-12-18",
        amount: -600,
        payee_name: "SCOOT* RIDE ACME",
        cleared: true,
      }),
    ]);
    expect(plan.updates).toEqual([]);

    // Reproduction: the same batch WITHOUT the card guard (no cardMerchant) is the
    // old behavior — the pending is superseded and nothing is added.
    const strip = ({ cardMerchant: _m, ...t }: IncomingTx) => t;
    expect(
      planActualUpsert(incoming.map(strip), existing, {
        updateDateOnSettle: true,
      }).adds,
    ).toEqual([]);
  });

  it("(incident, next run) the added pending is recognised: no re-add, no update", () => {
    const incoming = [
      card(KIOSK, "2026-12-14", {
        settledImportedId: "s-kav",
        date: "2026-12-15",
      }),
      pending("SCOOT* RIDE ACME", "2026-12-18"),
    ];
    const existing = [
      existingRow({ id: "r-kav", imported_id: "s-kav", date: "2026-12-15" }),
      existingRow({ id: "r-new", imported_id: SIG6, date: "2026-12-18" }),
    ];
    const plan = planActualUpsert(incoming, existing, {
      updateDateOnSettle: true,
    });
    expect(plan.adds).toEqual([]);
    expect(plan.updates).toEqual([]);
  });

  it("(hypothesis a) a settled ₪6 never finalizes a different merchant's pending row; the right one does", () => {
    // Existing cleared-while-pending Scoot row (12-11). The settled הקיוסק (12-14) is
    // processed FIRST and is within the drift window, yet must not take it; the
    // Scoot capture (12-13, 2 days after its auth) finalizes it instead.
    const plan = planActualUpsert(
      [
        card(KIOSK, "2026-12-14", { settledImportedId: "s-kav" }),
        card("SCOOT  RIDE ACME", "2026-12-13", {
          settledImportedId: "s-scoot",
        }),
      ],
      [existingRow({ id: "r-scoot-pending" })],
    );
    expect(plan.updates).toEqual([
      {
        id: "r-scoot-pending",
        fields: { amount: -600, cleared: true, imported_id: "s-scoot" },
      },
    ]);
    expect(plan.adds).toEqual([
      expect.objectContaining({ imported_id: "s-kav", payee_name: KIOSK }),
    ]);
  });

  it("two distinct ₪6 rides at the SAME merchant a few days apart stay two rows", () => {
    // Ride A settled (12-13, own row); ride B is a new pending 3 days later. A
    // capture cannot precede its authorization, so A does not supersede B.
    const plan = planActualUpsert(
      [
        card("SCOOT  RIDE ACME", "2026-12-13", { settledImportedId: "s-a" }),
        pending("SCOOT* RIDE ACME", "2026-12-16"),
      ],
      [existingRow({ id: "r-a", imported_id: "s-a", date: "2026-12-15" })],
    );
    expect(plan.adds).toHaveLength(1);
    expect(plan.adds[0]).toMatchObject({ date: "2026-12-16", cleared: true });
  });

  it("ride B settling later finalizes ITS pending row, not ride A's", () => {
    const plan = planActualUpsert(
      [card("SCOOT  RIDE ACME", "2026-12-16", { settledImportedId: "s-b" })],
      [
        existingRow({ id: "r-a-pending", date: "2026-12-13" }),
        existingRow({
          id: "r-b-pending",
          imported_id: `${SIG6}#1`,
          date: "2026-12-16",
        }),
      ],
    );
    expect(plan.updates.map((u) => u.id)).toEqual(["r-b-pending"]);
    expect(plan.adds).toEqual([]);
  });

  it("same date, same amount, different merchants: two rows, neither absorbs the other", () => {
    // Same batch, nothing in Actual yet.
    const batch = planActualUpsert(
      [
        pending("SCOOT* RIDE ACME", "2026-12-14", { cleared: false }),
        card(KIOSK, "2026-12-14", { settledImportedId: "s-kav" }),
      ],
      [],
    );
    expect(batch.adds.map((a) => a.payee_name).sort()).toEqual(
      ["SCOOT* RIDE ACME", KIOSK].sort(),
    );
    expect(batch.adds.map((a) => a.imported_id).sort()).toEqual(
      [SIG6, "s-kav"].sort(),
    );

    // Next run: the Scoot pending row exists; the הקיוסק settles -> added, the
    // Scoot row is left alone.
    const next = planActualUpsert(
      [
        pending("SCOOT* RIDE ACME", "2026-12-14", { cleared: false }),
        card(KIOSK, "2026-12-14", { settledImportedId: "s-kav" }),
      ],
      [existingRow({ id: "r-scoot", cleared: false, date: "2026-12-14" })],
    );
    expect(next.updates).toEqual([]);
    expect(next.adds).toEqual([
      expect.objectContaining({ imported_id: "s-kav" }),
    ]);
  });

  it("a genuine auth->capture pair still collapses (merchant reformatted, capture 2 days later)", () => {
    // Same batch: superseded -> only the settled row.
    const batch = planActualUpsert(
      [
        pending("SCOOT* RIDE ACME", "2026-12-11"),
        card("SCOOT  RIDE ACME", "2026-12-13", {
          settledImportedId: "s-scoot",
        }),
      ],
      [],
    );
    expect(batch.adds).toEqual([
      expect.objectContaining({ imported_id: "s-scoot" }),
    ]);
    // A "טרם נקלט" pending row collapses onto the resolved merchant.
    const placeholder = planActualUpsert(
      [card("תנובת השדה", "2026-12-11", { settledImportedId: "s-t" })],
      [existingRow({ id: "r-ph", imported_payee: "טרם נקלט" })],
    );
    expect(placeholder.updates.map((u) => u.id)).toEqual(["r-ph"]);
    expect(placeholder.adds).toEqual([]);
  });
});

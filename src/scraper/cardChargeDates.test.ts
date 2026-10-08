import {
  dedupeApprovals,
  dedupeApprovalsAgainstCompleted,
  isSameCardCharge,
  matchChargeDatesToGranular,
  matchFxResidualsToGranular,
  merchantsMatch,
  normalizeMerchant,
  settlementRefFromDebit,
  isIsracardSettlementDebit,
} from "./cardChargeDates.js";
import {
  parseFibiCardExpenses,
  type FibiCardExpense,
} from "./fibiCardExpenses.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  TransactionStatuses,
  TransactionTypes,
  type Transaction,
} from "israeli-bank-scrapers/lib/transactions.js";

function granular(over: Partial<Transaction>): Transaction {
  return {
    type: TransactionTypes.Normal,
    identifier: undefined,
    date: "2026-07-29T00:00:00.000Z",
    processedDate: "2026-08-19T00:00:00.000Z", // WRONG monthly date from the scraper
    originalAmount: -28,
    originalCurrency: "ILS",
    chargedAmount: -28,
    chargedCurrency: "ILS",
    description: "חנות הדוגמה",
    status: TransactionStatuses.Completed,
    memo: "",
    ...over,
  };
}

function expense(over: Partial<FibiCardExpense>): FibiCardExpense {
  return {
    purchaseDate: "29/07/2026",
    chargeDate: "31/07/2026",
    merchant: "חנות הדוגמה",
    dealAmount: 28,
    chargeAmount: 28,
    ...over,
  };
}

describe("normalizeMerchant", () => {
  it("collapses whitespace + punctuation, trims, and lower-cases", () => {
    expect(normalizeMerchant("  ANTHROPIC*CLAUDE  ")).toBe("anthropic claude");
  });

  it("folds punctuation so the two Isracard renderings of LIME agree", () => {
    // Drill-down uses '*', some granular use a space — same merchant.
    expect(normalizeMerchant("LIME*2 RIDES RUUL")).toBe("lime 2 rides ruul");
    expect(normalizeMerchant("LIME 2 RIDES RUUL")).toBe("lime 2 rides ruul");
    expect(normalizeMerchant("LIME*2 RIDES RUUL")).toBe(
      normalizeMerchant("LIME 2 RIDES RUUL"),
    );
  });

  it("keeps Hebrew letters and digits, only flattening punctuation", () => {
    expect(normalizeMerchant("סופר פארם")).toBe("סופר פארם"); // unchanged
    expect(normalizeMerchant("רמי לוי-סניף 5")).toBe("רמי לוי סניף 5"); // '-' -> space
    expect(normalizeMerchant('חנות הדוגמה בע"מ ')).toBe("חנות הדוגמה בע מ");
  });
});

describe("merchantsMatch", () => {
  // Inputs are already punctuation-normalized (see normalizeMerchant).
  it("(a) matches differently-truncated renderings via a common prefix", () => {
    expect(
      merchantsMatch("google workspace rec", "google workspace recov"),
    ).toBe(true);
  });

  it("(b) still matches the LIME *↔space case (equal after normalization)", () => {
    expect(merchantsMatch("lime 2 rides ruul", "lime 2 rides ruul")).toBe(true);
  });

  it("(c) does NOT match short merchants below the 6-char prefix floor", () => {
    expect(merchantsMatch("up", "upapp")).toBe(false);
  });

  it("does not match unrelated names that share no prefix", () => {
    expect(merchantsMatch("google workspace", "microsoft azure")).toBe(false);
  });

  it("requires a real prefix, not just any 6-char overlap", () => {
    expect(merchantsMatch("netflix", "netfli")).toBe(true); // prefix, len 6
    expect(merchantsMatch("amazon prime", "amazon web svc")).toBe(false); // diverge after "amazon "
  });
});

describe("dedupeApprovalsAgainstCompleted", () => {
  // ארומה −17 on 04/08: the real double — same charge in both buckets.
  const approval = (over: Partial<Transaction> = {}): Transaction => ({
    type: TransactionTypes.Normal,
    identifier: undefined,
    date: "2026-08-04T00:00:00.000Z",
    processedDate: "2026-08-04T00:00:00.000Z",
    originalAmount: -17,
    originalCurrency: "ILS",
    chargedAmount: -17,
    chargedCurrency: "ILS",
    description: "ארומה",
    status: TransactionStatuses.Pending,
    memo: "",
    ...over,
  });
  const completed = (over: Partial<Transaction> = {}): Transaction =>
    approval({
      status: TransactionStatuses.Completed,
      identifier: "V",
      ...over,
    });

  it("(a) drops an approval that Isracard already captured as a completed txn", () => {
    const kept = dedupeApprovalsAgainstCompleted([approval()], [completed()]);
    expect(kept).toHaveLength(0);
  });

  it("(b) keeps an approval with no completed twin", () => {
    const kept = dedupeApprovalsAgainstCompleted(
      [approval()],
      [
        completed({
          description: "משהו אחר",
          chargedAmount: -50,
          originalAmount: -50,
        }),
      ],
    );
    expect(kept).toHaveLength(1);
    expect(kept[0].description).toBe("ארומה");
  });

  it("(c) leaves distinct same-signature charges in one bucket untouched (3 pending, 0 completed)", () => {
    const three = [approval(), approval(), approval()];
    const kept = dedupeApprovalsAgainstCompleted(three, []);
    expect(kept).toHaveLength(3);
  });

  it("(d) consume-once: 2 same-signature approvals + 1 completed twin -> keeps one", () => {
    const kept = dedupeApprovalsAgainstCompleted(
      [approval(), approval()],
      [completed()],
    );
    expect(kept).toHaveLength(1); // one stale dup dropped, the genuine pending kept
  });

  it("does not match across a different merchant, amount, or purchase date", () => {
    expect(
      dedupeApprovalsAgainstCompleted(
        [approval()],
        [completed({ description: "ארומה תל אביב" })], // different merchant
      ),
    ).toHaveLength(1);
    expect(
      dedupeApprovalsAgainstCompleted(
        [approval()],
        [completed({ originalAmount: -18, chargedAmount: -18 })], // different amount
      ),
    ).toHaveLength(1);
    expect(
      dedupeApprovalsAgainstCompleted(
        [approval()],
        [completed({ date: "2026-08-03T00:00:00.000Z" })], // different date
      ),
    ).toHaveLength(1);
  });

  it("ignores non-completed rows in the completed pool and preserves order", () => {
    const a1 = approval({ description: "ראשון" });
    const a2 = approval(); // ארומה, has a completed twin
    const kept = dedupeApprovalsAgainstCompleted(
      [a1, a2],
      [approval() /* pending, not a twin */, completed()],
    );
    expect(kept.map((k) => k.description)).toEqual(["ראשון"]);
  });

  it("(reformat) drops a pending whose SETTLED twin has a truncated/suffixed merchant", () => {
    // The regression: at settlement Isracard reformats the merchant, so exact
    // matching missed the twin and both survived -> `#1` dup. Prefix-tolerant now.
    const shufersalPending = approval({
      description: "שופרסל דיל גולדה חולון",
      originalAmount: -91.16,
      chargedAmount: -91.16,
    });
    const shufersalSettled = completed({
      description: "שופרסל דיל גולדה חול", // truncated on settlement
      originalAmount: -91.16,
      chargedAmount: -91.16,
    });
    expect(
      dedupeApprovalsAgainstCompleted([shufersalPending], [shufersalSettled]),
    ).toHaveLength(0);

    const burgerPending = approval({
      description: "בורגרסבר חולון",
      originalAmount: -50,
      chargedAmount: -50,
    });
    const burgerSettled = completed({
      description: "בורגרסבר חולון-גמא", // suffixed on settlement
      originalAmount: -50,
      chargedAmount: -50,
    });
    expect(
      dedupeApprovalsAgainstCompleted([burgerPending], [burgerSettled]),
    ).toHaveLength(0);
  });
});

describe("dedupeApprovals (pending<->pending reformat de-dup)", () => {
  const approval = (over: Partial<Transaction> = {}): Transaction => ({
    type: TransactionTypes.Normal,
    identifier: undefined,
    date: "2026-09-18T00:00:00.000Z",
    processedDate: "2026-09-18T00:00:00.000Z",
    originalAmount: -91.16,
    originalCurrency: "ILS",
    chargedAmount: -91.16,
    chargedCurrency: "ILS",
    description: "שופרסל דיל גולדה חולון",
    status: TransactionStatuses.Pending,
    memo: "",
    ...over,
  });

  it("collapses two pending views of the same charge that differ only by merchant reformat", () => {
    const kept = dedupeApprovals([
      approval(),
      approval({ description: "שופרסל דיל גולדה חול" }), // truncated twin
    ]);
    expect(kept).toHaveLength(1);
    expect(kept[0].description).toBe("שופרסל דיל גולדה חולון"); // keeps the first
  });

  it("keeps genuinely different merchants with the same amount + date", () => {
    const kept = dedupeApprovals([
      approval({ description: "שופרסל דיל גולדה חולון" }),
      approval({ description: "רמי לוי חולון" }), // different merchant, no prefix match
    ]);
    expect(kept).toHaveLength(2);
  });

  it("keeps charges with the same merchant but different amount or date", () => {
    expect(
      dedupeApprovals([
        approval(),
        approval({ originalAmount: -50, chargedAmount: -50 }),
      ]),
    ).toHaveLength(2);
    expect(
      dedupeApprovals([
        approval(),
        approval({ date: "2026-09-11T00:00:00.000Z" }),
      ]),
    ).toHaveLength(2);
  });

  it("isSameCardCharge: prefix-tolerant merchant, exact amount+currency+date", () => {
    const a = approval();
    expect(
      isSameCardCharge(a, approval({ description: "שופרסל דיל גולדה חול" })),
    ).toBe(true);
    expect(
      isSameCardCharge(a, approval({ description: "רמי לוי חולון" })),
    ).toBe(false);
    expect(
      isSameCardCharge(
        a,
        approval({ originalAmount: -92, chargedAmount: -92 }),
      ),
    ).toBe(false);
  });
});

describe("matchChargeDatesToGranular", () => {
  it("sets processedDate + marks bankSettled on a matched granular row", () => {
    const g = [granular({})];
    const res = matchChargeDatesToGranular(g, [expense({})]);
    expect(res.updated).toBe(1);
    expect(res.unmatched).toHaveLength(0);
    // 31/07/2026 charge date -> UTC-midnight ISO (TZ-safe downstream)
    expect(g[0].processedDate).toBe("2026-07-31T00:00:00.000Z");
    // POSTED-by-FIBI marker for clearOnFibiSettlement
    expect((g[0] as { bankSettled?: boolean }).bankSettled).toBe(true);
  });

  it("leaves unmatched granular UNMARKED (not bank-settled)", () => {
    const g = [granular({ chargedAmount: -30 })]; // amount mismatch -> no match
    const res = matchChargeDatesToGranular(g, [expense({})]);
    expect(res.updated).toBe(0);
    expect((g[0] as { bankSettled?: boolean }).bankSettled).toBeUndefined();
  });

  it("matches despite a trailing-space / casing merchant difference", () => {
    const g = [granular({ description: "Rami Levy" })];
    const res = matchChargeDatesToGranular(g, [
      expense({ merchant: "RAMI LEVY  " }),
    ]);
    expect(res.updated).toBe(1);
    expect(g[0].processedDate).toBe("2026-07-31T00:00:00.000Z");
  });

  it("pairs a 'LIME*2' drill-down line to a 'LIME 2' granular (punctuation folded)", () => {
    // The real unmatched-LIME bug: '*' vs ' ' between the same words.
    const g = [
      granular({ description: "LIME 2 RIDES RUUL", chargedAmount: -26.3 }),
    ];
    const res = matchChargeDatesToGranular(g, [
      expense({ merchant: "LIME*2 RIDES RUUL", chargeAmount: 26.3 }),
    ]);
    expect(res.updated).toBe(1);
    expect(res.unmatched).toHaveLength(0);
    expect(g[0].processedDate).toBe("2026-07-31T00:00:00.000Z");
    expect((g[0] as { bankSettled?: boolean }).bankSettled).toBe(true);
  });

  it("pairs a TRUNCATED granular to a longer drill-down line of the same amount+date", () => {
    // Real case: granular "GOOGLE WORKSPACE REC" vs drill-down "GOOGLE*WORKSPACE RECOV".
    const g = [
      granular({ description: "GOOGLE WORKSPACE REC", chargedAmount: -35 }),
    ];
    const res = matchChargeDatesToGranular(g, [
      expense({ merchant: "GOOGLE*WORKSPACE RECOV", chargeAmount: 35 }),
    ]);
    expect(res.updated).toBe(1);
    expect(res.unmatched).toHaveLength(0);
    expect(g[0].processedDate).toBe("2026-07-31T00:00:00.000Z");
    expect((g[0] as { bankSettled?: boolean }).bankSettled).toBe(true);
  });

  it("maps an N-purchase settlement onto N distinct granular rows (no reuse)", () => {
    // Two identical-looking purchases (same merchant/amount/date) settle together.
    const g = [
      granular({ identifier: "a" }),
      granular({ identifier: "b" }),
      granular({ description: "אחר", chargedAmount: -99 }), // unrelated
    ];
    const res = matchChargeDatesToGranular(g, [expense({}), expense({})]);
    expect(res.updated).toBe(2);
    expect(g[0].processedDate).toBe("2026-07-31T00:00:00.000Z");
    expect(g[1].processedDate).toBe("2026-07-31T00:00:00.000Z");
    expect(g[2].processedDate).toBe("2026-08-19T00:00:00.000Z"); // untouched
  });

  it("does not match when amount or purchase date differs", () => {
    const g = [
      granular({ chargedAmount: -30 }), // amount mismatch
      granular({ date: "2026-07-28T00:00:00.000Z" }), // date mismatch
    ];
    const res = matchChargeDatesToGranular(g, [expense({})]);
    expect(res.updated).toBe(0);
    expect(res.unmatched).toHaveLength(1);
    expect(g[0].processedDate).toBe("2026-08-19T00:00:00.000Z");
    expect(g[1].processedDate).toBe("2026-08-19T00:00:00.000Z");
  });

  it("leaves an extra drill-down row unmatched rather than reusing a granular", () => {
    const g = [granular({})];
    const res = matchChargeDatesToGranular(g, [expense({}), expense({})]);
    expect(res.updated).toBe(1);
    expect(res.unmatched).toHaveLength(1);
  });
});

describe("isIsracardSettlementDebit / settlementRefFromDebit", () => {
  const debit = (over: Partial<Transaction> = {}): Transaction =>
    granular({
      description: '0041 - ישראכרט בע"מ',
      identifier: "54321",
      date: "2026-07-31T00:00:00.000Z",
      chargedAmount: -1278.06,
      ...over,
    });

  it("recognizes a booked Isracard settlement debit", () => {
    expect(isIsracardSettlementDebit(debit())).toBe(true);
    expect(isIsracardSettlementDebit(debit({ identifier: undefined }))).toBe(
      false,
    );
    expect(
      isIsracardSettlementDebit(debit({ status: TransactionStatuses.Pending })),
    ).toBe(false);
  });

  it("builds I-SEL-MS-KARTIS = 0 + card4 + ref7 and dd.mm.yyyy charge date", () => {
    // From the one live example: card 0041 + ref 54321 -> 000410054321.
    const ref = settlementRefFromDebit(debit());
    expect(ref).toEqual({
      cardStatementRef: "000410054321",
      chargeDate: "31.07.2026",
    });
  });

  it("returns null when the card/reference cannot be derived", () => {
    expect(settlementRefFromDebit(debit({ description: "משכורת" }))).toBeNull();
    expect(settlementRefFromDebit(debit({ identifier: undefined }))).toBeNull();
  });
});

describe("matchFxResidualsToGranular", () => {
  const bankSettled = (t: Transaction) =>
    (t as Transaction & { bankSettled?: boolean }).bankSettled === true;

  it("attributes an all-FX batch residual to the single FX granular (Upstash)", () => {
    // 05/08 batch: no ILS rows, total ₪61.21 -> residual 61.21 = Upstash.
    const up = granular({
      description: "UPSTASH",
      originalCurrency: "USD",
      originalAmount: -20,
      chargedAmount: -61.21,
      date: "2026-08-03T00:00:00.000Z",
    });
    const res = matchFxResidualsToGranular(
      [up],
      [
        {
          chargeDateIso: "2026-08-05T00:00:00.000Z",
          totalMinor: 6121,
          expenses: [],
        },
      ],
    );
    expect(res.updated).toBe(1);
    expect(bankSettled(up)).toBe(true);
    expect(up.processedDate).toBe("2026-08-05T00:00:00.000Z");
  });

  it("recovers the FX residual behind itemised ILS rows (Google in a mixed batch)", () => {
    // 03/08 batch total ₪153.93 = ₪96.35 ILS (7.35 + 89.00) + ₪57.58 FX (Google).
    const google = granular({
      description: "GOOGLE WORKSPACE REC",
      originalCurrency: "EUR",
      originalAmount: -16.2,
      chargedAmount: -57.58,
      date: "2026-08-01T00:00:00.000Z",
    });
    const res = matchFxResidualsToGranular(
      [google],
      [
        {
          chargeDateIso: "2026-08-03T00:00:00.000Z",
          totalMinor: 15393,
          expenses: [
            expense({ chargeAmount: 7.35 }),
            expense({ chargeAmount: 89.0 }),
          ],
        },
      ],
    );
    expect(res.updated).toBe(1);
    expect(bankSettled(google)).toBe(true);
    expect(google.processedDate).toBe("2026-08-03T00:00:00.000Z");
  });

  it("leaves a multi-FX batch to the lag (residual matches no single charge)", () => {
    const a = granular({
      description: "A",
      originalCurrency: "USD",
      chargedAmount: -30,
      date: "2026-08-03T00:00:00.000Z",
    });
    const b = granular({
      description: "B",
      originalCurrency: "USD",
      chargedAmount: -31.21,
      date: "2026-08-03T00:00:00.000Z",
    });
    const res = matchFxResidualsToGranular(
      [a, b],
      [
        {
          chargeDateIso: "2026-08-05T00:00:00.000Z",
          totalMinor: 6121,
          expenses: [],
        },
      ],
    );
    expect(res.updated).toBe(0);
    expect(bankSettled(a)).toBe(false);
    expect(bankSettled(b)).toBe(false);
  });

  it("does not attribute to an ILS charge, only FX", () => {
    const ils = granular({
      chargedAmount: -61.21,
      originalCurrency: "ILS",
      date: "2026-08-03T00:00:00.000Z",
    });
    const res = matchFxResidualsToGranular(
      [ils],
      [
        {
          chargeDateIso: "2026-08-05T00:00:00.000Z",
          totalMinor: 6121,
          expenses: [],
        },
      ],
    );
    expect(res.updated).toBe(0);
    expect(bankSettled(ils)).toBe(false);
  });

  it("skips when two FX charges are equally plausible (ambiguous residual)", () => {
    const a = granular({
      description: "A",
      originalCurrency: "USD",
      chargedAmount: -61.21,
      date: "2026-08-03T00:00:00.000Z",
    });
    const b = granular({
      description: "B",
      originalCurrency: "EUR",
      chargedAmount: -61.21,
      date: "2026-08-04T00:00:00.000Z",
    });
    const res = matchFxResidualsToGranular(
      [a, b],
      [
        {
          chargeDateIso: "2026-08-05T00:00:00.000Z",
          totalMinor: 6121,
          expenses: [],
        },
      ],
    );
    expect(res.updated).toBe(0);
  });

  it("ignores a residual below the rounding-noise floor", () => {
    const fx = granular({
      originalCurrency: "USD",
      chargedAmount: -0.3,
      date: "2026-08-03T00:00:00.000Z",
    });
    const res = matchFxResidualsToGranular(
      [fx],
      [
        {
          chargeDateIso: "2026-08-05T00:00:00.000Z",
          totalMinor: 30,
          expenses: [],
        },
      ],
    );
    expect(res.updated).toBe(0);
  });

  it("does not attribute across a too-old FX purchase (outside the settlement window)", () => {
    const old = granular({
      originalCurrency: "USD",
      chargedAmount: -61.21,
      date: "2026-06-01T00:00:00.000Z",
    });
    const res = matchFxResidualsToGranular(
      [old],
      [
        {
          chargeDateIso: "2026-08-05T00:00:00.000Z",
          totalMinor: 6121,
          expenses: [],
        },
      ],
    );
    expect(res.updated).toBe(0);
  });

  it("does not re-settle a charge already marked bankSettled", () => {
    const g = granular({
      originalCurrency: "USD",
      chargedAmount: -61.21,
      date: "2026-08-03T00:00:00.000Z",
    });
    (g as Transaction & { bankSettled?: boolean }).bankSettled = true;
    const res = matchFxResidualsToGranular(
      [g],
      [
        {
          chargeDateIso: "2026-08-05T00:00:00.000Z",
          totalMinor: 6121,
          expenses: [],
        },
      ],
    );
    expect(res.updated).toBe(0);
  });

  it("uses the Jerusalem date for a 21:00Z-stamped batch (FIBI midnight)", () => {
    // FIBI stamps settlement debits at 21:00Z = Israel midnight; the charge date
    // is the NEXT calendar day in Asia/Jerusalem.
    const up = granular({
      originalCurrency: "USD",
      chargedAmount: -61.21,
      date: "2026-08-03T00:00:00.000Z",
    });
    const res = matchFxResidualsToGranular(
      [up],
      [
        {
          chargeDateIso: "2026-08-04T21:00:00.000Z",
          totalMinor: 6121,
          expenses: [],
        },
      ],
    );
    expect(res.updated).toBe(1);
    expect(res.report[0]).toContain("2026-08-05"); // Jerusalem day, not 08-04 UTC
    expect(up.processedDate).toBe("2026-08-04T21:00:00.000Z"); // raw ISO; TZ-converted downstream
  });
});

describe("5104 monthly statement end-to-end (parse -> match -> FX residual)", () => {
  const FIXTURE_5104 = readFileSync(
    join(__dirname, "__fixtures__", "fibiCardExpenses5104.html"),
    "utf-8",
  );
  const bankSettled = (t: Transaction) =>
    (t as Transaction & { bankSettled?: boolean }).bankSettled === true;
  // Isracard stamps at Israel midnight (21:00Z the previous UTC day).
  const g5104 = (date: string, description: string, amount: number) =>
    granular({
      date,
      processedDate: "2026-11-01T21:00:00.000Z", // Isracard's statement placeholder
      description,
      originalAmount: -amount,
      chargedAmount: -amount,
    });

  it("stamps every itemised 5104 row with the statement date; FX residual is 0", () => {
    const rows = [
      g5104("2026-09-01T21:00:00.000Z", "קופת הדוגמה- חיוב", 1.25),
      g5104("2026-09-09T21:00:00.000Z", 'סלולר לדוגמה בע"מ', 12.5),
      g5104("2026-09-24T21:00:00.000Z", "תקשורת הבדיקה בע", 1049.9),
    ];
    // A decoy FX charge whose ILS equals the WHOLE statement total: with the old
    // empty parse the full total was an "FX residual" and could be pinned on it.
    const decoy = granular({
      description: "SOME FX SHOP",
      originalCurrency: "USD",
      originalAmount: -300,
      chargedAmount: -1063.65,
      date: "2026-09-27T21:00:00.000Z",
    });
    const expenses = parseFibiCardExpenses(FIXTURE_5104, "02.10.2026");
    const res = matchChargeDatesToGranular([...rows, decoy], expenses);
    expect(res.updated).toBe(3);
    expect(res.unmatched).toEqual([]);
    for (const r of rows) {
      expect(bankSettled(r)).toBe(true);
      expect(r.processedDate).toBe("2026-10-02T00:00:00.000Z");
    }

    const fx = matchFxResidualsToGranular(
      [...rows, decoy],
      [
        {
          chargeDateIso: "2026-10-01T21:00:00.000Z",
          totalMinor: 106365,
          expenses,
        },
      ],
    );
    expect(fx.updated).toBe(0); // residual 0 -> nothing attributed
    expect(bankSettled(decoy)).toBe(false);
  });
});

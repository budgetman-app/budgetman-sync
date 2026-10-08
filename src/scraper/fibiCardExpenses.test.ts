import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildFibiCardExpensesUrl,
  convertFibiExpenseToTransaction,
  parseFibiCardExpenses,
} from "./fibiCardExpenses.js";
import {
  TransactionStatuses,
  TransactionTypes,
} from "israeli-bank-scrapers/lib/transactions.js";

const FIXTURE = readFileSync(
  join(__dirname, "__fixtures__", "fibiCardExpenses.html"),
  "utf-8",
);
const FIXTURE_5104 = readFileSync(
  join(__dirname, "__fixtures__", "fibiCardExpenses5104.html"),
  "utf-8",
);

describe("buildFibiCardExpensesUrl", () => {
  it("builds the SUGBAKA=211 drill-down URL for a settlement debit", () => {
    const url = new URL(
      buildFibiCardExpensesUrl({
        cardStatementRef: "000410054321",
        chargeDate: "31.07.2026",
      }),
    );
    expect(url.pathname).toBe(
      "/MatafServiceServlets/MatafPortalServiceServlet",
    );
    expect(url.searchParams.get("SUGBAKA")).toBe("211");
    expect(url.searchParams.get("I-SEL-MS-KARTIS")).toBe("000410054321");
    expect(url.searchParams.get("I-TR-CHIYUV")).toBe("31.07.2026");
    expect(url.searchParams.get("I-D-STATUS")).toBe("CH-KAROV");
  });
});

describe("parseFibiCardExpenses", () => {
  it("extracts the itemised expenses, anchored on the header, skipping chrome", () => {
    const rows = parseFibiCardExpenses(FIXTURE);
    expect(rows).toHaveLength(3);
    // Column order: purchase date | charge date | merchant | deal | charge.
    // Trailing &nbsp; on the merchant is trimmed.
    expect(rows[0]).toEqual({
      purchaseDate: "29/07/2026",
      chargeDate: "31/07/2026",
      merchant: 'חנות הדוגמה בע"מ',
      dealAmount: 28,
      chargeAmount: 28,
    });
  });

  it("parses thousands separators and preserves DD/MM/YYYY", () => {
    const rows = parseFibiCardExpenses(FIXTURE);
    expect(rows[2].merchant).toBe("סופרמרקט לדוגמה");
    expect(rows[2].chargeAmount).toBe(1234.56);
    expect(rows[1].chargeDate).toBe("19/07/2026");
  });

  it("returns [] for empty/garbage HTML without throwing", () => {
    expect(parseFibiCardExpenses("")).toEqual([]);
    expect(parseFibiCardExpenses("<html><body>nope</body></html>")).toEqual([]);
  });

  it("still parses when the header is absent (shape-based fallback)", () => {
    const noHeader = `<table><tr>
      <td>29/07/2026</td><td>31/07/2026</td><td>מסעדה</td><td>10.00</td><td>10.00</td><td></td>
    </tr></table>`;
    const rows = parseFibiCardExpenses(noHeader);
    expect(rows).toHaveLength(1);
    expect(rows[0].merchant).toBe("מסעדה");
  });
});

describe("parseFibiCardExpenses — monthly-credit (5104) layout", () => {
  it("parses the no-charge-date layout, charge date from the section header", () => {
    const rows = parseFibiCardExpenses(FIXTURE_5104, "02.10.2026");
    expect(rows).toEqual([
      {
        purchaseDate: "02/09/2026",
        chargeDate: "02/10/2026",
        merchant: "קופת הדוגמה- חיוב",
        dealAmount: 1.25,
        chargeAmount: 1.25,
      },
      {
        purchaseDate: "10/09/2026",
        chargeDate: "02/10/2026",
        merchant: 'סלולר לדוגמה בע"מ',
        dealAmount: 12.5,
        chargeAmount: 12.5,
      },
      {
        purchaseDate: "25/09/2026",
        chargeDate: "02/10/2026",
        merchant: "תקשורת הבדיקה בע",
        dealAmount: 1049.9,
        chargeAmount: 1049.9,
      },
    ]);
  });

  it("takes the section header date over the request's charge date", () => {
    const rows = parseFibiCardExpenses(FIXTURE_5104, "01.01.2030");
    expect(rows.map((r) => r.chargeDate)).toEqual([
      "02/10/2026",
      "02/10/2026",
      "02/10/2026",
    ]);
  });

  it('sums to the statement total (the סה"כ row is not an expense)', () => {
    const rows = parseFibiCardExpenses(FIXTURE_5104);
    const totalMinor = rows.reduce(
      (s, r) => s + Math.round(r.chargeAmount * 100),
      0,
    );
    expect(totalMinor).toBe(106365);
  });

  it("falls back to the request's charge date when no section header date", () => {
    const html = `<table>
      <tr><th>תאריך עסקה</th><th>שם העסק</th><th>סכום עסקה</th><th>סכום חיוב</th><th>פירוט</th></tr>
      <tr><td>05/09/2026</td><td>חנות לדוגמה</td><td>7.00</td><td>7.00</td><td></td></tr>
    </table>`;
    const rows = parseFibiCardExpenses(html, "02.10.2026");
    expect(rows).toEqual([
      {
        purchaseDate: "05/09/2026",
        chargeDate: "02.10.2026",
        merchant: "חנות לדוגמה",
        dealAmount: 7,
        chargeAmount: 7,
      },
    ]);
  });

  it("skips no-charge-date rows when neither a section date nor a fallback exists", () => {
    const html = `<table>
      <tr><th>תאריך עסקה</th><th>שם העסק</th><th>סכום עסקה</th><th>סכום חיוב</th><th>פירוט</th></tr>
      <tr><td>05/09/2026</td><td>חנות לדוגמה</td><td>7.00</td><td>7.00</td><td></td></tr>
    </table>`;
    expect(parseFibiCardExpenses(html)).toEqual([]);
  });

  it("still parses the live 0041 layout (section title + td.last) unchanged", () => {
    const html = `<table>
      <tr><td>עסקאות בשקלים שלא במועד החיוב הקבוע</td></tr>
      <tr><th class="first">תאריך עסקה</th><th>תאריך חיוב</th><th>שם העסק</th><th>סכום עסקה</th><th>סכום חיוב</th><th>פירוט</th></tr>
      <tr><td class="first">28/09/2026</td><td>30/09/2026</td><td>מאפייה לדוגמה</td><td>44.80</td><td>44.80</td><td class="last"></td></tr>
      <tr><td class="first">28/09/2026</td><td>30/09/2026</td><td>מכולת לדוגמה</td><td>47.28</td><td>47.28</td><td class="last"></td></tr>
      <tr><td class="first td_bordless" colspan="2">סה"כ</td><td></td><td>92.08</td><td>92.08</td></tr>
    </table>`;
    const rows = parseFibiCardExpenses(html, "30.09.2026");
    expect(rows).toEqual([
      {
        purchaseDate: "28/09/2026",
        chargeDate: "30/09/2026",
        merchant: "מאפייה לדוגמה",
        dealAmount: 44.8,
        chargeAmount: 44.8,
      },
      {
        purchaseDate: "28/09/2026",
        chargeDate: "30/09/2026",
        merchant: "מכולת לדוגמה",
        dealAmount: 47.28,
        chargeAmount: 47.28,
      },
    ]);
  });

  it("the 0041 fixture parses identically with or without a fallback date", () => {
    expect(parseFibiCardExpenses(FIXTURE, "31.07.2026")).toEqual(
      parseFibiCardExpenses(FIXTURE),
    );
  });
});

describe("convertFibiExpenseToTransaction", () => {
  it("dates on purchase, processedDate on the real charge date, negative", () => {
    const tx = convertFibiExpenseToTransaction({
      purchaseDate: "29/07/2026",
      chargeDate: "31/07/2026",
      merchant: "מסעדת הבדיקה",
      dealAmount: 28,
      chargeAmount: 28,
    });
    expect(tx.status).toBe(TransactionStatuses.Completed);
    expect(tx.type).toBe(TransactionTypes.Normal);
    expect(tx.description).toBe("מסעדת הבדיקה");
    expect(tx.chargedAmount).toBe(-28);
    expect(tx.originalCurrency).toBe("ILS");
    // purchase date -> date; charge date -> processedDate (the clearing clock)
    expect(tx.date).toBe("2026-07-29T00:00:00.000Z");
    expect(tx.processedDate).toBe("2026-07-31T00:00:00.000Z");
    expect(tx.identifier).toBeUndefined();
  });
});

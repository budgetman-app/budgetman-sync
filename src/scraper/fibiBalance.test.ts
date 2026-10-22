import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CompanyTypes } from "israeli-bank-scrapers";
import {
  TransactionStatuses,
  TransactionTypes,
  type Transaction,
} from "israeli-bank-scrapers/lib/transactions.js";
import type { AccountScrapeResult } from "../types.js";
import {
  buildFibiBalanceRecords,
  FIBI_BALANCE_FILE,
  FIBI_BALANCE_HISTORY_FILE,
  FIBI_BALANCE_HISTORY_MAX,
  writeFibiBalance,
} from "./fibiBalance.js";

const NOW = new Date("2026-10-22T14:30:00.000Z");

const txn = (over: Partial<Transaction> = {}): Transaction => ({
  type: TransactionTypes.Normal,
  date: "2026-10-20T21:00:00.000Z",
  processedDate: "2026-10-20T21:00:00.000Z",
  originalAmount: -50,
  originalCurrency: "ILS",
  chargedAmount: -50,
  description: "x",
  status: TransactionStatuses.Completed,
  ...over,
});

const fibi = (
  accounts: Array<{ balance?: number; txns: Transaction[] }>,
  success = true,
): AccountScrapeResult => ({
  companyId: CompanyTypes.beinleumi,
  result: success
    ? {
        success: true,
        accounts: accounts.map((a) => ({ accountNumber: "123456", ...a })),
      }
    : { success: false, errorType: "GENERIC" as any, errorMessage: "boom" },
});

describe("buildFibiBalanceRecords", () => {
  it("records FIBI's balance plus its pending rows from the same scrape", () => {
    const records = buildFibiBalanceRecords(
      [
        fibi([
          {
            balance: 1000.5,
            txns: [
              txn({
                status: TransactionStatuses.Pending,
                chargedAmount: -20.3,
              }),
              txn({ status: TransactionStatuses.Pending, chargedAmount: -9.2 }),
              txn(),
            ],
          },
        ]),
        {
          companyId: CompanyTypes.isracard,
          result: {
            success: true,
            accounts: [{ accountNumber: "0000", balance: 5, txns: [txn()] }],
          },
        },
      ],
      NOW,
    );
    expect(records).toEqual([
      {
        scrapedAt: NOW.toISOString(),
        accountNumber: "123456",
        balance: 1000.5,
        source: "beinleumi .main_balance (current, net of pending holds)",
        pendingCount: 2,
        pendingTotal: -29.5,
      },
    ]);
  });

  it("records nothing when FIBI failed, returned no rows, or no numeric balance", () => {
    expect(buildFibiBalanceRecords([fibi([], false)], NOW)).toEqual([]);
    expect(
      buildFibiBalanceRecords([fibi([{ balance: 10, txns: [] }])], NOW),
    ).toEqual([]);
    expect(
      buildFibiBalanceRecords([fibi([{ balance: NaN, txns: [txn()] }])], NOW),
    ).toEqual([]);
    expect(buildFibiBalanceRecords([fibi([{ txns: [txn()] }])], NOW)).toEqual(
      [],
    );
  });
});

describe("writeFibiBalance", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "fibi-balance-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const record = (balance: number) =>
    buildFibiBalanceRecords([fibi([{ balance, txns: [txn()] }])], NOW)[0];

  it("overwrites the latest file and appends to a capped history", async () => {
    for (let i = 0; i < FIBI_BALANCE_HISTORY_MAX + 5; i++) {
      await writeFibiBalance(dir, [record(i)]);
    }
    const latest = JSON.parse(
      await fs.readFile(path.join(dir, FIBI_BALANCE_FILE), "utf8"),
    );
    expect(latest.balance).toBe(FIBI_BALANCE_HISTORY_MAX + 4);
    const history = (
      await fs.readFile(path.join(dir, FIBI_BALANCE_HISTORY_FILE), "utf8")
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(history).toHaveLength(FIBI_BALANCE_HISTORY_MAX);
    expect(history[0].balance).toBe(5);
    expect(history.at(-1).balance).toBe(FIBI_BALANCE_HISTORY_MAX + 4);
  });

  it("writes nothing for no records (a FIBI-empty run keeps the last good value)", async () => {
    await writeFibiBalance(dir, [record(42)]);
    await writeFibiBalance(dir, []);
    const latest = JSON.parse(
      await fs.readFile(path.join(dir, FIBI_BALANCE_FILE), "utf8"),
    );
    expect(latest.balance).toBe(42);
  });
});

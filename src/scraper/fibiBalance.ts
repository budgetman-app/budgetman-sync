import fs from "node:fs/promises";
import path from "node:path";
import { CompanyTypes } from "israeli-bank-scrapers";
import { TransactionStatuses } from "israeli-bank-scrapers/lib/transactions.js";
import type { AccountScrapeResult } from "../types.js";

// budgetman (opt-in via `scraping.recordFibiBalance`, default off): persist the
// live FIBI (beinleumi) balance the scraper already reads (`.main_balance`, the
// account `balance` upstream returns and moneyman otherwise discards), so a
// reconcile can compare Actual's cleared balance to FIBI without the owner's bank
// login. Written once per run in which FIBI actually returned data.
//
// Which balance it is (validated live 2026-10-22): `.main_balance` is FIBI's
// CURRENT balance ("יתרת עו\"ש עדכנית"), i.e. already NET of the live pending
// auth-holds. It equalled the ledger's cleared balance (which counts every FIBI
// hold as cleared) to the agora, while subtracting that run's pending holds again
// would have missed by exactly their sum. The pending rows are recorded alongside
// for context only.

export const FIBI_BALANCE_FILE = "fibi-balance.json";
export const FIBI_BALANCE_HISTORY_FILE = "fibi-balance-history.jsonl";
export const FIBI_BALANCE_HISTORY_MAX = 100;

export interface FibiBalanceRecord {
  scrapedAt: string; // ISO
  accountNumber: string;
  /** FIBI's `.main_balance` as scraped: the CURRENT balance, net of pending holds. */
  balance: number;
  source: string;
  /** FIBI rows this run lists as PENDING (auth-holds etc.) and their signed sum —
   * already reflected in `balance`; context only. */
  pendingCount: number;
  pendingTotal: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Pure: one record per FIBI account that returned data this run (a successful
 * scrape with at least one transaction and a numeric balance). A failed or empty
 * FIBI scrape yields nothing, so a bad run never overwrites the last good value.
 */
export function buildFibiBalanceRecords(
  results: AccountScrapeResult[],
  now: Date = new Date(),
): FibiBalanceRecord[] {
  const records: FibiBalanceRecord[] = [];
  for (const { companyId, result } of results) {
    if (companyId !== CompanyTypes.beinleumi || !result.success) continue;
    for (const acc of result.accounts ?? []) {
      const balance = acc.balance;
      if (typeof balance !== "number" || !Number.isFinite(balance)) continue;
      if (!acc.txns?.length) continue; // FIBI returned no data for it
      const pending = acc.txns.filter(
        (t) => t.status === TransactionStatuses.Pending,
      );
      const pendingTotal = round2(
        pending.reduce((sum, t) => sum + (t.chargedAmount ?? 0), 0),
      );
      records.push({
        scrapedAt: now.toISOString(),
        accountNumber: acc.accountNumber,
        balance,
        source: "beinleumi .main_balance (current, net of pending holds)",
        pendingCount: pending.length,
        pendingTotal,
      });
    }
  }
  return records;
}

/**
 * Write `fibi-balance.json` (overwritten; the record itself, or an array when
 * FIBI returned several accounts) and append to `fibi-balance-history.jsonl`,
 * capped to the last {@link FIBI_BALANCE_HISTORY_MAX} lines. No-op for no records.
 */
export async function writeFibiBalance(
  dir: string,
  records: FibiBalanceRecord[],
): Promise<void> {
  if (records.length === 0) return;
  await fs.mkdir(dir, { recursive: true });
  const latest = records.length === 1 ? records[0] : records;
  const file = path.join(dir, FIBI_BALANCE_FILE);
  await fs.writeFile(`${file}.tmp`, JSON.stringify(latest, null, 2) + "\n");
  await fs.rename(`${file}.tmp`, file);

  const historyFile = path.join(dir, FIBI_BALANCE_HISTORY_FILE);
  const prior = await fs
    .readFile(historyFile, "utf8")
    .then((s) => s.split("\n").filter((l) => l.trim() !== ""))
    .catch(() => [] as string[]);
  const lines = [...prior, ...records.map((r) => JSON.stringify(r))].slice(
    -FIBI_BALANCE_HISTORY_MAX,
  );
  await fs.writeFile(historyFile, lines.join("\n") + "\n");
}

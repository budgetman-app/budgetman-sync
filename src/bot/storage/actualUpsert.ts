import { hash } from "hash-it";

// Stable-key pending/FX upsert planner (budgetman, opt-in).
//
// Pure and side-effect-free so it can be unit-tested without an Actual server.
// The provider (actual.ts) fetches existing rows, calls planActualUpsert, then
// applies the returned adds/updates via the Actual API.
//
// The core idea: a foreign charge's `originalAmount + originalCurrency` is
// invariant pending->settled (only the ILS estimate moves and the voucher is
// assigned late). So a pending row and its settled twin share a stable "base
// key" used as the pending row's imported_id. On settle we find that twin and
// update it in place — new amount, cleared, upgraded imported_id — WITHOUT ever
// touching its category OR its notes: the notes field is the owner's to fill,
// so the sync never writes it (new rows start empty; updates leave it alone).
//
// Drift tolerance (non-card path): FIBI mutates a pending row's DATE (e.g. a
// reserve credit re-stamped 08-02 -> 08-03) and its DESCRIPTION (e.g. a settled
// row reading "081מופ\"ת מילואי" vs the pending "081 מופ\"ת מילואים"). Baking
// either into the key spawns a duplicate every scrape. So the non-card key
// (`computeStableKey`) is a date/description-INDEPENDENT signature
// (|originalAmount| + originalCurrency + account), and the planner matches a
// twin within a small DATE WINDOW (+/-DRIFT_WINDOW_DAYS). The card path
// (`computeCardKey`) and legacy exact keys are unchanged.

/** Minimal shape of an existing Actual transaction the planner reasons about. */
export interface ExistingActualTx {
  id: string;
  imported_id: string | null;
  amount: number; // integer minor units (Actual convention)
  cleared: boolean;
  notes: string | null;
  /** YYYY-MM-DD. Used to window-match a signature-keyed twin across date drift. */
  date?: string;
  /** Raw imported payee text; only read to refresh a stale "טרם נקלט" placeholder. */
  imported_payee?: string | null;
  /**
   * The row's CURRENT payee name (resolved from its payee id). The placeholder
   * refresh keys on this, not `imported_payee`: a refresh changes the payee but
   * leaves imported_payee as the original "טרם נקלט", so keying on imported_payee
   * re-sent the same refresh every run. When omitted (undefined) the planner falls
   * back to `imported_payee` (legacy callers).
   */
  payee_name?: string | null;
}

/**
 * Isracard stamps this placeholder as the merchant when a charge settles before
 * its name resolves; a later scrape carries the real merchant. We refresh the
 * payee off that later scrape, but ONLY when the row's current payee is still the
 * placeholder — a real or owner-edited payee is never touched, and once refreshed
 * the row is a no-op (idempotent).
 */
export const PLACEHOLDER_PAYEE_RE = /^\s*טרם\s*נקלט\s*$/;
export function isPlaceholderPayee(name: string | null | undefined): boolean {
  return PLACEHOLDER_PAYEE_RE.test(name ?? "");
}

/** A scraped transaction normalized for planning. Amounts are integer minor units. */
export interface IncomingTx {
  /**
   * Signature base key shared by a pending charge and its settled twin:
   * `pend:sig_<hash(|originalAmount|, originalCurrency, account)>` (non-card),
   * `pend:card_<date>_<amount>` (card). Also the pending row's imported_id.
   */
  baseKey: string;
  /** imported_id to use once settled (moneyman's uniqueId/voucher-based hash). */
  settledImportedId: string;
  isPending: boolean;
  /**
   * Desired Actual `cleared` state for a row routed through the PENDING path
   * (base-key identity) — the decoupling that lets a row be imported cleared yet
   * still keyed on the stable base key. Only consulted on the pending branch (the
   * settled branch always clears). Defaults to false, so every existing pending
   * row (card/FX) is byte-for-byte unchanged. Set true for a FIBI-direct non-card
   * row under `clearOnFibiSettlement`: it appears on FIBI (=> cleared) but its
   * moneyman uniqueId is NOT stable pending->settled (FIBI assigns the reference/
   * value-date late), so it must anchor to the stable `pend:sig_` key or its
   * settled twin imports as a second row (the recurring ביטוח-לאומי duplicate).
   */
  cleared?: boolean;
  amount: number;
  date: string; // YYYY-MM-DD — the Actual row date
  /**
   * YYYY-MM-DD used to window-match a signature-keyed twin (the purchase/key
   * date). Distinct from `date`, which for a settled card row is the later bank
   * charge date. Defaults to `date` when omitted.
   */
  matchDate?: string;
  payeeName: string;
  notes: string;
  /**
   * May this incoming row MOVE THE DATE of an existing row that is already
   * CLEARED? Default (undefined/true) = yes, the original behavior. The provider
   * sets it false under `clearOnFibiSettlement` for a card charge that lacks a
   * confirmed FIBI settlement match (`bankSettled`): a cleared card row's date is
   * FIBI's posting date and only FIBI evidence may move it. Without this a run in
   * which the drill-down missed the charge (out of window, or FIBI returned no
   * data at all) re-dated every cleared 0041 row from its FIBI charge date back to
   * the purchase date via the age fallback, and the next good run moved it back.
   * Never affects amount/cleared/imported_id, adds, or uncleared rows.
   */
  redateCleared?: boolean;
  /**
   * The card issuer's raw merchant text, set by the provider ONLY for a card-issuer
   * (Isracard) charge. Its presence turns on the card-twin guards for this row's
   * signature key (see `cardTwinCompatible`): a card's `pend:sig_` key is just
   * |amount|+currency+card, so every ₪6 Scoot ride, and any other ₪6 charge on the
   * same card, shares one key. Within the ±DRIFT_WINDOW_DAYS window that collapsed
   * genuinely different charges (a settled ₪6 at one merchant "superseded" a new
   * ₪6 pending at another, which was then never imported). Absent (non-card rows,
   * legacy callers) => matching is exactly as before.
   */
  cardMerchant?: string;
}

export interface PlannedAdd {
  imported_id: string;
  date: string;
  amount: number;
  payee_name: string;
  cleared: boolean;
  notes: string;
}

export interface PlannedUpdate {
  id: string;
  /** Fields to change. `category` is intentionally never present. */
  fields: {
    amount?: number;
    cleared?: boolean;
    imported_id?: string;
    notes?: string;
    /**
     * Only present when `updateDateOnSettle` is on (card-lifecycle #14): moves a
     * settled card row from its pending purchase date to the real bank charge
     * date so cleared rows line up with FIBI's posted running balance.
     */
    date?: string;
    /**
     * A NAME (not an id) for a payee refresh — only emitted to replace a stale
     * "טרם נקלט" placeholder with the now-resolved merchant. The provider resolves
     * it to a payee id before applying.
     */
    payeeName?: string;
  };
}

export interface UpsertPlan {
  adds: PlannedAdd[];
  updates: PlannedUpdate[];
  /** Human-readable change lines (new / finalized-with-delta / pending). */
  report: string[];
}

/** LEGACY marker the sync used to stamp on pending rows. No longer written (the
 * notes field is owner-only); kept so old rows carrying it can be recognized and
 * cleaned. */
export const PENDING_NOTE = "PENDING";

/** Pending<->settled twin match window: FIBI drifts the pending date by a day
 * or two before it settles; a genuinely different transaction sharing the same
 * amount signature is expected to be further apart than this. */
export const DRIFT_WINDOW_DAYS = 4;

/**
 * The non-card, drift-tolerant base key shared by a pending charge and its
 * settled twin. Deliberately a DATE- and DESCRIPTION-independent signature:
 * signed `originalAmount` (in minor units) + `originalCurrency` + `account`.
 * This survives FIBI re-stamping the pending date or reporting a slightly
 * different description on settle (both re-duplicated in production). It keys on
 * `originalAmount` — the FX-invariant — never the ILS `chargedAmount` (which
 * moves) or the late-assigned `identifier`. The SIGN is kept: a charge keeps its
 * sign through settlement, so signed is stable for the collapse, and it prevents
 * a +890 credit and a −890 debit (same currency+account within the window) from
 * wrongly collapsing — a real collision given the recurring +890 reserve credit.
 * The planner pairs it with a date window so two genuinely distinct same-amount
 * transactions weeks apart do not over-collapse. Trade-off: two DIFFERENT
 * non-card transactions with the exact same signed amount+currency+account
 * WITHIN the window collapse into one; for non-card FIBI activity
 * (salary/government/bills) exact-agora collisions in a 4-day window are rare.
 * Card purchases take `computeCardKey`, not this.
 */
export function computeStableKey(fields: {
  originalAmount: number;
  originalCurrency: string;
  account: string;
}): string {
  const parts = [
    Math.round(fields.originalAmount * 100),
    fields.originalCurrency,
    fields.account,
  ];
  return `pend:sig_${hash(parts.map((p) => String(p ?? "").trim()).join("_")).toString()}`;
}

/**
 * A base key shared by a domestic (ILS) card charge's two views: the bank's
 * per-purchase pending authorization (e.g. FIBI "דירקט אושר-ישראכרט", immediate,
 * no merchant) and the card issuer's settled granular row (e.g. Isracard, with
 * merchant, arriving a day or two later). They share only amount + purchase date
 * — description and source account differ — so the FX stable key cannot match
 * them. Unlike the FX key this uses `chargedAmount`, which for a domestic charge
 * does not move between authorization and settlement.
 */
export function computeCardKey(fields: {
  date: string; // YYYY-MM-DD
  amountMinor: number; // integer minor units (sign-insensitive)
}): string {
  return `pend:card_${fields.date}_${Math.abs(fields.amountMinor)}`;
}

function ils(minorUnits: number): string {
  // Change notes read as magnitudes (charges are stored negative).
  return (Math.abs(minorUnits) / 100).toFixed(2);
}

function slotImportedId(baseKey: string, slot: number): string {
  // Disambiguate same-day identical-amount charges (same base key).
  return slot === 0 ? baseKey : `${baseKey}#${slot}`;
}

function baseOf(importedId: string): string | null {
  if (!importedId.startsWith("pend:")) return null;
  const hashIdx = importedId.indexOf("#");
  return hashIdx === -1 ? importedId : importedId.slice(0, hashIdx);
}

/** Signature (drift-tolerant) keys window-match by date; card/legacy keys are
 * matched exactly, as before. */
function isSignatureKey(base: string): boolean {
  return base.startsWith("pend:sig_");
}

/** Whole-day distance between two YYYY-MM-DD dates. Unknown dates are treated as
 * in-window (0) — only the signature path consults dates, and the provider
 * always supplies them. */
function daysApart(a?: string, b?: string): number {
  return Math.abs(daysFrom(a, b));
}

/** Signed whole days from `a` to `b` (b − a); 0 when either is unknown. */
function daysFrom(a?: string, b?: string): number {
  if (!a || !b) return 0;
  const da = Date.parse(`${a}T00:00:00Z`);
  const db = Date.parse(`${b}T00:00:00Z`);
  if (Number.isNaN(da) || Number.isNaN(db)) return 0;
  return (db - da) / 86_400_000;
}

/**
 * Card twins: a card authorization (the pending view) always PRECEDES its capture
 * (the settled view). A pending purchased more than this many days AFTER a settled
 * charge's purchase date cannot be that charge's authorization (1 day of slack for
 * the Asia/Jerusalem day boundary). Scoot authorizes a ride and can capture it a day
 * or two later, so the pending may legitimately be EARLIER — never later.
 */
export const CARD_AUTH_AFTER_CAPTURE_SLACK_DAYS = 1;

/** Tokens too generic to show two merchant names refer to the same business. */
const MERCHANT_STOP_TOKENS = new Set([
  "com",
  "www",
  "net",
  "ltd",
  "inc",
  "llc",
]);

function merchantNorm(name: string | null | undefined): string {
  return (name ?? "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

/**
 * Do two merchant strings name CLEARLY DIFFERENT businesses? Deliberately lenient:
 * the issuer reformats one merchant across its feeds ("SCOOT* RIDE ACME" vs
 * "SCOOT  RIDE ACME", "סופר דוגמה בכיכר העיר בע"מ" vs "סופר דוגמה בכיכר העי",
 * "PAYPAL *NETFLIX" vs "NETFLIX.COM"), so they conflict ONLY when both are known,
 * neither is the "טרם נקלט" placeholder, neither is a prefix of the other, and
 * they share no significant (>= 3 chars, non-generic) word. Anything less certain
 * is treated as compatible, i.e. matching falls back to the pre-guard behavior.
 */
export function merchantsConflict(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (isPlaceholderPayee(a) || isPlaceholderPayee(b)) return false;
  const na = merchantNorm(a);
  const nb = merchantNorm(b);
  if (!na || !nb) return false;
  if (na.startsWith(nb) || nb.startsWith(na)) return false;
  const words = (s: string) =>
    s.split(" ").filter((w) => w.length >= 3 && !MERCHANT_STOP_TOKENS.has(w));
  const wa = words(na);
  const wb = new Set(words(nb));
  if (wa.length === 0 || wb.size === 0) return false;
  return !wa.some((w) => wb.has(w));
}

/**
 * May a card PENDING view (merchant `pendingMerchant`, purchase date
 * `pendingDate`) and a card SETTLED view (`settledMerchant`, `settledDate`) be the
 * same charge? Both the merchant and the auth-before-capture direction must allow
 * it; unknown values never block.
 */
function cardTwinCompatible(
  pendingMerchant: string | null | undefined,
  pendingDate: string | undefined,
  settledMerchant: string | null | undefined,
  settledDate: string | undefined,
): boolean {
  if (merchantsConflict(pendingMerchant, settledMerchant)) return false;
  return (
    daysFrom(settledDate, pendingDate) <= CARD_AUTH_AFTER_CAPTURE_SLACK_DAYS
  );
}

/**
 * Decide what to add and what to update in Actual for a single account.
 * Idempotent: re-running with the same inputs produces no changes once settled.
 */
export interface PlanOptions {
  /**
   * When settling a pending twin in place, also move its date to the settled
   * row's date (the real bank charge date). Off by default so the FX/pending
   * upsert path is byte-for-byte unchanged; the provider turns it on only under
   * `actual.clearOnChargeDate`. New settled rows (no pending twin) always carry
   * their own date via the add path, independent of this flag.
   */
  updateDateOnSettle?: boolean;
  /**
   * Every imported_id already present in the account, regardless of date. The
   * `existing` rows are only a date WINDOW around the scrape, but Actual matches
   * an import's imported_id across the WHOLE account. A date-independent `sig_`
   * key recurs (e.g. the same rent amount every month), so a slot that merely
   * looks free inside the window can belong to an older row outside it — the add
   * is then silently ignored by Actual. When supplied, new-id allocation and the
   * "already posted" check also avoid these. Twin matching still uses only the
   * windowed `existing` rows. Absent => windowed-only, as before.
   */
  takenImportedIds?: ReadonlySet<string>;
  /**
   * Leave every EXISTING row exactly as it is: no amount/date/cleared/imported_id
   * change. Twins are still matched and consumed (so nothing is re-added as a
   * duplicate) and genuinely NEW rows are still added; only a placeholder-payee
   * refresh (pure issuer evidence) is still applied. The provider sets this for a
   * run whose bank side returned no data, so decisions that depend on that
   * evidence are deferred to the next good run instead of churning the ledger.
   */
  freezeExisting?: boolean;
}

export function planActualUpsert(
  incoming: IncomingTx[],
  existing: ExistingActualTx[],
  options: PlanOptions = {},
): UpsertPlan {
  const adds: PlannedAdd[] = [];
  const updates: PlannedUpdate[] = [];
  const report: string[] = [];

  const byImportedId = new Map<string, ExistingActualTx>();
  const pendingByBase = new Map<string, ExistingActualTx[]>();
  for (const e of existing) {
    if (!e.imported_id) continue;
    byImportedId.set(e.imported_id, e);
    const base = baseOf(e.imported_id);
    if (base) {
      const list = pendingByBase.get(base) ?? [];
      list.push(e);
      pendingByBase.set(base, list);
    }
  }

  const consumed = new Set<string>(); // existing ids already matched this run
  const taken = options.takenImportedIds;
  const isTaken = (id: string): boolean =>
    byImportedId.has(id) || Boolean(taken?.has(id));
  const usedNewIds = new Set<string>(); // imported_ids minted for adds this run
  let frozen = 0; // updates suppressed by `freezeExisting`

  // Emit an update to an existing row (+ its report lines). Under freezeExisting
  // only a payee refresh survives; anything else is counted and dropped.
  const pushUpdate = (
    id: string,
    fields: PlannedUpdate["fields"],
    lines: string[],
  ): void => {
    if (options.freezeExisting) {
      const { payeeName } = fields;
      if (Object.keys(fields).some((k) => k !== "payeeName")) frozen++;
      if (!payeeName) return;
      fields = { payeeName };
      lines = [`payee resolved: טרם נקלט -> ${payeeName}`];
    }
    updates.push({ id, fields });
    report.push(...lines);
  };

  // A cleared row's date may be moved only by an incoming row allowed to (see
  // IncomingTx.redateCleared).
  const mayRedate = (e: ExistingActualTx, tx: IncomingTx): boolean =>
    !(e.cleared && tx.redateCleared === false);

  const matchDateOf = (tx: IncomingTx): string => tx.matchDate ?? tx.date;

  // Find the unconsumed existing twin for a base key. Card/legacy keys match
  // exactly (as before); signature keys match the nearest row within the drift
  // window, so a re-stamped pending date still collapses onto the same row.
  //
  // Card guard (a card-issuer row, `tx.cardMerchant` set, on a signature key): an
  // existing pending row whose imported merchant names a clearly different business
  // is never this charge's twin, and a SETTLED charge never finalizes a pending row
  // purchased after it (an authorization precedes its capture). Without it a
  // settled ₪6 "קיוסק הדוגמה" finalized a different ₪6 "SCOOT* RIDE ACME" pending row
  // 3 days earlier (the row kept the Scoot payee), and the real Scoot settlement was
  // then added as a separate row. Among the survivors an exact merchant match wins
  // a date tie.
  const findTwin = (
    tx: IncomingTx,
    matchDate: string,
  ): ExistingActualTx | undefined => {
    const baseKey = tx.baseKey;
    const candidates = (pendingByBase.get(baseKey) ?? []).filter(
      (e) => !consumed.has(e.id),
    );
    if (candidates.length === 0) return undefined;
    if (!isSignatureKey(baseKey)) return candidates[0];
    const card = tx.cardMerchant !== undefined;
    let best: ExistingActualTx | undefined;
    let bestScore = Infinity;
    for (const e of candidates) {
      const delta = daysApart(e.date, matchDate);
      if (delta > DRIFT_WINDOW_DAYS) continue;
      if (card) {
        if (merchantsConflict(tx.cardMerchant, e.imported_payee)) continue;
        if (
          !tx.isPending &&
          daysFrom(matchDate, e.date) > CARD_AUTH_AFTER_CAPTURE_SLACK_DAYS
        )
          continue;
      }
      const sameMerchant =
        card &&
        merchantNorm(tx.cardMerchant) !== "" &&
        merchantNorm(tx.cardMerchant) === merchantNorm(e.imported_payee);
      const score = delta * 2 + (sameMerchant ? 0 : 1);
      if (score < bestScore) {
        best = e;
        bestScore = score;
      }
    }
    return best;
  };

  // Pick a free imported_id for a new pending add, avoiding collision with an
  // existing row (anywhere in the account, when `takenImportedIds` is given) OR
  // another add this run that shares the base key (two genuinely distinct
  // same-signature transactions out of window must coexist).
  const allocImportedId = (baseKey: string): string => {
    let slot = 0;
    let id = slotImportedId(baseKey, slot);
    while (isTaken(id) || usedNewIds.has(id)) {
      slot++;
      id = slotImportedId(baseKey, slot);
    }
    usedNewIds.add(id);
    return id;
  };

  // When a settled row and pending rows share a base key in the SAME batch, the
  // pending views are already superseded — keep only the settled. Without this,
  // once a card charge settles the pending authorization (still present in the
  // same scrape) would re-add a duplicate placeholder alongside the settled row.
  // For signature keys the settled must also be within the drift window (two
  // distinct same-signature rows in one batch must not cancel each other).
  // A card pending (cardMerchant set) is superseded only by a settled view that
  // can be its capture (cardTwinCompatible: no clearly different merchant, and not
  // purchased after the settled one) — else a settled ₪6 at one merchant swallowed
  // a NEW ₪6 pending at another a few days later, which never got a row at all.
  const settledList = incoming.filter((tx) => !tx.isPending);
  const isSuperseded = (p: IncomingTx): boolean =>
    settledList.some(
      (s) =>
        s.baseKey === p.baseKey &&
        (!isSignatureKey(p.baseKey) ||
          (daysApart(matchDateOf(s), matchDateOf(p)) <= DRIFT_WINDOW_DAYS &&
            (p.cardMerchant === undefined ||
              cardTwinCompatible(
                p.cardMerchant,
                matchDateOf(p),
                s.cardMerchant,
                matchDateOf(s),
              )))),
    );
  const planned = incoming.filter((tx) => !(tx.isPending && isSuperseded(tx)));

  for (const tx of planned) {
    const matchDate = matchDateOf(tx);
    if (tx.isPending) {
      // If this charge already exists as a settled/cleared row (imported under
      // its settledImportedId), FIBI has posted it — do NOT re-add a pending
      // duplicate if a later scrape reports it unmatched (clearOnFibiSettlement:
      // once posted it stays posted; the enrichment window may just not re-drill
      // it). Idempotent. (Relies on a stable settledImportedId for the charge.)
      if (isTaken(tx.settledImportedId)) continue;
      const twin = findTwin(tx, matchDate);
      if (twin) {
        consumed.add(twin.id);
        const fields: PlannedUpdate["fields"] = {};
        const lines: string[] = [];
        if (twin.amount !== tx.amount) {
          fields.amount = tx.amount;
          lines.push(
            `pending updated: ${tx.payeeName} ₪${ils(twin.amount)}→₪${ils(tx.amount)}`,
          );
        }
        // Follow FIBI's pending date drift so the match window keeps tracking it
        // (signature keys only; card/legacy rows keep their exact date).
        if (
          isSignatureKey(tx.baseKey) &&
          twin.date &&
          twin.date !== matchDate &&
          mayRedate(twin, tx)
        ) {
          fields.date = matchDate;
          lines.push(
            `pending re-dated: ${tx.payeeName} ${twin.date}→${matchDate}`,
          );
        }
        // Upgrade a base-key-anchored row to cleared when it now appears on FIBI (a
        // FIBI-direct non-card credit imported cleared but routed here for stable
        // identity; or a FIBI-held pending card charge). NEVER downgrade cleared ->
        // uncleared: once a row appears on FIBI it stays posted, so a later run that
        // reports it pending-and-no-longer-held (e.g. the auth-hold released a beat
        // before the Isracard settlement lands) must not un-clear it. For genuine
        // card/FX pending rows tx.cleared is false and so is the twin, so this never
        // fires — their behavior is unchanged.
        if (Boolean(tx.cleared) && !twin.cleared) {
          fields.cleared = true;
        }
        if (Object.keys(fields).length > 0) {
          pushUpdate(twin.id, fields, lines);
        }
      } else {
        adds.push({
          imported_id: allocImportedId(tx.baseKey),
          date: tx.date,
          amount: tx.amount,
          payee_name: tx.payeeName,
          cleared: Boolean(tx.cleared),
          notes: "", // owner-only field — sync never writes it
        });
        report.push(`new pending: ${tx.payeeName} ₪${ils(tx.amount)}`);
      }
    } else {
      // settled
      const prior = byImportedId.get(tx.settledImportedId);
      if (prior) {
        // A row already exists under this settled id. If it is genuinely
        // finalized (cleared, and on the settled date when we manage dates), it
        // is a true no-op. Otherwise it was imported UNCLEARED (or on the wrong
        // date) under an id that equals this settledImportedId and got stuck —
        // finalize it IN PLACE: flip cleared (and fix the date under
        // updateDateOnSettle) without touching amount/category/notes/imported_id.
        const dateOk =
          !options.updateDateOnSettle ||
          prior.date === tx.date ||
          !mayRedate(prior, tx);
        // Refresh a stale "טרם נקלט" placeholder to the now-resolved merchant —
        // only while the row's CURRENT payee is still the placeholder (so it runs
        // once, and never overrides an owner-edited payee).
        const currentPayee =
          prior.payee_name !== undefined
            ? prior.payee_name
            : prior.imported_payee;
        const refreshPayee =
          isPlaceholderPayee(currentPayee) &&
          !isPlaceholderPayee(tx.payeeName) &&
          tx.payeeName.trim() !== ""
            ? tx.payeeName
            : undefined;
        if (prior.cleared && dateOk) {
          if (refreshPayee) {
            pushUpdate(prior.id, { payeeName: refreshPayee }, [
              `payee resolved: טרם נקלט -> ${refreshPayee}`,
            ]);
          }
          continue; // otherwise a true no-op
        }
        const fields: PlannedUpdate["fields"] = { cleared: true };
        if (
          options.updateDateOnSettle &&
          prior.date !== tx.date &&
          mayRedate(prior, tx)
        ) {
          fields.date = tx.date;
        }
        if (refreshPayee) fields.payeeName = refreshPayee;
        pushUpdate(prior.id, fields, [
          `cleared stuck row: ${tx.payeeName} ₪${ils(tx.amount)}`,
        ]);
        continue;
      }
      const twin = findTwin(tx, matchDate);
      if (twin) {
        consumed.add(twin.id);
        pushUpdate(
          twin.id,
          {
            amount: tx.amount,
            cleared: true,
            imported_id: tx.settledImportedId,
            // notes deliberately untouched — preserve the owner's own text.
            ...(options.updateDateOnSettle && mayRedate(twin, tx)
              ? { date: tx.date }
              : {}),
          },
          [
            `finalized: ${tx.payeeName} ₪${ils(twin.amount)}→₪${ils(tx.amount)}`,
          ],
        );
      } else {
        adds.push({
          imported_id: tx.settledImportedId,
          date: tx.date,
          amount: tx.amount,
          payee_name: tx.payeeName,
          cleared: true,
          notes: tx.notes,
        });
        report.push(`new: ${tx.payeeName} ₪${ils(tx.amount)}`);
      }
    }
  }

  if (frozen > 0) {
    report.push(
      `frozen: ${frozen} update(s) to existing rows suppressed (freezeExisting)`,
    );
  }
  return { adds, updates, report };
}

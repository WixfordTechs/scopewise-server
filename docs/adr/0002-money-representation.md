# 0002 — Money representation

- **Status:** accepted (owner Mahin, 2026-12-13)
- **Decisions:** X-FIN-04 (approved), launch currency scope (approved)
- **Affects:** M1-T03 (implemented), M14 money modules, every future amount field

## Context

The server had no monetary field when this decision was taken: no collection, no API schema, no
aggregation. The two prototypes disagreed with each other — the admin console stores
`amountCents` in funds/disputes/payments and plain whole-unit `number` in revenue/bids/CRM, while
the web app stores whole-unit numbers — and neither stored a currency code next to the amount in a
type that defines its precision. Fee amounts were unvalidated strings. This was therefore the
cheapest possible moment to fix the representation.

## Decision

1. **Canonical value:** `{ amount_minor: integer, currency: ISO-4217 code }`.
2. **Precision:** a single per-currency exponent table (`src/shared/money/currency.ts`). No module
   outside it may assume two decimals — JPY is 0, KWD is 3, and a hard-coded `×100` is a defect.
3. **Storage:** one consistent representation in MongoDB — integer minor units (`Number`,
   exact for every safe integer) plus the code. **No Decimal128**: it buys nothing for 2–3 decimal
   currencies and its JSON form (`{"$numberDecimal": …}`) is a leak risk in an API that has no
   global serializer.
4. **API/JSON:** integers only. No decimal strings, no floats.
5. **Arithmetic:** exact integer add/subtract/sum only. Conversions are string-based
   (`parseMoney`/`toMajorString`), never float division.
6. **Launch currency scope:** **BDT only** (exponent 2). USD, EUR, GBP, JPY and KWD are deferred,
   and unsupported codes are rejected by validation rather than silently accepted.
7. **Extensibility:** adding a currency later is one registry entry; excluded codes are not
   enumerated as invalid.

## Deliberately deferred (not decided here)

Rounding policy for percentages, fees and splits · negative-amount semantics · ledger
debit/credit semantics · FX conversion and display-currency behaviour. The money module therefore
exposes **no** multiply/percentage/fee/split/FX helper. Those rules are Finance decisions and must
be approved before the first money endpoint.

## Consequences

- Prototype field names (`amountCents` in the admin console, whole-unit numbers in the web app)
  are unchanged; migrating them is a frontend task, not part of M1-T03.
- A money field is always a pair; a bare amount is a schema defect.
- Multi-currency, when approved, means new registry entries plus a currency policy for which
  currencies a given market accepts — not a representation change.
- The deferred policies block M14 milestone funding/release/payout/refund code, not M1.

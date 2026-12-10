# Frontend Acceptance Report

Legend: see [README.md](./README.md). Detailed evidence lives in the web repository:
`scopewise-web/docs/audit/final-public-website-acceptance/final-closure.md` (and the earlier audit files beside it).

## 1. Verdict

**FRONTEND ACCEPTANCE PASSED WITH DOCUMENTED LIMITATIONS.**

Passed: no known defect of High or Medium functional/accessibility severity remains; the suite is stable under serial and
parallel execution; the pre-hydration click defect is fixed at its source.

Not "PASSED" without qualification because of the limitations in §5 — chiefly two decisions that belong to Product/Legal (F-004,
F-018), residual section-height deltas against the reference (F-005), and the fact that every behaviour is a local simulation.

## 2. Scope of the acceptance

| Area                                                                                                                                                                                    | Covered                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public homepage — whole page (header → footer, 23 top-level blocks incl. frame dividers), 14 widths (1920 … 320)                                                                        | Overflow, semantics, axe-core (1440/768/390), runtime, target size, per-block heights vs. the reference with its real fonts, selected computed styles |
| Workspace — role gate + OTP, client 17 steps, agency 8 steps + subscription, Home/Projects/Inbox/Documents/Settings, agency Quotations/Payments/Find projects/My bids/Profile/Sponsored | 84 screens (client 22 + agency 20, at 1440 and 390) swept by axe-core; overflow; console                                                              |
| Overlays — drawer, notifications popover, quick replies, file preview, policy readers                                                                                                   | Layered Escape, focus return, history, inertness (e2e); axe-core on the four footer readers; all five readers covered by existing e2e                 |
| Automated tests                                                                                                                                                                         | 76 unit tests; 64 Playwright tests                                                                                                                    |

## 3. Correction summary (this phase)

| Item                                                                                                                     | Result                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Pre-hydration `Start discovery` click → wrong focus return, stale `#workspace`                                           | **Fixed**; deterministic chunk-gated regression test                                             |
| F-006, F-009, F-010, F-013, F-014, F-015, F-016                                                                          | **Fixed** with tests                                                                             |
| F-007, F-008, F-011                                                                                                      | **Fixed in part** (see limitations)                                                              |
| F-012                                                                                                                    | Accepted adaptation (measured)                                                                   |
| F-017                                                                                                                    | **Reclassified** — measurement artefact (reference fonts unavailable offline)                    |
| F-004, F-018                                                                                                             | **Product/legal sign-off required** (X-UX-01, X-UX-02) — not silently decided                    |
| F-005                                                                                                                    | Accepted, documented geometry deltas                                                             |
| New accessibility defects N-001…N-006 (contrast ×2, label-in-name, heading order, empty table header, scrollable region) | **Fixed**; axe-core now reports 0 violations on all audited surfaces                             |
| E2E reliability                                                                                                          | Preserved (commit `42c04cb`); one new pixel-test race found and fixed (`animations: "disabled"`) |

## 4. Test and verification results

All runs used a **production build** served from an isolated working copy whose sources were verified byte-identical to the
repository (`diff -r` on `src`, `tests`, `e2e`, `public`). The real `node_modules` was never relinked or reinstalled.

| Check                                                                                                                                                            | Result                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Unit tests (Vitest)                                                                                                                                              | **15 files / 76 tests passed**                                                            |
| Typecheck (`tsc --noEmit`)                                                                                                                                       | pass                                                                                      |
| Lint (`eslint`) on `src`, `tests`, `e2e`                                                                                                                         | 0 errors, 0 warnings                                                                      |
| Format (`prettier --check src tests e2e`, plus the committed markdown)                                                                                           | pass                                                                                      |
| Production build (`next build`)                                                                                                                                  | pass                                                                                      |
| E2E, serial, 3 consecutive full-suite runs (final code)                                                                                                          | **64/64, 64/64, 64/64** (6.5 m, 6.5 m, 6.3 m)                                             |
| E2E, serial, 3 earlier consecutive runs (before the last test-only edit)                                                                                         | 64/64 ×3 (6.5 m each)                                                                     |
| E2E, parallel (4 workers, fully parallel), idle                                                                                                                  | **64/64** (2.5 m)                                                                         |
| E2E, parallel, under 4 CPU-burner processes                                                                                                                      | **64/64** (5.7 m)                                                                         |
| Targeted contention stress of the hydration-sensitive tests (pre-hydration click, Back/Forward, hash deep link, export, client workspace), 4 workers + 4 burners | 93 runs completed, **0 failures** (a 400 s time cap ended the run before the planned 120) |
| F-002 pixel tests under contention after the `animations: "disabled"` fix                                                                                        | 24/24                                                                                     |
| axe-core (wcag2a/aa, 2.1, 2.2 AA, best-practice)                                                                                                                 | **0 violations**: homepage (1440, 768, 390), 4 policy readers, 84 workspace screens       |
| Runtime (homepage ×14 widths, workspace ×4 sweeps, readers)                                                                                                      | 0 console errors/warnings, 0 failed requests, 0 external requests, 0 `/api` requests      |

No tests were skipped, retried or weakened; `retries` stays 0 locally. The one failure seen in this phase (an F-002 pixel test under load in
the parallel-with-burners run, before the final fix) was investigated, traced to differing CSS-animation phases between two screenshots,
and fixed in the test; it is recorded rather than hidden.

The repository's `verify` script (`typecheck && lint && format:check && test && build`) was run as its individual commands
with direct binaries, because invoking it through `pnpm` has previously relinked `node_modules` in this environment. `format:check` over `.`
in the real checkout additionally flags the untracked `docs/audit/full-ui-audit/` markdown from an earlier phase (not touched here).

## 5. Remaining frontend limitations (honest list)

1. **Everything is local simulation.** No network calls, no persistence; see the inventory. Disclosures in the UI are accurate and must remain until a feature is real.
2. **F-004** — mobile agencies section is a stepper, not the reference's sticky scroll-through. Needs a design decision.
3. **F-018** — disclosure blocks add height to Trust/Pricing/Footer; wording is Legal-owned.
4. **F-005** — with the reference's real fonts, desktop sections differ by roughly +9…+34 px in Hero/Engine/Market/Ranking/Partner (reference uses `line-height: normal` on 10.5 px mono rows; we use 1.5) plus the disclosure-driven deltas. Not eliminated.
5. **F-011** — Quick Estimate title size and step-heading tracking micro-deltas were not re-verified against the real-font reference.
6. Policy text is draft and illustrative; pricing and fee numbers are unapproved.
7. Contrast was checked by axe-core on rendered pages only; there is no automated axe check in CI (axe-core is only a transitive dependency and was deliberately not added).
8. Browser coverage: Chromium only (Playwright project). Safari/Firefox focus-on-click differences were handled by design (recorded trigger) but **not tested** in those browsers.
9. The workspace is a hash overlay, not a routable app; real authentication redirects and deep links will need a routing decision (X-UX-03).
10. `prettier --check .` in the web repository still flags the _untracked_ `docs/audit/full-ui-audit/` markdown from an earlier phase (not modified here).
11. **Visual comparison depth.** This phase re-measured geometry and selected computed styles against the reference and ran axe-core; it did **not** repeat the earlier screenshot-by-screenshot comparison of every section and workspace screen (`homepage-visual-comparison.md`, `workspace-visual-comparison.md` remain the visual record, taken before these corrections). Hover-state, icon and image fidelity were not re-audited.

## Re-verified baseline (2026-12-10, M0-T04)

Re-run with existing installs: admin (`808fa2b`) typecheck/lint/format/build clean, 95 files / 366 unit tests, 72/72 e2e; web (`607efdb`) typecheck/lint/format/build clean, 15 files / 76 unit tests, 64/64 e2e (single serial Chromium pass each; stress runs not repeated). Note: the admin e2e suite rewrites seven tracked screenshots in `docs/screenshots/` on every run. Details: master plan §6.5.

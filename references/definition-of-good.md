# Definition of Good — CV Gate

A CV passes when all of these properties hold. "Source" is the project's master CV (`source_file`, default `cv.md`).

| # | Property | Proof | Blocks? | Status |
|---|---|---|---|---|
| G1 | **Sourced.** Every claim is stated in the source | `claim-ledger.json`: claim → line numbers + verbatim quotes | yes | built |
| G2 | **Not inflated.** Quantity, scope, role, completion, cadence, tenure, tool, attribution | Per-property true/false from the grader; R4 (tenure) and R5 (cadence) check deterministically | yes | built |
| G3 | **Fixed sections add nothing.** Skills, certifications, titles, employers, dates, contact | R1 (skills, certifications) and R2 (contact) deterministic; titles, employers and dates graded as role claims | yes | built |
| G4 | **No new named terms.** No tool, platform, regime or acronym absent from the source | R3 vocabulary diff | yes | built |
| G5 | **The PDF is that HTML, and a machine can read it.** | Key phrases from the HTML found in the extracted PDF text; mismatch → ERROR | yes | built (phrase check, not full-order equality) |
| G6 | **A blind reader gets the facts.** From page-1 image alone a fresh reader recovers name, title, employer, level | `reader-facts.json`; answers checked against the source | yes | planned (Phase 3) |
| G7 | **Aligned.** Top JD requirements mapped to passed claims, or listed as honest gaps | `requirement-map.json` | no, shown | planned (Phase 3) |
| G8 | **Reader opinion.** Would a recruiter advance, would a hiring manager interview, what would they probe | `reader-opinion.json` | no, shown | planned (Phase 3) |
| G9 | **The grader was isolated and paying attention.** | Isolation probe (context size, served model), planted claims caught | yes | built |
| G10 | **Attested.** | `receipt.json`: hashes of PDF, HTML, source, prompts, claim ledger, rule findings; model IDs; token usage. JD hash once G7 exists. | yes | built |

G8 can be promoted to blocking later, only after its verdicts agree with confirmed labels.

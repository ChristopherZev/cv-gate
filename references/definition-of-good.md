# Definition of Good — CV Gate

A CV passes when all of these properties hold:

| # | Property | Proof | Blocks? |
|---|---|---|---|
| G1 | **Sourced.** Every claim is stated in `cv.md` | `claim-ledger.json`: claim → line numbers + verbatim quotes | yes |
| G2 | **Not inflated.** Quantity, scope, role, completion, cadence, tenure, tool, attribution | Per-property yes/no; script confirms numbers/terms/cadence in cited lines | yes |
| G3 | **Fixed sections add nothing.** Skills, certifications, education, titles, employers, dates, contact | Deterministic diff against `cv.md` and `config/profile.yml` is empty | yes |
| G4 | **No new named terms.** No tool, platform, regime or acronym absent from `cv.md` | Vocabulary diff | yes |
| G5 | **The PDF is that HTML, and a machine can read it.** | Extracted PDF text equals HTML text in order; structural elements recovered | yes |
| G6 | **A blind reader gets the facts.** From page-1 image alone a fresh reader recovers name, title, employer, level | `reader-facts.json`; script checks answers against `cv.md` | yes |
| G7 | **Aligned.** Top JD requirements mapped to passed claims, or listed as honest gaps | `requirement-map.json` | no, shown |
| G8 | **Reader opinion.** Would a recruiter advance, would a hiring manager interview, what would they probe | `reader-opinion.json` | no, shown |
| G9 | **The grader was isolated and paying attention.** | Isolation probe result, model check, planted claims caught | yes |
| G10 | **Attested.** | `receipt.json`: hashes of PDF, HTML, `cv.md`, JD, prompts, ledger; model ids; token usage | yes |

G8 can be promoted to blocking later, only after its verdicts agree with confirmed labels.

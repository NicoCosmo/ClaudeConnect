# ClaudeConnect

## Corporate Signal Watcher

Lead sourcing for the corporate lane. Watches public sources for the moment a
company has just had an event that makes a corporate retreat relevant, instead
of keeping a static list of people who might one day care.

Phases 0 and 1 only. This system collects and reports. It does not score, it
does not rank, and it does not write to the CRM.

### What it watches

| Trigger | Source | Status |
|---|---|---|
| Funding round closed | SEC EDGAR Form D | built, US only |
| Hiring a People or Culture lead | Greenhouse and Lever public job APIs | built |
| New CEO, COO or People lead | Google News RSS | built |
| Went remote first | Google News RSS | built |
| Company milestone | Google News RSS | built, partial |
| Posted about burnout or retention | LinkedIn only | out of scope |
| Just ran an offsite | LinkedIn only | out of scope |

The three LinkedIn signals are deliberately absent. Automating against LinkedIn
risks a restriction on Lorenza's profile, and they are the minority of the
signal value.

### Usage

```bash
node scripts/corp-signals.mjs --plan                  # zero calls, projects the run and its cost
node scripts/corp-signals.mjs --run                   # collect, dump json, render report
node scripts/corp-signals.mjs --run --source edgar    # one collector
node scripts/corp-signals.mjs --run --news-limit 20   # cap the slow collector while testing
node scripts/corp-signals.mjs --probe                 # record what each source actually returns
node scripts/corp-signals.mjs --render <dump.json>    # rebuild the report, zero calls
npm test                                              # includes the single shaper grep guard
```

Set `CORP_SIGNALS_CONTACT` to a contact address before running. SEC requires a
descriptive User-Agent with a contact or it returns 403, and sending one is
correct behaviour against the other sources too.

Output goes to `reports/`, both the HTML report and the `*.data.json` dump.
Both are gitignored and neither should ever be committed.

### Run the probe first

**The shape probes in the spec have not been run.** The environment this was
built in allows outbound access only to package registries and GitHub, so
`efts.sec.gov`, `www.sec.gov`, `boards-api.greenhouse.io`, `api.lever.co` and
`news.google.com` were all unreachable and no response shape could be observed.

Rather than write down assumed shapes as though they had been checked, each
collector declares its field paths as candidate lists and treats a response
matching none of them as a shape mismatch failure, which lands in section 5 of
the report. A source that changes shape produces a loud failure rather than a
quiet stream of empty records.

Before trusting any number this system produces:

```bash
CORP_SIGNALS_CONTACT="you@example.com" node scripts/corp-signals.mjs --probe
```

That hits each source once, prints the real shape, and writes a probe dump.
Paste the results into the header comment of each collector, replace the
candidate path lists with the one true path, and delete the notice.

### Design rules this code follows

1. No writes. Phase 1 produces files and nothing else. No CRM write of any kind.
2. No LinkedIn. Not in a collector, not in a probe, not as a future idea in a comment.
3. Evidence or null, never a default. No inferred headcounts, no assumed dates.
4. Single shaper. Every collector emits through `normalize.mjs`, enforced by a test.
5. Reads never write. The one exception is ATS slug discovery, and every mutation it makes is logged into the report.
6. Dependency free. Node built ins and `fetch`.
7. Every run dumps raw JSON, so re rendering and re analysis cost nothing.
8. True counts, including failures, not just the clean results.

### The watchlist

`data/corp-watchlist.json`, 123 companies across the nine target countries and
four target verticals.

Every `headcount_band` is null on purpose. The 50 to 500 band is a hard gate
because the retreat seats 20 leaders, and no headcount in this seed has a
citable public origin yet. Under the evidence or null rule that means null, and
it means every signal currently gates to `unknown` rather than `pass`. Section 3
of the report is that queue. Sourcing a band and citing where it came from moves
a company into section 2 on the next run. Guessing a number would move it there
too, and would quietly corrupt the list.

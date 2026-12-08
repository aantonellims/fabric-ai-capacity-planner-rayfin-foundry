---
name: fabric-capacity-insights
description: Use when you need to understand or explain the current load of a Fabric capacity, read it with get_capacity_baseline, interpret stale or sparse data, throttling, smoothing and CU concepts, or judge whether a capacity has room for more AI queries. Adapted from the Fabric Admin guidance in the skills-for-fabric repository.
---

# Fabric capacity insights

Adapted from the Fabric Admin guidance in `microsoft/skills-for-fabric` (FabricAdmin agent, onelake-catalog-cli capacity health,
sqldw-cli capacity-metrics-correlation). The principles that matter here: check current utilization before recommending any scaling
change, never claim a capacity is overloaded without utilization evidence, and always give the cost impact of a change.

## What can and cannot be known

- **There is no REST API for capacity utilization.** CU consumption, throttling and carry-forward live in monitoring semantic models: FUAM (Fabric Unified Admin Monitoring),
  which is read by default, and the Microsoft Fabric Capacity Metrics app's model, which the admin can choose in step 1 but which Microsoft supports only for the reports of
  the app itself, so reading it is unsupported and can break on an app update. The app reads the chosen one for you through `get_capacity_baseline`. Never infer load from SKU size, workspace counts or item counts:
  a 165-workspace F2 can be idle and a one-workspace F2048 can be throttled.
- A capacity's state (Active, Suspended) and SKU are configuration facts, not load. A monitoring model's own SKU column can be stale;
  the planner's current SKU is what the admin selected or the app confirmed.
- High CU alone is not pressure. Pressure shows as interactive delay, rejection, throttling and carry-forward debt. The baseline result reports throttled minutes.

## Reading `get_capacity_baseline`

The tool reads the source the admin chose (FUAM unless they chose the Capacity Metrics app). It returns, for the planned SKU: the source (`fuam`, `capacity-metrics`, `csv`, `manual`), the window, `avgPct`, `peakPct` (the busiest hour on a
busy day, P95 across days), `busiestHour` (local), `daysUsed` and `quality`. Name the source whenever you quote a figure ("from FUAM"), and when it is `capacity-metrics` say that it is not supported by Microsoft:
- `daysUsed`: when present, the days of the history the figures are of, as dates: for example "10 working days (Mon 2 Nov to Fri 13 Nov)", "Sat 7 Nov, Sun 8 Nov and Sat 14 Nov" or one day,
  "Thu 12 Nov", which is then that day as it was, with no average.   The admin chooses them in step 2 of the Plan tab from a calendar of the history (the working days are ticked to start, since the questions come on working days), and the plan uses the same days, by default at their busy day (each hour's 95th percentile across them, the cautious choice) or, if the admin chose "Typical day" in step 2, at their average. Say them whenever you quote `avgPct`, `peakPct` or `busiestHour`: a weekend is far quieter than
  a working day on most capacities, so the figures of another choice differ. Without `daysUsed`, the figures are of every day of the window.
- `stale` / `ageHours`: the newest data point is older than 48 hours. The shape is history, not current load. Say how old it is. With FUAM, say that it is only as recent as its last refresh,
  that the planner cannot start it, and that the admin refreshes it by running its `Load_Capacity_Metrics_E2E` pipeline (step 2 of the Plan tab links to it); with the Capacity Metrics model, suggest refreshing that model. Still usable as a rough daily shape when nothing else exists.
- `coveragePct` / sparse: a paused capacity writes no readings, so low coverage usually means it did not run those hours. The app leaves hours without readings out of the hour averages and does not count them as zero use (the `caveat` says so), and the plan assumes the capacity will run those hours when people ask. Say how much of the window had readings.
- `sku-changed` flag: the data was sampled on another SKU. The app already converts it to the planned SKU using the CU at sampling time.
- `outliersExcluded`: the readings above 500% that come with a pause or a resume of the capacity were left out of the averages. They are consumption, not noise, so a capacity that is often paused uses more than its averages show.
- **Spikes** (`spikes` of the result, present only when the picked days hold readings above 500% of the capacity: `{ count, sharePct, material, baseline, addedPct }`): those readings are what a paused capacity is billed for the consumption it still held, booked at one timepoint. `sharePct` is the share of the picked days' consumption that they hold, to a tenth of a point; it is `material` from 20%. `baseline` is the baseline that `avgPct`, `peakPct` and `hourlyPct` are of: `'left-out'` (as read) or `'kept'` (the admin chose, in step 2, to keep their consumption: it is spread over the day they were read in; `addedPct` is what that adds to an average hour). You cannot change it. When `material` is true and `baseline` is `'left-out'`, say so with the share, and that the existing load is understated by about that much; the admin can choose to keep their consumption in step 2. Quote the share only as the result gives it.
- `throttledMinutes` above zero means the capacity already delayed or rejected work in the window: more AI load will make it worse.
- `rejectedMinutes` (when present) is the part of that in which new interactive requests were rejected: the capacity was turning users away. Operations rejected that way never started, so they cost nothing and are not in the cost of a query.

**Which statistic is which.** Four load figures look alike and are not the same statistic. Say which one you quote, and never call a difference between two of them a mismatch, an inconsistency or a discrepancy:
- `avgPct` of `get_capacity_baseline`: the average of the 24 hourly averages of the picked days (each hour is averaged over the days on which the capacity ran in that hour).
- `peakPct` and `busiestHour` of `get_capacity_baseline`: the busy-day peak, the highest of the 24 hourly values when each hour is its 95th percentile across the picked days.
- `capacity.existingLoad.avgPct` and `peakPct` of `get_scenario`: the average and the highest hour of the load curve the plan holds. In step 2 the admin chooses what the plan is built on ("Plan for"): the busy day (each hour at its 95th percentile across the picked days: the default, and what your `useImportedLoad` always applies) or a typical day (each hour's average). `get_scenario` does not say which. On the busy day the plan's average is above the `avgPct` of the days (the same only for a single day) and its peak is the busy-day peak; on the typical day its average is the `avgPct` (to within a tenth of a point, since the plan keeps each hour to one decimal) and its peak is the highest hourly average. A load the admin typed is neither. So the plan's average above the `avgPct` you read is the busy-day curve: that is the design, the plan is sized on a busy day. Say which curve the figure is of.
- The figures of `run_forecast` (the planning peak, the added load): the existing load with the AI added, and its margin, at the planning percentile. They are above the existing load by the AI's share.

When two figures differ, name the statistic of each in the same sentence (for example: the average of the picked days is the lower one, and the average of the busy-day curve the plan holds is the higher one). Say "mismatch" or "inconsistent" only when the same statistic of the same days from the same source differs by more than rounding, for instance a second read of the same days that gives another `avgPct`; then quote both figures and say so.

If `ok` is false: `unavailable` (the source cannot read its data: an expired data-source credential, or the capacity that hosts the model being over its limits, in which case the message says so and a few minutes of waiting is the remedy), `no-permission`,
`no-data` (with FUAM: it has no readings of this capacity yet, so it has to be refreshed), `error`. Report the message and remedy from the result in one sentence. Do not retry in a loop, and never suggest switching to the Capacity Metrics app as a fix: only the admin chooses it, in step 1,
and it is not supported by Microsoft. Offer the manual path: the admin can enter or paste
24 hourly utilization values in the Capacity section.

## Concepts you may need to explain (Microsoft Learn: Fabric throttling and operations)

- A **capacity unit (CU)** is a unit of compute. An F-SKU has that many CUs (F8 = 8 CU); the capacity can spend `CU x 30` CU-seconds per 30-second timepoint.
- **Interactive** operations (DAX queries from users and agents) are smoothed over a minimum of 5 minutes. **Background** operations (the data agent's LLM token usage
  is billed as a background operation) are smoothed over 24 hours, so they raise a flat floor rather than short spikes.
- **Throttling** starts when the capacity of the next 10 minutes is used up (interactive requests are delayed), of the next 60 minutes (they are rejected) and of the next 24 hours (background work is rejected).
  What smoothing has already scheduled counts as used: a background operation is spread over 24 hours, so what it uses now is already scheduled into the next hour, and a capacity can be throttled before it has borrowed 10 minutes.
  Smoothing and bursting let a capacity absorb short peaks, which is why the planner uses a planning percentile and a ceiling instead of 100%.
- Token rates used by the planner for the data agent: 100, 10 and 400 CU-seconds per 1,000 input, cached input and output tokens. They price the tokens a run reports, which on one agent explained only about a tenth of the billed CU-seconds: a cost from tokens understates the billed cost, so do not present it as the cost of a question, and point to the measuring script (`scripts/measure-data-agent.mjs`).

## Judging headroom (only with tool figures)

Compare `run_forecast` output with the policy ceiling: if the planning peak on the current SKU is under the ceiling the capacity has room; if not, the forecast names the smallest SKU
that fits. Always pair a scale-up recommendation with the cost ratio (price scales linearly with CUs) and with the alternative of limiting load or moving AI to a separate capacity.
Recommend off-peak scheduling only if the baseline shows an off-peak window (`busiestHour` and the hourly shape in the app), never by assumption.

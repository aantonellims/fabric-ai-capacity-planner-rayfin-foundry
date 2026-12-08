import { ExternalLink } from 'lucide-react';
import type { ReactNode } from 'react';

import { EstimatorLink } from '@/components/Disclaimer';
import { Card } from '@/components/ui';
import { APP_BUILD_TEXT } from '@/lib/build';
import { DISCLAIMER } from '@/lib/disclaimer';
import { MEASURE_ADVICE, TOKEN_BASIS_WARNING } from '@/lib/explain/cost';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card title={title}>
      <div className="flex flex-col gap-300 text-300 leading-400 text-foreground">{children}</div>
    </Card>
  );
}

function List({ items }: { items: ReactNode[] }) {
  return (
    <ul className="flex list-disc flex-col gap-200 pl-500">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}

const SOURCES: { label: string; href: string; note: string }[] = [
  {
    label: 'Data agent consumption',
    href: 'https://learn.microsoft.com/fabric/fundamentals/data-agent-consumption',
    note: 'The operation is AI Query, billed per 1,000 tokens (100 CU seconds of input, 10 of cached input, 400 of output) and classed as a background job. The queries the agent generates are billed separately, to the item that runs them.',
  },
  {
    label: 'Fabric operations',
    href: 'https://learn.microsoft.com/en-us/fabric/enterprise/fabric-operations',
    note: 'Data agent AI query is a background operation; DAX queries are interactive.',
  },
  {
    label: 'Understand capacity throttling and smoothing',
    href: 'https://learn.microsoft.com/en-us/fabric/enterprise/throttling',
    note: '30-second timepoints, 5 to 64 minute interactive and 24 hour background smoothing, 10 and 60 minute stages.',
  },
  {
    label: 'Manage surge protection',
    href: 'https://learn.microsoft.com/fabric/enterprise/surge-protection',
    note: 'A capacity admin can have the capacity reject new background operations once its 24-hour background percentage reaches a threshold, before deep throttling.',
  },
  {
    label: 'Explore Fabric capacity operation events',
    href: 'https://learn.microsoft.com/en-us/fabric/real-time-hub/explore-fabric-capacity-operation-events',
    note: 'Per-operation CU for calibration.',
  },
  {
    label: 'Semantic model operation logs',
    href: 'https://learn.microsoft.com/en-us/fabric/enterprise/powerbi/semantic-model-operations',
    note: 'DAX text, CPU time and operation ID from workspace monitoring.',
  },
];

export function MethodView({ squeezed = false }: { squeezed?: boolean }) {
  return (
    <div className={`grid gap-400 ${squeezed ? 'min-[1720px]:grid-cols-2' : 'xl:grid-cols-2'}`}>
      <div className="flex flex-col gap-400">
        <Section title="What this planner is, and what it is not">
          <p>
            <strong>It is not official Microsoft tooling.</strong> It is a planning aid that estimates the
            capacity (CU) a data agent or a Fabric IQ skill could add when people ask questions of a semantic
            model. {DISCLAIMER.statement} <EstimatorLink />.
          </p>
          <p>
            <strong>Its estimates may not be accurate.</strong> They combine what Fabric reports (read from FUAM,
            or from the Capacity Metrics app when you choose it), assumptions (each one is labeled) and your own
            estimates of people and questions, and they simulate a day with random draws. Use them as a starting
            point, and confirm with test queries, your own questions or a pilot with real users before committing to a capacity.
          </p>
          <p>
            <strong>Every figure explains itself.</strong> Hover or focus an underlined figure, or the “i” beside
            it, to see what kind of figure it is (Measured, Your input, Assumption, Calculated or Microsoft
            figure), where it comes from and how it is calculated. The advisor’s answers are text, not figures
            on the page: it is asked to say where each figure it quotes comes from, too.
          </p>
          <p className="text-muted-foreground">
            Version <span className="font-mono">{APP_BUILD_TEXT}</span>
          </p>
        </Section>

        <Section title="What the planner estimates">
          <p>
            The extra capacity a data agent or a Fabric IQ skill needs when people ask questions
            about a semantic model. A question can cause two kinds of cost, and they behave
            differently:
          </p>
          <List
            items={[
              <>
                <strong>DAX queries</strong>. An <em>interactive</em> operation smoothed over at
                least 5 minutes, so bursts of questions and heavy queries are what create short
                peaks and, when large enough, throttling. The forecast always counts them.
              </>,
              <>
                <strong>The data agent’s LLM usage</strong> (Fabric data agents only). Billed per
                token as a <em>background</em> operation, so Fabric spreads the cost over 24 hours.
                It adds a steady load, not a peak. It is counted only when you choose{' '}
                <em>Also count the data agent’s own cost</em> in step 4, and it is usually far
                larger than the DAX the agent writes.
              </>,
            ]}
          />
          <p>
            A skill driven by an external LLM bills its tokens outside Fabric, so only the DAX
            part reaches the capacity.
          </p>
        </Section>

        <Section title="How a day is simulated">
          <List
            items={[
              'Users start sessions through the working window you give in step 3. A set share lands in the peak hour (not the capacity’s busiest hour, which is read from its load), and each session holds several questions a few seconds to minutes apart.',
              'Each question runs a number of queries, and each query draws its cost from a range around the average: most queries are cheap and a few cost many times more (a costly query, 1 in 20, is 10 times the median when only an average is known). With a saved pilot, it draws from the measured questions instead; with a measurement of the data agent, the agent’s cost of each question is drawn from the measured questions.',
              'A margin you set in step 4 (25% to start) is added to the CU-seconds of every AI question, the DAX and the data agent, before the capacity is judged: it is meant for what the cost does not know, such as the noise of a measurement. It makes the sizing safer and does not make the estimate more accurate. It is not the ceiling, which keeps a share of the capacity free whatever uses it, and it is not the planning percentile, which picks a busy day. A cost that is several times off, or a wrong number of people or questions, is not covered by it: What moves the peak shows those.',
              'Time runs in Fabric’s 30-second timepoints. DAX CU is spread over the next 5 minutes, the data agent’s CU, when counted, over the next 24 hours.',
              'The existing load is one day of 24 hourly values, made from the days of the history you pick in step 2 (the working days are ticked to start, since the questions come on working days): each hour has an average and a busy day (its 95th percentile) over those days of the last 14, and Plan for says which of them is the load the AI is added to (the busy day to start, a cautious plan; the average shows the expected case). A weekend is much quieter than a Tuesday on most capacities, so including it lowers the busy day, and a choice of a few days leaves a busy day that is hardly more than the busiest of them. Pick one day and the load is that day as it was, hour by hour, with nothing averaged. An hour in which the capacity was paused wrote no readings: it is left out of that hour’s average and busy day, not counted as no use, which would make a typical day look emptier than it is, and step 2 says how many hours were left out. A reading above 500% of the capacity is what Microsoft bills when a capacity is paused, for the consumption it still held (its smoothed use and overages), and the Capacity Metrics app books it at one timepoint: it is real consumption, used earlier, not load that is not there. It is left out of the hours, and step 2 says how many there are in the days you picked and what share of those days’ consumption they hold (20% or more is called material: the load is then understated by a quarter or more, as much as the what-if on the existing load that What moves the peak shows). When they are material, step 2 offers a baseline that keeps that consumption: each spike’s consumption is spread evenly over the 24 hours of the day it was read in, because Fabric smooths background use over 24 hours, and added to every hour of that day; an hour the capacity did not run on a day takes the typical load of the days that ran it, and an hour it never ran in the days you picked gets the spread alone, so the baseline holds all the consumption of the days. The busy day is then taken over the days with their spikes in them. The forecast, the charts and the copied summary say which of the two baselines they use; the choice is yours, and the one that leaves them out is the default. The figures under the chart (how old the newest reading is, its coverage, the spikes left out, the minutes the capacity was throttled and rejected requests) are counted over all the days read, whichever days you pick: they stay on the whole reading so that a quiet day does not hide that the capacity was throttled on others. The readings also give the share of each hour’s load that was background, which the throttling rule needs; a load typed in by hand is taken as half background.',
              'The day is treated as repeating, so background usage is at steady state. Many independent days are simulated, with random day-to-day volume, drawn from a seed saved with the scenario (2026 to start): the same scenario file gives the same forecast on any day and any machine, and a what-if moves the forecast by the setting, because it is drawn from the same random days. Another forecast of the same plan, from other random days, gives another planning peak: it is known to about ±2 points at 100 days for an AI that peaks at half the capacity (one standard deviation: 4% of the AI’s own peak at P95, between 3% and 6% in the planner’s own measurements and more for a small group of users, falling with the square root of the days and about 1.8 times as much at P99; the existing load adds none of it, since it is the same on every day), and two forecasts of the same plan differ by about 1.4 times that. A recommendation whose peak is within twice that of the ceiling is marked borderline, and the next size up is named as the safer choice. That is the noise of the simulation, usually smaller than the uncertainty in the inputs, which What moves the peak shows.',
            ]}
          />
        </Section>

        <Section title="When nothing is measured">
          <p>
            Nothing is assumed about what a query costs, or about what a data agent question costs.
            Until the model’s history, test queries, your own questions or a number you type gives the cost of a query
            (and, when you count the data agent, its cost per question), step 4 shows those fields empty and
            the forecast stays a preview, with no recommendation; before a model is chosen there is no forecast at all.
            What remains an assumption is labeled as one: the queries a question runs (3 to start, and the app
            does not measure it: on one data agent that was checked, a question made one call to its tool and that
            call ran a few DAX queries, but how many varies from agent to agent, so measure yours), the spread of the
            cost of a query (when only an average is known, a costly query, 1 in 20, is taken as 10 times the median)
            and, when you tick it, the extra cost of row-level security.
          </p>
          <p>
            The data agent cost follows the published token rates: 100 CU seconds per 1,000 input
            tokens, 10 for input served from cache, and 400 per 1,000 output tokens. Microsoft’s page
            for the data agent (see Sources) names the operation AI Query, classes it as a background job and bills
            the queries the agent generates separately, to the item that runs them. It publishes the rates, not the
            tokens a question uses, so you give the tokens, measure real questions on your own agent, or take the cost
            of a billing row of the data agents this capacity already runs and say how many rows a question leaves
            (no source the planner reads counts questions, and one question can leave several rows, so the cost of a row is
            never taken for the cost of a question). The question is only a part of the input: the page says
            the agent’s instructions, the instructions of the data source, example queries and the conversation
            count as input tokens too. The documentation’s own example, 2,000 input and 500 output tokens, comes to
            400 CU seconds and is an illustration, not a typical question.
          </p>
          <p>
            <strong>Counting from tokens understates the cost.</strong> {TOKEN_BASIS_WARNING} {MEASURE_ADVICE}
          </p>
          <p>
            <strong>A measurement of the agent stands in for the guess.</strong> scripts/measure-data-agent.mjs asks your
            agent the questions your people ask, one at a time, and reads from the capacity events of the accelerator what
            each one billed: the agent’s own AI Query rows and the DAX queries it ran. Step 4 loads the file it writes (the
            planner reads the schema ai-capacity-planner/data-agent-measurement/1 and refuses a later one rather than
            guess it), or takes a figure you measured yourself with the number of questions it is the mean of, the day and
            what measured it. The mean of the agent’s rows becomes its cost per question; the forecast draws each question
            from the measured ones, so a few dear questions are not averaged away; the queries per question and the cost
            of a query that the questions ran are set too when the plan has one model (a file’s queries cannot be told
            apart by model). Its number of questions, its day and the agent’s name stay with the plan, are shown beside the
            figure, in the summary and to the Advisor, and are saved with the scenario. What it is: a sample of the
            questions you gave the agent, asked by one person one at a time, so many users at once and row-level
            security are not in it, and instructions, examples and models change what a question costs. The confidence
            follows how many questions it holds, how steady their average was and, a little, how old it is; a number
            typed without those counts as typed.
          </p>
          <p>
            The data agent’s cost is a background load spread over 24 hours, so the average is what counts, not the
            heaviest question. For DAX, a costly query is one that 19 in 20 queries stay below. These are the ones
            that create peaks; when only an average is known, it is taken as 10 times the median.
          </p>
        </Section>

        <Section title="Where the load and the costs are read from">
          <List
            items={[
              'FUAM (Fabric Unified Admin Monitoring) is read by default, with read-only DAX under your sign-in. It is only as recent as its last refresh, done by its own pipelines (Load_Capacity_Metrics_E2E loads the capacity readings): step 2 says how old its newest reading is and links to that pipeline in Fabric. The planner never refreshes it itself, so that whoever runs it does so as themselves.',
              'The Capacity Metrics app is read only when you choose it in step 1. Microsoft supports that model only for the reports of the app itself, so this read is unsupported and can break on an app update. It is kept because it holds what FUAM does not: each hour, the costly queries one by one, the operations with no user, and what test queries cost (the capacity events of the accelerator give that too, whichever the source).',
              'What each gives. FUAM: the capacity’s utilization every 30 seconds (how much of it was background and interactive, and what was delayed or rejected) and, for each semantic model, a day’s Query and XMLA Read operations: how many ran, failed or were rejected, and their CU seconds. The Capacity Metrics app: the same by hour, with the costly queries listed one by one.',
            ]}
          />
        </Section>

        <Section title="Reading the cost from the capacity’s history">
          <List
            items={[
              'DAX: the Query operations on the chosen model. With FUAM the cost is read from the days you pick in step 2 (the working days to start), so the load and the cost of a query describe the same days; “Read the cost of a query from” in step 4 reads every day of the last 14 instead, and shows what each gives. FUAM keeps its totals by UTC day, so each day you pick is matched to the UTC day with the same date. The cost of a query is the total CU seconds divided by the number of queries that ran: an exact average, which the forecast adds up. With one day it is that day’s CU seconds over its queries; with several, all their CU seconds over all their queries, so a busier day weighs more. With FUAM every Query operation that ran counts, whoever sent it (reports, REST calls, people, a Fabric data agent’s DAX), and the totals come by day: the average is exact, the days it is added up from are listed under the choice in step 4, and the P95 is by day (what a query cost on a costly day: the 95th percentile of the days’ averages, counted for their queries, given with at least 5 days with queries, so not for one or two picked days). Days with fewer than 30 queries are a thin sample and are not used by themselves. With the Capacity Metrics app (not supported), which is always read over every day, the hourly figures give the P95 of the queries (exact or estimated by hour) and the heaviest query, and the operations with no user are left out of both, so the average is over the queries someone ran. Neither shows how costs spread within an hour or a day, so the planner assumes the tail described above.',
              'Queries that never started: FUAM counts every operation of a day, among them those the capacity rejected while it was throttling. Fabric documents a rejected operation as one that never started, so it cost nothing, and counting it would pull the average down. On the capacity this was built on, one model had 692 rejected among its 838 Query operations in 12 days: divided by all of them a query cost 0.27 CU seconds, divided by the 151 that ran, 1.50. The planner divides by the operations that ran and says how many were rejected. Failed and cancelled operations did run, and failed ones count when Fabric judges whether a capacity is overloaded, so they stay in.',
              'XMLA reads: Microsoft lists XMLA read as an operation of its own, interactive like Query (“XMLA read operations initiated by the user, for queries and discoveries”). They are left by the tools that connect to the model’s XMLA endpoint: Excel (Analyze in Excel and live connections), SSMS, DAX Studio, Tabular Editor, notebooks and custom code. A read can be a metadata call as well as a query, and FUAM cannot say which. FUAM keeps XMLA Read Operation apart from Query, so the average of the queries does not hold it. On the capacity this was built on it came to 46% of the CU seconds of all the interactive reads, and one model’s XMLA reads used 9 times the CU seconds of its Query operations. Step 4 says how many the model had and, with at least 30, lets you plan with “XMLA reads” or with “All interactive reads” (Query and XMLA Read together, which Microsoft lists as interactive). Which one an AI tool leaves depends on how it connects: on that capacity, REST calls and a Fabric data agent’s DAX were Query operations (in the two busiest hours of one data agent, 142 of its operations came with 1,103 Query operations and 5 XMLA reads on its model), although Microsoft’s documentation says a data agent reaches the model through its XMLA endpoint, so check what yours leaves.',
              'Which figure the plan counts (step 4, “Plan with”; with FUAM, which keeps daily totals: the average, the P95 by day, and the XMLA reads or all the interactive reads when the model has at least 30 XMLA reads; the heaviest query needs the Capacity Metrics app): the average is the expected load; the others show how the answer moves if every query cost that much. “P95” is the cost that 95 in 100 queries do not exceed: exact when the costly queries the Capacity Metrics app lists one by one (about 2.7 CU seconds and more) reach that far, which they do only when they are at least 5% of the queries, and otherwise an estimate that takes each query at the average of the hour it ran in, because Fabric reports each hour, not each query. With FUAM it is “P95 by day”: each query is taken at the average of its day, so it says what a query cost on a costly day, not what the 95th-percentile query costs, and a single query can cost far more. “Heaviest” is the costliest query seen, read from the same item history: a worst case in which every query of every question costs that much. If the item history cannot be read, the costliest hour stands in for it, as an average of that hour. The figures differ because they measure different things of the same queries: the average adds every query up (many near-free queries pull it down, a few costly ones pull it up), while P95 and the heaviest look at the costly end. They are cautious cases, not what to expect: the forecast already plans for the busiest day in 20 and lets each query vary widely, so pricing every query at P95 counts that margin twice. Reports can reuse cached results and the history does not say which queries were answered from a cache, but a repeated query is not free (in a test, the same query sent twice in a row through the REST API cost about the same both times on six of seven models), so plan on the cost of a query that runs.',
              'Capacity events (test queries): the Fabric Platform Monitoring accelerator’s CapacityOperation table holds one row for each operation the capacity ran, with the operation’s own cost. When the app is connected to the accelerator it reads that table by itself, through its own function, signed in as a service principal that can only read that database, to get what each test query cost: there is nothing for you to run or paste (see Level L2 below). The events are the same operations the other two sources list (in a test on an F8, all 758 Query operations had the same operation id and the same CU cost in the events and in the Capacity Metrics app), so each query has its own cost there and the median and the P95 of the test queries are those of single queries. The operations the capacity rejected while it was throttling never started: they cost nothing and are left out. The events hold every kind of traffic and cannot say under which role a query ran. The accelerator holds only what happened after it started collecting, so it cannot read back the past: the history of step 4 comes from FUAM or the Capacity Metrics app.',
              'Operations with no user (Capacity Metrics app only; FUAM counts every Query operation that ran): the hourly table counts them as queries, but they carry no user name and cost next to nothing, so the planner reads them apart (from the daily item history, for the whole days of the window), leaves them out of every figure and says how many there were and what they cost in all. The Capacity Metrics app does not say why they have no user (requests the capacity rejected while throttling, answers from a cache and work the service started are all possible, and it has no cache flag), and a cached answer that it attributes to a user cannot be told apart and stays in the average. If that read cannot be done in time and most of a model’s queries ran within a few hours at a very different cost from the rest (a test script, or those operations), the planner says so in plain numbers (how many, when, and what they averaged against the others). With FUAM, which keeps a total per day, the planner makes the same note by the day: when one day (or a few) holds most of a model’s queries at a very different cost from the rest, it says so with the numbers. What ran or when in the day is not known (a test script, a one-off load or real use that changed are all possible), so the average then follows that day: type the cost of the others, or measure your own questions. It is not Fabric’s “bursting”: a query costs the same CU seconds whenever it runs. The history mixes every kind of traffic on the model that Power BI counts as a query, so it only approximates what AI-generated DAX costs. What counts as a query: Fabric records an operation only when it lasted about 16 ms or more (the CU seconds of lighter ones are in the total, so the total is right), which makes CU-s ÷ operations a ceiling for a typical query, and a model load after an idle spell is a Query operation too (user “Power BI Service”); the info next to the cost gives the figures measured. Test queries and your own questions measure it better.',
              'Row-level security: nothing the app can read tells what it costs. Roles apply to viewers only, not to workspace Admin, Member or Contributor, and neither FUAM (a total per day) nor the Capacity Metrics app (who ran each query) records under which role a query ran. A cost read from the history therefore has the roles for the queries that viewers ran, so nothing is added to it and the step has no box for it: when the model defines roles it says so in one line, and a cost from the history is rated fair, not good, because the source cannot say how many of the queries were viewers’. For a cost that no real user’s queries measured (test queries, which run as the app owner, or a typed number) the planner asks Power BI whether the model defines roles, and when it does it ticks “Row-level security applies to the people who will ask” with an extra cost of 25% on every query. That figure is an assumption (the filters of a role are added to every query, and what that costs depends on the filter, the size of the tables and the cache; see SQLBI’s “Security cost in Power BI and Analysis Services Tabular”). Change it, or untick it, and a pilot with real users of the roles measures it. It lowers the confidence in the DAX cost while it is in the plan. A model that defines no roles gets no mention of row-level security.',
              'Data agent (optional, when you count it): the cost of a question is a measurement of your agent (scripts/measure-data-agent.mjs), or it follows from the tokens it uses, at the published rates (a basis that understates the cost, as “When nothing is measured” says): change the input, cached and output tokens in step 4 and the cost follows at once. Or choose the data agents of this capacity: every AI Query operation over the same days is one billing row, and the total CU seconds divided by the number of billing rows is the cost of a billing row, not of a question: one question can leave several rows, and no source the planner reads (FUAM, the Capacity Metrics app, the accelerator’s capacity events) counts questions. A question costs the rows you say it leaves times the cost of a row, or the total over the questions those agents answered when you know that number; with nothing typed there is no cost per question and the forecast stays a preview. Those are all the data agents of the capacity, not necessarily the ones you plan (a different agent can cost twice or half as much), so they are a choice you make, not a recommendation. DAX is billed separately, on the model, so it is added.',
              'Enough to rely on: at least 30 queries on the model (20 billing rows for the data agents of the capacity). With fewer, the planner asks before using them.',
              'Not seen: weeks or months beyond the 14 days the planner reads (the Capacity Metrics model keeps about that many; FUAM keeps what its pipelines have loaded), and a model nobody has queried yet. Your own questions measure those, and so do test queries, read back from the accelerator’s capacity events or the Capacity Metrics app.',
            ]}
          />
          <p>
            The confidence on the Plan tab is a score out of 100 with a level (low under 50, medium
            from 50, high from 75). It starts from how strong the evidence is: the existing load
            (30%), the DAX cost per query (45%), the data agent’s own cost (15%) and your estimates
            of users and questions (10%, always fair: they never raise it). Each of the first three
            has its own score, in the band of its word (strong from 75, fair 45 to 74, weak under
            45). A load read from the capacity and not old scores high, a typed one low. A DAX cost
            from the model’s history scores by how many queries it rests on and loses points when most
            of them ran in a short spell or the model defines roles; a cost from test queries scores by how
            many were measured (48 is full marks), how steady their average is (the standard error
                        of the mean, from the spread of the queries themselves, never taken below the spread
                        a model’s queries usually have), how well they spread over the
            model and whether they kept to the complexity you asked for; your own questions score by how many were measured (24 is
            full marks), how steady their average is and how many of them the model could answer, and what you give is taken as representative, not measured.
            The data agent’s cost scores by what it rests on: a measurement of the agent (30 questions
            is firm, how steady their average was and, a little, how old it is move it), or a pilot, can reach
            strong; a number you typed, the tokens you entered or the cost of a billing row of the other agents
            of this capacity times the rows you say a question leaves are at best fair (and the last two say so in
            words: the tokens understate the cost, and other agents can cost twice or half as much as yours). Not
            counting the agent is fair too. The evidence is then taken
            down by the margin of the recommended capacity: from 100% when it absorbs twice the
            estimated AI load before it stops fitting (the margin you set on the AI’s CU-seconds counts as room: the capacity was
            sized for the estimate plus it), to 65% when it has no room at all, because a small error
            in the planned load would then change the recommendation. The score never passes what the
            weakest factor allows: a weak factor keeps it low, and anything short of strong keeps it
            from high, so it is at most medium while the data agent’s cost is not counted. It also lists
            the steps that would raise it most, each worked out by giving the forecast that better evidence and
            scoring it again. It is a judgement from the evidence, not a statistical guarantee: it tells how
            far to lean on the numbers, not how likely they are to be right.
          </p>
        </Section>
      </div>

      <div className="flex flex-col gap-400">
        <Section title="How a capacity is judged">
          <List
            items={[
              'Utilization of a timepoint is (existing load + DAX, and the data agent when counted) divided by the capacity’s CU seconds for those 30 seconds.',
              'Usage above 100% accumulates as consumed future capacity (the carry-forward), and idle time pays it back. Fabric delays new interactive requests when the capacity of the next 10 minutes is used up, rejects them when the next 60 minutes are, and rejects every request when the next 24 hours are. What smoothing has already scheduled counts as used: a background operation is spread over 24 hours, so what it uses in a timepoint repeats in each of the next ones, and an interactive one is spread over at least 5 minutes. The planner reads a timepoint as delayed when the carry-forward, plus 5.5 timepoints of the interactive use (what is still to be spread out of the last 5 minutes), plus the background use of the timepoint repeated over the next 10 minutes, fills those 10 minutes, and as rejecting when the same fills the next 60. The 5.5 is the planner’s fitted reading, not Microsoft’s figure: Microsoft Learn gives the five minutes but not where the first tenth of an operation falls. If it falls in its own timepoint the tail is (10 − 1) ÷ 2 = 4.5, and if it falls in the next one it is (10 + 1) ÷ 2 = 5.5. FUAM’s own throttling columns say which. On 39,287 readings of two capacities of different size (an F32 and an F64), taken at least 3 hours after the capacity last went over 100% (so that no carry-forward is left) and with the readings above 500% of the capacity left out, the delay level (InteractiveDelayPercentage) follows 1.00 × the background use + 0.276 × the interactive use and the rejection level (InteractiveRejectionPercentage) 1.00 × background + 0.046 × interactive, with R² of 0.99 or more on each of the three windows. That is a tail of 5.5 timepoints (5.52 fitted: 0.275 and 0.0458 of an interactive timepoint’s use), where 4.5 would give 0.225 and 0.0375 and fits worse. Windows with carry-forward left cannot separate the tail from the debt (R² 0.45 to 0.80), which is why only calm readings were used. It matters only when the next 10 minutes are almost used up. That is the planner’s own reading of Microsoft’s rule. Replayed, with the earlier figure of 4.5, on the 14 days of one capacity (an F8, from FUAM), it found 773 of the 785 minutes in which requests were delayed and 665 of the 667 in which they were rejected, where counting the carry-forward alone found 378 and 77; that replay has not been repeated with 5.5. It is an estimate: more capacities would tell how far it holds.',
              'Within policy: the planning-percentile daily peak is under your ceiling and fewer than 1% of simulated days are delayed. Tight: up to 5% of days are delayed. Otherwise throttling is likely.',
              'The recommendation is the smallest capacity, from the current one upward, that is within policy. For a new dedicated capacity the search starts at F2.',
              'Headroom is the largest multiple of the planned users that still keeps the policy, with the margin on the AI’s CU-seconds included.',
            ]}
          />
        </Section>

        <Section title="What the Advisor adds">
          <p>
            The Advisor does not change the arithmetic: every CU figure still comes from this
            forecast. It gathers better inputs and says how good they are. Each change it proposes
            waits for your approval.
          </p>
          <List
            items={[
              'Existing load: reads the hourly utilization of the capacity from FUAM, or from the Fabric Capacity Metrics app when you choose it, so you do not copy it by hand. The read is plain read-only DAX under your sign-in. FUAM is only as recent as its last refresh. Microsoft supports the Capacity Metrics app’s data model only for the reports of the app itself, so reading it is unsupported and can break on an app update: the planner then says so and offers FUAM or the numbers by hand.',
              'Level L1: profiles the semantic model (storage modes, relationships, the row count of each table and, when the measures are readable, the patterns in them). It ranks how complex the model is and says what it could not read, but it sets no cost: what a query costs is measured.',
              'Level L2: the cost of a query measured on the model. The planner reads it from the model’s history on the capacity (step 4, the first way); the second way is test queries: with your approval, and when the app is connected to the Capacity Events accelerator or the source is the Capacity Metrics app (FUAM alone keeps daily totals, from which a few queries cannot be read back), the Advisor writes read-only DAX queries from the model’s own tables, columns and measures, as many and as complex as you choose in step 4 (6 to 100 test queries; a mix of simple, medium and complex, or only complex). It writes business questions, about half as many as test queries, so each runs about twice, and the app shares the runs out over them by the complexity mix. Before anything runs the app checks every name against the whole model (an invented table, column or measure sends the plan back), reads each query’s DAX to class it (a simple query reaches one or two tables and nothing costly; a medium one adds a ranking, a time comparison, a distinct count or more tables; a complex one crosses three or more tables or combines those) and measures how the queries spread over the model: its main fact tables, its dimensions, its measures, the kinds of question (a total, a slice, a cross-slice, a trend, a time comparison, a ranking, a ratio, a filtered value) and the calculations (a measure of the model, sum, average, count, distinct count, minimum or maximum). The targets follow what the model has and how many queries run. The advisor is sent back at most twice to close a gap; after that the plan goes through with what is not covered written on its card. The queries are written the way the Fabric IQ skill writes DAX (SUMMARIZECOLUMNS with an ORDER BY, TOPN only for a ranking, time intelligence in CALCULATETABLE). They run, and the app reads what they cost. From the accelerator’s capacity events each query is matched by time to its own operation (after the times of the queries are moved by the offset between the clock of the browser and Azure’s, measured against the app’s backend, because a browser can be a second off, which is enough to put a query in its neighbour’s call) and read 10 to 20 seconds after it ended: the app reads by itself, about 25 seconds after the run and again up to 3 minutes after it, with nothing for you to run or paste, and “Check again” appears only if those reads found nothing. The service’s own load of the model after an idle spell is a separate operation and is taken out. From the Capacity Metrics app the cost comes 15 to 60 minutes later, as the CU seconds of the hours the queries ran in. The queries run as the app owner and use your capacity. The result gives the cost of a query, as an average, with how far it can be from another run (the standard error of the mean: the true average lay within it in about seven runs in ten and within twice it in about nine in ten, checked on 33,600 simulated runs drawn from 604 queries the capacity recorded; the spread of the queries is never taken below half their average, because queries that all cost the same do not show how far the others can be) and the cost of each complexity class. The class is the shape of the query, not its cost; in a real test of 604 queries on 10 models a complex query cost about 3 times a simple one, and a medium one about 1.6 times, but the shape explains only part of what a query costs. The average of their cost is what the plan uses once you press the button that uses it. The questions are the advisor’s, not your users’: in 14 runs on 6 models, against 604 queries the capacity recorded for the same models, a run’s average came out from less than half to a little over three times theirs (about 1.6 times in the middle),               so it is a measured starting point, and your own questions (the Calibrate tab) give a figure on what your users will ask.',
                            'Your own questions (Calibrate tab) are the third way to the cost of a query, also level L2. You type the questions your users will ask, one per line (24 at most). The Advisor writes one read-only DAX query for each, the way a Fabric data agent would, from the model’s own tables, columns and measures, and says which questions the model cannot answer; the app checks that every question has a query or a reason, keeps your own words as its description, checks every name against the model and shows you each query to approve. Each query runs once, as the app owner, and the app reads what each one cost the same way as for test queries (the capacity events of the accelerator, or the Capacity Metrics app). Every question counts the same: the average of their costs is the cost of a query, and the app puts it in your plan by itself, for the model you chose. What it leaves out: the queries your own data agent really writes (the Advisor is not your data agent), how many queries it sends for a question (“Queries per question” stays an assumption), its token cost, row-level security and many users at once.',
                            'Level L3 is a pilot with real users, which a saved scenario can hold. The Advisor never sets it.',
            ]}
          />
        </Section>

        <Section title="What it does not model">
          <List
            items={[
              'Smoothing longer than 5 minutes for very large queries (up to 64 minutes). Using 5 minutes is the cautious choice for peaks.',
              'Where the data agent is billed. On-demand billing (preview, Microsoft Learn) takes the operations of an enabled billing category off the capacity: for data agents that is the AI Query operations, which then draw no capacity units and are not smoothed. Step 4 lets you say the agent is billed on demand: its CU seconds then leave the capacity forecast and are shown apart as on-demand CU seconds, while the DAX it writes still loads the model’s capacity (unless the category “Power BI Semantic Models” is on demand too, which the planner does not model). It cannot read which categories are on demand from FUAM or the Capacity Metrics app: neither can tell an on-demand operation apart (the Capacity Metrics column “Billing type” says Billable or Non-billable), so the existing load may or may not hold the agents’ operations. The capacity events of the accelerator carry a billing mode, and the app leaves on-demand operations out of what test queries cost on the capacity (that case was not met on the capacity this was built on, so it is untested against real on-demand operations).',
              'Surge protection. A capacity admin can set the capacity to reject new background operations once its 24-hour background percentage reaches a threshold they choose, which can be before the 24-hour stage of throttling (without it, Fabric lets that percentage reach 100% first). The data agent’s AI Query is a background operation, so its requests could be rejected while the forecast says the capacity is within policy. The planner does not know whether surge protection is on or what its threshold is, and does not model it.',
              'The AI already in the existing load. The load is read from the days you pick, and whatever data agents, Copilot or other AI the capacity ran on those days is already in it; the forecast adds the AI you plan on top, so that part is counted twice. On the capacity this was built on, data agent operations were 12% of its CU seconds over 14 days and ontology operations 3% more, and on one day agents and ontology operations used about 612,000, close to the 691,200 that an F8 supplies in a day. Pick days with little AI if you want the new AI apart from it.',
              'Fabric IQ operations. An ontology’s own operations (Ontology AI Reasoning, Ontology Discovery) are billed as operations of their own, between 1,000 and 9,600 CU seconds each on that capacity, far above a DAX query. Only the DAX of the questions and, if you count it, the data agent’s tokens are counted here.',
              'Model loading and Direct Lake or DirectQuery work that questions can trigger on columns reports never touch. A pilot with real users measures these.',
              'Slowdowns caused by throttling itself, autoscale, and changes Microsoft may make to consumption rates.',
              'Capacity effects across workspaces. The planner counts the DAX on the capacity of the model. A data agent that runs on another capacity is billed there: leave its own cost out here.',
            ]}
          />
        </Section>

        <Card title="Sources">
          <ul className="flex flex-col gap-300">
            {SOURCES.map((source) => (
              <li key={source.href} className="text-300 leading-400">
                <a
                  href={source.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-100 font-medium text-primary underline-offset-4 hover:underline dark:text-brand-foreground"
                >
                  {source.label}
                  <ExternalLink aria-hidden="true" className="icon-size-100" />
                </a>
                <p className="text-200 leading-300 text-muted-foreground">{source.note}</p>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </div>
  );
}

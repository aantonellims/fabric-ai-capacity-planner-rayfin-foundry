# Measuring what a data agent costs

Not official Microsoft tooling. This is a planning aid: it measures your own agent on your own capacity, and what it measures is a sample, not a promise.

The cost of a question to a Fabric data agent is the figure of the forecast that is hardest to know in advance. Most of it is not the DAX query: it is the agent's own use of a language model, which Fabric bills to the capacity as `AI Query` operations (background), in rows of one minute of a call, so that a question leaves several of them. In the tests this tool was built from, what the capacity billed for a question was much more than the tokens that the agent reports with its answer would cost at the published rates, and the number of DAX queries a question ran was small. No rate or default can stand in for that, so the app takes a **measured** figure for your agent, and `scripts/measure-data-agent.mjs` measures it.

It asks your agent the questions that your people really ask, one at a time and well apart, then reads from the Capacity Events accelerator what each one billed: the agent's own `AI Query` rows, and the DAX queries that it ran on its semantic models. It writes a JSON file with the cost of every question in CU-seconds, and prints a short table. Nothing in Fabric is changed. It runs as you, with your sign-in, and prints and writes no question, no answer, no generated query and no value of your data: questions are only `q1`, `q2`, and so on.

## What you need

| You need | Why |
| --- | --- |
| Node.js 20, 22 or 24, and this repository (`npm ci`) | The tool is `scripts/measure-data-agent.mjs`; it adds no dependency. |
| The Azure CLI, signed in with `az login` to the tenant of Fabric and of the accelerator | The tool asks it for tokens (`az account get-access-token`); nothing secret is typed or kept, and no service principal is used. |
| **The Capacity Events accelerator**, with its Eventstream **Running**, not Failed, collecting the capacity of the agent and of its models | The cost is read from its `CapacityOperation` table. An Eventstream whose destination has failed ingests nothing, and creating it does not say so: the tool refuses to start when the newest event of the capacity is more than 15 minutes old. A capacity that nobody has used for that long reports nothing and cannot be told from a stopped accelerator, so it is refused too: ask the agent a question by hand, wait a minute, and run the command again. The accelerator holds only what happened after it started. How to connect it: [Connect the Capacity Events accelerator](deployment.md#connect-the-capacity-events-accelerator). |
| **Read** on the agent and on the semantic models it uses, and a role in the workspace of each model that is not the agent's | The agent queries the models as you. The workspace role is what it takes to see which capacity a model runs on, so that the tool can check that the accelerator holds it; without it the tool warns and goes on without that check. |
| The right to read the agent's definition | It lists the agent's data sources, so that the tool knows the models before it sends a question and can check them against the allow-list. Fabric gives the definition to people who can edit the agent. Without it, `--allow-all-models` still works (the models are then learned from the answers) and `--allowed-models` cannot. |
| **Viewer** on the accelerator's KQL database | Every read of the accelerator is made as you. |
| A capacity that is running | A paused capacity does not answer. |
| A quiet moment | See [what it cannot tell](#what-it-cannot-tell): other people's use of the agent or its models during the run is the biggest source of error. |
| A text file of your own questions, one per line | Blank lines and lines that start with `#` are left out. Use what your people ask, in their words, including the ambiguous ones. |

## The command

```sh
node scripts/measure-data-agent.mjs --workspace "<workspace of the agent>" --agent "<agent>" --questions questions.txt --events-uri https://<name>.<zone>.kusto.fabric.microsoft.com --allowed-models <model id>,<model id> --output measurement.json --dry-run
```

Run it with `--dry-run` first: it checks everything (the options, the file, the agent, its models against the allow-list, the accelerator and its clock, the route to the agent), prints the plan, the budget and the time, and sends **nothing**. Then run the same command without `--dry-run`. The command is on one line so that it runs unchanged in Windows PowerShell, PowerShell 7, bash and zsh.

| Option | |
| --- | --- |
| `--workspace <name\|id>`, `--agent <name\|id>` | The data agent, by name (any letter case) or by id. |
| `--questions <file>` | One question per line. |
| `--events-uri <url>`, `--events-database <name>` | The query address of the accelerator's KQL database (from its details in Fabric), and its name (default `Capacity Utilization`). |
| `--allowed-models <ids>` or `--allow-all-models` | **One of the two is needed.** The semantic models the agent may use, as the deployment's `--allowed-models` (comma-separated ids): the tool refuses before any question is sent if the agent uses a model that is not in the list, and stops if an answer names one that is not. |
| `--max-questions <n>` | The budget: the most questions a run may send (default 30, at most 100). A file with more questions is **refused**, never cut. |
| `--spacing-seconds <n>` | Seconds between the end of an answer and the next question (default and least 55). |
| `--stage <draft\|published>` | The version of the agent to ask (default `draft`, the one that was tried). |
| `--output <file.json>` | Where the result goes. An existing file is never overwritten. |
| `--dry-run` | Check and plan, send nothing. |

Do not commit the output file by accident: it holds the agent's name and ids and the cost of your questions (not the questions).

## What a run costs

**It spends the agent's own capacity.** Every question is a real question to your agent, billed like any other: a run of N questions adds about N times the mean that you will measure. The agent's use is a background operation, which Fabric smooths over 24 hours, so look at what the capacity has to spare, and run it when the capacity is not at its busiest. The tool sends at most the number of questions of its budget, never sends one twice (a question that fails is not asked again), and does not repeat any question by itself.

A run takes about N × (55 seconds + the answer) and then about two minutes. Ten questions take a quarter of an hour; thirty, about forty minutes. The plan that `--dry-run` prints says the time.

## What it does, in order

1. **Checks before it sends anything.** The options; the questions file and the budget; that the output file does not exist. It finds the workspace and the agent; reads the agent's definition to know its semantic models (Fabric prepares it in the background and says how long to wait before looking, 20 seconds in a test: the tool waits as long as Fabric asks, up to ten minutes); refuses if one is not in the allow-list. It reads the accelerator: the clock of your computer against its own (a few seconds are corrected, more than a minute is refused), that it holds events of the capacity of the agent and of its models, that the newest of them is less than 15 minutes old, and whether anybody used the models or the agent in the last 10 minutes (it says so if they did; this is also the first time it asks the accelerator for the agent's rows, so a table that lacks a column it needs fails here, before any question). It finds the workload host of the capacity, the way the Fabric data agent SDK does outside a notebook.
2. **Asks the questions**, one at a time, in the order of the file. Each waits at least 55 seconds after the previous answer, and for the next minute of the capacity if the answer came at the start of one: the rows of the agent are written for **one minute** of a call, so questions that are in different minutes can be told apart, and two that are not cannot. It reads from each answer only how many DAX tool calls the agent made and which models they named.
3. **Waits for the rows.** The accelerator receives a question's rows up to about 75 seconds after the answer. The tool reads nothing before that, then reads again every 15 seconds until nothing changes and every answered question has a row, for at most five more minutes.
4. **Gives each row to one question.** An `AI Query` row belongs to the question whose time its minute overlaps; a `Query` operation of the models belongs to the question in whose window it started, on a model that the question touched. A row is counted once; one that could be two questions' goes to the one it overlaps more. The rows of other people who used the agent in the same minutes are left out when they carry another identity than yours.
5. **Writes the file and prints the table.** That the file can be created was checked before the first question; if the write fails all the same, the JSON is printed so that it is not lost.

A question that failed, or has no row in the accelerator, is left out and named; the others are kept and the run says that the result is partial, with exit code 1. When the run stops (Ctrl+C, a refused route, three failed questions in a row, a model outside the allow-list), what was measured before is kept and written the same way.

## Reading the table

```
Question  Agent CU-s  Billing rows  DAX queries  DAX CU-s  Total CU-s
q1          ...
```

| Column | Is |
| --- | --- |
| Agent CU-s | The CU-seconds of the agent's `AI Query` rows in the minutes of the question. This is the agent's own use of its model, and usually most of the cost: the table shows how it is for your agent. |
| Billing rows | How many such rows. A call that spans a minute is split in two, so a question leaves several; this is **not** the number of questions or of model calls. |
| DAX queries | The `Query` operations that the agent ran on its models during the question, as the accelerator recorded them. A query that lasts less than about 16 ms is not recorded as an operation, so it is in neither this count nor the next one. |
| DAX CU-s | Their CU-seconds. |
| Total CU-s | The agent plus the DAX, which is what the question cost. |

Under the table: the **n**, mean, median, **P95** and maximum of the totals, and the means of the billing rows, DAX tool calls and DAX queries. With fewer than 20 questions the P95 is close to the maximum and says little about the rare, expensive question. Use at least 20 questions when you can, and write down what kind of questions they were: a measurement of easy questions is a measurement of easy questions.

The tool also says, when it applies: a model that was idle and loaded by the first question (the operation that loads it is left out of the DAX figures and listed apart, see below); rows of other people that were left out; operations of the models between your questions (other people use them); rows that belong to no question; questions left out.

### The model that was idle

After an idle spell the first question can make Fabric load the model, and the events hold that as one more `Query` operation just before the query's own. That is a one-off, not what a question costs, so the tool leaves it out of that question's DAX figures and says so (`modelLoads` and `modelLoadCuSeconds` in the file). It does so only when all of this is true: it is the first operation of the model in the run, the model had no operation at all in the 10 minutes before that question (a rule of this tool, not a limit of Fabric), and another `Query` operation follows in the same question. A question that runs several queries on a warm model keeps all of them. When the first question has a single operation on an idle model, that operation is kept whole: it cannot be told from the query itself.

## The file

The schema is `ai-capacity-planner/data-agent-measurement/1`. Times are UTC and on the accelerator's clock; figures are CU-seconds.

```json
{
  "schema": "ai-capacity-planner/data-agent-measurement/1",
  "measuredAt": "2026-01-01T00:00:00Z",
  "agent": { "workspaceId": "...", "agentId": "...", "name": "..." },
  "events": { "source": "capacity events (accelerator)", "latencyAllowanceSeconds": 75 },
  "questions": [
    { "id": "q1", "askedAt": "...", "answeredAt": "...", "agentCuSeconds": 0, "agentBillingRows": 0, "background": true,
      "daxQueries": 0, "daxCuSeconds": 0, "totalCuSeconds": 0, "toolCalls": 0 }
  ],
  "summary": { "questions": 0, "meanCuSeconds": 0, "medianCuSeconds": 0, "p95CuSeconds": 0, "maxCuSeconds": 0,
               "meanDaxQueries": 0, "meanDaxCuSeconds": 0, "meanToolCalls": 0, "meanBillingRows": 0 }
}
```

(The zeros are a template: a real file has its `summary` equal to what its questions give.)

| Field | Is |
| --- | --- |
| `questions[].id` | `q1`, `q2`, ... by the order of the file. A question that is not in the result leaves a gap in the numbers. |
| `askedAt`, `answeredAt` | When the question was sent and when its answer ended. |
| `agentCuSeconds`, `agentBillingRows`, `background` | The agent's `AI Query` rows of the question: their CU-seconds, their number, and whether every one of them is a background operation. |
| `daxQueries`, `daxCuSeconds` | The `Query` operations on the models, and their CU-seconds. |
| `totalCuSeconds` | `agentCuSeconds` + `daxCuSeconds`. |
| `toolCalls` | How many times the agent called its tool that runs DAX on a model. |
| `summary` | The count, mean, median, P95 (between the closest ranks of the sorted totals) and maximum of `totalCuSeconds`, and the means of the DAX queries, DAX CU-seconds, tool calls and billing rows. |

Two **optional** fields appear only when they apply, and a reader may ignore them: `questions[].modelLoads` and `modelLoadCuSeconds` (the model load that was left out of that question), and `events.clockOffsetMs` (the clock of your computer was a second or more off the accelerator's, and the times are corrected). A reader ignores fields it does not know.

`validateMeasurement(json)` in `scripts/lib/measure-result.mjs` (exported by the tool as well) returns `{ ok, errors }` and checks the file the way the app's loader should: the schema, the types, that each total is its agent plus its DAX, that no id is used twice, and that the summary is what the questions give.

## Using it in the app

In step 4 of the app, tick **Also count the data agent’s own cost**. Under **Measure the data agent**, **Load a measurement** takes the file this tool wrote. The planner reads it the way `validateMeasurement` does: it refuses a file that the tool would refuse, one that is not JSON, one over 1 MB or 1,000 questions, and a file of a later schema version (with a sentence, never guessed at); fields it does not know are ignored. A refusal says in one sentence what is wrong and changes nothing.

What the file sets:

| In the plan | Comes from |
| --- | --- |
| The data agent’s cost per question | The mean of the questions’ `agentCuSeconds`. The questions themselves are kept, so the forecast draws each one from the measured ones and a few dear questions are not averaged away. |
| The queries per question, and the cost of a query | The mean of `daxQueries`, and `daxCuSeconds` ÷ `daxQueries`, read by the tool from the capacity events of the accelerator. Only when the plan has one model: a file’s queries cannot be told apart by model, so with several models each keeps its own and the app says so. A question that ran no query counts as one: when most did not, the DAX of a question is kept as measured. |
| What it rests on | How many questions it is the mean of, the day (`measuredAt`) and the agent’s name from the file, shown beside the figure (“Measured on 10 questions, 8 Dec 2026”), in the assumptions of the forecast, in the copied summary and to the Advisor, and saved with the scenario. The agent’s workspace and id are not kept. |

It changes nothing else: not the capacity, the load, the usage or the names. Loading a second file replaces the first; **Remove the measurement** returns the agent’s cost to not measured and gives the cost of a query back to the model’s history. A number you type over the figure is yours: it is no longer called a measurement. If you have a figure from another measurement, **I have a measured figure** takes the mean CU-seconds per question (the agent’s own rows), how many questions it is the mean of, the day and what measured it: without the number of questions and the day it is only a number you typed.

The confidence in the data agent’s cost follows the measurement: how many questions it holds (it is firm from 30), how steady their average was (the standard error of the mean, from the questions of a file) and, a little, how old it is. A few questions are not a measurement, and the first thing the card suggests is to measure more. Measure again when the agent’s instructions, examples or models change: they change what a question costs. The Calibrate tab measures DAX queries that the Advisor writes, and not what your agent really sends or its own cost ([Measuring your own questions](usage.md#measuring-your-own-questions)).

## What it cannot tell

- **One person.** The questions run as you, one at a time. It measures no concurrency, and no row-level security: roles apply to viewers, and your own rights may differ from your users'. Neither was measured, so neither is in the figures.
- **A few questions.** Thirty questions is a sample. Agents vary a lot from one question to the next, and the P95 of ten of them is close to their maximum.
- **Your questions.** The result is the cost of the questions in the file. A set that is easier, or harder, than what your people ask gives a figure that is too low, or too high.
- **Caches.** Each question is sent as a new conversation and the tool never repeats one, so what a repeated question saves is not in the figures.
- **Others.** The agent's rows of other people are left out when their identity is not yours, but their DAX queries on the same models cannot be told from the agent's, and fall in the windows of your questions when they run at the same time. The tool says before the run if the models were used in the last 10 minutes, and after it how many operations of the models ran between your questions: if there are any, run it again when nobody uses the models. A model that is used heavily during the run can have more operations than the tool reads at once; it then says so instead of cutting.
- **The agent's version.** The default is the draft of the agent, which is what was tried; `--stage published` asks the published one. Instructions, examples and models change what a question costs: measure again when they change.
- **What is not counted.** `AI Query` rows and `Query` operations. Other, much smaller operations that an agent leaves (reads of its configuration, metadata reads of the models by XMLA) are not in the figures.
- **The model load.** Whether the first operation of a model that sat idle is the service loading it, or a part of the query, cannot be known from the events. The rule above is the tool's judgment; what it leaves out is listed in the file (`modelLoads`, `modelLoadCuSeconds`), so you can add it back.
- **When the rows arrive.** The tool waits for about 75 seconds after the last answer and until its reads stop changing. If the accelerator is slower than that the figures are low and it says so when it gave up.
- **The accelerator's own vocabulary.** The tool looks for the operation named `AI Query` on the agent and `Query` on its models, and for the agent's tool call named `askPBI.tool.execute`, as they are named today. If one is renamed the tool does not write a zero as a finding: with no `AI Query` row it leaves the question out and says so, and when the agent made DAX tool calls but no `Query` operation was found (or it made none in any question) it warns that the DAX figures are zero because nothing was found. A query under about 16 ms leaves no operation, so a zero can also be real on a small, fast model.
- **The route to the agent.** To send a question the tool uses the route the Fabric data agent SDK uses outside a notebook (the workload host of the capacity and its `.../AISkill/Automatic/v1/.../responses` route). It is **not a documented API** and may change, as the Assistants-style route before it did. When it refuses (HTTP 401, 404 or 410) the tool says what it tried; the code is in `scripts/lib/measure-route.mjs`, the one file to change.
- **What the service keeps.** Each question is an ordinary question to the agent. The tool has no way to delete the conversations, and whatever the service keeps of them stays there.

## When it stops

| It says | What to do |
| --- | --- |
| *more than the budget of 30 (--max-questions)* | Cut the file, or raise `--max-questions` on purpose (at most 100): every question spends capacity. |
| *the semantic model ... is not in --allowed-models* | The agent uses a model that you did not allow. Add it only if the measurement should read it. |
| *cannot be checked before a question is sent* | The tool cannot read the agent's definition (it needs the right to edit the agent; or Fabric did not finish preparing it, which the message says), or cannot read one of its data sources from it. Ask someone who can edit the agent, or use `--allow-all-models` if you know which models the agent uses. |
| *The agent has no published stage* | `--stage published` was given for an agent that was never published: ask the draft with `--stage draft`, or publish the agent. |
| *the newest event ... is N minutes old* | The accelerator is not receiving events. Open its Eventstream and check that its destination is **Running**, not Failed. |
| *holds no event of the capacity ...* | The accelerator does not monitor the capacity of the agent (or of a model). |
| *the clock of this computer is N seconds ahead of / behind* | Set the time right (automatic time) and run again. |
| *The data agent route answered HTTP 401 / 404 / 410* | 401: sign in again with `az login`. 404 or 410: the route may have changed; see above. |
| *No question has a row in the accelerator* | Check the Eventstream, that the accelerator monitors the capacity of the agent, and that you are the person who asked. Nothing was written. |
| *The result is partial* | Some questions are left out and named; the file has the others. |

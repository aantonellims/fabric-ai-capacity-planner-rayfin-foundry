# Architecture

The AI Capacity Planner is a Fabric app (built with Rayfin) and a Microsoft Foundry agent. Everything runs in your own tenant: one Fabric workspace, one Azure resource group, and the monitoring data that your tenant already has. Nothing else is hosted.

<img src="img/architecture.svg" alt="Capacity admins sign in to Fabric with their own Microsoft Entra account and open the AI Capacity Planner, a Rayfin item in a Fabric workspace (a web site, 7 functions and connectors). The web site reads FUAM through a connector as the signed-in person. The functions, which run as the app owner, read the semantic models a person picks through Fabric IQ, optionally read the Capacity Events accelerator with a read-only service principal, and call the cu-planner-advisor agent in a Microsoft Foundry project, which has a gpt-6.1-terra model deployment and 3 Skills and asks the browser to run its tools. A deployment notebook creates all of it.">

The numbers of the picture are the arrows below. [`scripts/build-architecture-diagram.mjs`](../scripts/build-architecture-diagram.mjs) draws it from the agent, the functions of the app and the default model, so that it cannot drift from them.

## The parts

| Part | What it is |
| --- | --- |
| <img src="img/icons/rayfin-app.svg" width="22" alt=""> **The app**, a Rayfin item in your workspace | A protected web site (the Plan, Calibrate and Method tabs and the Advisor panel; the forecast engine runs in the browser, in a Web Worker), seven functions (`agentTurn`, `fabricIq`, `allowedModels`, `buildInfo`, `listCapacities`, `capacityEventsStatus`, `capacityEventOperations`) and two connectors. It has no database and no storage |
| <img src="img/icons/semantic-model.svg" width="22" alt=""> **FUAM** and **your semantic models** | FUAM (Fabric Unified Admin Monitoring) holds the capacity's load and what each model has cost. The app reads its core model `FUAM_Core_SM` through the connector `fuamcore`, as the signed-in person. The models you plan for are read, read-only, by the functions |
| <img src="img/icons/eventhouse.svg" width="22" alt=""> **Capacity Events accelerator** (optional) | The *Capacity Utilization* KQL database of the Fabric Platform Monitoring accelerator. It lets the planner read what its test queries cost, a few seconds after they ran |
| <img src="img/icons/foundry.svg" width="22" alt=""> **Microsoft Foundry project** | A `gpt-6.1-terra` model deployment (GlobalStandard, 600K tokens per minute by default, or what is free when that is less, 200K at least), three versioned Skills and the agent `cu-planner-advisor` on the Microsoft Copilot harness |
| <img src="img/icons/entra-app-registrations.svg" width="22" alt=""> **Microsoft Entra** | The sign-in of Fabric. The deployment makes one app registration only when you connect the accelerator: a service principal that can only read its database |
| <img src="img/icons/notebook.svg" width="22" alt=""> **The deployment notebook** | Creates the Azure resources, the Skills and the agent, then the app, its connector and its secrets; run it again to update ([Deploy from a Fabric notebook](deploy-from-notebook.md)) |

The agent has **no tools of its own**: every tool is a function that the app runs in the browser, so every figure the Advisor quotes comes from the forecast engine, and each call stays under the app's control (approvals, limits, output trimming). How a conversation goes: [The Advisor](usage.md#the-advisor).

## Who runs what

| Arrow | Step | Runs as | Needs |
| --- | --- | --- | --- |
| 1 | Opening the app | **the person**, signed in to Fabric with their own account | access to the app |
| 2 | Reading FUAM, or the Capacity Metrics model when it is chosen (listing models, the capacity's load, what it spends on questions, import, probe costs) | **the signed-in user**, through the Rayfin connectors | read access to that model, and a valid data-source credential on it |
| 3 | Fabric IQ: finding, inspecting and probing semantic models (`fabricIq` function). Inspecting also counts the rows of each table that is not DirectQuery (`COUNTROWS`), and asks Power BI whether the model defines row-level security roles (one REST read of two flags; nothing else of the answer leaves the function) | **the app owner** | read access to the models, and the model on the app's allow-list (below); for the security flag, the Power BI API open to the app owner (without it the profile says why the flag is unknown) |
| 3 | Listing capacities (`listCapacities` function) | **the app owner** | `Capacity.Read.All` |
| 3 | Telling step 1 which models the app may read (`allowedModels`: the allow-list and nothing else) and which build is deployed (`buildInfo`: its version and short commit) | **the app owner** | nothing: neither reads Fabric |
| 4 | Calling the Foundry agent (`agentTurn` function) | **the app owner** | **Azure AI User** on the Foundry project |
| 5 | Reading the cost of test queries from the Capacity Events accelerator (`capacityEventsStatus` and `capacityEventOperations` functions, optional) | **a service principal** made for this read, not the app owner | the *Viewer* role for that principal on the accelerator's Capacity Utilization KQL database only, and the five secrets that name the database and the principal |
| 6 | Deploying and updating | **the person who deploys**, who then owns the app | [Prerequisites](../README.md#prerequisites) |

The person who deploys owns the app, so the deployment gives that person **Azure AI User** on the Foundry account (`infra/modules/foundry.bicep`): that one assignment is all the functions need to call the agent. The Foundry account accepts Microsoft Entra only (no API keys exist for it).

Because the functions run as the app owner, every person who can open the app can read, through the Advisor, whatever the owner can read in Fabric IQ, and probe queries run with the owner's row-level security. (The Capacity Events read is the exception: it runs as its own service principal, which can read only the accelerator's database, and the function answers only for a window of up to 6 hours that started at most 24 hours ago and ends at most 5 minutes from now, so it can read a model's operations for the last day and no further back.) The **allow-list** limits which semantic models the app may read this way, and every deployment has one: it is the secret `ALLOWED_MODEL_IDS`, which holds

- a list of model ids (`<model-guid>,<model-guid>`): the app reads only those models; or
- `*`: every model the app owner can read. This is an explicit choice (`--allow-all-models`, or `allow_all_models` in the notebook), and it means that every person who can open the app can run model inspection, value look-ups and test queries on every model the owner can read.

The deployment refuses to start without one of the two (`--allowed-models <ids>` or `--allow-all-models`) and sets the secret for you. If the secret is missing, blank or holds no valid model id (a typo in a single id, for example), the app counts as **not configured** and reads no model: every Fabric IQ call is refused with the code `not-configured` and a message that says to ask whoever deployed the app to deploy it again with the allowed models, and step 1 says the same instead of listing models (the numbers can still be entered by hand). A `*` among model ids does not widen the list; text that is not an id is ignored, and quotes around an id are stripped. To change the list later without deploying again:

```sh
echo "<model-guid>,<model-guid>" | npx rayfin secret set ALLOWED_MODEL_IDS --stdin
```

replaces it (`*` stands for every model). It takes effect without a redeploy, but not at once: allow several minutes (a change took up to about eight to reach the app in a test) and ask the Advisor about a model on and off the list before relying on it. It narrows what the app reads as the app owner: the Advisor's Fabric IQ calls (search, inspection, value look-ups and probes) refuse every other model with the code `not-allowed`, the search lists only the listed ones, and the Capacity Events read refuses the other models too. Step 1 follows it: it asks the `allowedModels` function and lists only the allowed models. What the signed-in person reads through the connectors (the capacity's load and what every model has cost, from FUAM) is limited by their own access, not by the list. `npx rayfin secret delete ALLOWED_MODEL_IDS` removes the secret, which leaves the app not configured: it reads no model until the next deployment sets one.

**What stays exposed inside an allowed model.** What comes back of a Fabric IQ call is decided by the function, not by the browser. Every call runs as the app owner, so inside a model the allow-list lets through (every model, with `*`) every person who can open the app can run these calls and get:

- **Model metadata**: the names of tables, columns and measures, relationships, storage modes, **the definitions of measures and calculated tables** (the metadata views hold them) and **the row count of each table**. For the app's own metadata queries the engine's message comes back when one fails, which can quote such a definition.
- **Matching values** from value look-ups (`ValueSearch`): a call takes up to 20 search terms and gets the closest matches of each.
- **The row count and column names** of any query that reads data (every probe, and any query that is not one of the app's own metadata reads, whatever the browser asks for), and never its rows or the engine's message, which the engine words with the values of the query; a failed one gets a fixed line, "DAX query failed". The row count is not hidden: a query that counts the rows matching a condition answers yes-or-no questions about the data, one at a time.
- Probe queries run with the owner's row-level security, not with that of the person who asks.

Conversations are kept by the Foundry agent service, in your Foundry project, not by the app.

## The secrets of the app

The values live in the Rayfin item (`rayfin secret set <name> --stdin`); the deployment never prints them, and the notebook never shows them. Names only are declared in `rayfin/rayfin.yml`.

| Secret | What it holds | Set by |
| --- | --- | --- |
| `FOUNDRY_PROJECT_ENDPOINT` | The address of the Foundry project, `https://<account>.services.ai.azure.com/api/projects/<project>` (not a credential). The function only sends the owner's token to an address of that shape | every deployment |
| `FOUNDRY_AGENT_NAME` | The name of the agent in that project, `cu-planner-advisor` when unset (not a credential) | every deployment |
| `CAPACITY_EVENTS_QUERY_URI`, `CAPACITY_EVENTS_DATABASE`, `CAPACITY_EVENTS_TENANT_ID`, `CAPACITY_EVENTS_CLIENT_ID` | The accelerator's database and the read-only service principal (not credentials) | `--capacity-events-uri` |
| `CAPACITY_EVENTS_CLIENT_SECRET` | The secret of that service principal. It expires in 90 days; run the deployment again before then to make a new one | `--capacity-events-uri` |
| `ALLOWED_MODEL_IDS` | The semantic models the app may read: a comma-separated list of model ids, or `*` for every model (not a credential). Required: when it is missing, blank or holds no valid id, the app reads no model | `--allowed-models <ids>` or `--allow-all-models` (`allowed_model_ids` or `allow_all_models` in the notebook) |

## What the deployment creates

| Where | What | How |
| --- | --- | --- |
| Azure | A resource group `rg-<environment>-foundry` (tagged `workload=ai-capacity-planner` and `environment=<environment>`), a Microsoft Foundry account and project, the model deployment, and the **Azure AI User** role of the person who deploys | `infra/main.bicep` and `infra/modules/foundry.bicep`, with `node scripts/provision.mjs` (step 1) |
| Microsoft Foundry | The three Skills of `agent/skills/` as versioned Skills of the project, and the agent `cu-planner-advisor` with those versions pinned | `node scripts/deploy-agents.mjs`, which step 1 runs |
| Fabric | A workspace (when you do not name one) on your capacity, and the Rayfin app in it: web site, functions, the connector to FUAM (the workspace you name) and the secrets | `node scripts/deploy-rayfin.mjs --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` (step 2), with the Rayfin CLI (`rayfin up`) |
| Microsoft Entra, KQL | Only with `--capacity-events-uri`: an app registration for the read-only reader, its secret, and its *Viewer* role on the accelerator's database | step 2 |
| Your computer or the notebook session | `infra/.deployment/<environment>/state.json` (git-ignored), which records what the steps need to find each other. It can hold the secret of the accelerator reader: do not commit, share or attach it | both steps |

Every step is idempotent: it finds what exists and continues. [Deployment](deployment.md) has every option, and what each step needs.

## Preview services

Rayfin (Fabric Apps) and the Foundry Microsoft Copilot harness are preview features. The repository pins the versions it was built and verified with (`@microsoft/rayfin-*` 2.0.0 in `package.json`, the Skills by version in the agent definition), the deployment checks what it publishes, and behavior can still change upstream.

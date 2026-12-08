# AI Capacity Planner for Fabric Apps (Rayfin) and Microsoft Foundry

**Forecast how much extra Fabric capacity (CU) a Fabric data agent or a Fabric IQ skill needs when people ask questions about a semantic model, and find the smallest F SKU that keeps the planned load within policy, before you turn it on. It runs in your own Fabric workspace as a Rayfin app, with a Microsoft Foundry agent as its Advisor, and a Fabric notebook deploys it.**

[Introduction](#introduction) · [Architecture](#architecture) · [Prerequisites](#prerequisites) · [Deploy](#deploy-it-in-your-tenant) · [What it does](#what-it-does) · [The Advisor](#the-advisor) · [Documentation](#documentation) · [Known limits](#known-limits)

## Introduction

A capacity administrator asks: *do we need to move from F64 to F128 when the AI workload goes live? How many daily AI users can the current capacity absorb before peaks pass our ceiling? How expensive is this semantic model for AI-generated DAX, and what should we measure first?*
The planner answers with a forecast, and says how far to trust it.

It has two parts. **The planner** is a four-step flow (choose the semantic models, read the capacity's load, say how many people will ask, give the cost of a query) and a forecast engine behind it: every CU figure comes from this engine. **The Advisor** is a Microsoft Foundry agent in a side panel that reads the load,
profiles the model, proposes plan changes for you to approve and, if you agree, runs a few read-only test queries to measure what a query really costs.

The cost of a DAX query depends on your model and cannot be derived from CPU time, so the planner **never assumes it**. It measures it (the model's own history in FUAM, test queries run on the model, or the questions your users will ask, run through the Advisor) or you type it, and until then the forecast stays a preview.
The answer is to stay on the current SKU or to upscale to a named one, with a **confidence score out of 100** and a **margin** (25% to start) on the CU-seconds of the AI, so that a measurement that is a little low does not change the answer.

The app is hosted entirely in Fabric as a **Rayfin** app. People sign in with the Microsoft account they already use in Fabric, and need no local server. No Azure compute is created: on the Azure side there is one resource group, with a Microsoft Foundry account, project and model deployment.

> **Not official Microsoft tooling.** This is an estimate and may not be accurate. The only official capacity sizing is the [Fabric Capacity Estimator](https://www.microsoft.com/en-us/microsoft-fabric/capacity-estimator). The app says so on every tab, beside the recommendation, in the summary you copy and in the Advisor's panel.

> **Preview services.** Rayfin (Fabric Apps) and the Foundry Microsoft Copilot harness are preview features. This repository pins the versions it was built and verified with, and its deployment script checks what it publishes. Behavior can still change upstream.

## Architecture

<img src="docs/img/architecture.svg" alt="Capacity admins sign in to Fabric with their own Microsoft Entra account and open the AI Capacity Planner, a Rayfin item in a Fabric workspace (a web site, 7 functions and connectors). The web site reads FUAM through a connector as the signed-in person. The functions, which run as the app owner, read the semantic models a person picks through Fabric IQ, optionally read the Capacity Events accelerator with a read-only service principal, and call the cu-planner-advisor agent in a Microsoft Foundry project, which has a gpt-6.1-terra model deployment and 3 Skills and asks the browser to run its tools. A deployment notebook creates all of it.">

| Component | Role |
| --- | --- |
| <img src="docs/img/icons/rayfin-app.svg" width="22" alt=""> **The planner app** (a Rayfin item in your workspace) | The web site (the Plan, Calibrate and Method tabs and the Advisor panel; the forecast engine runs in the browser), seven functions (the Advisor, Fabric IQ, the models the app may read, the version, the list of capacities, and the optional read of the Capacity Events accelerator) and two connectors. No database, no storage |
| <img src="docs/img/icons/semantic-model.svg" width="22" alt=""> <img src="docs/img/icons/data-agent.svg" width="22" alt=""> **Your semantic models**, and the data agent or Fabric IQ skill you plan to enable | Profiled and probed, read-only, by the functions. The planner prices the questions that a data agent or a skill would send to them |
| <img src="docs/img/icons/pipeline.svg" width="22" alt=""> **FUAM** (Fabric Unified Admin Monitoring) | The default source of the capacity's load and of what each model has cost. The app reads its core model `FUAM_Core_SM` through a connector, as the signed-in person; its pipeline `Load_Capacity_Metrics_E2E` refreshes it |
| <img src="docs/img/icons/eventhouse.svg" width="22" alt=""> **Capacity Events accelerator** (optional) | Lets the planner read what its test queries cost, a few seconds after they ran, with a read-only service principal that the deployment makes |
| <img src="docs/img/icons/foundry.svg" width="22" alt=""> **Microsoft Foundry project** | A `gpt-6.1-terra` model deployment (GlobalStandard, 600K tokens per minute by default, or what is free when that is less, 200K at least), [three versioned Skills](#the-advisor) and the agent `cu-planner-advisor` on the Microsoft Copilot harness |
| <img src="docs/img/icons/entra-app-registrations.svg" width="22" alt=""> **Microsoft Entra ID** | The sign-in of Fabric. The deployment makes one app registration only when you connect the accelerator |
| <img src="docs/img/icons/notebook.svg" width="22" alt=""> **Deployment notebook** | Creates the Azure resources, the Skills and the agent, then the app, its connector and its secrets, and runs again to update them |

**People use their own permissions where they can.** The app reads FUAM as the signed-in person. Finding, profiling and probing the semantic models, and calling the agent, run as the **app owner** (the person who deployed it), so everyone who can open the app can read, through the Advisor, what the owner can read:
you therefore say **which models the app may read** when you deploy (`--allowed-models`, or `--allow-all-models` to lift the limit), and the deployment does not start without that choice ([who runs what](docs/architecture.md#who-runs-what)).

**The agent has no tools of its own.** Every tool is a function the app runs in the browser, so every CU figure the Advisor quotes comes from the forecast engine, and nothing runs until you approve it.

More detail, including every identity and what it can reach: [docs/architecture.md](docs/architecture.md).

## Prerequisites

**Check these before you deploy.** Most failures come from a missing right or setting, and the preflight checks them all, but only after you waited for it.

| You need | Details |
| --- | --- |
| <img src="docs/img/icons/fabric.svg" width="22" alt=""> **A Fabric capacity that is running** | An **active** Fabric capacity (F2 or larger, trial, or P1+) on which you can create workspaces and Rayfin apps, with Fabric Apps (Rayfin) available in your tenant. A paused capacity makes the app unreachable |
| <img src="docs/img/icons/pipeline.svg" width="22" alt=""> **FUAM deployed in the tenant** | [Fabric Unified Admin Monitoring](https://github.com/microsoft/fabric-toolbox/tree/main/monitoring/fabric-unified-admin-monitoring), with its pipelines run: the planner reads the capacity's load from its core model `FUAM_Core_SM`. The account that deploys needs the **Viewer** role on its workspace and **Build** on that model (without Build the check of how recent its data is a warning, and the deployment goes on); each person who uses the app needs **Read and Build** on the model too (the Rayfin connector's guide: its queries need both). You **name the workspace that holds it** when you deploy (`fuam_workspace`, or `--fuam-workspace`): the deployment does not look for FUAM by itself, and does not start without it. Without FUAM the app takes the numbers by hand (`skip_fuam`, or `--skip-fuam`) |
| <img src="docs/img/icons/foundry.svg" width="22" alt=""> **An Azure subscription where you are Owner** | Or Contributor plus User Access Administrator: the deployment creates a resource group, a Foundry account and a model deployment, and assigns a role |
| <img src="docs/img/icons/foundry-models.svg" width="22" alt=""> **Model quota** | **About 600** (thousand tokens per minute) of `gpt-6.1-terra` **GlobalStandard** in the region (default Sweden Central); with less free, the deployment takes what is free, **200 at least** ([Model and quota](#model-and-quota)) |
| <img src="docs/img/icons/eventhouse.svg" width="22" alt=""> **Optional: the Capacity Events accelerator** | To let the planner read the cost of its test queries: administrator of its *Capacity Utilization* KQL database, and the right to create an app registration in Microsoft Entra (for example the *Application Developer* role). Nothing is created in Entra without it |
| <img src="docs/img/icons/notebook.svg" width="22" alt=""> **For the notebook: a Fabric workspace to import it into, with internet access** | The notebook downloads Node.js, the Azure CLI, azd and npm packages, and signs you in at login.microsoftonline.com with a device code. It does not work if outbound access of the workspace is blocked ([the addresses to allow](docs/deploy-from-notebook.md#what-you-need)) |
| **The release files** | `ai-capacity-planner-v1.0.0.zip`, `Deploy_AI_Capacity_Planner.ipynb` and `SHA256SUMS.txt`, which the owner of the project shares with you: the repository is private, so there is nothing to clone. Check them before you use them: `sha256sum -c SHA256SUMS.txt` (macOS, Linux), or `Get-FileHash <file> -Algorithm SHA256` in Windows PowerShell |
| **For a terminal only: the tools** | [Node.js](https://nodejs.org) 20.19 or newer 20.x, 22.12 or newer 22.x, or 24 LTS (a newer one works, with a warning; on 20, npm warns about packages that ask for 22) · [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) 2.50+ · [Azure Developer CLI (azd)](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) **1.37 or newer** · Git |
| <img src="docs/img/icons/users.svg" width="22" alt=""> **App users** | A Fabric account that can open the app, **Read and Build** on FUAM's core model (the Rayfin connector's guide: its queries need both), and read access to the models they plan for |

Cost: you pay the **Fabric capacity** and the **Foundry model usage**, and nothing else ([Costs and security](#costs-and-security-in-one-paragraph)).

The minimum right for each step, where it is granted, and the line of the preflight that names it when it is missing, are in [Permissions](docs/deployment.md#permissions); the Fabric tenant settings that the deployment depends on are in [Tenant settings the deployment and the app need](docs/deployment.md#tenant-settings-the-deployment-and-the-app-need). The preflight names every right that it can test before anything is created; the guide says which it cannot.

### Model and quota

The Advisor runs on **`gpt-6.1-terra`** (GlobalStandard, the default) or on **`gpt-6.1-sol`**: the 33 evals of the agent passed on both (8 December 2026). **`gpt-6.1-terra` version `2026-10-26` retires on 26 October 2027** (`gpt-6.1-sol`, on 11 March 2028): [what to do then](docs/deployment.md#model-retirement). The Microsoft Copilot harness sends the whole conversation (instructions, three Skills, nine tool schemas and everything said so far) on every round. Measured on `gpt-6.1-terra` with the 33 evals (158 rounds, 8 December 2026): a round carries about **25,700 input tokens** (the median; up to 35,000) and lasts 8 seconds at the median, so a conversation that is running uses about **190,000 tokens a minute** (100,000 to 250,000 for half of the rounds); a conversation takes 1 to 10 rounds, 136,000 tokens at the median (10,000 to 288,000), and a long one in the portal that profiled a model and planned and ran test queries took 365,000. `gpt-6.1-sol` answers faster, so a running conversation uses more a minute (about 350,000 at the median).
**200** serves one conversation at a time (two at the same moment were turned away in 2 of 33 cases, and passed when run alone); the default **600** gives room to more than one at the same moment. When the deployment has no tokens left for a moment, the harness does not repeat the call: the Advisor shows `Model deployment rate limit exceeded` and the admin asks again. Quota costs nothing to hold: tokens are billed as they are used. Check what is free with `az cognitiveservices usage list --location swedencentral -o table`;
the preflight reports it, and says what to do when there is less ([docs/deployment.md](docs/deployment.md#model-and-quota)).

## Deploy it in your tenant

Two ways to run the same two scripts, [`scripts/provision.mjs`](scripts/provision.mjs) (step 1: Azure, Microsoft Foundry, the Skills and the agent) and then [`scripts/deploy-rayfin.mjs`](scripts/deploy-rayfin.mjs) (step 2: the Fabric app, created and deployed by the Rayfin CLI, `rayfin up`): from a **Fabric notebook**, which needs nothing installed on your computer (recommended),
or from a **terminal**. Every step is safe to run again: each one finds what exists and continues.

> **Status of the deployment.** The scripts and the notebook follow a deployment that was tried end to end in a tenant. This repository's own deployment was run end to end on 23 November 2026, in one tenant: from a terminal with FUAM
> and the Capacity Events accelerator, from a terminal without them, and from a Fabric notebook, each one then used in the Fabric portal and removed ([what ran, what it found, and what was not tried](docs/deploy-from-notebook.md#what-was-tested)). Once FUAM became an input that you name, a terminal deployment and a notebook deployment ran again the same day (with FUAM, without the accelerator). It also has unit tests that need no cloud (`npm run test:deploy`). Start with `mode = "check"`, which creates nothing.

### Deploy in 5 steps from a Fabric notebook (recommended)

You deploy with a notebook, and need nothing on your computer. **[The detailed guide: Deploy from a Fabric notebook](docs/deploy-from-notebook.md).**

1. **Check the [prerequisites](#prerequisites).**
2. **Get the files and import the notebook.** You are given `ai-capacity-planner-v1.0.0.zip` and `Deploy_AI_Capacity_Planner.ipynb`. Import the notebook into a Fabric workspace (**Import**, **Notebook**), then open its **Resources** pane, open the menu of the **Built-in** folder, choose **Upload files** and pick the zip, without unzipping it. (A copy of the repository that is public needs no zip: the notebook downloads it at `ref`, which is `v1.0.0` unless you change it.)
3. **Choose what to deploy** in the second cell of the notebook:

   | Parameter | Value |
   | --- | --- |
   | `mode` | `"check"` first: it creates nothing, and says what to fix. Then `"deploy"` |
   | `subscription_id` | The Azure subscription that will hold the Foundry resources |
   | `fuam_workspace` | The name (or id) of the workspace that holds FUAM's core semantic model `FUAM_Core_SM`. **Needed to deploy**: leave it blank and `mode = "check"` tells you where your account can read it; or set `skip_fuam = True` to deploy without FUAM |
   | `allowed_model_ids` | **Needed for `check` and `deploy`** (or `allow_all_models = True`): the id of each semantic model the app may read, separated by commas. Open the model in Fabric: its id is the GUID after `/semanticmodels/` (or `/datasets/`) in the address. `allow_all_models = True` lets every user of the app run inspection, value look-ups and test queries on every model you can read ([what that means](docs/deployment.md#which-models-the-app-may-read)) |
   | `source_zip` | `"builtin/ai-capacity-planner-v1.0.0.zip"` (the name of the zip you uploaded); blank downloads a public copy of the repository from GitHub |
   | more | `environment`, `location`, `model` (`gpt-6.1-terra` or `gpt-6.1-sol`, both validated), `model_capacity`, `fabric_capacity_name`, `workspace_name`, `fuam_model` (when FUAM's core model is not called `FUAM_Core_SM`), `skip_fuam`, `capacity_events_uri`, `foundry_endpoint` and others, all optional: [the parameters](docs/deploy-from-notebook.md#the-parameters) |

4. **Run all cells.** When the sign-in cell shows a code, open the address it gives, enter the code and sign in with your account, answering any security prompt that your account needs (the code lasts 15 minutes). Read the result of the check, set `mode = "deploy"` and run all cells again; plan for 15 to 25 minutes (an estimate: one run took 11 minutes in its deploy cell, and the installs before it were not timed), and keep the tab open.
5. **Open the app** at the address that the last cell prints. Each person who uses it needs read access to FUAM's core model. The first message to the Advisor can take up to a minute: the agent loads its Skills.

To update, upload the new zip (or set `ref`) and run the notebook again with the same parameters; to remove a deployment, see [Update, move, remove](#update-move-remove).

### Or deploy from a terminal

Use a terminal when you have Node.js, the Azure CLI and azd (or can install them) and you deploy often, run several environments, want your own names for the Azure resources, an existing workspace, an existing Foundry project (with a model of your own), or will want to update only the agent or remove the deployment later:
the scripts keep the state of each environment in your clone, and a notebook session does not.

Unpack the zip, then open a terminal in the folder it makes. In Windows PowerShell (5.1 or 7):

```powershell
Expand-Archive -Path .\ai-capacity-planner-v1.0.0.zip -DestinationPath .
cd .\ai-capacity-planner-v1.0.0
az login          # the account that has the Azure and Fabric access above; add --tenant <tenant id> if you have several
```

On macOS or Linux (bash, zsh):

```sh
unzip ai-capacity-planner-v1.0.0.zip
cd ai-capacity-planner-v1.0.0
az login          # the account that has the Azure and Fabric access above; add --tenant <tenant id> if you have several
```

If you use several Azure accounts on this machine, `az account show` has to be the one that owns your subscription: the preflight below stops, with the one command that fixes it (`az account set --subscription <id>`), when it is not, instead of looking at the wrong tenant.

```powershell
node scripts/preflight.mjs  --subscription <subscription-id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"   # reads only; says what to fix, for both steps, looks up the models you allow, and says how recent FUAM's data is (without --fuam-workspace it says where your account can read FUAM_Core_SM)

node scripts/provision.mjs  --subscription <subscription-id>      # step 1: Azure + Microsoft Foundry + the Skills and the agent
node scripts/deploy-rayfin.mjs --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"   # step 2: the Fabric app, created and deployed with rayfin up (--skip-fuam goes without FUAM)
```

`npm run preflight -- --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"`, `npm run provision -- --subscription <id>` and `npm run deploy:rayfin -- --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` do the same, and `node scripts/deploy.mjs --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` runs both steps in one command.
Each script runs the prerequisite checks of its own half first and stops before creating anything if one fails. Step 2 ends with a check of the deployment ([Check a deployment](docs/deployment.md#check-a-deployment)); a problem it finds is the script's exit code.

- **Step 1** takes `--location`, `--model <gpt-6.1-terra or gpt-6.1-sol>` (both are validated, and the first is the default: [Model and quota](docs/deployment.md#model-and-quota)), `--model-capacity`, `--azd-path <path to azd 1.37 or newer>` if the `azd` on your PATH is older, and `--environment <name>` (default `cuplanner`; use another name when you deploy again after a removal, [why](docs/deployment.md#remove-everything)).
- **Step 2** reads what step 1 recorded in `infra/.deployment/<environment>/state.json`, so it needs no subscription; give it the same `--environment` as step 1. If your Fabric account can use more than one active capacity, the script asks which one when you run it in a terminal; to choose without being asked,
  add `--capacity-name <name>` or `--capacity-id <guid>`. To use a workspace you already have, add `--workspace-id <guid>`. **FUAM must be named**: `--fuam-workspace <name or id>` is the workspace that holds its core model, which is `FUAM_Core_SM` unless you give `--fuam-model <name or id>`;
  the deployment does not look for FUAM by itself, and stops before anything is created if you give neither that nor `--skip-fuam`.
  **The models the app may read must be named too**: `--allowed-models <id>,<id>` (the id is the GUID after `/semanticmodels/` or `/datasets/` in the address Fabric shows when you open a model), or `--allow-all-models` to let the app read every model you can read; the app's functions run as you, so that choice decides what every person who opens the app can reach.
  The deployment stops before anything is created if you give neither, or both, and the preflight looks each listed model up ([which models the app may read](docs/deployment.md#which-models-the-app-may-read)).
- **Optional.** `--capacity-events-uri <url>` connects the Capacity Events accelerator ([how](docs/deployment.md#connect-the-capacity-events-accelerator)); `--foundry-endpoint <url>` uses a Foundry project you already have.
- **Names.** Everything is named from `--environment` unless you say otherwise: the resource group, the Foundry account and project, the model deployment, the workspace and the app item each have an option, checked before anything is created ([Choosing names and the capacity](docs/deployment.md#choosing-names-and-the-capacity)).
  What each phase creates: [What the deployment creates](docs/deployment.md#what-the-deployment-creates).

State is saved under `infra/.deployment/<environment>/state.json` (git-ignored). It can hold the client secret of the Capacity Events reader: do not commit, share or attach it. Keep it if you want to redeploy or tear down later.

**`rayfin/rayfin.yml`.** The committed file declares no connector: the ids of FUAM belong to one tenant. Step 2 writes the connectors of your tenant into your copy of the file, because `rayfin up` deploys from it. In a clone that you will push, do not commit those lines.

### The deployment plan

One phase at a time, from a clean machine to a working app. Every phase is safe to repeat.

| # | Phase | What happens | Who can do it | Safe to repeat |
|---|---|---|---|---|
| 0 | **Get ready** | The tools (terminal only), an Azure subscription you own, a Fabric capacity that is running, FUAM deployed ([prerequisites](#prerequisites)) | You | n/a |
| 1 | **Check** | `node scripts/preflight.mjs --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` reads only and says what to fix, for both steps (notebook: `mode = "check"`) | Anyone who can sign in | yes |
| 2 | **Provision** | `node scripts/provision.mjs --subscription <id>`: the Microsoft Foundry account, project and model deployment, the role, the Skills and the agent | Owner of the subscription | yes |
| 3 | **Deploy the app** | `node scripts/deploy-rayfin.mjs --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"`: the Fabric workspace and the Rayfin app, FUAM as its connector, the secrets, and a check of the result | Can create a workspace and a Rayfin app on the capacity | yes |
| 4 | **Open and verify** | Open the link the script printed; `node scripts/smoke.mjs` checks the deployment again | Anyone with access to the app | yes |

Phases 1 to 3 are what the notebook runs for you: `mode = "check"` is phase 1, and `mode = "deploy"` runs phases 1 to 3 in one go.

### Open the app

The notebook's last cell, or the end of the script, gives the Fabric link to the app, after the result of the check of the deployed app. Open it in Fabric, or from its direct address ([Opening the app](docs/usage.md#opening-the-app)). Choose a semantic model in step 1 of the **Plan** tab, and follow the four steps; the forecast on the right stays greyed out,
with a note that says what it is waiting for, until the load, the usage and the cost of a query rest on your own data.

## What it does

**1. A four-step plan.** *Choose the semantic models* you want to enable talk-to-your-data on (up to 12); *your capacity today*, the last 14 days of its load, read from FUAM (the days you pick, and the busy day or the typical day to plan on); *expected usage*, how many people will ask and how many questions each asks (these start blank on purpose: they are your estimates);
and *cost of a query*, from the model's own history, from test queries, or from your own questions. Every figure explains itself: hover or focus the ⓘ beside it to see whether it is *Measured*, *Your input*, an *Assumption*, *Calculated* or a *Microsoft figure*, where it comes from and how it is calculated.

**2. A forecast engine.** It simulates many independent days on Fabric's 30-second timepoints: users start sessions through the working window, each session holds several questions, and every question draws its cost from the cost of a query. The AI load is added to your existing hourly utilization and judged against each SKU with Fabric's smoothing
and throttling rules (usage above 100% accumulates as carry-forward, idle time pays it back, requests are delayed when the next 10 minutes are used up and rejected when the next 60 are). DAX queries are interactive operations (smoothed over at least 5 minutes); the data agent's own tokens, when you count them, are a background operation (smoothed over 24 hours).
A SKU is *within policy* when the planning-percentile daily peak stays under your ceiling and at most 1% of simulated days are delayed; the recommendation is the smallest SKU, from the current one upward, that is.

**3. The cost of a query, measured, never assumed.** Three ways, and the card says *Not measured* until one gives a number: the **history** of the model in FUAM (the average CU-seconds of its own DAX queries, shown as the division it comes from, with the days it is added up from), **test queries** (read-only DAX written from the model's own tables, columns and measures,
run one at a time, whose cost is read from the Capacity Events accelerator), or **your own questions**. Every forecast carries an **evidence level**:

| Level | Basis for the cost of a query |
| --- | --- |
| L0 | Not measured: the forecast stays a preview |
| L1 | The model's structure was profiled (what it holds, and what could not be read and why). No cost was measured |
| L2 | Cost measured on the model: its history in FUAM, test queries, or your own questions run through the Advisor |
| L3 | Measured in a pilot with real users, which a saved scenario can hold (never set by the agent) |

**4. Calibrate: your own questions.** On the **Calibrate** tab, type the questions your users will ask, one per line (24 at most). The Advisor writes one read-only DAX query for each, the way a Fabric data agent would, and says which questions the model cannot answer. You approve each query, the app runs each once and reads what it cost, and the average goes into the plan as the **cost of a query**.

**5. How much to trust it.** The result gives a **confidence score out of 100** (low under 50, medium from 50, high from 75) from how strong the evidence is, a **margin on the AI's CU-seconds** (25% to start, 0 to 200) for what the cost does not know, the steps that would raise the score most, and a summary to copy into a ticket. It is a judgement from the evidence, not a statistical guarantee.

All of it, with every rule and every limit: [docs/usage.md](docs/usage.md). The **Method** tab of the app explains where each rate and assumption comes from.

## The Advisor

One agent, `cu-planner-advisor`, runs on Foundry's managed **Microsoft Copilot harness** with three versioned Skills and nine tools. It **has no tools of its own**: each tool is a function the app runs in the browser (the plan, the engine, FUAM, Fabric IQ, the probe queries), so each call stays under the app's control. How it is published, its tools and its limits: [agent/README.md](agent/README.md).

| Skill | What it teaches the agent |
| --- | --- |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`fabric-ai-cu-forecast`** | The workflow for any request to size, forecast or plan Fabric capacity for AI-generated DAX: the app tools, the evidence levels and the answer format |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`fabric-capacity-insights`** | Understanding and explaining the current load of a capacity: stale or sparse data, throttling, smoothing and CU concepts, and whether there is room for more AI queries |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`semantic-model-complexity`** | Finding and inspecting a semantic model, designing and running admin-approved probe queries to measure real cost, and measuring the admin's own questions from the Calibrate tab |

Rules the agent follows, enforced by the app and checked by an eval suite (33 scenarios, `node agent/scripts/eval.mjs`):

- It never writes a CU number: forecasts, SKUs and percentages come from the engine and are quoted from tool results.
- It never changes the plan on its own: a change is a *proposal* you apply or skip.
- It never runs a query before you approve a probe plan, and never reads probe costs in the same turn as the run.
- It never forecasts on a cost nobody measured or typed, and never proposes a cost from a model profile.
- It says what it could not see, and why.

## Update, move, remove

| I want to | Run |
|---|---|
| Update from the notebook | Upload the new zip (or set `ref`) and run the notebook again with the same parameters ([Update and remove](docs/deploy-from-notebook.md#update-and-remove)) |
| Redeploy after pulling new code | `node scripts/provision.mjs --subscription <id>` then `node scripts/deploy-rayfin.mjs --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` (or `node scripts/deploy.mjs --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"`), with the options you used before (the recorded workspace, Skill versions and secrets are reused; FUAM is named every time; the models the app may read are reused when you give neither `--allowed-models` nor `--allow-all-models`, and a new choice replaces them) |
| Update only the app, not Azure or the agent | `node scripts/deploy-rayfin.mjs --environment <environment> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` |
| Update only the agent | `node scripts/deploy-agents.mjs --environment <environment>` (add `--azd-path <azd 1.37 or newer>` if the `azd` on your PATH is older; only what changed is published, and `--republish` and `--render-only` are described in [Updating only the agent](docs/deployment.md#updating-only-the-agent)) |
| Check that a deployment still works | `node scripts/smoke.mjs --environment <environment>` |
| Run a second environment | use another `--environment <name>` in both steps **and** another workspace |
| See what would be deleted | `node scripts/teardown.mjs --environment <environment>` |
| Delete everything the deployment created | `node scripts/teardown.mjs --environment <environment> --yes` (add `--delete-workspace` to remove the workspace it created) |

Teardown deletes the app item in Fabric, the resource group (and purges the soft-deleted Foundry account) and the app registration of the accelerator reader, if there is one, and checks each resource against what the deployment recorded first. It never deletes your semantic models, FUAM, the accelerator, other workspaces, capacities or the subscription.
It reads the state of the deployment, so from a notebook it works only in the session that deployed, which ends after about 20 minutes without a cell running. All options: [docs/deployment.md](docs/deployment.md).

## Costs and security in one paragraph

You pay for the **Fabric capacity** (keep it running while people use the app; a paused capacity makes the app unreachable) and for **Foundry model usage** (a conversation with the Advisor takes 136,000 tokens at the median and up to about 370,000, [measured](#model-and-quota)). Set Azure budgets: model capacity is a rate limit, not a spending limit.
Reading FUAM, running test queries and reading the accelerator use capacity too: that is the point of measuring. The Foundry account accepts Microsoft Entra only (no API keys), the app's secrets stay in the Rayfin item and are never printed, the function sends the app owner's token only to a Foundry project address,
the accelerator reader is a service principal that can read only that database, and what comes back of a Fabric IQ call is decided by the function, not by the browser: a query that reads data (every probe) returns its row count and column names, never its rows or the engine's message; model inspection returns model metadata (the names of tables, columns and measures, relationships, storage modes, and the definitions of measures and calculated tables, which the metadata views hold) and the row count of each table, and keeps the engine's message when one of its own queries fails (it can quote such a definition); value look-ups return the matching values. All of it runs as the app owner, so inside an allowed model every person who can open the app can run these calls, value look-ups included: the allow-list, which every deployment sets (a list of models, or every model on purpose with `--allow-all-models`), is what limits which models they may read. [docs/architecture.md](docs/architecture.md) lists every identity and what it can reach.

## Documentation

| | |
|---|---|
| [docs/deployment.md](docs/deployment.md) | Prerequisites in depth, every option, what each step creates, redeploying, environments, state, teardown, troubleshooting |
| [docs/deploy-from-notebook.md](docs/deploy-from-notebook.md) | The same deployment from a Fabric notebook, for someone with a browser and no machine to install tools on: parameters, modes, permissions, what was tested |
| [docs/usage.md](docs/usage.md) | How the planner works and how to use it: the forecast, the Advisor, the four steps, Calibrate, the limits, the sources |
| [docs/measuring-data-agents.md](docs/measuring-data-agents.md) | What one question of a data agent costs, measured: the script, its limits, and how step 4 takes its result |
| [docs/customer-checklist.md](docs/customer-checklist.md) | What to confirm in your own tenant after you deploy: before, during, after, the people who use the app |
| [CHANGELOG.md](CHANGELOG.md) | What this release holds, what was tested, what was not, and the limits it accepts |
| [docs/architecture.md](docs/architecture.md) | The parts, who runs what, the secrets, what the deployment creates |
| [docs/development.md](docs/development.md) | Running it locally, the generated files, the project layout, the tests of the deployment |
| [agent/README.md](agent/README.md) | The Foundry agent: its tools, how to change and test it |
| [demo-model/README.md](demo-model/README.md) | A demo semantic model to try the planner on |

## Known limits

The full list, with the numbers behind each, is in [docs/usage.md](docs/usage.md#limits). The ones to know before you rely on a forecast:

- **FUAM is only as recent as its last refresh.** The app says how old the newest reading is and links to the pipeline that refreshes it; it never starts it, and in the tenant tested nothing scheduled that pipeline. In the FUAM that was tested its parameters were placeholders, so a run on its defaults failed ([Keep FUAM recent](docs/deployment.md#keep-fuam-recent)). The deployment's check reads that age for the capacities the app will serve, and says what to do when the data is old. FUAM keeps a total per day, not each query, so the average cost of a query is exact but its spread is not seen, and a few test queries cannot be read back from it: those need the Capacity Events accelerator.
- **The Capacity Metrics model is optional, and Microsoft does not support reading it.** It is read only when you choose it, and the app says so wherever it is chosen. A new version of that app can break the read; it was last tested with version 1044 of the Fabric Capacity Metrics app, installed from AppSource on 14 November 2026.
- **The history is a proxy for AI-generated DAX.** It holds every query that ran on the model (reports, people, REST calls, a data agent's DAX), so it is not a measure of what a data agent will send. Your own questions on the Calibrate tab, and a pilot with real users, are the ways to measure it; for a data agent that exists, [Measuring what a data agent costs](docs/measuring-data-agents.md) measures the cost of each question it is asked.
- **Row-level security cannot be priced from the history.** Test queries run as the app owner, who bypasses roles; for those the planner plans with an extra cost that is an assumption, and a pilot with real users of the roles measures it.
- **The throttling rule is the planner's own reading of Microsoft's,** with its interactive tail (5.5 timepoints) fitted on the throttling levels FUAM records for two capacities ([Limits](docs/usage.md#limits)). Treat the share of days throttled as an estimate.
- **A model nobody has queried has no history to learn from.** Nothing is assumed in its place: its cost stays empty, and the forecast a preview, until you measure it or type it.
- **The deployment was run end to end in one tenant, by an administrator** ([What was tested](docs/deploy-from-notebook.md#what-was-tested)): treat a first run in another one as a test, and the Advisor runs on a preview harness: if a model round stalls (rare), the app cuts it after 45 seconds and starts a new conversation by itself, with a notice. **A person who is not an administrator, using the app, was not tested in this release**, and neither were your tenant's policies (private endpoints, a locked-down firewall, Azure Policy, the two Fabric Apps switches): [the customer acceptance checklist](docs/customer-checklist.md) is the list of what to confirm in your tenant.

## Develop

```sh
npm install
npx rayfin login      # local development signs in with the Rayfin CLI session
npm run dev           # Rayfin services, local functions and the frontend
```

`npm test` runs the tests of the app, `npm run test:deploy` those of the deployment scripts, the notebook and the diagram. [docs/development.md](docs/development.md) has the commands, the generated files and the project layout.

## License

[MIT](LICENSE). See also [SECURITY.md](SECURITY.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). This is not an official Microsoft product or an official capacity sizing tool.

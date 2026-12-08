# Changelog

All notable changes to the AI Capacity Planner are in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-08

The first release. A Fabric capacity administrator deploys it, from the files of this release, into their own tenant: a Rayfin app in a Fabric workspace, and a Microsoft Foundry agent (the Advisor) in an Azure resource group. It forecasts how much Fabric capacity (CU) a data agent or a Fabric IQ skill adds when people ask questions about a semantic model, finds the smallest F SKU that keeps the plan within policy, and says how far to trust the answer.

### What you get

- **The release files**: `ai-capacity-planner-v1.0.0.zip` (the repository, which is private: you get the zip), `Deploy_AI_Capacity_Planner.ipynb` (the deployment notebook) and `SHA256SUMS.txt`. Check the files against it (`sha256sum -c SHA256SUMS.txt`, or `Get-FileHash` in Windows PowerShell) before you use them. The notebook runs from the zip you upload to its Resources, and its `ref` defaults to `v1.0.0`.
- **Two ways to deploy**: from a Fabric notebook (nothing to install), or from a terminal (tested on Windows and Linux; macOS was not). Both run the same scripts, and `mode = "check"` (notebook) or `node scripts/preflight.mjs` (terminal) creates nothing and says what to fix first.
- **Pinned**: Node.js 20.19 or newer 20.x, 22.12 or newer 22.x, or 24 (the scripts refuse anything older and say how to get a newer one); the notebook installs Azure CLI 2.94.1 and azd 1.40.1 (a terminal needs Azure CLI 2.50+ and azd 1.37+); Rayfin 2.0.0 and `@microsoft/fabric-visuals` 1.3.0 are kept (no newer release fixes a security or correctness problem this app has); `zod` is 4.6.7, which fixes GHSA-mrhx-c7xc-m3w5 in a production dependency (fixed upstream in 4.6.6). `package-lock.json` resolves every package from `registry.npmjs.org` with a SHA-512 integrity, and npm rewrites that host to a mirror you configure. The deployment installs the app's dependencies without their install scripts.
- **Models**: the Advisor runs on `gpt-6.1-terra` (the default) or on `gpt-6.1-sol`; the 33 evals passed on both. `gpt-6.1-terra` version `2026-10-26` **retires on 26 October 2027** and `gpt-6.1-sol` on 11 March 2028: [what to do then](docs/deployment.md#model-retirement).
- **The interface fonts and the page icon are served from the app.** The page loads nothing from another host, which is what Fabric's strict content security policy for static-hosted apps needs.

### Safe by default

- **A deployment names the models the app may read.** `--allowed-models <ids>` (notebook: `allowed_model_ids`) is required; `--allow-all-models` (`allow_all_models = True`) is the explicit opt-out and prints what every app user can then read. The app's functions run as the person who deployed, so this choice decides what every person who opens the app can reach. Step 1 of the planner offers only the allowed models, and the functions refuse any other. What stays readable inside an allowed model is listed in [Who runs what](docs/architecture.md#who-runs-what).
- **The Capacity Events reader's app registration is found by the id that was recorded, never by its name alone.** With no record, a registration of that name is used only when you own it (the deployment makes you an owner of the one it creates), and teardown deletes one only when the deployment made it or you own it.
- **The cost of a query is never assumed.** There are no Light, Typical or Heavy presets and no starting figure: before a model is chosen the forecast area shows no SKU, percentage or score, and until a cost is measured or typed the forecast stays a preview.
- **The deployment checks first.** The preflight reads your rights in Azure (it names the missing role before anything is created), the tenant settings the deployment depends on, the quota, FUAM and how old its newest reading is, and every model you allow (it refuses an id it cannot read). Programs are started without a shell; only the Windows batch shims (`az.cmd`, `npm.cmd`) go through `cmd.exe`, as one command line whose every part is validated and quoted.
- **A scenario file is bounded**: at most 10 MB, 100 cost profiles, 12 workloads; a larger one is refused at once instead of freezing the tab.

### The numbers

- **The cost of a data agent's question is counted per question, never per billing row.** FUAM, the Capacity Metrics model and the Capacity Events accelerator all record billing rows (one question left one to three rows in the tenant tested), so CU-seconds divided by operations is the cost of a row. The app says so, asks for the rows per question when it cannot count them, and never applies a figure taken from the tenant tested. `scripts/measure-data-agent.mjs` measures the real cost of each question of a data agent (read-only, at least 55 seconds between questions, with a budget and the allow-list), and step 4 loads its result as a measured figure, with the sample size and the date ([Measuring what a data agent costs](docs/measuring-data-agents.md)). The tokens a run reports leave out most of the billed calls (about a tenth in the tenant tested), so a cost from tokens understates: the app says so beside the fields.
- **Where the data agent is billed** can be chosen in step 4: on this capacity (the default) or on demand (preview). On demand its CU-seconds leave the capacity forecast and are shown apart, and an operation that was billed on demand is left out of what test queries cost on the capacity.
- **Confidence follows the evidence.** A measured agent cost (30 questions or more, not old) can lift the score above 74; a typed number cannot; "this capacity's agents" says that those are other agents.
- **Pauses are real consumption.** When the spikes left out of a baseline (readings above 500 % of the capacity, which a pause leaves behind) hold a material share of the days you picked, step 2 says so, with the share, the confidence of the load drops, and the app offers a baseline that keeps that consumption. The Advisor says it too.
- **The same inputs give the same recommendation**, and a plan whose planning peak lies within the engine's own error of the ceiling is marked *borderline*, with the next size up named.
- **The interactive tail is 5.5 timepoints**, fitted on FUAM's own delay and rejection levels of two capacities of different size (39,287 readings). The 4.5 of the first design fitted worse.
- **FUAM's age is checked.** The preflight and step 2 say how old FUAM's newest reading is, and what to do when it is stale (the pipeline, its two parameters, a running capacity, a schedule).
- **Row-level security** cannot be priced from the history: test queries run as the app owner, who bypasses roles, so the planner plans with an extra cost that is an assumption, and says so. The demo model has an optional role (`--with-rls`); a member is added on the model's Security page.

### Sign-in and platforms

- A **service principal** can deploy from a terminal: see [Signing in without a device code](docs/deployment.md#when-device-code-sign-in-is-blocked) for what it needs (Contributor on the FUAM workspace, because Build cannot be given to a principal directly).
- When a Foundry project of a name that was used before still holds the earlier project's data, the agent step waits six minutes and says to use another `--environment` name.
- CI runs the deployment tests on Linux and Windows for Node 20, 22 and 24, and the app's checks on Linux, for every push and pull request. A manual run (Actions, CI, Run workflow, *full matrix*) adds macOS and runs the app's checks on all three systems: it is the release check.

### Verified in this release

One tenant, one administrator, 8 December 2026 [measured]; each deployment was removed afterwards. The notebook guide says what ran and what it found ([What was tested](docs/deploy-from-notebook.md#what-was-tested)).

- **Terminal deployments**: on Windows Arm64 from fresh clones (with FUAM, the accelerator and an allow-list; without the accelerator; as a service principal; the agent step alone on `gpt-6.1-sol`), on Windows x64 (Node.js 24.23 under emulation) from the release zip (22 minutes, with FUAM, the accelerator and two allowed models), and on Linux in Azure Cloud Shell from the release zip (6 minutes, without the accelerator). The commands of the README also ran in Windows PowerShell 5.1.
- **The notebook**, with the release zip read from a lakehouse: `check` (no problem, nothing created), the refusal of a run that names no model, and `deploy` on `gpt-6.1-sol` with FUAM (about 6 minutes in a session whose tools were installed; the smoke test said "No problem found"; the app opened and the Advisor answered).
- **Refusals**: no allow-list option, both options, and an id that is not a GUID are refused before anything is created.
- **A least-privilege deployer**: every missing right is named before anything is created (a role on the subscription, an unreadable model, a capacity it cannot use, Build on FUAM), and the preflight is read-only.
- **The numbers** against independent recomputations: the per-question cost of three data agents (30 questions, 0.000 % difference from a KQL recomputation); the spike share and the kept baseline of three capacity windows (equal to the tenth); the interactive tail; the row-level security role end to end; the query that leaves out on-demand operations runs on the real accelerator.
- **The app in the portal** (the x64 deployment): only the allowed models are listed, the id of another model is refused and so is the Advisor's assessment of it, the age of FUAM's newest reading agrees with the preflight's, the spike share and the baseline that keeps it are shown, and a measurement of a data agent loads and moves the forecast and the confidence.
- **The Advisor**: the 33 evals on the release candidate, 33 of 33 (181 of 181 checks) on `gpt-6.1-terra` and on `gpt-6.1-sol`.
- **Anonymous calls** to the seven deployed functions, to a function with a bogus bearer, and to the token exchange answer HTTP 401.
- **The gates of CI**, run by hand on the release commit on Windows Arm64 and x64 (Node.js 24.23): the deployment tests, the type check, the lint, the app's tests, the validation of the functions, the Fabric build, and the check that the generated files do not drift all passed. **The CI workflows themselves could not start on that commit** (the Actions minutes of the private repository were used up), so the runners of Linux, Windows and macOS did not run it.

### Not tested, and what that means for you

- **A person who is not an administrator, using the app.** It was not run in this release (the app is meant for the administrator who deploys it). The documents say what the app and FUAM need from a user; those are design statements, not measurements. Test one of your own app users before you share the app ([checklist](docs/customer-checklist.md)).
- **Your tenant's policies**: private endpoints, a locked-down outbound firewall, Azure Policy that denies a Foundry account or a Key Vault's public access, Conditional Access beyond what the tenant tested has. The preflight tests what it can; the checklist covers the rest.
- **The notebook's Key Vault sign-in for a service principal**: the tenant tested had a policy that keeps Key Vault public access off, and a notebook reaches a vault over the public network, so the route could not be exercised. The terminal route with a service principal was.
- **The notebook as a person other than the administrator who deployed**: the device-code sign-in cannot be completed with a Temporary Access Pass, so the notebook was run by that administrator only.
- **The two Fabric Apps switches** *Enforce a strict content security policy* and *Require authorized embedding*: off in the tenant tested and not toggled. The app loads no external host and uses no WebAssembly; see [the guide](docs/deployment.md#strict-content-security-policy-and-authorized-embedding).
- **Creating the workspace as a service principal**, and **a data agent billed on demand** (the tenant tested holds no such operation): only the unit tests cover them.
- **macOS**: no Mac was used, and the CI run that covers it could not start.
- **Every screen of the app in the portal.** The portal was driven for the checks listed above; dark mode, the widths from 1280 to 1920 px, the focus rings, the contrast and the *borderline* marker were checked with headless browsers and unit tests, not by hand in the portal.
- **The Capacity Metrics model as a source** is optional and not supported by Microsoft; it was last tested with version 1044 of the app installed from AppSource on 14 November 2026.

### Accepted limits of this release

- **Inside an allowed model, every app user can read what the app's functions can**: table row counts, the values a look-up returns, and measure and table definitions through the metadata views (the engine's message for a failed metadata query can quote one). The allow-list limits which models; it does not narrow what is read in them ([Who runs what](docs/architecture.md#who-runs-what)).
- **A change of the allowed models** reaches the running app after about two minutes when the list is set or deleted, and between three and a half and eight minutes when it is updated.
- **`npm ci --ignore-scripts`** means the smoke check's line *The app itself* is a warning until `keytar` is rebuilt (`npm rebuild keytar --ignore-scripts=false`) and the Rayfin CLI is signed in; opening the app and sending the Advisor one message proves the same.
- **The accelerator's Eventstream cannot receive the operations of a capacity in another region than its own workspace**; the preflight says so when the allowed models run on such a capacity. **Azure Cloud Shell cannot connect the accelerator** (its Azure CLI has no token for a KQL database); the preflight says so before anything is created.
- **A name that a deployment used and removed** can make the Foundry service answer with the earlier project's data for more than 11 hours: the agent step waits six minutes and then asks for another `--environment` name.
- **The first conversations after a new `gpt-6.1-sol` deployment can be slow** (5 of 33 in the first run did not get an answer within 150 seconds).
- **The replay of Fabric's recorded throttling** (773 of 785 delayed minutes) was made with the interactive tail of 4.5 and has not been repeated with 5.5.
- **Surge protection** can reject background operations before the 24-hour stage; the engine models a 24-hour stage only.
- **From a security review of the release candidate**, accepted as low: the notebook downloads the project by a tag or from a zip you name and does not check a hash of it (use the release zip and check it against `SHA256SUMS.txt` first); the release workflow publishes any `vX.Y.Z` tag that a maintainer pushes (protect the tags of your copy); the lockfile workflow runs the install scripts of five packages in a job that holds a write token (it runs on a branch of the maintainers only); and an owner of the Capacity Events reader's app registration can add other owners, so *you own it* does not mean *only you do*.

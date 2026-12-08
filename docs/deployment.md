# Deployment guide

How the AI Capacity Planner is deployed, in depth: what each step creates, what it needs, every option, how to run it again, check it and remove it. The short version is in the [README](../README.md#deploy-it-in-your-tenant); the same two scripts
run from a Fabric notebook, which needs nothing installed on your computer ([Deploy from a Fabric notebook](deploy-from-notebook.md)).

The deployment is two scripts that you can run on their own or together. **Every step is safe to run again**: each one finds what exists and continues.

| Script | Step | What it does |
|---|---|---|
| [`scripts/preflight.mjs`](../scripts/preflight.mjs) | 0 | Reads only. Checks the tools, the sign-ins, the permissions, the quota, the Fabric capacity and FUAM, and says how to fix what is missing |
| [`scripts/provision.mjs`](../scripts/provision.mjs) | 1 | Azure and Microsoft Foundry: the resource group, the Foundry account, project and model deployment, the **Azure AI User** role of the person who deploys, then the three Skills and the agent `cu-planner-advisor` |
| [`scripts/deploy-rayfin.mjs`](../scripts/deploy-rayfin.mjs) | 2 | The Fabric app: the workspace, FUAM (looked up where you name it) written into the app as its connector, `rayfin up`, the secrets that tell the functions where the advisor is, the optional Capacity Events reader, and a check of the result |
| [`scripts/deploy.mjs`](../scripts/deploy.mjs) | 1 + 2 | Both steps, in one command |
| [`scripts/deploy-agents.mjs`](../scripts/deploy-agents.mjs) | | Only the Skills and the agent (step 1 runs it) |
| [`scripts/smoke.mjs`](../scripts/smoke.mjs) | | Checks a deployed environment from the outside, with your own sign-ins (step 2 runs it) |
| [`scripts/teardown.mjs`](../scripts/teardown.mjs) | | Removes what the deployment created |

## What the deployment creates

| Where | What | Created by |
|---|---|---|
| Azure | A resource group `rg-<environment>-foundry`, tagged `workload=ai-capacity-planner` and `environment=<environment>`. In it: a Microsoft Foundry account `aif-<environment>-<suffix>` (Microsoft Entra only, no API keys), a project `<environment>-project`, a model deployment named after the model (`gpt-6.1-terra`, GlobalStandard, 600K tokens per minute by default, or what is free when that is less, 200K at least), and the **Azure AI User** role of the person who deploys on the account | Step 1, with [`infra/main.bicep`](../infra/main.bicep) |
| Microsoft Foundry | The three Skills of `agent/skills/` as versioned Skills of the project, and the agent `cu-planner-advisor` on the Microsoft Copilot harness, with those versions pinned. A Skill or an agent whose content did not change is left as it is | Step 1, with [`scripts/deploy-agents.mjs`](../scripts/deploy-agents.mjs) and `azd` |
| Fabric | A workspace `AI Capacity Planner` on your capacity (an existing one is used as it is), and in it the Rayfin app `ai-capacity-planner`: web site, functions, the connector `fuamcore` to FUAM (and `capacitymetrics`, only when you name the model) | Step 2, with the Rayfin CLI (`rayfin up`) |
| The Rayfin app | The secrets `FOUNDRY_PROJECT_ENDPOINT`, `FOUNDRY_AGENT_NAME` and `ALLOWED_MODEL_IDS` (the semantic models the app may read: the list you give with `--allowed-models`, or `*` with `--allow-all-models`); with `--capacity-events-uri`, the five `CAPACITY_EVENTS_*` secrets | Step 2 |
| Microsoft Entra and KQL | Only with `--capacity-events-uri`: the app registration `sp-<environment>-capevents` with a 90-day secret, and its *Viewer* role on the accelerator's KQL database | Step 2 |
| Your computer | `infra/.deployment/<environment>/state.json` (git-ignored), `agent/.deploy/` (the rendered agent project, git-ignored), `packages/frontend/.env.production.local` (git-ignored) and, in `rayfin/rayfin.yml`, the connectors of your tenant | Both steps |

Nothing else is created: no Azure compute, no database, no storage. What each part is and which identity it runs as: [Architecture](architecture.md).

## Prerequisites in depth

### Tools

For the **notebook** none: it installs what it needs in its own session. For a **terminal**:

| Tool | Version | Notes |
|---|---|---|
| [Node.js](https://nodejs.org) | 20.19 or newer 20.x, 22.12 or newer 22.x, or 24 LTS | A newer one works, with a warning. The Rayfin CLI declares these lines, and Vite, which builds the app, needs 20.19 and 22.12; the preflight refuses an older one. On 20, npm warns about packages that ask for 22 |
| [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) | 2.50 or newer | `az login` with the account that has the Azure and Fabric access below; add `--tenant <tenant id>` if you have several |
| [Azure Developer CLI (azd)](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) | 1.37 or newer | Only for the agent. The script installs the extensions it needs (`azure.ai.agents`, `azure.ai.skills`) in a profile of its own (`infra/.deployment/azd`), so your own azd settings are not touched. `--azd-path <executable>` uses one that is not first on the PATH |
| Git | any | To clone the repository |

**Getting a Node.js that the project supports.** `node --version` says which you have; the preflight refuses an older one with these lines:

- **Windows:** the installer for v24 from <https://nodejs.org/en/download>, or `winget install OpenJS.NodeJS.LTS` (the current LTS, which can be newer than 24: that works, with a warning).
- **macOS:** the installer for v24 from <https://nodejs.org/en/download>, or `brew install node@24` (then put `$(brew --prefix node@24)/bin` first on your PATH).
- **Linux:** the binaries for v24 from <https://nodejs.org/en/download>, or [nvm](https://github.com/nvm-sh/nvm) (`nvm install 24`), or the NodeSource packages of your distribution.

Open a new terminal afterwards: an open one keeps the old `PATH`.

The Rayfin CLI is a dependency of the project: the deployment runs `npm ci --ignore-scripts --no-audit --no-fund` at the root of the repository on its first run (a few minutes) and uses that copy. The npm packages come from `registry.npmjs.org`: a firewall has to let it through. If your company reaches npm through a registry or a mirror, configure it for npm (`npm config set registry <url>`, or a `.npmrc` file, or the `NPM_CONFIG_REGISTRY` environment variable): npm replaces the `registry.npmjs.org` host of the packages with the registry you configured, so nothing in the project has to change.

**Install scripts.** `--ignore-scripts` downloads the packages and does not run their install scripts. Five packages of the project have one: `@azure/msal-node-extensions` (it does nothing), `@swc/core`, `esbuild` and `protobufjs` (each checks a file that npm has already put in place, or falls back to another when it is missing) and `keytar`, which fetches a prebuilt binary from `github.com` and, when that fails, builds one with `node-gyp` (Python, a C++ compiler and, on Linux, the libsecret headers); a failure of either fails the whole install. The deployment itself needs none of them: it builds the app, starts the Rayfin CLI and signs it in with a token from your Azure CLI sign-in (`RAYFIN_TOKEN`), which never reaches the sign-in cache of the Rayfin CLI. So no compiler is needed, and **`github.com` is not needed for `keytar`'s binary**.
What needs `keytar` is that sign-in cache: `--rayfin-login` (the sign-in of `rayfin login`), and the sign-in that [the check of the deployed app](#check-a-deployment) reads to open a session on the app (the Azure CLI cannot issue that token). With `--rayfin-login` the deployment installs with `npm ci --ignore-scripts=false` (the install scripts run, even when your npm configuration says `ignore-scripts=true`) and stops before it goes on if `keytar` does not load, saying what to run (`npm rebuild keytar --ignore-scripts=false` in the project folder, which also covers an install that an earlier run made without the scripts); the preflight says the same before step 1 creates anything. Without `keytar`, the check of the app is a warning that says so and what to do. The notebook never uses `--rayfin-login`.

If you use several Azure accounts on one machine, `az account show` has to be the one that owns your subscription: the deployment selects the subscription you give first, and stops with the one command that fixes it (`az account set --subscription <id>`)
when the sign-in is in another tenant, instead of looking at the wrong one. It looks again after each long step, because an `az login` in any terminal changes the tenant of every `az` command.

### Permissions

The preflight (`node scripts/preflight.mjs`; the notebook's `mode = "check"`) names every right that it can test, all at once, before anything is created; the tables say which rights it cannot test, and what finds them. These are the minimum rights of the person who deploys (or of the service principal, see [When device-code sign-in is blocked](#when-device-code-sign-in-is-blocked)), step by step, where each is granted, and the line of the preflight that names it when it is missing (the id in brackets is the one in the code and in the tests). A right that no line can test before the run is said so: the run finds it, and stops with the message of the service that refused.

**Azure, step 1** (resource group, Foundry account, project, model deployment, the role of the person who deploys)

| Minimum right | Granted by, and where | When it is missing |
|---|---|---|
| On the subscription: **Owner**, or **Contributor and User Access Administrator**. The preflight tests these actions: `Microsoft.Resources/deployments/write` on the subscription and, on the subscription or on the resource group when it already exists, `Microsoft.Resources/subscriptions/resourceGroups/write`, `Microsoft.CognitiveServices/accounts/write`, `Microsoft.CognitiveServices/accounts/projects/write`, `Microsoft.CognitiveServices/accounts/deployments/write` and `Microsoft.Authorization/roleAssignments/write`. A custom role also needs the other operations of `Microsoft.Resources/deployments` (Microsoft Learn, *Deploy Bicep files with the Azure CLI*, Required permissions: access to all of them); a custom role has not been tried here. A role on one resource group alone is **not** enough: the template is deployed at the subscription level | An Owner of the subscription: Azure portal, the subscription, Access control (IAM), Add role assignment | `Azure rights` (`azure-rights`) fails with one line for each missing right, so that they are asked for at once. A role that is only eligible in Privileged Identity Management has to be activated first |
| An account that signs in (`az login`) and sees the subscription, which is enabled and in the tenant of the Azure CLI | Whoever owns the subscription | `Azure sign-in` (`login`), `Subscription` (`subscription`) |
| To read your own identity in Microsoft Entra: the deployment gives that identity the Azure AI User role on the Foundry account | Every member of a tenant can | `Microsoft Entra` (`entra`) |

`Azure rights` reads the roles you hold now (`GET .../providers/Microsoft.Authorization/permissions` on the subscription, and on the resource group too when it already exists, so that a role given on the group counts). It does not see deny assignments, Azure Policy, resource locks or the conditions of a role assignment, and any of them can still refuse the deployment. When Azure does not let it list the roles, the line is a **warning** and the rights are found by the deployment itself, which stops at the first one that is missing. With `--what-if` a missing right is a warning too: the preview is checked like the deployment.

**Skills and the agent** (step 1, after the Azure resources)

| Minimum right | Granted by, and where | When it is missing |
|---|---|---|
| **Azure AI User** on the Foundry account. Step 1 assigns it to the person who deploys; for a project you already have (`--foundry-endpoint`), an Owner or User Access Administrator of its account assigns it | The deployment itself (`infra/main.bicep`), or the owner of the account | No line before the run: a role assigned a moment ago takes a few minutes to reach Foundry, and the run waits up to about eight minutes. `node scripts/smoke.mjs` checks it afterwards (`role`) |
| azd 1.37 or newer (a tool, not a right) | | `Azure Developer CLI` (`azd`) |

**Fabric, step 2 and the app** (workspace, the app, its secrets)

| Minimum right | Granted by, and where | When it is missing |
|---|---|---|
| **Capacity contributor** on one running (Active) F2 or larger, trial or P1 or larger capacity, when the deployment creates the workspace on it | A capacity administrator: Fabric admin portal, Capacity settings, the capacity, Contributor permissions | `Fabric capacity` (`fabric`): the capacity is not in the list you can use, or is not active |
| To create the workspace: the tenant setting *Create workspaces*. Or, for a workspace you name (`--workspace-id`): the **Contributor** role or a higher one in it (the Rayfin guide asks for contributor or admin) | A Fabric administrator; or an Admin of the workspace (Manage access) | `Fabric workspace` (`fabric`) for a workspace you name: it only tests that the workspace can be read, not which role you hold. The setting: `Tenant settings` (`tenant-settings`) when a Fabric administrator runs the preflight, otherwise the run itself |
| To create the app, a Fabric data app: the tenant setting *Fabric Apps (preview)*, which the Rayfin guide installed with the project says a Fabric administrator must turn on, and the tenant setting *Users can create Fabric items* | A Fabric administrator (for *Users can create Fabric items*, also a capacity administrator, for one capacity) | `Tenant settings` (`tenant-settings`) reads the second when a Fabric administrator runs the preflight, and says that it does not look at the first; otherwise the run itself finds out |
| Read access to each semantic model that `--allowed-models` lists (the app reads models as the person who deploys) | The owner of the model | `Allowed model` (`allowed-model-N`) |
| The Rayfin CLI, installed by the deployment: no right | | `Rayfin CLI` (`rayfin`) |

The tenant settings, and which path needs which, are in [Tenant settings the deployment and the app need](#tenant-settings-the-deployment-and-the-app-need).

**FUAM** (the planner's default source; you name its workspace with `--fuam-workspace`)

| Minimum right | Granted by, and where | When it is missing |
|---|---|---|
| **Viewer** (or a higher role) on the FUAM workspace. Without a role in it the workspace is not found: `No workspace called "…" is available to this account` | An Admin of the workspace (Manage access) | `FUAM` (`fuam`) fails |
| The **Read** permission on the core model `FUAM_Core_SM`, which a Viewer of the workspace has | The owner of the model (Manage permissions) | `FUAM` (`fuam`) fails: the workspace "has no semantic model called …" that the account can read |
| The **Build** permission on `FUAM_Core_SM`, to read its data (how recent it is). Without it the Power BI REST API answers HTTP 404, the same answer as for a model it does not find (measured with an account that was a Viewer of the FUAM workspace: *Read* gave 404, *Build* gave 200) | The owner of the model (Manage permissions) | `FUAM data` (`fuam-data-N`) is a **warning** that names Build; the deployment itself goes on |
| The tenant setting *Semantic Model Execute Queries REST API* on | A Fabric administrator (Integration settings) | `FUAM data` (`fuam-data-N`), a warning; `Tenant settings` for a Fabric administrator |

The app reads FUAM through its Rayfin connector, as each person who uses it: the connector's guide says its queries need the **Read** and **Build** permissions on the model, so each of them needs both, and a valid data-source credential on the model ([Keep FUAM recent](#keep-fuam-recent)).

**The Capacity Events accelerator reader** (optional: only with `--capacity-events-uri`)

| Minimum right | Granted by, and where | When it is missing |
|---|---|---|
| To create an app registration (the reader) in Microsoft Entra: the tenant setting *Users can register applications* on, or the **Application Developer** role (the Application Administrator and Cloud Application Administrator roles can too) | A tenant administrator: Microsoft Entra, User settings, or Roles and administrators | `Entra app registrations` (`entra-apps`) fails when app registrations cannot be read at all. When they can, it reads the policy of the tenant if Microsoft Graph lets you: a tenant that does not let every user register applications is a warning (your roles are not looked at), and a policy that cannot be read is a warning too: step 2 finds out when it creates the app registration. Nothing is created to find out |
| Administrator of the accelerator's *Capacity Utilization* KQL database: the deployment gives the reader the *Viewer* role on it | An administrator of the database | No line before the run: step 2 stops with the message of the database |

**The notebook**

| Minimum right | Granted by, and where | When it is missing |
|---|---|---|
| Everything above, for the account that signs in (a person with a device code, or a service principal) | As above | The same lines, run by `mode = "check"` |
| A Fabric workspace where you can create a notebook, with outbound access to the addresses the guide lists | A Fabric administrator or the workspace Admin | The first cell that does something tests each address ([Deploy from a Fabric notebook](deploy-from-notebook.md#what-you-need)) |

**The app once it is deployed**

| Who | Needs |
|---|---|
| The app's functions | The person who deploys owns the app, and the functions run as that person: `fabricIq` and `listCapacities` need read access to the semantic models and `Capacity.Read.All` (without it `listCapacities` answers `no-permission` and the app falls back to asking), and the Fabric IQ and Power BI APIs must be open to that person. If a tenant setting blocks them, finding and profiling models fails and the app says why |
| People who use the app | A Fabric account that can open the app, **Read and Build** on FUAM's core model (the Rayfin connector's guide: its queries need both), and read access to the models they plan for |

The deployer's token reaches the Foundry project only: the function sends it to an address of the shape `https://<account>.services.ai.azure.com/api/projects/<project>` and to nothing else.

### Tenant settings the deployment and the app need

These are the Fabric tenant settings that a deployment depends on, by the title and the name that the Fabric admin API gave them (`GET /v1/admin/tenantsettings`, read on 8 December 2026), except the first row, whose title is the Rayfin guide's. A Fabric administrator changes them in the Fabric admin portal, Tenant settings. Which path needs which: **every deployment**, by a person or by a service principal, needs the first three rows (the third only to create the workspace); **the notebook, or a terminal, with a service principal** needs the two rows for service principals as well; the Execute Queries row only makes the `FUAM data` line work. Other rights that the deployment needs are rights on an item (the capacity, a workspace, a model), listed in [Permissions](#permissions); any other tenant setting that blocks the Fabric APIs makes the step that uses them fail with the message of the API.

| Setting (title) | Name in the admin API | What needs it | Needed by | Who can change it | What the preflight does |
|---|---|---|---|---|---|
| Fabric Apps (preview), as the Rayfin guide writes it (the Fabric admin portal may word it differently) | Not read: the name in the admin API was not looked up | Creating the app, a Fabric data app: the Rayfin guide installed with the project says a Fabric administrator must turn it on, for the organization or for security groups, before users can create Rayfin apps | Every deployment | A Fabric administrator | **Not looked at**: the line says so when it reads the settings and finds nothing wrong, and when it cannot read them. Only the run itself tests it, when it creates the app |
| Users can create Fabric items | `FabricGAWorkloads` | Creating the app: a Rayfin app is a Fabric item | Every deployment | A Fabric administrator, for the organization or for security groups; a capacity administrator can turn it on for one capacity | Off for the tenant is a warning (it may be on for the capacity). The run finds out otherwise |
| Create workspaces | `CreateAppWorkspaces` | Creating the workspace of the app, when you give no `--workspace-id` and none of that name exists | Every deployment that creates the workspace | A Fabric administrator | Off is a failure, unless the workspace is there already (a note) |
| Semantic Model Execute Queries REST API (earlier *Dataset Execute Queries REST API*) | `DatasetExecuteQueries` | Reading FUAM's history with the Power BI REST API: the `FUAM data` line, as you. The deployment itself does not need it, and nothing shows that the app does: it reads through its Rayfin connector | The `FUAM data` line | A Fabric administrator (Integration settings) | Off is a warning; not looked at with `--skip-fuam`. `FUAM data` tests it for anyone else |
| Service principals can call Fabric public APIs | `ServicePrincipalAccessPermissionAPIs` | Every call of the deployment to the Fabric APIs, when it signs in as a service principal | The notebook (or a terminal) with a service principal | A Fabric administrator (it can be limited to security groups: the service principal has to be in one) | Off is a failure for a service principal; not looked at for a person |
| Service principals can create workspaces, connections, and deployment pipelines | `ServicePrincipalAccessGlobalAPIs` | Creating the workspace of the app as a service principal | A service principal that creates the workspace | A Fabric administrator | Off is a failure for a service principal that creates the workspace |
| Enforce a strict content security policy for static-hosted Fabric Apps (preview) | `EnforceStrictCspForStaticHostedFabricApps` | **Expected off: this project has not tested the app with it on.** On, Fabric serves the app's web site with a policy that cannot be changed ([below](#strict-content-security-policy-and-authorized-embedding)) | Every user of the app, when on | A Fabric administrator | On is a warning that says what changes |
| Require authorized embedding for Fabric apps (preview) | `ForceEmbeddedOnlyForStaticHostedFabricApps` | **Expected off: this project has not tested the app with it on.** On, the app does not open at its own address ([below](#strict-content-security-policy-and-authorized-embedding)) | Every user of the app, when on | A Fabric administrator | On is a warning that says what changes |
| Users can use the Power BI Model Context Protocol server endpoints (preview) | `PowerBIMCP` | **Not needed.** The app's functions call the Fabric IQ MCP server, which Microsoft Learn says this setting does not control: it controls the Power BI Model Authoring MCP experience | Nothing in this project | A Fabric administrator | Not looked at |

**Who can read them.** Only a Fabric administrator can list the tenant settings (a user's token also needs the scope `Tenant.Read.All`), or a service principal that the tenant lets call the admin APIs. The preflight tries it as you: when it is refused, which is normal for a person who is not a Fabric administrator, the `Tenant settings` line is one **warning** that says so, lists the names above and says what exercises each setting instead: the `Fabric capacity` or `Fabric workspace` line for a service principal's access, the `FUAM data` line for the Execute Queries API, only the run itself for creating the workspace and the app, and nothing before the run for the two switches. A setting that is limited to security groups is a note, never a failure: whether you are in one of the groups is not looked up.

### Strict content security policy and authorized embedding

Two tenant settings for static-hosted Fabric apps, the kind this project deploys (its web site is served by Fabric), are **expected off**: this project has not tested the app with either on. The preflight warns when a Fabric administrator who runs it finds one on.

- **Enforce a strict content security policy for static-hosted Fabric Apps (preview).** When on, for the organization or for security groups, Fabric serves the app's web site with a strict content security policy that **cannot be customised**. It allows Fabric and Power BI addresses and the app's own backend (the AppBackend item endpoints and what they depend on), and it blocks requests to other addresses, content from other sources and WebAssembly. A change to the setting can take up to an hour to apply, so allow that before judging what it did. Microsoft Learn does not publish the policy itself, so it could not be reproduced in a local test. What was checked instead is what the app does that such a policy could block: a static audit of the production build of this release found no font, script, style or image loaded from another host (the interface fonts are served from the app, and the page icon is a file), no WebAssembly, and a web worker that is served from the app. The setting was not turned on in the test tenant, so what the app does under it has not been run.
- **Require authorized embedding for Fabric apps (preview).** From the title of the setting, and not tested here: when on, the app's own hosting address stops opening, and people have to open the app inside Fabric, from its item in the workspace, which is the link that the deployment prints at its end.

If the strict policy is on and the app misbehaves, a Fabric administrator can limit the setting to a scope that leaves the people of this app out, or turn it off (and wait up to an hour).

### When device-code sign-in is blocked

A tenant can block the device-code flow with Conditional Access. Nothing in the deployment needs it except the notebook, and the Azure CLI falls back to it when it cannot open a browser (a remote shell, a container):

- **From a terminal on a computer where a browser can be opened**, `az login` signs in with that browser, which a Conditional Access policy that blocks device codes does not touch. Use [the terminal route](#running-the-deployment).
- **From Azure Cloud Shell (Bash)**, which is already signed in with your account, upload the release zip (**Manage files**, **Upload**), unzip it and run the same commands from the folder it makes. Check `node --version` against [the Node.js floors](#tools) first: the deployment refuses an older one. **Tested** on 8 December 2026 (Cloud Shell in Bash, an ephemeral session on Azure Linux 3.0 with Node.js 24.22.1, the Azure CLI 2.91.0 and azd 1.37.1 that it brings): the preflight refused a Node.js of version 18.20 with the way to get a supported one and passed with the shell's own Node.js 24; a deployment without the accelerator, with an allow-list of two models and `--model gpt-6.1-sol`, took 6 minutes, its smoke check said *No problem found* and its teardown removed the workspace, the resource group (purged) and the app registration. It differs from a terminal in three ways. (1) **The Capacity Events accelerator cannot be connected from Cloud Shell**: its Azure CLI is signed in through a token service that does not issue tokens for the KQL databases (`Audience https://kusto.kusto.windows.net is not a supported MSI token audience`). A run with `--capacity-events-uri` stopped at its last step, after the Foundry project, the workspace, the app and its secrets were made, and its teardown, which needs the same token to drop the reader's role in the database, printed the command that an administrator of the database runs instead (no role had been granted in that run); the preflight now says so before anything is created (the line `KQL database sign-in`). Leave `--capacity-events-uri` out in Cloud Shell, or deploy from another terminal; signing the Azure CLI in again there as the Azure message says (`az logout`, then `az login --scope "https://kusto.kusto.windows.net/.default"`) was not tried. (2) The check of the deployed app itself stays a warning: the app did not accept the sign-in of the Rayfin CLI there (HTTP 401), as the line of the check says. Open the app in Fabric and send the Advisor one message instead. (3) **An ephemeral session loses its files when it ends** (that is what it is, and Cloud Shell offers to download only files kept in a file share), among them `infra/.deployment/<environment>/state.json`: if you will update or remove the deployment later, use a Cloud Shell with a storage account (its home directory is kept), or keep the state elsewhere; a run with no state finds the resource group and the workspace by their names (see [Re-running](#re-running)).
- **From the notebook**, sign in with a service principal instead of a device code: put its client id and its client secret in two Azure Key Vault secrets that the person who runs the notebook can read, and set `sp_client_id_secret`, `sp_client_secret_secret` and `tenant_id` ([parameters](deploy-from-notebook.md#the-parameters)). The cell reads both with `notebookutils`, runs `az login --service-principal --username <client id> --password <secret> --tenant <tenant id>` without showing the command, and asks nobody. It supports a client secret only: not a certificate, not a federated credential. **This notebook path was not tested**: the test tenant's policy keeps the public network access of every new Key Vault off, which a notebook session cannot get through (a vault could be neither filled from a terminal nor read from a notebook), so a vault that the session can reach (public access on, or a private endpoint it can use) is a prerequisite of this path. The same sign-in from a terminal was tested.

A service principal that deploys needs everything in [Permissions](#permissions) as an account, with these differences, found by deploying as one (a terminal, 8 December 2026): the Azure rights on the subscription (Contributor and User Access Administrator); a role on the workspace of the app (**Admin** on a workspace you name with `--workspace-id`; creating the workspace as a principal needs capacity contributor on the capacity and the two tenant settings for service principals in the table above, and was not tried); at least Viewer on the workspace of each allowed model; and, for FUAM, the **Contributor** role on the FUAM workspace. FUAM needs Contributor because step 2 declares FUAM's connector, and Fabric refuses that unless the owner of the app has Build on `FUAM_Core_SM` (`403 ... You do not have Build permission on semantic model ...`). A principal cannot be given Build on a model directly: the Power BI REST API answers `400 API supported only for User or Group principal types`, and Build given to a security group that held the principal had not taken effect six minutes later (a longer wait was not tried). The Contributor role includes Build; without it, deploy with `--skip-fuam`. The `FUAM data` line of the preflight stays a warning for a principal: the Power BI REST API answered `401` for it even with Contributor. It **owns the app**, so the app's functions run as it and the Azure AI User role is assigned to it. Microsoft Learn says that the Fabric IQ MCP server does not support service-principal or application-only authentication, and the app's functions call it as the app owner, so an app owned by a service principal should not be expected to find or inspect semantic models; this has not been checked here.

**The Rayfin CLI as a service principal.** Unless you give `--rayfin-login`, the deployment does not use the Rayfin CLI's own sign-in: it hands the CLI a token that it takes from the Azure CLI (`RAYFIN_TOKEN`, with the tenant in `RAYFIN_TENANT_ID`), so the identity the Azure CLI is signed in as is the one the Rayfin CLI deploys as. That works for a service principal: a deployment as one from a terminal (`az login --service-principal`, then the deployment script with the options of the terminal route) ran end to end, including `rayfin up`, the secrets, the smoke check and the removal with the teardown script (8 December 2026, one tenant). `npx rayfin login --service-principal` signs the Rayfin CLI in as well, but its token has no `Item.Execute.All` permission, so the smoke check's line *The app itself* stays a warning for a principal.

### Capacity and quota

- **A Fabric capacity** F2 or larger, a trial, or P1 or larger, in the **Active** state. Power BI Embedded and Premium Per User capacities cannot host Fabric items. With more than one active capacity, a terminal asks which; to choose without being asked, pass `--capacity-name <name>` or `--capacity-id <guid>`, or name a workspace with `--workspace-id <guid>`.
- **Model quota.** [Model and quota](#model-and-quota) below.

## Running the deployment

### The plan at a glance, and the two ways to run it

Unpack the release zip and open a terminal in the folder it makes. In Windows PowerShell (5.1 or 7):

```powershell
Expand-Archive -Path .\ai-capacity-planner-v1.0.0.zip -DestinationPath .
cd .\ai-capacity-planner-v1.0.0
az login          # add --tenant <tenant id> if you have several
```

On macOS or Linux (bash, zsh):

```sh
unzip ai-capacity-planner-v1.0.0.zip
cd ai-capacity-planner-v1.0.0
az login          # add --tenant <tenant id> if you have several
```

Then, in either shell:

```powershell
node scripts/preflight.mjs  --subscription <subscription-id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"   # reads only; says what to fix, for both steps, looks up the models you allow, and says how recent FUAM's data is (without --fuam-workspace it says where your account can read FUAM_Core_SM)
node scripts/provision.mjs  --subscription <subscription-id>      # step 1: Azure, Microsoft Foundry, the Skills and the agent
node scripts/deploy-rayfin.mjs --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"   # step 2: the Fabric app, created and deployed with rayfin up (--skip-fuam goes without FUAM)
```

`npm run preflight -- --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"`, `npm run provision -- --subscription <id>` and `npm run deploy:rayfin -- --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` do the same, and `node scripts/deploy.mjs --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` (or `npm run deploy -- --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"`) runs both steps in one command.
Each script runs the prerequisite checks of its own half first and stops before creating anything if one fails. Step 2 reads what step 1 recorded in `infra/.deployment/<environment>/state.json`, so it needs no subscription; give it the same `--environment` as step 1.
Add `--what-if` to step 1 to preview the Azure part without creating anything. The commands of this guide and of the README run unchanged in Windows PowerShell 5.1, PowerShell 7, bash and zsh: nothing is chained with `&&`, and a test checks the guides for syntax that only one of those shells reads.

**FUAM has to be named.** `deploy.mjs` and `deploy-rayfin.mjs` stop at once, before any call to Azure or Fabric, when they are given neither `--fuam-workspace` nor `--skip-fuam`: nothing is looked for by itself, so a deployment cannot end up connected to a FUAM you did not choose.
If you do not know where FUAM is, `node scripts/preflight.mjs` says in which workspaces your account can read `FUAM_Core_SM`; it only tells you, it picks nothing. [Keep FUAM recent](#keep-fuam-recent) says what to do about its data.

**The models the app may read have to be named too.** For the same reason, `deploy.mjs` and `deploy-rayfin.mjs` stop at once unless you give exactly one of `--allowed-models <ids>` and `--allow-all-models` ([Which models the app may read](#which-models-the-app-may-read)).

| # | Phase | What happens | Who can do it |
|---|---|---|---|
| 0 | **Get ready** | The tools (terminal only), an Azure subscription you own, a Fabric capacity that is running, FUAM deployed ([prerequisites](../README.md#prerequisites)) | You |
| 1 | **Check** | `node scripts/preflight.mjs --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` reads only (notebook: `mode = "check"`) | Anyone who can sign in |
| 2 | **Provision** | `node scripts/provision.mjs --subscription <id>`: the Foundry account, project and model deployment, the role, the Skills and the agent | Owner of the subscription |
| 3 | **Deploy the app** | `node scripts/deploy-rayfin.mjs --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"`: the workspace, FUAM, `rayfin up`, the secrets, and a check of the result | Can create a workspace and a Rayfin app on the capacity |
| 4 | **Open and verify** | Open the link the script printed; `node scripts/smoke.mjs` checks the deployment again | Anyone with access to the app |

### Options

Every option is checked before anything is created; a wrong value or a combination that cannot work stops the script with one sentence for each problem. Each script refuses an option that belongs to the other step and says which script takes it (`scripts/deploy.mjs` takes all of them).

| Option | Step | What it does |
|---|---|---|
| `--subscription <id>` | 1 (and `deploy.mjs`) | The Azure subscription that will hold the Foundry resources. Step 2 reads it from the state |
| `--environment <name>` | both | Resource name prefix, 3 to 20 lowercase letters or digits (default `cuplanner`). One environment per Fabric workspace; it selects the state |
| `--location <region>` | 1 | Azure region (default `swedencentral`) |
| `--model <name>` | 1 | The model to deploy: `gpt-6.1-terra` (the default: **validated**; retires 26 Oct 2027) or `gpt-6.1-sol` (**validated**; retires 11 Mar 2028). Any other model is refused with this list: to run one, deploy it in your own Foundry project, publish the agent there and use `--foundry-endpoint`. [Model retirement](#model-retirement) says what to do when a model retires. The preview harness refuses some models, see [Change the model](#change-the-model-region-or-capacity) |
| `--model-version <version>` | 1 | The version of the model. Without it the version this project deploys for the model: `2026-10-26` for `gpt-6.1-terra`, `2026-09-29` for `gpt-6.1-sol`. Set it only to deploy another version of a listed model |
| `--model-capacity <n>` | 1 | Quota of the deployment in thousand tokens per minute. Default 600, **lowered to what is free** when that is less (200 at least); a number you give is never lowered ([Model and quota](#model-and-quota)) |
| `--model-deployment <name>` | 1 | The name of the model deployment the agent uses (default: the name of the model) |
| `--resource-group <name>` | 1 | The resource group to create (default `rg-<environment>-foundry`). Teardown deletes all of it, so it must be one only this deployment uses: an existing group that is not tagged as this deployment's is refused |
| `--foundry-name <name>` | 1 | The Foundry account (default `aif-<environment>-<suffix>`). It starts the endpoint address, so it must be unique across Azure |
| `--foundry-project <name>` | 1 | The Foundry project (default `<environment>-project`) |
| `--azd-path <path>` | 1 | The `azd` executable (1.37 or newer), when the one on the PATH is older |
| `--skip-azure`, `--skip-agents` | 1 | Skip the Azure resources, or the Skills and the agent |
| `--what-if` | 1 | Preview the Azure deployment only |
| `--capacity-id <guid>`, `--capacity-name <name>` | 2 | The Fabric capacity on which a new workspace is created, by id or by name (any letter case). Not both |
| `--workspace-id <guid>` | 2 | Deploy into an existing workspace instead of creating one. A rerun reuses the workspace recorded for the environment |
| `--workspace-name <name>` | 2 | The workspace to create or reuse (default `AI Capacity Planner`) |
| `--item-name <name>` | 2 | The name of the Rayfin app item (default `ai-capacity-planner`, or the one recorded) |
| `--fuam-workspace <name or id>` | 2 | **Needed unless `--skip-fuam`.** The workspace that holds FUAM's core semantic model, by its name (any letter case) or its id. The deployment does not look for FUAM by itself, and stops before any call when this is missing. `node scripts/preflight.mjs` says where your account can read `FUAM_Core_SM` |
| `--fuam-model <name or id>` | 2 | FUAM's core semantic model in that workspace, by name or id. Default `FUAM_Core_SM`. Needs `--fuam-workspace` |
| `--skip-fuam` | 2 | Deploy without the connector to FUAM, instead of `--fuam-workspace`. Not with `--fuam-workspace` or `--fuam-model` |
| `--capacity-metrics-workspace-id <guid>`, `--capacity-metrics-model-id <guid>` | 2 | Optional, and **not supported by Microsoft**: the Fabric Capacity Metrics model, to let the planner read it. They go together |
| `--allowed-models <ids>` | 2 | **Needed unless `--allow-all-models`.** The semantic models the app may read: their ids (GUIDs), separated by commas, at most 100. It is the `ALLOWED_MODEL_IDS` secret; the app refuses every other model. Not with `--allow-all-models`. [Which models the app may read](#which-models-the-app-may-read) |
| `--allow-all-models` | 2 | **Needed unless `--allowed-models`.** The app may read every semantic model that the person who deploys can read (the secret is `*`), and says so in a warning. Not with `--allowed-models` |
| `--capacity-events-uri <url>`, `--capacity-events-database <name>`, `--service-principal <name>` | 2 | Connect the Capacity Events accelerator ([below](#connect-the-capacity-events-accelerator)). The database is `Capacity Utilization` unless named; the service principal is `sp-<environment>-capevents` unless named |
| `--foundry-endpoint <url>` | 2 | Use a Foundry project you already have ([below](#use-a-foundry-project-you-already-have)). Step 1 is then not needed |
| `--skip-smoke` | 2 | Do not check the deployed app at the end |
| `--rayfin-login` | 2 | Use your own `rayfin login` session instead of authenticating the Rayfin CLI with your Azure CLI sign-in |
| `--skip-rayfin` | `deploy.mjs` | Run step 1 only |
| `--skip-preflight` | both | Do not run the prerequisite checks first |

`node scripts/deploy.mjs --help`, `node scripts/provision.mjs --help` and `node scripts/deploy-rayfin.mjs --help` print the options of each script.

### What each option accepts

A value is checked when the options are read, before anything is called, and a value that does not fit stops the script with one sentence for it. What the scripts accept:

| Option | Accepts |
|---|---|
| `--subscription` | The id of the Azure subscription, a GUID (az account list -o table shows it); a subscription name is not accepted |
| `--environment` | 3 to 20 lowercase letters or digits |
| `--location` | An Azure region name: 2 to 40 lowercase letters or digits, such as swedencentral or eastus2 |
| `--model` | The name of a model that the scripts list, letters, digits, . _ and - (at most 64) |
| `--model-version` | Letters, digits, . _ and - (at most 32), such as 2026-10-26 |
| `--model-capacity` | A whole number greater than 0 (thousand tokens per minute), at most 6 digits |
| `--model-deployment` | 2 to 64 letters, digits, periods, hyphens and underscores, starting with a letter or digit |
| `--resource-group` | Up to 90 letters, digits, hyphens, underscores, periods and parentheses, not ending with a period |
| `--foundry-name` | 2 to 64 lowercase letters, digits and hyphens, starting and ending with a letter or digit |
| `--foundry-project` | 2 to 64 letters, digits, hyphens and underscores, starting with a letter or digit |
| `--service-principal` | Up to 120 letters, digits, spaces, . _ and -, starting with a letter or digit |
| `--azd-path` | A path of at most 260 characters that holds no double quote, ampersand, pipe, angle bracket, caret, percent sign, exclamation mark, semicolon, backtick or control character |
| `--capacity-id` | A GUID |
| `--workspace-id` | A GUID |
| `--capacity-metrics-workspace-id` | A GUID |
| `--capacity-metrics-model-id` | A GUID |
| `--allowed-models` | Up to 100 semantic model ids (GUIDs), separated by commas |
| `--capacity-name` | A name of at most 256 characters on one line: it goes to the Fabric API as text |
| `--workspace-name` | A name of at most 256 characters on one line: it goes to the Fabric API as text |
| `--fuam-workspace` | A name of at most 256 characters on one line, or a GUID |
| `--fuam-model` | A name of at most 256 characters on one line, or a GUID |
| `--item-name` | 1 to 64 letters, digits, . _ and -, starting with a letter or digit |
| `--foundry-endpoint` | `https://<account>.services.ai.azure.com/api/projects/<project>` |
| `--capacity-events-uri` | `https://<name>.<zone>.kusto.fabric.microsoft.com`, nothing after it |
| `--capacity-events-database` | Up to 128 letters, digits, spaces, . _ and - |

**What reaches a shell.** On Windows the Azure CLI and npm are batch files, which only `cmd.exe` can run, and `cmd.exe` reads a line for more than text (`&`, `|`, `<`, `>`, `^`, quotes, and `%`, which it expands even inside quotes). The scripts therefore start nothing through a shell except `az` and `npm` (Node.js, azd and Git are started directly, and so is everything on Linux and macOS, where no shell is used at all),
and they refuse any argument for those two that holds a double quote, `&`, `|`, `<`, `>`, `^`, `%`, `!`, `;`, a backtick or a control character (a line break included) before anything is started, whichever option or recorded file it came from. Spaces and parentheses are fine: they are quoted. A name that only goes to the Fabric API as text (a workspace or capacity name) may hold punctuation, such as `R&D (prod)`, but not a line break.

The folder of the project is checked the same way on Windows, in every run: `cmd.exe`, which runs the build of the app and the Azure CLI, misreads a path that holds `&`, `^` or `;`, and cannot work from a network path (`\\server\share`, `\\wsl$\...`), so a folder such as `C:\R&D\planner` is refused before anything is created, with the advice to move the project to a local path without them. On Linux and macOS any folder is fine.

### Which models the app may read

The app's functions run as the person who deployed it, so finding, profiling and probing a semantic model works for every person who can open the app on every model **the deployer** can read, not only the ones that person is allowed to see. The deployment therefore asks you, once, which models the app may read, and does not start without an answer. Give exactly one of:

- `--allowed-models <id>,<id>` (**recommended**): the app may read these models only, and refuses every other model with a message that says so. At most 100 ids, each a GUID.
- `--allow-all-models`: the app may read every semantic model the deployer can read. The deployment prints a warning, because every user of the app can then run model inspection, value look-ups and test queries on all of them.

Both together, or neither, stops the script before anything is created, with these two options and where to find an id. In the notebook the parameters are `allowed_model_ids` and `allow_all_models`, and `mode = "check"` and `mode = "deploy"` refuse the same way.

**Finding the id of a model.** Open the model in the Fabric portal: the address contains `/semanticmodels/<id>` (or `/datasets/<id>`, in the older form). Copy that GUID. The GUID after `/groups/` is the workspace, not the model.

**What the check does with a list.** `node scripts/preflight.mjs` and `mode = "check"` look each id up as the app's functions will (the Fabric IQ tool `ResolveFabricItem`, as you), then ask Fabric for the workspace and its capacity, and print one line for each model: its name, its workspace, and the name and state of its capacity. An id that cannot be used is refused with what to do:
*not found, or no access* (Fabric answers the same for a wrong id and for a model you cannot read: the deployer has to be able to open the model, so ask its owner for access or leave it out), *not a semantic model* (the id of a report or of a workspace), *Fabric IQ turned this account away* (HTTP 401 or 403), and *the workspace is not on a Fabric capacity* (the planner sizes Fabric capacities only: leave the model out, or move its workspace to one).
A lookup that could not be made at all (the service did not answer), a capacity this account cannot list, and a paused capacity are warnings, not failures: run the check again, or resume the capacity. With `--allow-all-models` the check prints the same warning as the deployment, and with neither option it says that a deployment will need one.

**Reruns.** The choice is recorded in `infra/.deployment/<environment>/state.json` (`allowedModels`). A rerun that gives neither option reuses it and prints it; a rerun that gives the other option sets the secret again, so you can move from a list to `--allow-all-models` and back.
In a new notebook session or on a new machine nothing is recorded, so give the choice again.

What is still reachable inside a model that is allowed is described in [Architecture](architecture.md#who-runs-what).

### Choosing names and the capacity

Everything is named from `--environment` unless you say otherwise. A name you choose on the first run is **kept on every later run**, and another name for the same environment is refused, because it would build a second set of resources beside the first.

```powershell
# Step 1: your own names for the Azure resources
node scripts/provision.mjs --subscription <id> --environment team --location westeurope --resource-group rg-planner --foundry-name aif-planner-team --foundry-project planner

# Step 2: the capacity, by name, and the name of the workspace that is created on it
node scripts/deploy-rayfin.mjs --environment team --capacity-name "My Capacity" --workspace-name "Capacity Planner (team)" --fuam-workspace "FUAM" --allowed-models "<model id>"
```

To run a second environment, use another `--environment` in both steps **and** another workspace.

### What each phase does

**Step 1, `provision.mjs`.**

1. The prerequisite checks of Azure and the agent: the tools, the sign-in and the subscription, your directory identity, the model quota, and the names you chose (a resource group that exists must be this deployment's own; a Foundry name must be free).
2. `az deployment sub create` of `infra/main.bicep`: the resource group and the Foundry resources. The outputs (the project endpoint, the account and project names, the model deployment) are recorded.
3. [`scripts/deploy-agents.mjs`](../scripts/deploy-agents.mjs): the Skills are registered with `azd ai skill create` or `update`, the agent definition is rendered from [`agent/agent.json`](../agent/agent.json) with the version of each Skill pinned and the model deployment of this project,
   published with `azd deploy`, and compared with what the project then says it runs (harness, model, Skills, tools). The first Foundry calls after the role assignment can be refused for a few minutes: the script waits and tries again, for up to about eight minutes. For a project whose name was used before, the Foundry service answers 404 or 409 for a while: every Foundry call of the step waits for it, about six minutes in all, and then the step stops with one message that says to use another `--environment` name.

**Step 2, `deploy-rayfin.mjs`.**

1. The prerequisite checks of the Fabric side: the sign-in, the capacity (or workspace), the Rayfin CLI, FUAM (the workspace and model you named, found with your account), and the models you allow (each id looked up: [Which models the app may read](#which-models-the-app-may-read)).
2. The workspace: the one you name, the one recorded for the environment, or one found by its name, or created on the capacity. A workspace that the deployment created is remembered as such, so that teardown can tell.
3. FUAM and what the app reads: the workspace you named with `--fuam-workspace` is looked up (by its name, or taken from its id), and in it the model `FUAM_Core_SM` (or the one `--fuam-model` names), with FUAM's refresh pipeline `Load_Capacity_Metrics_E2E`. Nothing is searched for: when no workspace is named the deployment has already stopped. The ids are written into `rayfin/rayfin.yml` as the connector `fuamcore` (and `capacitymetrics`, when you named that model),
   and the ids of FUAM's workspace and pipeline into `packages/frontend/.env.production.local`, which only builds the link of step 2 of the planner to the pipeline.
4. `rayfin up --dry-run`, then `rayfin up --yes`: creates or updates the app (web site, functions, connectors). The hosting URL that Rayfin adds to `rayfin.yml` is taken out again.
5. The secrets, with `rayfin secret set <name> --stdin` (values are never printed): the Foundry project and agent, the models the app may read (`ALLOWED_MODEL_IDS`: your list, or `*`), and what else you asked for.
6. With `--capacity-events-uri`: the reader of the accelerator ([below](#connect-the-capacity-events-accelerator)).
7. [`scripts/smoke.mjs`](../scripts/smoke.mjs): a check of the deployed app. A problem it finds is the script's exit code.

### Use a Foundry project you already have

With `--foundry-endpoint https://<account>.services.ai.azure.com/api/projects/<project>` only the Fabric app is deployed, against that project: step 1 is not needed (`deploy.mjs` leaves it out as well, and says so), and the preflight leaves out the checks of Azure and the agent. Give `--subscription <id>` too: step 1 recorded none to read it from. The agent `cu-planner-advisor` must already be there
([`agent/README.md`](../agent/README.md) shows how to publish it), and the person who deploys needs the **Azure AI User** role on that Foundry account. In the notebook this is the parameter `foundry_endpoint`.

### Connect the Capacity Events accelerator

Optional. It lets the planner read what its test queries cost, a few seconds after they ran, from the *Capacity Utilization* KQL database of the Fabric Platform Monitoring (Capacity Events) accelerator. Without it, test queries are offered only when the Capacity Metrics app is the source
(FUAM keeps daily totals, from which a few queries cannot be read back); the history in step 4 of the planner does not need it.

**With the deployment**: add `--capacity-events-uri https://<name>.<zone>.kusto.fabric.microsoft.com` (the *Query URI* of the database, from its details in Fabric) to step 2, and `--capacity-events-database <name>` if it is not called `Capacity Utilization`. You must be an administrator of the database.
The deployment creates the app registration `sp-<environment>-capevents` (or the name you give with `--service-principal`) with a **90-day** secret, gives it the *Viewer* role on that database only (`.add database ['Capacity Utilization'] viewers (...)`, checked afterwards with `.show database principals`), and sets the five secrets.
It makes the app registration at the start of step 2 and asks the database for it only when its service principal is four minutes old (the rest of step 2 takes longer than that, so there is usually nothing to wait for). The wait matters: a KQL database that is asked for a new principal too early answers `HTTP 400, Request is invalid` and, in a test, kept refusing that principal for more than 20 minutes (a command sent 4 seconds after the creation failed; the first command sent 2.4 minutes after the creation of another app registration was accepted at once). If you see that refusal for an app registration that an earlier run made, delete the app registration in Microsoft Entra and run step 2 again: the new one has an id the database was never asked for (this was tested; how long a refused principal stays refused was not measured beyond 20 minutes).
Run step 2 again before the secret expires: it makes a new one, and the app says when one is about to. The accelerator must be collecting (its Eventstream running) while the test queries run and for a few minutes after: it holds only what happened after it started.

**Whose app registration.** Microsoft Entra allows several app registrations with the same name, and by default any user can register one, so a name does not say who made an app registration, and the one the deployment uses gets a new secret and the *Viewer* role on the database. The deployment therefore records the id of the app registration it made (`capacityEvents.clientId` in `infra/.deployment/<environment>/state.json`, with `created: true`) and finds it again by that id, never by its name; if that app registration is gone, it makes a new one. It makes the account that signs in an owner of the app registration it creates, so that a later run without that record can use it; it adds no other owner and changes no other app registration. With nothing recorded (a new machine, or a new notebook session), an app registration that already has the name is used only when the account that signs in **owns** it (`az ad app owner list`; a service principal that signs in is known by its own object id), and the deployment says `Using the app registration "…" that you own.` When the name is taken by an app registration that you do not own, step 2 stops before it adds a secret to it or gives it a role, and says what to do: give the reader another name with `--service-principal <name>` (or use another `--environment`, which changes the default name), or ask the owner of that app registration to delete it or to make you one of its owners. When you own several with that name, it stops too: delete the ones you do not need, or name the reader.

**Region.** The accelerator's Eventstream receives the operation events of capacities in the region of its own workspace only. For a capacity in another region Fabric answers `Cross-region is not supported for Microsoft.Fabric.CapacityOperationEvents` (seen with a capacity in France Central and an accelerator in West US 3: that source failed, while the Overview source of the same capacity kept running). Put the workspace of the accelerator on a capacity in the **same region** as the capacities it watches, which are the capacities the app serves. One accelerator serves one region: the capacities of another region need an accelerator of their own, and this deployment connects one. When you give `--capacity-events-uri`, the preflight prints the regions of the capacities of the allowed models (the line `Accelerator region`, a warning when there is more than one); it cannot tell which region the accelerator is in from the query address of its database, so the comparison is yours.

**By hand.** (Why not the app's own identity: Rayfin 2.0.0 documents a custom audience for the KQL service, but the deployed platform refuses it with `GenericConnectionCustomAudienceRequiresItemIdentity` unless the app runs as its own identity, which would change who every other server call runs as. Checked 18 Nov 2026.)

1. In Microsoft Entra, register an application (single tenant) and add a client secret. A short life is wise (90 days): when it expires, the step and the advisor say so when they read the cost of test queries, and you set the secret again.
2. Give it the *Viewer* role on that database only, with this command in the database's query editor (you need to be an admin of the database). Wait about four minutes after you created the app registration: a database that is asked for a new principal too early refuses it for a long time (see above).

   ```kql
   .add database ['Capacity Utilization'] viewers ('aadapp=<client id>;<tenant id>') 'AI Capacity Planner capacity events reader'
   ```

3. Set the five secrets: the query address (*Query URI*) and the name of the database, from the database details in Fabric, then the tenant id, the client id and the secret's *value* (not its id):

   ```sh
   echo "https://<name>.<zone>.kusto.fabric.microsoft.com" | npx rayfin secret set CAPACITY_EVENTS_QUERY_URI --stdin
   echo "Capacity Utilization" | npx rayfin secret set CAPACITY_EVENTS_DATABASE --stdin
   echo "<tenant id>" | npx rayfin secret set CAPACITY_EVENTS_TENANT_ID --stdin
   echo "<client id>" | npx rayfin secret set CAPACITY_EVENTS_CLIENT_ID --stdin
   npx rayfin secret set CAPACITY_EVENTS_CLIENT_SECRET
   ```

   The last one asks for the value with a masked prompt, so it stays out of your shell history. Rotate it by running the command again with a new value. The CLI records each secret's name (and description, if you give one) in `rayfin/rayfin.yml`: give `--describe` a plain string, and check afterwards that no value ended up in that file.

The function accepts only a `*.kusto.fabric.microsoft.com` address with nothing after it, because the principal's token is good for every Kusto cluster it can read and must only go to the one you named; the client secret goes only to Microsoft Entra and never comes back to the browser. A deployed function can take a few minutes to see a new secret.

### Running the Rayfin step by hand

Without the script, from a clone and a signed-in Rayfin CLI (`npx rayfin login`):

1. `npm ci` at the root of the repository (a plain one: `rayfin login` keeps its sign-in with `keytar`, whose install script has to run; the deployment scripts install with `--ignore-scripts` and sign the CLI in with your Azure CLI token instead, see [Tools](#tools)).
2. Declare the connectors in `rayfin/rayfin.yml`: find FUAM's core model with `npx rayfin connector search "FUAM"` and add it as `fuamcore`: `npx rayfin connector add --type fabric-semanticmodel --name fuamcore --workspace-id <guid> --item-id <guid>` (the Capacity Metrics model is optional, as `capacitymetrics`). Note that `connector add`
   also rewrites `packages/frontend/src/lib/connectors.ts` from the connectors it finds; the deployment script writes only `rayfin.yml`. The app is wired to both connectors by name, so a connector that is not declared is reported as not connected.
3. For the refresh link of step 2 of the planner, set `VITE_FUAM_WORKSPACE_ID` (the workspace of FUAM) and `VITE_FUAM_REFRESH_PIPELINE_ID` (its `Load_Capacity_Metrics_E2E` pipeline) in `packages/frontend/.env.production.local`: they are not secrets, they only build the link, and without them the app says which pipeline to run instead.
4. `npx rayfin up --workspace-id <workspace guid> --item-name ai-capacity-planner`. `npx rayfin up functions deploy` redeploys only the functions. After adding a connector, run the full `npx rayfin up` (add `--exclude-services staticHosting,functions` to apply only the settings).
5. The secrets: `echo "<project endpoint>" | npx rayfin secret set FOUNDRY_PROJECT_ENDPOINT --stdin`, `echo "cu-planner-advisor" | npx rayfin secret set FOUNDRY_AGENT_NAME --stdin`, and the models the app may read, `echo "<model id>,<model id>" | npx rayfin secret set ALLOWED_MODEL_IDS --stdin` (lower-case ids, or the single character `*` for every model; without this secret the app refuses every model).
6. Give the app owner **Azure AI User** on the Foundry account.

### Re-running

Run the same command again to update. What a rerun does:

| You change | Run | Notes |
|---|---|---|
| The code of the app | `node scripts/deploy-rayfin.mjs --environment <environment> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` | Updates the app item in place; the recorded workspace, item, connectors and secrets are reused. FUAM is named every time (or `--skip-fuam`). The models the app may read are reused when you give neither `--allowed-models` nor `--allow-all-models`; a new choice sets the secret again |
| The agent (instructions, Skills, tool contracts) | `node agent/scripts/build-azure-yaml.mjs` (Node.js 22.18 or newer), then `node scripts/deploy-agents.mjs --environment <environment>` | Only what changed is published ([below](#updating-only-the-agent)) |
| Anything in Azure (the model, the capacity, the region) | `node scripts/provision.mjs --subscription <id> --environment <environment>` with the new option | The names you chose and the capacity that is deployed are kept |
| Everything | `node scripts/deploy.mjs --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` | As for step 2, FUAM is named every time (or `--skip-fuam`), and so are the models the app may read unless the recorded ones are meant |
| The secret of the accelerator reader | Step 2 again, with the same `--capacity-events-uri` | A new secret is made when the recorded one ends within 14 days, or none is recorded |

A run on a **new machine, or in a new notebook session**, has no state: step 1 finds the resource group and the Foundry account by their names (the preflight looks for the model deployment in Azure and keeps its capacity), and step 2 finds the workspace by its name and updates the same app item.
A different subscription for an existing environment is refused: use another `--environment`.

**Which version is deployed.** Every script starts with the line `AI Capacity Planner v1.0.0 (abc1234)`, and so does the summary of the notebook: the version of the project (the `version` of the root `package.json`) and the commit it was made from. The commit is the one that `git archive` wrote into `packages/shared/src/build-info.ts` (the zip of **Code**, **Download ZIP** and the release zip carry it) or, in a clone, the one git reports; when neither knows it, the line has no commit rather than a guess.
Step 2 hands a commit that only git knows to the build of the web site as `APP_COMMIT`. [Check a deployment](#check-a-deployment) asks the deployed app for its version and compares it with this one.

### Updating only the agent

`node scripts/deploy-agents.mjs --environment <environment>` registers the three Skills of [`agent/skills/`](../agent/skills) and publishes the agent `cu-planner-advisor`; step 1 runs it. It takes `--environment <name>`, `--azd-path <executable>` (the `azd` to use, 1.37 or newer; `--azd` is its earlier name) and three switches:

| Switch | What it does |
|---|---|
| `--skip-skills` | Registers no Skill: the versions recorded for the environment, or the default versions the project holds, are pinned |
| `--republish` | Publishes the agent again even when what the project runs is the same. Every publication is a new version of the agent |
| `--render-only` | Writes the azd project (`agent/.deploy/`, git-ignored) and calls nothing: it shows what would be published. It needs the Skill versions that an earlier run recorded |

**Only what changed is published.** A Skill whose files are the ones this machine registered is left alone. With no such record (a new machine, a new notebook session) the script asks the project: it downloads the Skill version that the published agent pins, the default one and the latest, and uses the one that holds the same files, so that a rerun that changes nothing registers no new Skill version. The agent is published again only when its content differs from what the project runs: the instructions, the pinned Skill versions, the tool contracts, the model deployment, the harness; the line it prints says which.
When a download fails or the files differ, the Skill is registered as a new version, as it was before this check existed.

### Where state lives

`infra/.deployment/<environment>/state.json` records what the steps need to find each other: the Azure outputs and the tenant, the Skill versions and the agent that were published, the workspace (and whether the deployment created it), the app item and its address, FUAM's ids,
and the accelerator reader (with whether the deployment made its app registration). It is written with permissions for you only and git ignores it. **It can hold the client secret of the accelerator reader: do not commit, share or attach it.** Keep it if you want to redeploy or tear down later; without it, the scripts find what exists by name, except that an app registration of the accelerator reader is used only when you own it ([whose app registration](#connect-the-capacity-events-accelerator)).

## After the deployment

### Check a deployment

Step 2 ends with `node scripts/smoke.mjs`; run it on its own at any time: `node scripts/smoke.mjs --environment <environment>` (add `--skip-app` to check the cloud resources only). It changes nothing. It checks the resource group and the Foundry account and model deployment, that the person who is signed in has the
Azure AI User role, that the agent in the project is the one in `agent/agent.json` (harness, Skills, tools), the Fabric workspace and app and that its capacity is active, that the web site answers, and that the app has the secrets the functions need (names only; values are never read).
Then it asks the deployed app itself: it opens a session on it, the token exchange the Fabric portal makes for a user, and calls its read-only functions: `capacityEventsStatus`, `buildInfo` (the version, and the commit, of the app that is deployed, against this source: another version or commit is a failure that names both, and an app too old to have the function is a warning),
`allowedModels` (the models the app may read, as the app itself reads its secret: a list, every model, or none because the secret is missing or unusable, which is a warning with what to do) and `agentTurn`, which sends one short message to the advisor. That proves what no other check can: the secrets reached the functions, the app is the version of this source, the owner can call the agent, and the agent answers. A project whose name was used before can answer 404 or 409 for a while: the check waits for it for up to six minutes in all, and then says so.
That last step needs a token that carries the `Item.Execute.All` permission. The Azure CLI cannot issue one (Microsoft Entra answers `AADSTS65002`: the Azure CLI is not pre-authorized for that permission), so sign in once with the Rayfin CLI, `npx rayfin login --tenant <tenant id>`; the smoke test reads that sign-in silently and never opens a browser. Without a sign-in the step is a warning, and so it is when the app refuses the sign-in it finds (the Rayfin CLI holds the sign-in of another account or tenant: `npx rayfin login status` shows which): sign in again with the account that deployed the app.
The sign-in cache of the Rayfin CLI needs `keytar`, which the deployment's install does not build ([Tools](#tools)): when it does not load, the smoke test does not ask the Rayfin CLI for a token, and the step is a warning that says so. Run `npm rebuild keytar --ignore-scripts=false` in the project folder and then `npx rayfin login --tenant <tenant id>`, or open the app in Fabric and send the Advisor one message, which proves the same.

Two things are told apart from failures. The address of the app is behind Azure Front Door, and a new one can take several minutes to start answering: for 15 minutes after a deployment an address that does not answer is a warning. A role assigned a moment ago can take a few minutes to reach Foundry: the advisor is asked again for up to six minutes. A request that does not reach Foundry at all (a dropped connection) is sent up to three times, three seconds apart, before it is a failure, and the failure then names the network error instead of a bare `fetch failed`.

### Open the app

Open the link the script printed, or the app item in its workspace in Fabric ([Opening the app](usage.md#opening-the-app)). The first message to the Advisor can take up to a minute, because the agent loads its three Skills before it answers.

## Operations

### Rotate the secret of the accelerator reader

It expires 90 days after it was made. Run step 2 again with the same options, including `--capacity-events-uri`: when the recorded secret ends within 14 days (or there is none), a new one is added beside the old one and set as `CAPACITY_EVENTS_CLIENT_SECRET`.

### Change the model, region or capacity

`--model-capacity <n>` on step 1 changes the quota of the deployment in place; give the same number on later runs of step 1, or the recorded capacity is kept. A different `--model` (`gpt-6.1-terra` or `gpt-6.1-sol`) adds a new deployment beside the old one and moves the agent to it; the old one keeps its quota until you delete it.
In the notebook the parameters are `model`, `model_version` and `model_capacity`. Another model than the two is refused: the Advisor was evaluated on the validated one, and the scripts do not take what they cannot vouch for. To run another model, deploy it in your own Foundry project, publish the agent there ([agent/README.md](../agent/README.md)) and use `--foundry-endpoint` (the notebook: `foundry_endpoint`).
**The preview Microsoft Copilot harness refuses some models, and only when it runs them**: an agent on `gpt-6.2-sol` or `gpt-6.2-astra` is published without a word, and its first message ends with `400 Unsupported parameter: 'reasoning.effort' is not supported with this model` (both models accept that parameter when called directly, the harness is what fails). A minimal agent on each of `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna`, `gpt-6-astra`, `gpt-5.6-terra` and `gpt-5.5` answered on 23 November 2026. Step 1 now sends the agent one short message after it publishes it, and says so when the harness refuses the model. A different `--location` for an existing environment would build a second set of resources: use another `--environment`.

### Model retirement

A model version is served for a limited time. **`gpt-6.1-terra` (version `2026-10-26`) retires on 26 October 2027** (the date this project holds for it; Microsoft's own schedule is [Model retirement schedule](https://learn.microsoft.com/azure/foundry/openai/concepts/model-retirement-schedule) and [Foundry Models lifecycle and support policy](https://learn.microsoft.com/azure/foundry/openai/concepts/model-retirements)): after that date every call to its deployment answers `410 Gone` and the Advisor stops answering. **`gpt-6.1-sol` (version `2026-09-29`) retires on 11 March 2028.** Both dates are the ones that the Models API of Azure gave for Sweden Central on 8 December 2026 (`GET .../locations/<region>/models`, the field `deprecation.inference`); Microsoft's schedule can change them. The preflight warns from 90 days before the date, and after it.
What to do before then:

1. Read Microsoft's schedule for the replacement the model is given, and which models your region offers (`az cognitiveservices model list --location <region> -o table`).
2. Run the evals of the repository on the new model (`node agent/scripts/eval.mjs`, [agent/README.md](../agent/README.md)) before you rely on it: a model that is not validated here is a model whose answers have not been measured.
3. If the replacement is in the list of the scripts, run step 1 again with `--model <name>`: it deploys the model beside the old one and moves the agent to it, and the old deployment can then be deleted. If it is not, either deploy it in your own Foundry project and use `--foundry-endpoint`, or wait for a release of this project that lists it.
4. `node scripts/smoke.mjs` then asks the agent one question and says whether the harness could run the model.

### Model and quota

| Model | Version | Validated | Retires |
|---|---|---|---|
| `gpt-6.1-terra` (the default) | `2026-10-26` | **Yes**: the 33 evals of [agent/scripts/eval.mjs](../agent/scripts/eval.mjs) passed on it on 8 December 2026 (30 of 33 in the first run, at two conversations at a time; the other three, which had failed on a rate limit and on a check of wording that was too narrow, passed when run again), and the figures below were measured on it | 26 October 2027 ([Model retirement](#model-retirement)) |
| `gpt-6.1-sol` | `2026-09-29` | **Yes**: the 33 evals passed on it on 8 December 2026 (33 of 33, 181 of 181 checks, three conversations at a time; in a first run on a deployment created minutes earlier, 5 conversations got no answer from the model within 150 seconds and passed when run again, so the first conversations after a new deployment can be slow). No check of behavior failed in any run | 11 March 2028 |

The advisor runs on **`gpt-6.1-terra`** (GlobalStandard), or on `gpt-6.1-sol` when you choose it. The Microsoft Copilot harness sends the whole conversation (instructions, three Skills, nine tool schemas and everything said so far) on every round. Measured with the 33 evals of [agent/scripts/eval.mjs](../agent/scripts/eval.mjs) on 8 December 2026, on `gpt-6.1-terra` (158 rounds, two conversations at a time): a round carries about 25,700 input tokens (the median; up to 35,000) and lasts 8 seconds at the median (6 to 16 for half of them),
so a conversation that is running uses about **190,000 tokens a minute** (100,000 to 250,000 for half of the rounds, one in ten above 340,000). A conversation takes 1 to 10 rounds, 136,000 tokens at the median (10,000 to 288,000). `gpt-6.1-sol` answers faster (5 seconds at the median, in 167 rounds), so a running conversation uses more tokens a minute, about **350,000** (one round in ten above 690,000). A long conversation in the portal that profiled a model and planned and ran test queries took 365,000 tokens on `gpt-6.1-terra` (23 November 2026).

| What | Thousand tokens per minute |
|---|---:|
| **Asked for by default** | **600** (room for more than one conversation at the same moment) |
| Least that the deployment takes without a choice of yours (it takes what is free, down to this) | 200 (one conversation at a time) |

**What happens when the deployment has no tokens left for a moment.** The harness does not repeat a call that the model turns away: the response ends as failed with `rate_limit_exceeded`, and the Advisor shows `Model deployment rate limit exceeded. Retry later.` The admin asks again, and the next message starts a new conversation. Measured on 23 November 2026: on 200, five of the heaviest conversations ran one at a time and the four that reached the model were not turned away
(the fifth ended on a network error of the test machine before it started), while two at the same moment were; on 600, four at the same moment were turned away too (four conversations ask for about 960,000 tokens a minute). Measured again on 8 December 2026 with the 33 evals: on 200, two conversations at the same moment were turned away in 2 of 33 cases (`rate_limit_exceeded`) and passed when run alone; `gpt-6.1-sol` on 200, one conversation at a time, answered all 33 scenarios without a rate-limit error (32 passed; the one failure was a network error of the test machine, and that scenario passed 3 of 3 when run again). The deployments of other models answer in more or less time per round, so their need differs: a slow model, such as `gpt-5.5` (about 45 seconds a round), uses far fewer tokens a minute.

Quota costs nothing to hold: tokens are billed as they are used. Check what is free with
`az cognitiveservices usage list --location swedencentral -o table`; the preflight reports it. **When there is not enough**, it says what else can be done, from what it finds: the other model of the list when that one has quota in the region (with `--model`, or `model` in the notebook, and whether it is validated), another region **only when the model has quota there** (it looks at up to four other regions, and says which), and, always, more quota in the Azure portal (*Quotas*).
When the model is exhausted in every region that was looked at, it says that another region does not help, instead of suggesting one.

### Keep FUAM recent

The planner reads FUAM and never refreshes it, so the load it shows is as recent as the last run of FUAM's own pipeline, `Load_Capacity_Metrics_E2E`: the app says how old the newest reading is (up to date within 6 hours, stale after 48). Running that pipeline for these tests (23 November 2026, in one tenant) showed four things to check in yours:

- **Its parameters may be placeholders.** The pipeline loads what the Capacity Metrics app holds, and takes the workspace and the semantic model of that app as the parameters `metric_workspace` and `metric_dataset`. In the FUAM that was tested, both defaults were placeholder ids that name nothing in the tenant, and a run that kept them failed after about a minute with `Capacity Metrics data structure is not compatible or connection to capacity metrics is not possible`. The link in step 2 of the planner opens the pipeline, and a run from there that keeps the defaults fails the same way. Look at the pipeline's *Parameters*: if they are placeholders, set them to the ids of the Capacity Metrics app's workspace and of its semantic model (both are in their addresses in the Fabric portal), or give them when you run it. `metric_days_in_scope` is how many days to load (default 2): load as many as the days since the newest reading. A run of 8 days took 23 minutes on an F32.
- **The capacity must be running.** A run cannot start on a paused capacity (`CapacityNotActive`), so a capacity that is paused is not loaded while it is paused.
- **It can stop before today.** After the run of 8 days, FUAM's newest reading was the last day in the calendar of the Capacity Metrics semantic model, the day of its last successful refresh, although that model held later readings (its refresh of the next day had failed). The cause was not investigated further: when FUAM stays behind after a run, look at the refresh history of that model too.
- **Nothing runs it by itself.** In the tenant tested, `Load_Capacity_Metrics_E2E` and FUAM's main pipeline, `Load_FUAM_Data_E2E`, had no schedule. The planner does not start it (its functions run as the app's owner, so a button would let anyone who opens the app start a job as the owner): add a schedule to `Load_Capacity_Metrics_E2E`, with the parameters above, if you want the load to stay recent.

**What the check tells you.** The preflight (notebook: `mode = "check"`) reads FUAM's newest reading for each capacity the app will serve, which are the capacities of the models you allow (with `--allow-all-models` it reads FUAM's newest reading of any capacity), as you, with the query and the thresholds of the app: up to date within 6 hours, and stale after 48. An older reading is a **warning** with the remedy above, never a failure: the deployment does not need the data, the people who use the app do.
When the data is older than 6 hours the check also reads FUAM's refresh pipeline, as you: how its last runs ended, whether any of its listed runs was started by a schedule, and whether the defaults of its two parameters, `metric_workspace` and `metric_dataset`, are ids that name something you can read (a placeholder is flagged). What each read needs:

- **FUAM's data:** the Power BI REST API runs the query as you, so you need **Build** on `FUAM_Core_SM` (read access alone is not enough) and the tenant setting *Semantic Model Execute Queries REST API* (called *Dataset Execute Queries REST API* in earlier portals; Integration settings of the Fabric admin portal) has to be on. An account that has *Read* on the model without *Build* gets **HTTP 404** from that API, the same answer as for a model it does not find (measured with an account that was a Viewer of the FUAM workspace: *Read* gave 404, *Build* gave 200): the line says so and names Build. Without them the line is a warning that says which, and the deployment goes on.
- **The runs of the pipeline:** read access to it. **Its parameters:** reading the definition needs read and write access, for example the Contributor role in the FUAM workspace. A read that is refused is named in the line, and the age of the data is still reported.

The deployment itself looks FUAM up where you name it, and does not change anything in it.

### The app is unreachable or loading fails with a capacity message

A paused capacity makes the app unreachable (404). Resume it in the Azure portal. In a Microsoft-managed tenant an automation can suspend a capacity every night, so resume it before a demonstration. In the Fabric portal, the link printed at the end of the deployment then opens the app's "Getting started" page with no live address (**Live URL** shows a dash, **Open** is greyed) and no word about the capacity; a page that was already open keeps working until it reads something, then says that FUAM could not be reached and to check that its capacity is running. After the capacity showed Active, the page opened again within two minutes in two tests (by 40 seconds in one and by 1.8 minutes in the other, counted from the reload). The last message of the deployment, and the summary of the notebook, say this too.

### Several environments

Use another `--environment <name>` in both steps and another workspace. Each environment has its own state, resource group, Foundry project, agent and app. Step 2 lists the environments that have recorded state on this machine when you mistype one.

## Remove everything

```powershell
node scripts/teardown.mjs --environment <environment>          # shows what would be deleted
node scripts/teardown.mjs --environment <environment> --yes    # deletes it
```

Teardown deletes the app item in Fabric (and any SQL database or functions item that Rayfin left beside it with the same name), the Azure resource group (and **purges the soft-deleted Foundry account**, which would otherwise hold its name and model quota), and the app registration of the accelerator reader (when the deployment made it, or you own it: [whose app registration](#connect-the-capacity-events-accelerator)), after dropping the *Viewer* role that the deployment gave it on the accelerator's KQL database (an account that is not an administrator of the database is told the command to ask for, and the app registration is deleted all the same), and
it checks each resource against what the deployment recorded first: a resource group that is not tagged `workload=ai-capacity-planner` and `environment=<environment>`, or an app registration that was renamed, is not deleted. An app registration that the deployment did not make (it used one that you own) is deleted only while you still own it: otherwise teardown says that it left it in place, and the Viewer role is dropped all the same. It never deletes your semantic models, FUAM, the accelerator (only that Viewer role is dropped), other workspaces, capacities or the subscription.

| Option | Effect |
|---|---|
| `--yes` | Actually delete (without it nothing is deleted) |
| `--delete-workspace` | Also delete the Fabric workspace, but only one that the deployment created. By default only the app item is deleted, because other items you added to the workspace would be lost with it |
| `--skip-azure`, `--skip-entra`, `--skip-fabric` | Keep the resource group, the app registration (and its Viewer role), or the app in Fabric |
| `--keep-state` | Keep the local state afterwards (it can hold the secret of the accelerator reader) |

When the sign-in has moved to another tenant since the deployment, teardown stops before it deletes anything, with the command that fixes it, because a resource it cannot find would otherwise be taken for one that is already gone.

**Deploy again with another name.** The Microsoft Foundry service can keep the data of a deleted project for hours (in one measurement an agent and three Skills of a project deleted eight hours earlier were still there, although teardown had purged the account). A new project with the same name then shows that old data and answers `404 Project not found`, `404 Subdomain does not map to a resource` or `409 The project workspace identity changed during version creation`, on and off, for a long time. After a removal, deploy again with another `--environment` name (for example `cuplanner2`): the account name is made from the environment name, so a new name is a new account. If the agent step stops with "The Microsoft Foundry service still holds data of an earlier project with this name", use another `--environment` name, or try again later. Nothing is deleted for you.

## Costs

You pay for the **Fabric capacity** (keep it running while people use the app) and for **Foundry model usage** (a conversation with the Advisor takes 130,000 tokens at the median and up to about 370,000, [measured](#model-and-quota)). The Foundry account itself has no fixed cost; the model deployment is billed by the token, and quota is a rate limit, not a spending limit,
so set Azure budgets. Reading FUAM, running test queries and reading the accelerator use capacity too: that is the point of measuring. Nothing else is created.

## Non-interactive deployments

With no terminal (a pipeline, `CI` set) nothing is asked: name the capacity (`--capacity-name`, `--capacity-id`) or the workspace (`--workspace-id`) yourself, or the script stops and lists the options. Sign in to the Azure CLI first (`az login`, or `az login --service-principal ...`).
A service principal needs the Azure rights of a person, and your Fabric tenant has to let service principals use the Fabric APIs; the app is then owned by that service principal, and the Foundry role is assigned to it. [When device-code sign-in is blocked](#when-device-code-sign-in-is-blocked) lists what it needs. A deployment as a service principal, from a terminal, with `--workspace-id`, was run end to end and removed again (8 December 2026, one tenant); creating the workspace as one, and the notebook's Key Vault route, were not tried.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The preflight says the subscription is in another tenant than the default of the Azure CLI | An `az login` moved the default. `az account set --subscription <id>` (the message gives it), or `az login --tenant <tenant id>` |
| The preflight says a Fabric capacity is `Inactive` | Resume it in the Azure portal, then run again |
| The preflight says more than one capacity is active | Pass `--capacity-name <name>`, `--capacity-id <guid>` or `--workspace-id <guid>` (a terminal asks which instead) |
| The deployment stops with `--fuam-workspace is needed`, or the preflight says that the workspace of FUAM is not given | The deployment does not look for FUAM by itself. Run `node scripts/preflight.mjs`: it says in which workspaces your account can read `FUAM_Core_SM`. Then give that workspace with `--fuam-workspace "<name>"`, or use `--skip-fuam` to deploy without FUAM |
| The deployment stops with `The app has to be told which semantic models it may read` | It does not start without a choice: give `--allowed-models <id>,<id>` (the ids of the models the app may read) or `--allow-all-models`, not both. [Which models the app may read](#which-models-the-app-may-read) says where to find an id. In the notebook set `allowed_model_ids` or `allow_all_models = True` |
| The preflight says an allowed model `was not found, or this account cannot read it` | The id is wrong (the GUID after `/groups/` is the workspace, not the model), or the account that deploys cannot open that model: the app reads models as that account. Ask the owner of the model for access, or leave it out |
| The app, or the Advisor, says that the allow-list is not set and refuses every model | The app has no usable `ALLOWED_MODEL_IDS` secret: an older deployment, or a value that holds no id. A secret set a moment ago can take a few minutes to reach the functions. If it persists, run step 2 again with `--allowed-models <ids>` or `--allow-all-models` |
| The preflight says `No workspace called "<name>" is available to this account` | The name does not match a workspace that this account has a role in (any letter case is accepted, but not another spelling), or the account has no role in it. Give the name as the Fabric portal shows it, or the workspace's id (the GUID after `/groups/` in its address) |
| The preflight says the workspace has no semantic model called `FUAM_Core_SM` | The core model has another name, or this account cannot read it. The message lists the workspace's semantic models: give the right one with `--fuam-model <name or id>`, or ask for read access. If the tenant has no FUAM, deploy it first ([fabric-toolbox](https://github.com/microsoft/fabric-toolbox/tree/main/monitoring/fabric-unified-admin-monitoring)) or use `--skip-fuam` |
| The preflight says more than one workspace (or model) has the name | It lists their ids: give the id of the one you mean |
| The preflight says a resource group exists and is not this deployment's | Choose another `--resource-group`: the deployment tags the group it uses, and teardown deletes that whole group |
| The preflight says the Foundry name cannot be used | A Foundry account name must be unique across Azure, and a deleted account holds its name until it is purged: `az cognitiveservices account list-deleted`, then `az cognitiveservices account purge ...`, or choose another `--foundry-name` |
| The preflight says the model quota is too low | The line says what is free, and what else can be done: the other model if it has quota here, another region only if the model has quota there, or more quota in the Azure portal (*Quotas*). Use `--model-capacity <free>` for what is free, `--model gpt-6.1-sol` (notebook: `model`) or `--location <region>` as it says |
| The preflight says `Azure rights` is missing a right (one line for each) | Your roles on the subscription do not allow what the Azure deployment does. Each line names the right and who gives it; the minimum is Owner, or Contributor and User Access Administrator ([Permissions](#permissions)). A role that is only eligible in Privileged Identity Management has to be activated first. The line is a warning, not a failure, when Azure does not let the preflight list your roles: the deployment then finds a missing right by itself, and stops at the first one |
| The Azure deployment fails with an authorization error on the role assignment | Your account lacks the right to assign roles on the subscription: you need Owner, or Contributor with User Access Administrator. The preflight's `Azure rights` line says so before anything is created, unless it could not read your roles, or the refusal comes from a deny assignment, Azure Policy or a lock, which it does not see |
| The preflight says `Tenant settings` could not be read | Normal for a person who is not a Fabric administrator: it is a warning, not a failure. The line lists the settings and what exercises each one instead ([Tenant settings the deployment and the app need](#tenant-settings-the-deployment-and-the-app-need)); a Fabric administrator can read them in the Fabric admin portal, Tenant settings |
| The preflight says a tenant setting is off | The line names it by its title and what depends on it. A Fabric administrator turns it on (Fabric admin portal, Tenant settings), then run again |
| `FUAM data` says the Power BI API does not find the model, or turned the account away (HTTP 404, 401 or 403) | The account needs **Build** on `FUAM_Core_SM`: *Read* alone gets the same 404 as a model that does not exist. The owner of the model gives Build (Manage permissions), and the tenant setting *Semantic Model Execute Queries REST API* has to be on. It is a warning: the deployment goes on |
| Step 1 waits, then stops at the Foundry calls with 401 or 403 | The Azure AI User role assigned a moment ago has not reached Foundry yet (the script waits for up to about eight minutes), or the account that signs in is not the one that was given the role. Run step 1 again |
| The agent step waits, then stops with `The Microsoft Foundry service still holds data of an earlier project with this name` | The environment was deployed and removed before: the Foundry service keeps the data of a deleted project for hours and answers 404 or 409 for a project of the same name. Nothing was deleted. Run again with another `--environment` name (for example `cuplanner2`), or later |
| `azd` is not found or is older than 1.37 | Install or upgrade it (the preflight prints the command), or pass `--azd-path <executable>` |
| `Skill <name> has no resolved immutable version` | A Skill was not registered. Run `node scripts/deploy-agents.mjs --environment <environment>` again (without `--skip-skills`) |
| Step 2 stops with `CapacityNotActive` | The capacity of the workspace is paused. Resume it and run step 2 again |
| Step 2 stops with `An app registration called "…" already exists in this tenant` (or `You own 2 app registrations called "…"`) | The name of the Capacity Events reader (`sp-<environment>-capevents` unless you named it) is taken by an app registration that the deployment did not make and that you do not own, so it is not used: it would get a new secret and the *Viewer* role on the accelerator's database. Nothing was added to it. Name the reader with `--service-principal <name>` (or use another `--environment`, which changes the default name), or ask the owner of that app registration to delete it or to make you one of its owners, then run step 2 again. When you own several that carry the name, delete the ones you do not need, or name the reader |
| The preflight, or the start of a run, says that the path of the project holds `&`, `^` or `;`, or is on a network path | On Windows the build of the app and the Azure CLI run through `cmd.exe`, which misreads those paths. Move the project folder to a local drive, to a path without those characters (for example `C:\src\ai-capacity-planner`), and run again. If you have already deployed from it, copy it with its `infra/.deployment` folder (the state of earlier runs) |
| `npm ci` fails | The npm packages come from `registry.npmjs.org`, or from the registry or mirror that you configured for npm (`npm config set registry <url>`, an `.npmrc` or `NPM_CONFIG_REGISTRY`): allow that address, or deploy from a machine that can reach it. Without `--rayfin-login` the install does not run the install scripts, so it needs nothing else (not `github.com`, no compiler) |
| The preflight, the run or the smoke check says that `keytar` does not load | The sign-in cache of the Rayfin CLI (`--rayfin-login`, `npx rayfin login`, and the sign-in the smoke check reads to open a session on the app) loads `keytar`, and an install without install scripts has no binary for it. Run `npm rebuild keytar --ignore-scripts=false` in the project folder (it needs `github.com`, or Python and a C++ compiler, and on Linux the libsecret library and headers), or leave `--rayfin-login` out; for the smoke check you can instead open the app in Fabric and send the Advisor one message ([Tools](#tools)) |
| `rayfin up` fails | The Rayfin CLI's own message is shown, with the end of its output. Fix the cause and run step 2 again: it continues where it stopped |
| The smoke check warns that the app has not answered | A new address can take several minutes: run `node scripts/smoke.mjs` again. A 404 later means the capacity is paused |
| The smoke check says the advisor answered `not_configured` or `forbidden` | A new secret or role can take a few minutes to reach the functions or Foundry; the check asks again for up to six minutes. If it persists, run step 2 again |
| An `az login` in another terminal broke a run | The scripts stop with the tenant and the command that fixes it. Go back to the right tenant and run the same command again: it continues where it stopped |
| The app says the advisor is not connected to a Foundry agent | `FOUNDRY_PROJECT_ENDPOINT` is not set, or is not the address of a project. Run step 2 again |
| Step 1 of the app says `This app is not connected to the FUAM model` | The app was deployed without FUAM (`--skip-fuam`): the app has no connector for it. Type the numbers by hand (the link in step 1), or run step 2 again with `--fuam-workspace` |
| The planner says FUAM is stale, or FUAM's pipeline fails with `Capacity Metrics data structure is not compatible or connection to capacity metrics is not possible` | Not a fault of the deployment: the pipeline's parameters are placeholders, its capacity is paused, or nothing schedules it. See [Keep FUAM recent](#keep-fuam-recent) |
| The smoke check warns that the app did not accept the sign-in of the Rayfin CLI | `npx rayfin login status` shows another account or tenant than the one that deployed the app. Sign in again with `npx rayfin login --tenant <tenant id>` and run `node scripts/smoke.mjs` |
| The first message to the Advisor takes up to a minute | Expected: the agent loads its three Skills |

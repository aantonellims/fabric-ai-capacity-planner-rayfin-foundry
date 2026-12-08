# Deploy from a Fabric notebook

This is the recommended way to deploy, and **it needs nothing installed on your computer**: a Fabric notebook,
[`deploy/Deploy_AI_Capacity_Planner.ipynb`](../deploy/Deploy_AI_Capacity_Planner.ipynb), that you import into a Fabric workspace, set up in one cell and run with **Run all**.
It installs what it needs in its own session, takes the project from a zip that you uploaded to the notebook (or downloads it from GitHub), signs you in to Azure with a device code, and runs the same
two scripts as the terminal route: `scripts/provision.mjs` (step 1: Azure, Microsoft Foundry, the Skills and the agent) and `scripts/deploy-rayfin.mjs` (step 2: the Fabric app).
It does not re-implement them, so what [deployment.md](deployment.md) says about what each step creates still holds. The idea, and the way it takes the project and updates it by running again,
follow the deployment notebook of FUAM (Fabric Unified Admin Monitoring, in Microsoft's fabric-toolbox). The [README](../README.md#deploy-it-in-your-tenant) shows the five steps;
the [deployment guide](deployment.md) is the reference for the terminal route.

> **Status.** The notebook was run in a Fabric workspace on 23 November 2026, in one tenant: `mode = "check"` (nothing created), then `mode = "deploy"` end to end (a new Foundry account and agent, a new workspace and app, FUAM and the Capacity Events accelerator connected), and the app was opened and used in the Fabric portal. The first deployment
> stopped at the accelerator step (a defect, fixed). After FUAM became an input that you name, it was run again the same day: refused while `fuam_workspace` was blank, then deployed end to end with it filled (the accelerator was not part of that run).
> [What was tested](#what-was-tested) says what ran, what was found, and what was not tried. Run it with `mode = "check"` first, which creates nothing.

## When to use it, and when to use the terminal

| Use the notebook when | Use the terminal when |
|---|---|
| You have a browser and a Fabric workspace, but no machine with Node.js, the Azure CLI and azd, or you do not want to install them. | You have those tools, or can install them, and you deploy often. |
| You want a deployment that can be handed over: one cell of parameters, then Run all. | You run several environments: your clone keeps the state of each. |
| You are happy with the options in the table below. | You need an option the notebook does not have: your own names for the Azure resources and the app item, or a workspace you pick by id. |
| | You will want to remove the deployment, or update only the agent, later: both read the state that the first run recorded, and a notebook session does not keep it ([Update and remove](#update-and-remove)). |

## What you need

- **A Fabric workspace on a capacity**, where you can create a notebook. The notebook uses the Python runtime, not Spark, and needs no lakehouse. Use a standard session: Microsoft notes that reading and writing a relative path,
  which is how the uploaded zip is named, does not work in a high concurrency session.
- **FUAM** (Fabric Unified Admin Monitoring) deployed in the tenant, with its pipelines run: the planner reads the capacity's load from its core semantic model `FUAM_Core_SM`, and the account that signs in needs the Viewer role on its workspace and Build on the model
  ([Prerequisites](../README.md#prerequisites), [Permissions](deployment.md#permissions)). **You name the workspace that holds it** in `fuam_workspace` (and the model in `fuam_model` when it is not called `FUAM_Core_SM`): the deployment does not look for FUAM by itself, and `mode = "deploy"` does not start while the workspace
  is blank. Without FUAM, set `skip_fuam = True` instead.
- **Permissions of the person who signs in**, the same as for the terminal route: Owner of the Azure subscription (or Contributor with User Access Administrator, because the deployment assigns a role), and an active Fabric
  capacity on which they can create a workspace and a Rayfin app. To connect the optional Capacity Events accelerator: administrator of its KQL database and permission to create a Microsoft Entra app registration.
  See [Permissions](deployment.md#permissions) and [Capacity and quota](deployment.md#capacity-and-quota). The person who signs in **owns the app**, and the app's functions call the Foundry agent as its owner.
- **Outbound internet access from the notebook session.** If your tenant restricts outbound traffic from workspaces (outbound access protection, managed private endpoints),
  allow these addresses: `api.github.com` and `codeload.github.com` (the project, only when it is downloaded and not uploaded as a zip), `nodejs.org` (Node.js), `pypi.org` and `files.pythonhosted.org` (the Azure CLI, installed with pip),
  `azuresdkartifacts.z5.web.core.windows.net` (azd), `registry.npmjs.org` (the npm packages of the Rayfin app, which the deployment installs: npm replaces that host with the registry or mirror that a person configured, with `npm config set registry <url>` or an `.npmrc`, so a company mirror works too), `login.microsoftonline.com`,
  `management.azure.com`, `graph.microsoft.com`, `api.fabric.microsoft.com`, `api.powerbi.com` (how recent FUAM's data is) and `ai.azure.com` (Microsoft), and the Foundry endpoint that the deployment creates. The first cell that does something tests
  each address and names those it cannot reach.
- **The project.** For a public repository nothing: the notebook downloads it. For a private one (this repository is private for now), the zip that GitHub makes of it (**Code**, **Download ZIP**, which needs read access to the
  repository), uploaded to the Resources of the notebook (up to 100 MB a file; the project is a few MB). A GitHub token kept in an Azure Key Vault secret is the other way ([Security](#security)).
- **Model quota** in the region: about 600 (thousand tokens per minute) of `gpt-6.1-terra` GlobalStandard, 200 at least. The check says how much is free ([Model and quota](deployment.md#model-and-quota)).

## Steps

1. **Check what you need** ([above](#what-you-need)).
2. **Get the notebook and the project.** On the GitHub page of the repository choose **Code**, **Download ZIP**, keep the zip, and unzip a copy to take `deploy/Deploy_AI_Capacity_Planner.ipynb` out of it (or download that
   file alone with **Raw**; it is the same file). In Fabric, open a workspace that is on a capacity, choose **Import**, **Notebook**, **From this computer**, and select the file. It opens as a Python notebook. In the
   left pane choose **Resources**, then **Built-in**, and **Upload** the zip (do not unzip it). A public repository needs no zip. A zip in a lakehouse also works: add that lakehouse to the notebook as its default one and give the path
   `/lakehouse/default/Files/<name>.zip`.
3. **Set the parameters.** Edit the second cell, the one with the parameters ([the table below](#the-parameters)). The first time, leave `mode = "check"` and fill in `subscription_id`, and for a private repository
   `source_zip = "builtin/<the name of the zip>"`. Leave `fuam_workspace` blank if you do not know where FUAM is: the check then lists the workspaces in which your account can read `FUAM_Core_SM`, and you put the one you mean in `fuam_workspace`
   before you deploy (the check does not choose one for you, and `mode = "deploy"` refuses to start without it, unless `skip_fuam = True`). Also set `allowed_model_ids` to the ids of the semantic models the app may read (or `allow_all_models = True`: [what that means](deployment.md#which-models-the-app-may-read)):
   both modes refuse to start without one of them.
4. **Select Run all.** The notebook checks the parameters, tests the network, unpacks the project, installs the tools it lacks (a few minutes the first time, mostly the Azure CLI),
   and then asks you to sign in: a box with an address and a code appears in the output. Open the address in a browser, enter the code and sign in with the account described above.
   The code is valid for about 15 minutes, and the cell waits. The check prints the same list as `node scripts/preflight.mjs`, then a preview of the Azure part; each line that fails says how to fix it, and nothing is
   created in this mode. When the check is clean, set `mode = "deploy"` and select **Run all** again. It runs the checks of both steps, then step 1 (Azure, the Skills and the agent), then step 2 (the Fabric app), and shows
   the output of the scripts as it comes. Keep the tab open; plan for 15 to 25 minutes (an estimate from the steps involved, not yet measured for this project). If a step fails, the notebook stops there with that script's own message;
   fix the cause and run again, which continues where it stopped.
5. **Read the summary and open the app.** The last cell gives the address of the app, the workspace, what the app is connected to (the Foundry project, FUAM, and the accelerator when you named it), and what the deployment script printed at its end.
   Each person who uses the app needs read access to FUAM's core semantic model (Read and Build, the permissions that the Rayfin connector's queries need) and to the models they plan for. The first message to the Advisor can take up to a minute: the agent loads its Skills.

## The parameters

| Parameter | Default | What it is | Passed to the scripts as |
|---|---|---|---|
| `mode` | `"check"` | `"check"`, `"deploy"`, `"update-agents"` or `"selftest"`. See [the modes](#the-modes). | |
| `subscription_id` | blank | The Azure subscription that will hold the Foundry resources. Needed by `deploy`; `check` skips the preview of the Azure part without it. | `--subscription` |
| `source_zip` | blank | Where the project comes from. Blank means the GitHub download of `repo` at `ref`, which works only for a copy of the repository that is public. The zip of the release, `ai-capacity-planner-v1.0.0.zip`, that you uploaded to the Resources of the notebook is `"builtin/ai-capacity-planner-v1.0.0.zip"`; a zip in the default lakehouse of the notebook is `"/lakehouse/default/Files/<name>.zip"`; an `https` address also works. A zip is told apart from another version by its content, so running again with the same zip keeps the unpacked project. No GitHub token is involved. | |
| `repo` | the project's repository | `owner/name` of the repository to download when `source_zip` is blank. A fork can be used. | |
| `ref` | `"v1.0.0"` | A branch, a tag or a commit, for the GitHub download. The default is the constant `DEFAULT_REF` of the parameters cell: the tag of the release. A new commit replaces the downloaded project in the session and keeps its deployment state. | |
| `github_token_secret` | blank | The Azure Key Vault secret URL of a GitHub token, for a private repository that you download instead of uploading its zip, such as `https://<vault>.vault.azure.net/secrets/<name>`. Blank means an anonymous download. | |
| `environment` | `"cuplanner"` | 3 to 20 lowercase letters or digits. Every name the deployment creates starts from it, and it selects the state. | `--environment` |
| `location` | `"swedencentral"` | The Azure region of the Foundry resources. | `--location` |
| `model` | `"gpt-6.1-terra"` | The model of the Foundry deployment: `"gpt-6.1-terra"` (**validated**, the default; retires 26 October 2027) or `"gpt-6.1-sol"` (**validated**; retires 11 March 2028). Any other model is refused, with this list. [Model and quota](deployment.md#model-and-quota), [Model retirement](deployment.md#model-retirement). | `--model` |
| `model_version` | blank | The version of that model. Blank means the version this project deploys for it (`2026-10-26` for `gpt-6.1-terra`, `2026-09-29` for `gpt-6.1-sol`); set it only to deploy another version of the model. | `--model-version` |
| `model_capacity` | blank | Thousand tokens per minute of the model deployment. Blank means 600, or what is free when that is less (200 at least; the check says what is free), and a number sets it exactly and is never lowered. [Model and quota](deployment.md#model-and-quota). | `--model-capacity` |
| `fabric_capacity_name` | blank | The Fabric capacity on which the workspace is created. Blank means the only active capacity you can use; with several, the run stops and lists them, and you set this. | `--capacity-name` |
| `workspace_name` | blank | The Fabric workspace that the app is deployed into. Blank means `AI Capacity Planner`. A workspace of that name that exists is **used as it is** (the app item is added to it or, when one of that name is there already, updated), so give another name for a second environment, or whenever that name is already taken in your tenant. | `--workspace-name` |
| `fuam_workspace` | blank | **Needed for `mode = "deploy"`, unless `skip_fuam`.** The workspace that holds FUAM's core semantic model, by its name (any letter case) or its id. The deployment does not look for FUAM by itself: with `deploy`, the notebook stops when it checks the parameters, before anything is done, while this is blank. With `check` it may be blank, and the check lists where your account can read `FUAM_Core_SM`. | `--fuam-workspace` |
| `fuam_model` | `"FUAM_Core_SM"` | FUAM's core semantic model in that workspace, by name or id. Blank means `FUAM_Core_SM`. It is passed only with `fuam_workspace`. | `--fuam-model` |
| `skip_fuam` | `False` | `True` deploys without the connector to FUAM, instead of `fuam_workspace`: the app then reads the Capacity Metrics model (when you connect it) or takes the numbers by hand. It cannot be combined with `fuam_workspace`. | `--skip-fuam` |
| `capacity_metrics_workspace_id`, `capacity_metrics_model_id` | blank | Optional, and **not supported by Microsoft**: the Fabric Capacity Metrics semantic model, to let the planner read it ([Limits](usage.md#limits)). They go together. | `--capacity-metrics-workspace-id`, `--capacity-metrics-model-id` |
| `capacity_events_uri` | blank | Optional: the query address of the *Capacity Utilization* KQL database of the Capacity Events accelerator (`https://<name>.<zone>.kusto.fabric.microsoft.com`). It lets the planner read the cost of its test queries. The deployment makes a service principal that can only read that database and sets the five `CAPACITY_EVENTS_*` secrets; you must be an administrator of the database. | `--capacity-events-uri` |
| `capacity_events_database` | blank | The KQL database of the accelerator. Blank means `Capacity Utilization`. Needs `capacity_events_uri`. | `--capacity-events-database` |
| `allowed_model_ids` | blank | **Needed for `mode = "check"` and `mode = "deploy"`, unless `allow_all_models`.** The semantic models the app may read: their ids, separated by commas, at most 100. Open a model in Fabric: its id is the GUID after `/semanticmodels/` (or `/datasets/`) in the address; the GUID after `/groups/` is the workspace. The app refuses every other model. The check looks each id up and prints its name, workspace and capacity ([Which models the app may read](deployment.md#which-models-the-app-may-read)). | `--allowed-models` |
| `allow_all_models` | `False` | `True` instead of `allowed_model_ids`: the app may read every semantic model that you, the person who deploys, can read, and every user of the app can then run model inspection, value look-ups and test queries on all of them, as you. Not with `allowed_model_ids`. | `--allow-all-models` |
| `foundry_endpoint` | blank | To use a Foundry project you already have, `https://<account>.services.ai.azure.com/api/projects/<project>`, whose agent you deployed yourself ([agent/README.md](../agent/README.md)): only the Fabric app is deployed, step 1 is left out, and the person who deploys needs the Azure AI User role on that project. | `--foundry-endpoint` |
| `tenant_id` | blank | The tenant to sign in to. Blank means the tenant of the account that signs in. | `az login --tenant` |
| `sp_client_id_secret`, `sp_client_secret_secret` | blank | Advanced. Key Vault secret URLs that hold the client id and the client secret of a service principal. With both and `tenant_id`, the notebook signs in with it and asks nobody ([Signing in without a device code](#signing-in-without-a-device-code)). | |

A parameter that is blank leaves its option out, so the default of the script applies. Names that the terminal route lets you choose (the resource group, the Foundry account and project, the model deployment,
the service principal and the app item) are not parameters: the notebook uses the defaults of [deployment.md](deployment.md#options).

When the notebook is run by a pipeline, a schedule or the job API, Fabric overrides these values by name, because the second cell is tagged as the parameters cell.

## The modes

| `mode` | What it does | Creates something |
|---|---|---|
| `check` | Runs `node scripts/preflight.mjs` (the prerequisite checks of both steps, FUAM included: with `fuam_workspace` blank it fails and says where your account can read `FUAM_Core_SM`; a look-up of every model in `allowed_model_ids`; and how recent FUAM's data is for the capacities of those models, a warning when it is old: [Keep FUAM recent](deployment.md#keep-fuam-recent)) and `node scripts/provision.mjs --what-if` (a preview of the Azure part). Needs `allowed_model_ids` or `allow_all_models = True`, like `deploy`. Ends with an error when either finds a problem, so that the failure is visible. | No |
| `deploy` | Runs the preflight, then step 1, then step 2, with the parameters. Stops at the first step that fails. With `foundry_endpoint`, step 1 is left out. It does not start while `fuam_workspace` is blank, unless `skip_fuam = True`, and while neither `allowed_model_ids` nor `allow_all_models = True` is set: the notebook stops when it checks the parameters, before anything is done. | Yes |
| `update-agents` | Runs `node scripts/deploy-agents.mjs`: only the Foundry Skills and the agent. It needs the state of a deployment made in the same session, and says so when there is none. | Yes |
| `selftest` | Needs no sign-in. Installs the tools, downloads the project, starts every script with `--help`, starts a device-code sign-in only to see that a code is issued, and shows a report: the runtime, the versions, what was found and the seconds each step took. The way the run ends is the verdict: a pass ends the run normally (a pipeline is given the report as the exit value of the notebook, `notebookutils.notebook.exit`), and a problem ends it with an error whose message is the report, so a job fails. | No |

## What the notebook does, in order

1. **Parameters and session.** Checks every parameter (a wrong one stops the run before anything is done), keeps the Azure CLI's sign-in in a temporary folder of the session, prints the runtime
   (Python, CPU, memory, disk) and tests the addresses listed above.
2. **The project.** Takes the zip from `source_zip` (a zip uploaded to the Resources of the notebook, a file of a lakehouse, or an address), or, when that is blank, downloads the repository at `ref` as a zip
   through the GitHub API, like FUAM's notebook, and unpacks it to a folder of the session. The GitHub token, if there is one, is read with `notebookutils` and sent to `api.github.com` only. A zip is known by the
   commit in the name of its folder (GitHub's API) or, for the zip of **Download ZIP** whose folder is named after the branch, by a hash of its content: the same version again keeps the folder, its deployment state
   and its installed dependencies. The notebook does not run `npm ci`: `scripts/deploy-rayfin.mjs` installs the app's dependencies itself, on the first run, with `npm ci --ignore-scripts` (the install scripts of the packages are not run, so the session needs neither `github.com` for `keytar`'s binary nor a compiler: [Tools](deployment.md#tools) says which packages have them and why they are skipped). The notebook never uses `--rayfin-login`: its Azure CLI sign-in is what signs the Rayfin CLI in.
3. **The tools.** Uses a Node.js of line 20 (20.19 or newer), 22 (22.12 or newer) or 24, an Azure CLI of 2.50 or newer and an azd of 1.37 or newer when the session has them. Otherwise it installs them in a folder of the session, without
   administrator rights: Node.js from the portable archive of nodejs.org (its SHA-256 checked against nodejs.org's list), the Azure CLI 2.94.1 with pip into a virtual environment of its own, and azd 1.40.1 from the
   archive of that release (the one `https://aka.ms/install-azd.sh --version 1.40.1` also installs), its SHA-256 checked. Those two versions are the ones the deployment was validated with, and are set in one place of the notebook (`AZ_PIN`, `AZD_PIN`). A rerun in the same session reuses them.
4. **Sign in.** `az login --use-device-code`, with the code shown in a box. Then `az account set` for the subscription. azd has no sign-in of its own: `scripts/deploy-agents.mjs` configures it, in a profile inside
   the project folder, to use the Azure CLI account, so your own azd settings are not touched.
5. **The mode.** Runs the scripts of [the table above](#the-modes), with their output shown line by line as it arrives. A token that a tool might print is hidden.
6. **Summary.** The address of the app, the workspace, the Azure resource group and the Foundry project, what the app reads (FUAM, the accelerator), where the state is kept, and how to update and remove.

## Update and remove

**Update.** Run the notebook again with the same parameters and `mode = "deploy"`. Every step of the scripts is safe to run again, and an update is a rerun, as in [Re-running](deployment.md#re-running).
Set `ref` to the branch, tag or commit you want. In the same session, a rerun keeps the downloaded project and its state when the commit is the same, and carries the state over when it is another.
In a new session nothing is kept: step 1 then finds what exists by its name (the preflight looks for the model deployment in Azure and keeps its capacity), and step 2 uses the workspace of that name and updates
the same app item with `rayfin up`. `mode = "update-agents"` changes only the Foundry Skills and the agent (an agent whose content did not change is not published again) and works only in the session that deployed.

**Remove.** The notebook never removes anything. To remove a deployment, run this in a new cell of the same notebook, in the session that deployed, with the environment you used:

```python
remove_deployment("cuplanner")
```

It runs the command `node scripts/teardown.mjs --environment <environment> --yes`, which [Remove everything](deployment.md#remove-everything) describes (without `--yes` it only prints what it would delete; `remove_deployment("<environment>", delete_workspace=True)` adds `--delete-workspace`, which also deletes the Fabric workspace, but only one
that the deployment itself created, so a workspace that a rerun found by its name is kept). It prints what the script prints and shows no value afterwards. It reads the state file, so it works only while the session that deployed is still alive: a session ends after about 20 minutes
without a cell running, so remove a deployment that you only wanted to try in the same sitting. After that, remove it from a terminal, or by hand: the resource group `rg-<environment>-foundry` (and purge the soft-deleted Foundry
account: `az cognitiveservices account list-deleted` shows it, then `az cognitiveservices account purge --name <account> --resource-group rg-<environment>-foundry --location <location>`), the Rayfin app item in the Fabric workspace
(or the whole workspace, when the deployment created it for the app), and, when you connected the accelerator, the Entra app registration `sp-<environment>-capevents` together with its *Viewer* role on the accelerator's KQL database (a KQL database administrator runs `.drop database ['Capacity Utilization'] viewers ('aadapp=<application id>;<tenant id>')`; the teardown script does both).

**Deploy again after a removal.** The Foundry service can keep the data of a deleted project for hours, and a new project with the same name then answers 404 or 409 (the agent step waits about six minutes and stops with a message that says so). Set `environment` to another value (for example `cuplanner2`) for the new deployment.

## Signing in without a device code

A tenant that blocks the device-code flow, or a run that nobody attends, can sign in with a service principal. Put its client id and its client secret in two Azure Key Vault secrets that the person who runs the notebook
can read, and set `sp_client_id_secret`, `sp_client_secret_secret` and `tenant_id` to their addresses and the tenant. The notebook then runs `az login --service-principal`, without showing the command, and asks nobody. It supports a client secret only: not a certificate, not a federated credential. The
service principal needs the same Azure rights as a person, and your Fabric tenant has to let service principals use the Fabric APIs. The app is owned by the identity that deploys it, so it would be owned by the service principal.
[When device-code sign-in is blocked](deployment.md#when-device-code-sign-in-is-blocked) lists everything the service principal needs (found by deploying as one from a terminal), and the other ways out: the terminal route, whose `az login` signs in with a browser, and Azure Cloud Shell. It also says why an app owned by a service principal should not be expected to find or inspect semantic models (Microsoft Learn: the Fabric IQ MCP server does not support service-principal authentication; not checked here).
**This notebook path was not tested.** The same sign-in from a terminal (`az login --service-principal`, then the deployment and its removal) was. What stopped the notebook path in the test tenant: its policy keeps the public network access of every new Key Vault disabled (it cannot be turned on, and a secret could not even be written from outside), and a notebook session reaches a Key Vault over the public network. So a vault that your session can reach, with public access on or a private endpoint that the session can use, is a prerequisite of this path.

## Security

- **Tokens and secrets are not printed.** The notebook shows no token, and hides the shape of a token (a JSON web token, a `Bearer` value) in the output of every command it runs. A Key Vault address is shown as the name of its
  secret; the value is read, used and dropped. The command that signs in with a service principal is not shown.
- **The device code** lets whoever enters it sign in as themselves to the session that asked for it: enter it only for yourself, and only for a code that the notebook printed to you.
- **State stays in the session.** The deployment state, `infra/.deployment/<environment>/state.json`, can hold the client secret of the Capacity Events reader (only when you connected the accelerator), and the Azure CLI's sign-in cache
  holds refresh tokens. Both live in a temporary folder of the session, and are gone when it ends. The notebook never prints the state file; its summary reads only the fields that are safe to show. The secrets the app needs are kept as
  Rayfin secrets by step 2, as in the terminal route. Anyone who can open the session while it runs, or run code in the notebook, has what it has: keep the workspace to the people who may deploy.
- **The zip of a private repository** holds no secret of its own, but it is the code of the project: upload it only to a workspace whose members may read it, and delete it from the Resources when the deployment is done. It needs no
  GitHub token, which is why it is the way to start with.
- **A GitHub token for a private fork** is a secret too. Keep it in Azure Key Vault, with the least access that works (a fine-grained token that can only read this repository), and give the secret's address in `github_token_secret`. It
  is read with `notebookutils.credentials.getSecret`, held in memory, and sent only to `api.github.com`; `source_zip` never receives it.
- **Downloads are checked where a check exists:** Node.js against the SHA-256 list of nodejs.org, and azd against the SHA-256 of its release (the notebook holds the digest of the version it pins, which is the one GitHub lists for that asset). The Azure CLI comes from PyPI at its pinned version over HTTPS, and pip does not check it against a hash that the notebook holds.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The first cell lists addresses as "NOT reachable" | The workspace cannot open outbound connections. Allow the addresses in [What you need](#what-you-need), or deploy from a terminal. |
| `GitHub does not have ... or the repository is private` | The repository is private or `repo` and `ref` are wrong. For a private repository, upload its zip to the Resources of the notebook and set `source_zip = "builtin/<name>.zip"` (no token needed), or set `github_token_secret` to a Key Vault secret that holds a token that can read it. |
| `GitHub refused the download` | The limit on anonymous downloads from your network is used up. Upload the zip and set `source_zip`, or set `github_token_secret`; a token raises the limit. |
| `source_zip is not a zip that this session can see` | The path does not name a file. A zip uploaded to the Resources is `builtin/<name>.zip`, with the name exactly as the Resources pane shows it; a zip in a lakehouse is `/lakehouse/default/Files/<name>.zip`, and the lakehouse has to be the default one of the notebook (restart the session after pinning it). A high concurrency session cannot read a relative path: use a standard session. |
| `Key Vault secrets can be read only inside a Fabric notebook` | The notebook ran outside Fabric. `github_token_secret` and the service principal secrets need `notebookutils`. |
| The cell stops when it reads a Key Vault secret, although the address is right and you can read the secret in the Azure portal | A notebook session reaches a Key Vault over the public network. A vault whose public network access is disabled (some tenants make every new vault so with an Azure Policy) cannot be read from it: use a vault with public access on, a private endpoint that the session can use, or deploy from a terminal. (Not seen from a notebook: from a terminal, such a vault answers `ForbiddenByConnection`.) |
| The cell stops with "The device code was not used to finish the sign-in within 15 minutes", or `az login` stopped | Nobody finished the sign-in in time. Run the sign-in cell again (or select **Run all**), open the address, enter the code at once and complete every prompt that follows: when your account needs a multi-factor, passkey or Windows Hello prompt, it opens on the computer where you opened the page, and the sign-in waits for you there. |
| The sign-in is refused by a policy | Your tenant may block the device-code flow for this account. Use [the service principal sign-in](#signing-in-without-a-device-code), or deploy from a terminal or from Azure Cloud Shell ([When device-code sign-in is blocked](deployment.md#when-device-code-sign-in-is-blocked)). |
| `nodejs.org` is not reachable | Allow `nodejs.org`, or start the session from an environment that already has Node.js 20.19+, 22.12+ or 24 (the notebook uses it when it is there). |
| `pip install azure-cli` fails | Look at the end of the output it shows. A blocked `pypi.org` or `files.pythonhosted.org` is the usual cause; a package index mirror set in the environment is the next. Then run again: it continues from the folder it made. |
| The Azure CLI is installed but "too old" or "not working" | Remove the folder the cell names (or stop the session so that it starts empty) and run again. |
| `npm ci` fails, or the Rayfin step cannot download packages | The npm packages of the Rayfin app come from `registry.npmjs.org`, or from the registry or mirror that you configured (npm replaces that host with it: `npm config set registry <url>` or an `.npmrc`). Allow the address from the session, or deploy from a machine that can reach it. The install does not run install scripts, so `github.com` is not needed for it. |
| `No space left on device`, or the session runs out of memory during `npm ci` or the Rayfin build | The session's disk or memory is too small. The first cell prints the free disk and the memory; use a larger Python runtime for the notebook. |
| The cell stops with `... did not finish within ... seconds`, or the session ends in the middle of a deployment | A notebook session has a time limit and an idle limit. Run the notebook again: every step of the scripts is safe to run again and continues where it stopped. Keep the tab open during a deployment. |
| The first cell stops with `mode deploy needs fuam_workspace`, or the check says that the workspace of FUAM is not given | The deployment does not look for FUAM by itself. Run `mode = "check"`: it lists the workspaces in which your account can read `FUAM_Core_SM`. Put the one you mean in `fuam_workspace`, or set `skip_fuam = True` to deploy without FUAM |
| The first cell stops with `the app has to be told which semantic models it may read`, or the check says that a model `was not found, or this account cannot read it` | Set `allowed_model_ids` to the ids of the semantic models the app may read, or `allow_all_models = True`, not both. An id the check cannot find is a wrong one (the GUID after `/groups/` is the workspace; the model's id is the one after `/semanticmodels/`), or a model your account cannot read: the app reads models as you |
| The Advisor says that the app's allow-list is not set | The app has no usable `ALLOWED_MODEL_IDS` secret (an older deployment, or a value that holds no id), or a new one has not reached the functions yet (a few minutes). Run `mode = "deploy"` again with `allowed_model_ids` or `allow_all_models = True` |
| The check says `No workspace called "<name>" is available to this account`, or that the workspace has no semantic model called `FUAM_Core_SM` | The name does not match a workspace your account has a role in (any letter case is accepted, not another spelling), or the model has another name or cannot be read. The message lists the workspace's semantic models: give the right one in `fuam_model`. You can also give ids instead of names. If the tenant has no FUAM, deploy it first ([fabric-toolbox](https://github.com/microsoft/fabric-toolbox/tree/main/monitoring/fabric-unified-admin-monitoring)) or set `skip_fuam = True` |
| The app says FUAM is stale, or FUAM's pipeline fails with `Capacity Metrics data structure is not compatible or connection to capacity metrics is not possible` | Not a fault of the deployment: the pipeline's parameters are placeholders, its capacity is paused, or nothing schedules it. See [Keep FUAM recent](deployment.md#keep-fuam-recent). |
| The check says a Fabric capacity is paused (`Inactive`), or step 2 stops and lists Fabric capacities | A paused capacity cannot host the app: resume it in the Azure portal. With more than one active capacity, set `fabric_capacity_name` to one of the names listed. The check mode finds both before step 1 starts. |
| The check fails on model quota | `model_capacity` is more than the free quota in `location`. The line says the free amount, and what else can be done: use it, the other `model` if it has quota there, another `location` only if the model has quota there, or ask for more quota. |
| The app answers 404 or does not load | The capacity of its workspace is paused. A new address behind Azure Front Door can also take several minutes to start answering. |
| The Advisor says it is not connected to a Foundry agent | The Rayfin secret `FOUNDRY_PROJECT_ENDPOINT` is not set, or has not reached the functions yet (a new secret can take a few minutes). Run step 2 again. |
| The Advisor answers `forbidden` | The person who owns the app has no *Azure AI User* role on the Foundry account; a role assigned a moment ago can take a few minutes to reach Foundry. Step 1 assigns it to the person who deploys. |
| `update-agents needs the state that step 1 recorded` | The session has no state: it is a new session. Use `mode = "deploy"`, which brings the agent, the Skills and the app up to date. |
| The scripts' own errors | They are the terminal route's errors: see [Troubleshooting in the deployment guide](deployment.md#troubleshooting). |

## What was tested

Said plainly, because a deployment tool should not be trusted for what it has not shown. Everything below was run in one tenant (an Azure subscription and one Fabric F32 capacity in West US 3) on 23 November 2026, by an administrator of the tenant who can assign roles in the subscription and administers the accelerator's KQL database:
a result in a tenant where the person who deploys has fewer rights, or where the network is restricted, is not shown.

**Tested, without any cloud call** (`npm run test:deploy`): the options of every script and how they refuse bad input before anything is called; the choice of the capacity and of the names; the quota check and the lowering of a default capacity;
the lookup of FUAM by the workspace and model it is named by (names or ids, over every page, with what it says when they are missing, unreadable or ambiguous) and the refusal of a deployment that does not name FUAM; the connectors that are written into `rayfin/rayfin.yml` and the hosting URL that is taken out again; the teardown plan and the guards before it deletes anything; every check of a deployed app, with the calls replaced (that the path of the Rayfin CLI's sign-in module exists in the pinned version, and that a first read of the agent that the network drops is asked again); the
agent definition that is published and how it is compared with what the project says it runs; the Capacity Events reader and the five secrets; the notebook (its cells run under Python: the parameters, the options it passes, the command runner, the
secret hiding, the closing text); and that the committed notebook and diagram are what their generators produce.

**Run end to end against the tenant** (each one from a clean clone or a new notebook, with its own Azure CLI profile, and then used in the Fabric portal by driving the browser as a person would):

| Run | What it deployed | What it showed |
|---|---|---|
| Terminal, FUAM and the accelerator | Step 1 (resource group, Foundry account and project, the `gpt-6.1-terra` deployment, the role), the Skills and the agent; step 2 (workspace, app, the five accelerator secrets, the reader's app registration and its Viewer role on the KQL database) | The smoke test passed, except that its check of the app itself was only a warning (see below). In the portal: the models and the capacity's load came from FUAM, and the Advisor planned and ran three of your own questions on a 28-table lakehouse model: 3 queries ran, none failed, and their cost was read from the accelerator (6.59 CU-s a query, give or take 29%) |
| Terminal, no FUAM and no accelerator (`--skip-fuam`, the Foundry project of the first run) | Step 2 only | The smoke test passed, including the call of the app itself (a message to the Advisor through the deployed functions). In the portal step 1 says that the app is not connected to FUAM, and the numbers can be typed by hand |
| Notebook (FUAM and the accelerator) | `mode = "check"` (nothing created), then `mode = "deploy"`: step 1 and step 2, as above, in a new workspace | The first deployment stopped at the accelerator step (see below); after the fix a second run completed, and its deploy cell took 11 minutes. In the portal: 107 models listed from FUAM, the capacity (F32) and its load read, and the Advisor loaded its three Skills, read the load and proposed a plan |
| Terminal, FUAM named (after the change), without the accelerator | Step 1 and step 2 with `--fuam-workspace FUAM`, in a new workspace; then step 2 again, with the workspace and the model named by their ids | Before it, both scripts refused a deployment that did not name FUAM, and the checks refused a workspace that does not exist and a model that FUAM does not hold (listing the models it does). The deployment took 9 minutes and wrote the connector with the ids it had looked up; the run by ids left one connector. The first smoke run failed on `Advisor agent: fetch failed` (see below) and the next one, two minutes later, passed, its check of the app itself being a warning as before. In the portal: 107 models listed from FUAM, the capacity (F32) with its load, and a question to the Advisor about the peak hour was answered from FUAM's figures (the 95th percentile of nine working days, readings converted to F32, 17 pause and resume spikes left out) |
| Notebook, FUAM named (after the change), without the accelerator | `mode = "check"` and `mode = "deploy"` with `fuam_workspace` blank; then `mode = "deploy"` with `fuam_workspace = "FUAM"`, in a new workspace | The check failed on its FUAM line, said where `FUAM_Core_SM` is readable and created nothing; the deploy stopped at the first cell that does work, before anything was done. With the workspace named, the deploy cell took 6.5 minutes and the smoke test passed. In the portal: the same 107 models and load, and the Advisor answered from FUAM in the same way |
| Removal | The terminal runs above, with `node scripts/teardown.mjs --environment <environment> --delete-workspace --yes`, and the notebook's deployments by hand | The app, the workspace, the resource group (deleted and its Foundry account purged) and, where there was one, the app registration with its Viewer role were removed, and a check afterwards found none of them left |

The agent was also run against a mock of the app on `gpt-6.1-terra` with the final Skills: **26 of 27 scenarios passed (145 of 146 checks)**. The one failure was a check on the wording of a correct answer; the check was widened and that scenario passed four times in a row. A harness run is not a guarantee: it ran each scenario once, and a model's answers vary.

**What these runs found, now fixed** (each has a test or an eval):

- A KQL database that is asked for a Microsoft Entra principal seconds after its creation answers `HTTP 400` and keeps refusing it for more than 20 minutes. The reader's app registration is now made first, and the database is asked only when its service principal is four minutes old.
- The teardown left the reader's Viewer role in the accelerator's database; it now drops it, then deletes the app registration.
- The check of the deployed app never reached the app: it looked for the Rayfin CLI's sign-in at a path that the pinned version does not have, and it sent the advisor request in the wrong shape. It also advised `az login --scope ...Item.Execute.All`, which Microsoft Entra refuses (`AADSTS65002`: the Azure CLI is not pre-authorized for that permission). It now reads the Rayfin CLI's sign-in silently, sends the right request, and treats a sign-in that the app refuses as a warning.
- Without FUAM, the app said that the model "could not be reached"; the deployed app answers `404 CONNECTOR_NOT_FOUND`, and the app now says that it is not connected.
- The texts of a deployment without FUAM still told people to get read access to FUAM.
- On a large model (28 tables), whose outline is cut, the Advisor refused to plan your own questions; its refusals now list the model's real tables, columns and measures.
- `gpt-6.2-sol` and `gpt-6.2-astra` are refused by the Microsoft Copilot harness (`reasoning.effort` is not supported with them), so the default is `gpt-6.1-terra`, with a quota of 600 and a minimum of 200.
- The smoke test's check of the Advisor agent made a single request, and a network error ended it as `fetch failed`, with no cause. It happened once, on the first smoke run of a deployment (the run two minutes later passed, and why the first one failed is not known). The check now sends the request up to three times, three seconds apart, and names the network error when it still fails. The retry has a test; it has not been seen at work against the real service, because the failure did not come back.

**Found about FUAM, and documented because the deployment cannot fix it:** FUAM's refresh pipeline failed on its default parameters (placeholders), no schedule was set on it, and after a run its newest reading stopped at the last refreshed day of the Capacity Metrics model ([Keep FUAM recent](deployment.md#keep-fuam-recent)). The deployment looks FUAM up where you name it. Since those runs its check also reads how recent FUAM's data is and what its pipeline did ([Keep FUAM recent](deployment.md#keep-fuam-recent)); that reading is covered by unit tests only and has not been run against a tenant yet.

**Changed after those runs: FUAM is named, not searched for.** Those first deployments found `FUAM_Core_SM` by searching the Fabric catalog. Since then `fuam_workspace` (`--fuam-workspace`) is a required input, with `fuam_model` (`--fuam-model`, `FUAM_Core_SM` unless said otherwise), and a deployment that names neither it nor `skip_fuam` is refused before anything is called. What was run after the change, the same day and in the same tenant: the unit tests of `npm run test:deploy`; the lookup against the Fabric API of the tenant (workspace and model by names and by ids, in another letter case, a workspace that does not exist, a model that does not exist in the workspace, an id that is not available, and the catalog search that says where `FUAM_Core_SM` is readable); the refusals of both scripts and of the notebook when FUAM is not named; and a deployment from a terminal and one from the notebook that name it (the two rows above). What was **not** run after the change: a deployment with the Capacity Events accelerator, and one without FUAM (`--skip-fuam`, `skip_fuam = True`), which only the unit tests and the warning of the checks cover.

**Not tried yet** (so treat a first run in another tenant as a test of the deployment itself, and start with `mode = "check"`):

- The steps of the README as written for the notebook: **Import** of the notebook in the portal and **Upload files** to its Resources (the notebook was created from the file through the Fabric API, and the zip was read from a lakehouse file, `source_zip = "/lakehouse/default/Files/<name>.zip"`, because the file picker could not be driven).
- The sign-in with a service principal, an update from a new session, and the removal from a notebook cell (the notebook's deployments were removed by hand, the first one after its session had been idle for hours).
- The check of the app itself from a notebook session: it needs a Rayfin CLI sign-in, which a notebook cannot make, so there it stays a warning (open the app and send the Advisor a message instead). It ran from a terminal.
- The install without install scripts (`npm ci --ignore-scripts`, which the scripts now run): every run above installed with a plain `npm ci`. The build, the tests and the start of the Rayfin CLI on a token from the Azure CLI were measured on a clone installed that way; a whole deployment on such an install was not, and the sign-in that the check of the app itself reads needs `keytar`, which that install does not build ([Tools](deployment.md#tools)).
- A person who is not an administrator, another tenant, another region, a smaller capacity, or a workspace with outbound access protection.

## Building the notebook

The notebook is generated. Its readable source is [`deploy/notebook/deploy.cells.py`](../deploy/notebook/deploy.cells.py), in the *percent* format (`# %%` starts a code cell, `# %% [markdown]` a text cell,
`# %% tags=["parameters"]` the parameters cell). Change it, then run `node scripts/build-deploy-notebook.mjs` and commit both files; `npm run test:deploy` fails when they differ. A convention the tests rely on: a code cell
either only defines things (imports, constants, functions) or only does things.

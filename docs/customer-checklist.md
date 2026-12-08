# Customer acceptance checklist

This release was tested in one tenant of its authors, by an administrator. Your tenant has its own rights, policies and people, so this page is the list of what to confirm in **your** tenant, in the order in which it is cheapest to find a problem. Each line says how to check, and what you should see. Tick it, or write down what you saw instead: a line that you cannot tick is a finding to send back, not a step to skip.

The checks that need nothing but the preflight come first, then the app, then the people who use it. Everything the preflight does is read-only.

## 1. Before you deploy (about 10 minutes, nothing is created)

| | Check | How | You should see |
|---|---|---|---|
| ☐ | The files are the ones that were released | `sha256sum -c SHA256SUMS.txt` (macOS and Linux) or `Get-FileHash <file> -Algorithm SHA256` (Windows PowerShell) for the zip and the notebook | The hashes equal the lines of `SHA256SUMS.txt` |
| ☐ | The preflight is ready | Notebook: `mode = "check"`. Terminal: `node scripts/preflight.mjs --subscription <id> --fuam-workspace "<workspace of FUAM>" --allowed-models "<model id>"` | `Ready to deploy`, and every `[warn]` line read and understood. Each `[FAIL]` says which right, setting or tool is missing and who grants it |
| ☐ | Your Azure rights | The `Azure rights` line | `your account can create the resource group, the Foundry account, project and model deployment, and assign the Azure AI User role`. A failure names the missing role (Owner, or Contributor and User Access Administrator on the subscription). It does not see Azure Policy: a policy that denies a Foundry account or a resource group shows only when the run reaches it |
| ☐ | Model quota | The `Model quota` line | The free quota of the model you chose in the region, and what to do when it is less than 600 (the deployment takes what is free, 200 at least). With none, the line names the other validated model if it has quota |
| ☐ | The tenant settings | The `Tenant settings` line, and [the table of settings](deployment.md#tenant-settings-the-deployment-and-the-app-need) | A Fabric administrator sees each setting read. A person who is not one sees one warning that lists them: ask a Fabric administrator to confirm that each is on for you |
| ☐ | Your rights in Fabric | The `Fabric capacity` (or `Fabric workspace`), `FUAM` and `Allowed model` lines | The capacity is Active and you can use it; FUAM's core model is found where you named it; every model you allow is named with its workspace and its capacity |
| ☐ | FUAM is recent | The `FUAM data` line | `the newest reading is under ... hours old ... up to date`. An older reading is a warning with the remedy ([Keep FUAM recent](deployment.md#keep-fuam-recent)). Build on `FUAM_Core_SM` is needed to read it; without it the line says so |
| ☐ | The two Fabric Apps switches | Ask a Fabric administrator whether *Enforce a strict content security policy for static-hosted Fabric Apps* and *Require authorized embedding for Fabric apps* are on for the people who will use the app | Off is what was tested. If one is on, read [what changes](deployment.md#strict-content-security-policy-and-authorized-embedding) and test with it on before you share the app |
| ☐ | The network | The notebook downloads Node.js, the Azure CLI, azd and npm packages, and a terminal needs `registry.npmjs.org` (or your mirror) | The check passes; a blocked address is named by the first cell that uses it |

## 2. Deploy, and check the deployment (about 20 minutes)

| | Check | How | You should see |
|---|---|---|---|
| ☐ | The deployment ends well | The last cell of the notebook, or the end of `deploy.mjs` | `Done. Open the app in Fabric`, and the link. Step 1 can take up to 8 minutes waiting for a role that was assigned a moment ago |
| ☐ | The smoke check | `node scripts/smoke.mjs --environment <environment>` (the deployment runs it at its end) | `No problem found`. Two warnings are normal: *The app itself* and *App version* are only asked when the Rayfin CLI is signed in (`npx rayfin login --tenant <tenant id>`, which needs `keytar`, see [Tools](deployment.md#tools)); without it open the app and send the Advisor one message instead, which proves the same |
| ☐ | The capacity is running | Open the link from the deployment | The app opens. A "Getting started" page with no Live URL means the capacity is paused: resume it, and reload after one to two minutes |

## 3. Use the app yourself, as the person who deployed it (about 30 minutes)

| | Check | You should see |
|---|---|---|
| ☐ | Step 1 lists only the models you allowed | The list holds those models and no others; a model you did not allow is refused by the Advisor with the name of whoever to ask |
| ☐ | Step 2 reads your capacity | The capacity, its load for the days you can pick, and how old the newest reading is: it must agree with the preflight's `FUAM data` line. A capacity that is paused often says how much of its consumption the spikes hold, and offers to keep it |
| ☐ | Nothing is assumed about the cost of a query | Until you measure or type a cost, step 4 says *Not measured* and the forecast is a preview; there is no starting figure |
| ☐ | The Advisor answers | The first message can take up to a minute; it reads the load and proposes a plan change that you approve or skip |
| ☐ | Calibrate asks first | Three of your own questions: the Advisor writes read-only DAX for each, the app asks for your approval, and the average cost appears with the source it was read from |
| ☐ | The data agent's cost is a measured figure | For the data agent you plan to enable: run `node scripts/measure-data-agent.mjs` ([guide](measuring-data-agents.md)) on at least 10 of its questions, and load the result in step 4. A cost from billing rows or from tokens is shown with its warning |
| ☐ | A saved scenario loads | Save, reload the page, Load: the scenario comes back |

## 4. The people who will use it (this release did not test them)

The app is meant for the capacity administrator who deploys it. **A person who is not an administrator was not tested in this release**: the rights below are what the documentation says they need, not what was measured. Test one of your own users, as that user, in a private window, before you share the app.

| ☐ | Check | What the documentation says it needs |
|---|---|---|
| ☐ | They can open the app | A Fabric account, and the right to run the app item (*Run and interact*); a Fabric (Free) licence may not be enough on a small capacity ([Permissions](deployment.md#permissions)) |
| ☐ | They can read FUAM | **Read and Build** on `FUAM_Core_SM` and a valid data-source credential on it. Without Build the connector refuses their queries |
| ☐ | They can plan on a model | Read access to the model. The app's functions run as the owner, so the Advisor reads the allowed models for everyone who can open the app |
| ☐ | They cannot call the functions without signing in | An anonymous request to a function answers HTTP 401 (it did in the tenant tested: seven functions, a bogus bearer and the token exchange) |

## 5. Row-level security, if your models use it

| ☐ | Check | You should see |
|---|---|---|
| ☐ | The profile says the model defines roles | The Advisor's profile of the model lists them |
| ☐ | The history of a role member is read as such | Once FUAM holds their queries, the history shows the line about roles and the confidence is *fair*, not high |
| ☐ | Test queries run as the owner | They bypass roles, and tick the 25 % assumption in the plan; a pilot with real users of the roles is what measures the difference |

## 6. Keep it healthy

| ☐ | Item | Do |
|---|---|---|
| ☐ | The Advisor's model retires | `gpt-6.1-terra` version `2026-10-26` retires on **26 October 2027**; plan the move ([Model retirement](deployment.md#model-retirement)) |
| ☐ | FUAM keeps being refreshed | Schedule its `Load_Capacity_Metrics_E2E` pipeline and keep a capacity running for it |
| ☐ | The capacity stays running while people use the app | A paused capacity makes the app unreachable |
| ☐ | You can remove it | `node scripts/teardown.mjs --environment <environment> --yes` from the folder that deployed it (add `--delete-workspace` for a workspace the deployment created). A Foundry service keeps the data of a deleted project for some time: a new deployment should use another `--environment` name |

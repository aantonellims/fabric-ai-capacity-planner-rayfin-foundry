# Develop

How to work on the app, the agent and the deployment scripts. To deploy it, see [Deployment](deployment.md) or [Deploy from a Fabric notebook](deploy-from-notebook.md).

## Run it locally

Requires Node.js 20.19 or newer 20.x, 22.12 or newer 22.x, or 24 for the Rayfin CLI and the app's build (Vite 8); on 20, npm prints engine warnings for packages that ask for 22 (a deployment on 20.20 ran to the end). Other versions print engine warnings too. `agent/scripts/build-azure-yaml.mjs` imports TypeScript and needs Node.js 22.18 or newer (it fails on 20).

```sh
npm install
npx rayfin login      # local development signs in with the Rayfin CLI session
npm run dev           # Rayfin services, local functions and the frontend
```

If you deployed from this clone, the deployment scripts installed the packages without their install scripts, and `npx rayfin login` then fails because `keytar` has no binary: run `npm rebuild keytar --ignore-scripts=false` first (`npm install` does not run the scripts that were skipped).

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Type-check the workspace (also validates the functions) |
| `npm run build` | Build the app |
| `npm run lint` | Lint the frontend |
| `npm test` | Unit and component tests of the app, frontend then functions. The specs render the whole planner, so the heaviest take 5 to 40 seconds depending on the machine; with `CI=true` (as on GitHub Actions) their waits and time limits are three times longer ([`packages/frontend/src/test/timing.ts`](../packages/frontend/src/test/timing.ts)) |
| `npm run test:deploy` | Unit tests of the deployment scripts, the notebook, the diagram and the documentation (`test/*.test.js`, Node's own runner, nothing is created in the cloud) |
| `npm run validate:visual` | Check the chart specs against the Vega-Lite schema |
| `node agent/scripts/eval.mjs` | Behavior evals against the deployed agent (about 4 minutes) |

Do not run the type-check and the build at the same time: they share a build-info file.

**The allow-list in development.** The functions read the secret `ALLOWED_MODEL_IDS` (a list of semantic-model ids, or `*` for every model; `packages/functions/src/allow-list.ts`) and refuse every model while it is missing, blank or holds no valid id. A development session where it is not set therefore shows "not set up to read any semantic model" in step 1, and the Advisor's Fabric IQ calls answer `not-configured`: that is the intended state, not a bug. Set it the way the other secrets are set (`echo "<model-guid>" | npx rayfin secret set ALLOWED_MODEL_IDS --stdin`; `*` on a development workspace only).

**The version.** `packages/shared/src/build-info.ts` holds the version and the short commit of the build. The commit is the placeholder `$Format:%h$`, which `git archive` replaces (the file is marked `export-subst` in `.gitattributes`), so a clone shows the version alone and a downloaded archive shows both; a build can give the commit by the environment variable `APP_COMMIT`. The version must equal the one in the `package.json` of `packages/frontend`, `packages/functions` and `packages/shared`: a test fails when it does not, so change them together. The Method tab, the copied summary and the `buildInfo` function (which the deployment's smoke check calls) all read it.

**Fonts.** IBM Plex is self-hosted, not loaded from a CDN (the `@fontsource` packages imported in `packages/frontend/src/main.tsx`: the latin subset and only the weights the interface sets, so a character outside it, in a customer's model name for example, shows in the next font of the stack), because the Fabric tenant setting that enforces a strict content security policy for static-hosted apps blocks every other host and, without it, a CDN would still make each user's browser contact a third party from inside the app; a test of `npm run test:deploy` fails if the page or its CSS names a host.

**Connectors and `npm run dev`.** Starting `npx rayfin dev` clears the connector settings on the app's backend, so the browser's connector calls answer 404 ("not declared in this project's rayfin.config.yaml") until you run `npx rayfin up --workspace-id <guid> --item-name <name> --exclude-services staticHosting,functions`. It also means that a dev session on a deployed app removes the connectors from that deployed app: finish with a full `npx rayfin up`, or run the deployment again ([Deployment](deployment.md)).

**`rayfin/rayfin.yml` and the connectors.** The committed file declares no connector: the ids of FUAM (and of the Capacity Metrics model) belong to one tenant. The app is wired to both connectors by name in `packages/frontend/src/lib/connectors.ts`, which holds no id. The deployment (`scripts/deploy-rayfin.mjs`) writes the connectors of the tenant it deploys to into `rayfin/rayfin.yml`, and `rayfin up` deploys from that file. In a clone that you will push, do not commit those lines.

## Generated files

Three files are generated and committed; a test of `npm run test:deploy` fails when one is out of date.

| File | Built by | Rebuild with |
| --- | --- | --- |
| `agent/agent.json` and the agent block of `agent/azure.yaml` | `agent/scripts/build-azure-yaml.mjs`, from `agent/instructions.md`, the tool contracts of the app and `agent/skills.lock.json` | `node agent/scripts/build-azure-yaml.mjs` |
| `deploy/Deploy_AI_Capacity_Planner.ipynb` | `scripts/build-deploy-notebook.mjs`, from `deploy/notebook/deploy.cells.py` (the readable source of the notebook) | `node scripts/build-deploy-notebook.mjs` |
| `docs/img/architecture.svg` | `scripts/build-architecture-diagram.mjs`, from the agent, the functions of the app and the default model (the icons are in `docs/img/icons`) | `node scripts/build-architecture-diagram.mjs` |

Change the source, build, and commit both. The diagram counts the functions of the app, so adding or removing one changes it (and the picture's text in the README and in [Architecture](architecture.md), which a test keeps equal to the diagram's own description).

## Project layout

```text
packages/frontend/src/
├── lib/planner/            Forecast engine in plain TypeScript, covered by planner.spec.ts
├── lib/planner/planner.worker.ts   Runs the simulation off the main thread
├── lib/advisor/            The Advisor
│   ├── contracts.ts        Schemas of every tool payload (also generate the agent's tool definitions)
│   ├── loop.ts, tools.ts   One message: model rounds and the nine tool executors
│   ├── patch.ts, forecast.ts   Applying approved changes, summarizing a forecast
│   ├── baseline/           Reading a capacity's load from FUAM (default) or the Capacity Metrics model (when chosen)
│   ├── fabric-iq/          Finding and inspecting semantic models through the `fabricIq` function
│   ├── model-profile.ts    Complexity score and risk flags from a model's structure
│   ├── probes.ts, probe-runner.ts, probe-costs.ts   Probe plans, the approval gate, running and costing them
│   └── services-live.ts    Wires the real services together; the tools only see `services.ts`
├── lib/flow/               The model-first flow: models, history, patterns, confidence, readiness, services
├── hooks/                  use-planner, use-advisor, use-flow
├── components/             `flow/` (the four steps), inputs, results, Calibrate, Method, and `advisor/` (panel and cards)
└── queries/                Vega-Lite specs for the day chart and the sensitivity chart
packages/functions/src/     agentTurn, fabricIq, allowedModels, buildInfo, listCapacities, capacityEventsStatus and capacityEventOperations (Rayfin functions)
packages/shared/src/        What the browser and the functions share: contracts, limits, and the build (version and short commit) in build-info.ts
agent/                      The Foundry agent: instructions, skills, agent.json, azure.yaml, eval harness
demo-model/                 A demo semantic model and the scripts that create it
rayfin/                     Rayfin project settings (rayfin.yml)
infra/                      main.bicep and modules/foundry.bicep: the Azure resources of the deployment
scripts/                    The deployment: provision.mjs and deploy-rayfin.mjs (the two steps; deploy.mjs holds both), preflight, deploy-agents, smoke, teardown,
                            and the builders of the notebook and of the diagram
deploy/                     The deployment notebook (and its source) for a Fabric workspace
test/                       Unit tests of the deployment scripts, the notebook, the diagram and the documentation
docs/                       The guides, and the architecture diagram with its icons
```

## Tests of the deployment

`npm run test:deploy` runs every file of `test/` with Node's test runner (no package to install). They check, without any cloud call, the options of the scripts and how they refuse bad input, the choice of the capacity and of the names, the quota check, the FUAM lookup (by the names or ids it is given, and the refusal of a deployment that does not name FUAM), the Rayfin connectors that are written into `rayfin/rayfin.yml`, the teardown plan, the checks of a deployed app (with every call replaced), the agent definition that is published, the notebook (its cells run in Python, with the same parsers as the scripts) and the diagram. What they cannot show, a deployment in a real tenant, is listed under [What was tested](deploy-from-notebook.md#what-was-tested).

`.github/workflows/ci.yml` runs them on Node.js 20, 22 and 24, and the checks of the app (type-check, lint, tests, build) on Node.js 22.

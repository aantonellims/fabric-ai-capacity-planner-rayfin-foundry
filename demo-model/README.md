# Demo semantic model: Contoso Retail (AI CU demo)

A clean, Import-mode retail star schema in a Fabric workspace that you name, used to demo and test the AI Capacity Planner advisor end to end. All data is generated deterministically inside Power Query M (`#table`, lists, `Number.Mod`, hash arithmetic), so there is no data source, no credential and no randomness: every refresh gives identical data.

## What is in it

| Table | Rows | Role |
| --- | --- | --- |
| `Sales` | 300,000 | Fact: 120,000 orders (1 to 4 lines each) from 2023-01-01 to 2025-12-31 |
| `Date` | 1,096 | Date table (marked, `dataCategory: Time`), year, quarter, month, week, day names, `Is Weekend`, sortable `Year Month` |
| `Product` | 400 | 8 categories, 40 subcategories, 20 brands |
| `Customer` | 20,000 | Segment, age band, loyalty tier, country, city |
| `Store` | 60 | Region, country, city, format (24 cities) |
| `Promotion` | 30 | 10 campaigns per year |
| `PromotionProduct` | 600 | Bridge: about 20 products per promotion |
| `_Measures` | 1 | 16 measures with descriptions, display folders and format strings |

Relationships (6): `Date`, `Product`, `Customer`, `Store` each filter `Sales` (one-to-many, single direction), `Promotion` filters `PromotionProduct` (one-to-many), and the **one intentionally awkward pattern**: `PromotionProduct[ProductKey]` to `Sales[ProductKey]` is **many-to-many** (single direction, bridge filters sales). Selecting a promotion shows the sales of its products; a product can be in several promotions, so promotion sales overlap. There are no bidirectional or inactive relationships and no calculated tables or columns.

Measures: Sales Amount, Quantity, Cost Amount, Margin, Margin %, Orders, Customers, Average Order Value, Sales LY, Sales YoY %, Sales MTD, Sales YTD, Sales Rolling 3M, Sales Share of Category, Top 10 Product Sales, Discount Impact. Every table, column and measure has a description. The measure table is named `_Measures` because the engine rejects the reserved name `Measures`.

What the advisor reads (Fabric IQ `ExecuteQuery` with the three metadata queries in `queries.mjs`): 8 tables, all Import, 0 calculated; 6 relationships, 1 many-to-many, 0 bidirectional, 0 inactive; 63 columns (the count includes internal row-number columns), 0 calculated; 16 measures, all with a readable expression (through the Power BI `executeQueries` REST API the same query reports 0 readable expressions).

## Run it

Needs Node.js 20.19 or later 20.x, 22.12 or later 22.x, or 24 (the lines that `engines` in the root `package.json` allows) and `az login` as a user with at least Contributor on the workspace (tokens come from `az` and are never printed). Every command needs `--workspace <id>`, the GUID after `/groups/` in the workspace's address in Fabric: the scripts write nowhere that you did not name.

```
node demo-model/deploy.mjs --workspace <id>              # create the model, or update it in place, then refresh and wait (about 30 s)
node demo-model/deploy.mjs --workspace <id> --no-refresh # definition only
node demo-model/deploy.mjs --workspace <id> --refresh-only
node demo-model/deploy.mjs --workspace <id> --with-rls   # the same, with the optional row-level security role (see below)
node demo-model/verify.mjs --workspace <id>              # read-only: row counts, every measure, YoY, Top N, distinct counts, metadata counts, timings
node demo-model/capture-fixtures.mjs --workspace <id>    # rewrite the two Fabric IQ fixtures (demo-schema.txt, demo-execute-metadata.txt)
```

`deploy.mjs` finds the model by display name, so re-running it is safe: it calls `updateDefinition` on the same item, and data stays until the next refresh. A deployment sends the whole definition (`--refresh-only` sends none), so a deployment without `--with-rls` also takes out the role that an earlier deployment with it added, with its members (see below). Fabric IQ caches the model schema for a few minutes after a definition change, so run `capture-fixtures.mjs` a few minutes after deploying. The script refuses an argument that it does not know, so a mistyped `--with-rls` stops it before anything is called, instead of deploying the model without the role.

## Row-level security (optional)

The model has no row-level security role by default. To try the planner on a model that has one, add the role `Single region`:

```
node demo-model/deploy.mjs --workspace <id> --with-rls
```

**What the role does.** It is `Store[Region] = "Europe"` with read permission: of the 60 stores it keeps the 17 of Europe. `Store` filters `Sales` through the relationship `Sales_Store`, so a measure such as `Sales Amount` then counts only the sales of those stores. `Date`, `Product`, `Customer` and `Promotion` are on the other side of their relationships: they filter `Sales`, and `Sales` does not filter them, so they keep all their rows. A role filters in one direction, here from `Store` to `Sales` (Microsoft Learn: "By default, row-level security filtering uses single-directional filters, whether the relationships are set to single direction or bi-directional").

**Where it lives.** The role is the file `optional/roles/Single region.tmdl`, outside `definition/`, so a deployment without `--with-rls` is the model described above, unchanged. With `--with-rls`, `deploy.mjs` sends the file as `definition/roles/Single region.tmdl` and adds one line to `model.tmdl`, `ref role 'Single region'`. An update replaces the definition of the model ("Overrides the definition for the specified semantic model", Microsoft Learn, Update Semantic Model Definition), so a deployment without `--with-rls` takes the role out again, with its members, and a deployment with it puts it back (see "What a later deployment does").

**Who is subject to it.** Microsoft Learn ("Semantic model permissions", "Row-level security (RLS) with Power BI"): once a model has a role, people with only Read or Build permission on it "can't read data from the semantic model unless they belong to one of its RLS roles", and people with Write permission read it "regardless of whether or not they belong to any of its RLS roles". In practice:

| Who | Subject to the role |
| --- | --- |
| Workspace **Viewer**, also with Build permission; a person who only has Read or Build permission on the model (shared with them, or through an app) | Yes. In the role they see the rows it keeps; in no role they cannot read data |
| Workspace **Admin**, **Member** or **Contributor** | No: "It doesn't apply to workspace Admin, Member, or Contributor roles" |
| The owner of the model (the person who created it, so the one who ran `deploy.mjs`, until someone takes it over) | No: the owner has all the permissions, Write included |

The planner's test queries run as the app's owner. When the owner has Write permission on the model (as Admin, Member or Contributor of its workspace, for example), the role does not apply to them, so those queries measure the cost without it. When Power BI says that a model defines roles, the planner adds an extra cost (25 % to start) to a cost that no real user's queries measured, such as test queries; it is an assumption, and a pilot with real users of the role replaces it ([Limits](../docs/usage.md#limits) in the usage guide).

**Members.** Once the model has the role, a Viewer, or anyone with only Read or Build permission, who is in no role cannot read the model's data (asked for such a user, the Execute Queries API answered HTTP 401 `RLSNotAuthorizedForModel`), so the people who should see the Europe rows must be members of the role; Admin, Member, Contributor and the owner are not affected. The deployment does not add members: on the one model where it was tried, a member written into the role's definition (a user principal name) was not kept by Fabric, and the role had no members afterwards. You add them by hand on the **Security page**: in the workspace, the "..." menu of the model, then **Security**, the role, and the name or e-mail address of the user. Contributor on the workspace or higher is needed, and the page is offered only for a model that already has a role, so deploy with `--with-rls` first.

**What a later deployment does.** Checked on one deployed model, in one tenant, in December 2026 (Microsoft's documentation does not say this in these words):

- a deployment with `--with-rls` when the role already exists keeps the members that were added on the Security page;
- a deployment without `--with-rls` removes the role and its members, and the model is unfiltered again;
- a later deployment with `--with-rls` brings the role back with no members: add them again on the Security page.

**Checking what a member sees.** **Test as role**, in the "..." menu next to the role on the Security page, shows it. An administrator can also check it without signing in as the member: the Execute Queries API (`POST https://api.powerbi.com/v1.0/myorg/groups/<workspace id>/datasets/<model id>/executeQueries`) takes `impersonatedUserName`, the user principal name of the member, in its request body ("The UPN of a user to be impersonated. If the model is not RLS enabled, this will be ignored", Microsoft Learn). The caller needs Build permission on the model, and the member has to be in the role. On the model that was checked, a member saw 17 of the 60 stores, in 1 region, and 83,337 of the 300,000 sales rows (the rows of those 17 stores, as the owner counts them), and every row of `Date` (1,096), `Product` (400), `Customer` (20,000) and `Promotion` (30). After a deployment without `--with-rls`, the same query returned all 60 stores and all 300,000 sales rows.

## Change it

Edit `definition/**` (TMDL) and re-run `deploy.mjs`. The fact size is `FactBlocks` in `definition/expressions.tmdl` (10 lines and 4 orders per block; 30,000 blocks give 300,000 lines). Shared M helpers (`Mix` hash, `StoreBase`, `ProductBase`, `CustomerBase`) live in the same file. Prep for AI parts (`Copilot/` instructions) sent through `updateDefinition` are silently ignored in this tenant, so custom AI instructions and verified answers must be added in the portal.

## Remove it

```
node demo-model/deploy.mjs --workspace <id> --delete
```

or `DELETE https://api.fabric.microsoft.com/v1/workspaces/<workspace id>/semanticModels/<model id>`. Both remove only the item named `Contoso Retail (AI CU demo)`.

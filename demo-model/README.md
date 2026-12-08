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

Needs Node.js 20.19 or newer 20.x, 22.12 or newer 22.x, or 24 (the lines the project supports) and `az login` as a user with at least Contributor on the workspace (tokens come from `az` and are never printed). Every command needs `--workspace <id>`, the GUID after `/groups/` in the workspace's address in Fabric: the scripts write nowhere that you did not name.

```
node demo-model/deploy.mjs --workspace <id>              # create the model, or update it in place, then refresh and wait (about 30 s)
node demo-model/deploy.mjs --workspace <id> --no-refresh # definition only
node demo-model/deploy.mjs --workspace <id> --refresh-only
node demo-model/verify.mjs --workspace <id>              # read-only: row counts, every measure, YoY, Top N, distinct counts, metadata counts, timings
node demo-model/capture-fixtures.mjs --workspace <id>    # rewrite the two Fabric IQ fixtures (demo-schema.txt, demo-execute-metadata.txt)
```

`deploy.mjs` finds the model by display name, so re-running it is safe (it calls `updateDefinition` on the same item; data stays until the next refresh). Fabric IQ caches the model schema for a few minutes after a definition change, so run `capture-fixtures.mjs` a few minutes after deploying.

## Change it

Edit `definition/**` (TMDL) and re-run `deploy.mjs`. The fact size is `FactBlocks` in `definition/expressions.tmdl` (10 lines and 4 orders per block; 30,000 blocks give 300,000 lines). Shared M helpers (`Mix` hash, `StoreBase`, `ProductBase`, `CustomerBase`) live in the same file. Prep for AI parts (`Copilot/` instructions) sent through `updateDefinition` are silently ignored in this tenant, so custom AI instructions and verified answers must be added in the portal.

## Remove it

```
node demo-model/deploy.mjs --workspace <id> --delete
```

or `DELETE https://api.fabric.microsoft.com/v1/workspaces/<workspace id>/semanticModels/<model id>`. Both remove only the item named `Contoso Retail (AI CU demo)`.

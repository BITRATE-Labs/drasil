# Drasil

Drasil coordinates Discord moderation, reports, cases and appeals. Controllers and the
bot in `src` share application services, contracts and Prisma data with the moderator
workspace in `apps/web` and the MCP tools. Changes to authorization, database policy,
case transitions or common types can affect multiple entry points.

The production web build, import graph and MCP packaging checks always run, even
when both workspace Playwright shards skip. MCP acceptance exercises
the worker and its browser interface. Infrastructure under `infra/aws` and operational
workflows can be separate from local application tests. The native database suite,
web coverage, browser smoke, static checks and container package smoke run independently.

The shared `ci-select@v1` workflow sends this base file and changed paths to Luna.
It limits the selector job to two minutes and logs each decision. An unavailable
or uncertain answer keeps the original matrix. A full rerun bypasses selection.

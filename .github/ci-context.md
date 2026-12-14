# Drasil

Drasil coordinates Discord moderation, reports, cases and appeals. Controllers and the
bot in `src` share application services, contracts and Prisma data with the moderator
workspace in `apps/web` and the MCP tools. Changes to authorization, database policy,
case transitions or common types can affect multiple entry points.

Both workspace shards build and test the same web application. MCP acceptance exercises
the worker and its browser interface. Infrastructure under `infra/aws` and operational
workflows can be separate from local application tests. The native database suite,
web coverage, browser smoke, static checks and container package smoke run independently.

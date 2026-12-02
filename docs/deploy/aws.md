# AWS Production Deployment (ECS Fargate)

This repo can be deployed as a long-running Discord bot on AWS ECS Fargate.

The defaults are intentionally simple:

- ECS Fargate service with `desired_count = 1` by default for steady-state availability
- For first-time bootstraps with a placeholder image tag (`:bootstrap`), temporarily set `desired_count=0` until the first image is pushed
- Public subnets + public IP (outbound-only) to avoid NAT Gateway cost
- Secrets stored in AWS Secrets Manager
- Customer-managed KMS keys for encryption at rest (state + runtime resources)
- VPC Flow Logs enabled to CloudWatch Logs
- CloudWatch dashboard + alarms + SNS topic for operational observability
- Budget + cost anomaly notifications to `alert_email_addresses` (required)

## Prerequisites

- Terraform >= 1.6
- AWS account + credentials with permissions to create the resources in `infra/aws`
- Docker (for building/pushing the image)

## 1) Provision Terraform remote state (one-time)

```bash
cd infra/aws/bootstrap
terraform init
terraform apply
```

You will be prompted for a globally unique `state_bucket_name`.

## 2) Provision production infrastructure

```bash
cd infra/aws/prod
cp backend.hcl.example backend.hcl
 # Edit backend.hcl and replace REPLACE_ME values (e.g. the state bucket name)
terraform init -backend-config=backend.hcl
terraform apply -var 'alert_email_addresses=["ops@example.com"]'
```

`alert_email_addresses` is required: pass it with `-var` as above or in an untracked `terraform.tfvars`, which can also hold tags and cost thresholds. Each recipient must confirm the SNS subscription email.

```hcl
tags = {
  Owner      = "platform"
  CostCenter = "security"
}

alert_email_addresses     = ["you@example.com"]
monthly_cost_budget_usd   = 25
monthly_cost_budget_start = "2026-01-01_00:00"
cost_anomaly_threshold_usd = 10
```

Terraform creates:

- VPC + 2 public subnets
- ECR repository
- ECS cluster + Fargate service
- CloudWatch log groups + flow logs + operational dashboard/alarms
- Secrets Manager secrets (metadata only; you set the values)
- GitHub Actions OIDC role for deploys
- Resource Group filtered by `Project` + `Environment` tags

## 2b) Provision domain DNS

The domain stack manages the public Route 53 hosted zone for `drasilbot.com` separately from the ECS
production stack.

```bash
cd infra/aws/domain
cp backend.hcl.example backend.hcl
# Edit backend.hcl and replace REPLACE_ME with the shared state bucket name
terraform init -backend-config=backend.hcl
terraform apply
```

After first apply, set the Route 53 Domains registration nameservers to the Terraform output:

```bash
terraform output name_servers
aws route53domains update-domain-nameservers --region us-east-1 --domain-name drasilbot.com \
  --nameservers Name="<NS_1>" Name="<NS_2>" Name="<NS_3>" Name="<NS_4>"
```

The stack creates Vercel DNS defaults by default:

- `drasilbot.com` A -> `76.76.21.21`
- `www.drasilbot.com` CNAME -> `cname.vercel-dns.com`

When Vercel is configured for the custom domain, also set `NEXT_PUBLIC_APP_URL=https://drasilbot.com`.
The Terraform-managed ECS task definition declares `DRASIL_WEB_PUBLIC_URL` from the Terraform
`drasil_web_public_url` variable so bot-authored CAPTCHA and dashboard links use the same public
origin.
Verify this value in the running task before browser-check rollout. The image deploy
workflow copies a task definition and changes its image/release marker; it does not
reconcile missing environment configuration. IaC validation alone does not apply it.

Add both web callback URLs to the Discord OAuth redirect list:

- `https://drasilbot.com/api/auth/discord/callback`
- `https://drasilbot.com/api/captcha/auth/callback`

If Route 53 already created the hosted zone during domain registration, adopt it into Terraform state
before the first local apply:

```bash
terraform import aws_route53_zone.primary Z07359592T4F9RD06WHWA
terraform plan
terraform apply
```

For GitHub-hosted operation, use the manual `Deploy Domain DNS (prod)` workflow. It is
`workflow_dispatch` only. Launch it from `main`. The `Deploy - DNS prod` environment checks the
dispatch branch and requires a reviewer before Terraform runs. The approval job shows the requested
mode and `ref` input, which controls the Terraform checkout. The Terraform job uses `Deploy - web-prod` for the
existing AWS OIDC trust and imports the hosted zone into the remote domain state if it is missing.
DNS changes happen only when an operator runs the workflow in `apply` mode.

Repository variables for the workflow:

- `AWS_REGION`: AWS region for OIDC sessions, usually `us-east-1`.
- `AWS_ROLE_TO_ASSUME`: existing deploy role, or set `AWS_TERRAFORM_ROLE_TO_ASSUME` to a separate Terraform role.
- `TERRAFORM_STATE_BUCKET`: S3 bucket created by `infra/aws/bootstrap`.
- `TERRAFORM_LOCK_TABLE`: DynamoDB lock table created by `infra/aws/bootstrap`; defaults to `drasil-terraform-locks`.
- `DRASIL_DOMAIN_HOSTED_ZONE_ID`: existing public hosted zone ID, for example `Z1234567890EXAMPLE`.

If reusing the existing deploy role, apply `infra/aws/prod` with these variables so the role can read
the domain Terraform state and manage only the Drasil hosted zone:

```hcl
github_actions_terraform_state_bucket_name = "drasil-terraform-state-<account-id>"
github_actions_terraform_backend_kms_key_arn = "arn:aws:kms:<region>:<account-id>:key/<key-id>"
github_actions_domain_hosted_zone_id       = "<hosted-zone-id>"
```

If your AWS account already has the standard GitHub Actions OIDC provider
(`token.actions.githubusercontent.com`), set `github_oidc_provider_arn` when
applying `infra/aws/prod` so this stack reuses it.

## 3) Set production secrets

Terraform creates these Secrets Manager secrets:

- `drasil/prod/DISCORD_TOKEN`
- `drasil/prod/OPENAI_API_KEY`
- `drasil/prod/TYPESAFE_API_KEY`
- `drasil/prod/DATABASE_URL`
- `drasil/prod/OBSERVABILITY_HASH_KEY`
- `drasil/prod/DRASIL_CAPTCHA_IMAGE_ANSWER_SECRET`
- `drasil/prod/POSTHOG_PROJECT_API_KEY`

Set their values (console or CLI). Example:

```bash
aws secretsmanager put-secret-value \
  --secret-id "drasil/prod/DISCORD_TOKEN" \
  --secret-string "<discord-token>"
```

Repeat for the other secrets.

Terraform manages the image-answer secret's metadata, scoped execution-role read
permission and ECS reference. It does not generate its value or configure Vercel.
Populate the key before deploying a task definition that references it, even when
server CAPTCHA methods are None: ECS resolves every referenced secret at startup.
Follow [CAPTCHA methods rollout](../captcha-methods-rollout.md) for secret-manager delivery
to the bot and web runtimes, canonical base64 validation, rotation invalidation,
readiness and the owned disposable live checklist.

If the secret was created operationally before this Terraform resource was added,
initialize the correct environment's remote backend and import its existing ARN
before planning. Set `DRASIL_CAPTCHA_IMAGE_SECRET_ARN` from verified secret metadata;
it is the ARN, not the key value:

```bash
cd infra/aws/prod
terraform import aws_secretsmanager_secret.captcha_image_answer "$DRASIL_CAPTCHA_IMAGE_SECRET_ARN"
terraform plan
```

Import only the metadata resource, never an `aws_secretsmanager_secret_version`.
Preserve the existing value; replacing it is a coordinated rotation, not adoption.
Review the complete plan with the environment's current inputs before applying;
do not reconcile unrelated runtime configuration as part of secret adoption.

Coordinate operational task-definition changes with image deployments. Check for
in-flight `Deploy (prod)` runs and wait for them to finish before changing runtime
configuration; do not run these updates in parallel. Re-read and clone the
service's active task definition after waiting, preserving its exact image,
environment variables and other secret references. Add only the intended secret
reference. After deployment, verify the running service still uses the intended
image and includes the new reference, including after subsequent image releases.

CAPTCHA method configuration remains an explicit, separate rollout. Do not enable
a server method until its target release and configuration are verified. Apply the additive image
migration and deploy compatible readers before enabling image issuance. No server
switches methods automatically.

Image readiness needs `DRASIL_CAPTCHA_IMAGE_ANSWER_SECRET` plus the bot's native
renderer and Liberation Sans. Web readiness validates the server-only key without
loading native rendering. Turnstile instead requires its public site key, private
provider secret, separate binding secret, expected hostname and canonical public
origin. Keep development and production Discord apps, redirects and provider
configuration separate. Selecting None cancels pending checks without resolving
cases and is the operational rollback; keep the additive schema in place.

Set `TYPESAFE_API_KEY` before deploying the Jev-enabled bot task. Without it, Jev reports
unavailable and the existing GPT check still runs.

`POSTHOG_PROJECT_API_KEY` is the PostHog project API key used by the server SDK.
The default `POSTHOG_HOST` is the US ingestion endpoint; set `posthog_host` to
`https://eu.i.posthog.com` before first apply when EU data residency is required.
`OBSERVABILITY_HASH_KEY` should be a high-entropy random value that stays stable
for the environment so anonymous analytics identifiers remain stable across task
restarts.

## 4) Configure GitHub Actions deploy variables

The deploy workflow runs on pushes to `main` (and supports manual `workflow_dispatch`) and expects repository variables:

- `AWS_REGION` (e.g. `us-east-1`)
- `AWS_ROLE_TO_ASSUME` (Terraform output: `github_deploy_role_arn`)
- `ECR_REPOSITORY` (Terraform output: `ecr_repository_name`)
- `ECS_CLUSTER` (Terraform output: `ecs_cluster_name`)
- `ECS_SERVICE` (Terraform output: `ecs_service_name`)
- `DRASIL_ECS_RELEASE_TAGS_JSON` (optional JSON from the Terraform output
  `ecs_release_cost_tags` after completing the [release tag rollout](#ecs-release-cost-tags))

## 5) Deploy

Before deploying a ref with production-impacting database migrations or data repairs, complete the
database backup gate in `docs/deploy/database-backups.md`. Do not proceed on a red backup gate; a
yellow gate requires an explicit owner waiver.

Run the workflow:

- GitHub -> Actions -> "Deploy (prod)" -> Run workflow

It will:

- build and push the container image to ECR
- tag it with the commit SHA
- register a new ECS task definition revision pinned to that image, using the latest active task definition in the service family as the baseline
- update the ECS service to the new task definition and wait for it to stabilize

## 6) Observability and cost controls

- CloudWatch dashboard output: `operations_dashboard_name`
- SNS topic output: `ops_alert_topic_arn` (email subscriptions require confirmation)
- Budget + anomaly notifications go to the same `alert_email_addresses`
- Cost allocation tags still need account-level activation in Billing:
  - activate at least `Project` and `Environment` as cost allocation tags
  - allow up to 24 hours for billing views to reflect newly activated tags

### ECS release cost tags

Production service tasks inherit `Project` and `Environment` from the ECS
service. The release workflow can add the same tags to the task definition it
registers and to its standalone migration task. Keep the
`DRASIL_ECS_RELEASE_TAGS_JSON` GitHub repository variable unset until the deploy role
can tag both resources. The workflow ignores the earlier boolean
`DRASIL_ECS_RELEASE_TAGS` variable. Leave it unset.

1. Merge the source with the variable unset. The merge-triggered deployment
   uses the existing untagged release workflow behavior.
2. With separate approval, review a production Terraform plan for the inline policy
   `aws_iam_role_policy.github_deploy_ecs_release_tags`. Apply only
   the scoped IAM change. Resolve unrelated IAM, task definition or secret
   drift separately.
3. Use IAM policy simulation for `ecs:TagResource` with the configured deploy
   role. Set `ecs:CreateAction` to `RegisterTaskDefinition` or `RunTask` and
   use the respective task definition and task ARNs with the tags from the
   Terraform output. Also check that direct tagging, unrelated resources, and
   other tag keys are denied.
4. After applying the policy and verifying the live role in steps 2 and 3,
   obtain separate approval to set `DRASIL_ECS_RELEASE_TAGS_JSON` to the output
   of `terraform output -raw ecs_release_cost_tags`. The next merge deploy uses
   that payload. Manual deploys, including rollbacks, skip release tagging
   unless the operator selects `apply_ecs_release_tags`.
5. At the next authorized tagged deploy, verify both tags on the new revision,
   standalone migration task, and service task after ECS reaches stability. If
   a tag-on-create call fails, inspect the deploy and ECS task state before any
   retry. A manual retry can run with the tagging input off. Clear
   `DRASIL_ECS_RELEASE_TAGS_JSON` to restore untagged merge deploys while
   investigating.

Terraform owns the public DNS hosted zone. The registrar keeps the domain
registration tags, ECS owns the retained Container Insights performance log
group, and the local development credential setup owns the dev secrets.
Maintain ownership tags on those three surfaces through their existing AWS
operations. Importing or recreating them for tagging alone is unnecessary.
Check settled Fargate billing before filtering the Drasil budget by
`Project=drasil`.

### Message scam comparison pilot

Leave the pilot disabled until the selected server permits sending eligible
message text and recent sender messages to both providers. The pilot samples
all eligible messages, including messages that production heuristics would
clear without a provider call. Set
`DRASIL_MESSAGE_SCAM_SHADOW_GUILD_ID` and
`DRASIL_MESSAGE_SCAM_SHADOW_HOURLY_LIMIT` on one bot process with both provider
keys. The cap counts message pairs per process per UTC hour, so each additional
process multiplies the cap. Shadow verdicts are used only for telemetry. Unset
the guild ID and restart the bot to disable the pilot. This pilot applies to
eligible channels across the selected server. Use a dedicated test server if
only some channels are approved for provider processing.

Verify the configured account's retention controls before enabling live
traffic. [OpenAI Decisions data controls](https://developers.openai.com/api/docs/guides/your-data#v1decisions)
describe no default application-state storage and up to 30 days of standard
abuse-monitoring retention. Decisions does not accept a per-request
`store` option. Use the pilot telemetry to verify that both providers return
verdicts on approved test messages before leaving the pilot enabled.

## Rollback

Re-run the deploy workflow and set the `ref` input to an older commit SHA. The workflow resolves that commit SHA and reuses the existing immutable ECR tag if it already exists (or builds/pushes it if missing), then updates ECS to a new task definition revision referencing that image.

## Notes

- The Terraform-managed task definition uses a placeholder image tag (`:bootstrap`). The deploy workflow registers task definitions using immutable commit SHA tags.
- `desired_count` defaults to `1` for production uptime. If you are bootstrapping before the first image push, set `desired_count=0` temporarily and switch back to `1` after the first deploy.
- The ECS service task definition is updated by the deploy workflow; Terraform intentionally ignores `task_definition` drift to avoid fighting deploys.
- After Terraform changes task definition environment variables or secrets, run `terraform apply`, then run the deploy workflow so the service adopts a new image revision based on Terraform's latest task definition revision.
- If/when we add sharding, we can increase `desired_count` and/or move to a more controlled rollout.
- If you prefer private subnets, add a NAT Gateway and set `assign_public_ip = false` in `infra/aws/prod/main.tf`.
- Secrets Manager automatic rotation is intentionally not configured yet; it requires a rotation Lambda and an ops runbook.
- CloudWatch alarms publish to SNS; each address in `alert_email_addresses` must confirm its subscription email before it receives them.

### Langfuse tracing

Tracing is disabled by default. See [the Langfuse runbook](../dev/langfuse.md) for private Cloud project selection, environment-specific keys, full-content capture, model pricing, synthetic verification, and rollback. Terraform declares secret metadata only; populate the public and secret key versions outside Terraform before enabling `langfuse_tracing_enabled`. Set `langfuse_base_url` to the project's region. Deploy rendering sets `LANGFUSE_RELEASE` to the resolved image commit SHA, including rollback and image reuse.

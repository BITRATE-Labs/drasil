# This test uses no backend, AWS credentials or actual parameters.
mock_provider "aws" {
  override_during = plan

  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }

  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:us-east-1:123456789012:key/12345678-1234-1234-1234-123456789012" }
  }

  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/fixture" }
  }

  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::123456789012:policy/fixture" }
  }

  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:fixture-abcdef" }
  }

  mock_resource "aws_ecr_repository" {
    defaults = { repository_url = "123456789012.dkr.ecr.us-east-1.amazonaws.com/fixture" }
  }

  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }

  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b"] }
  }
}

variables {
  project_name          = "fixture"
  environment           = "test"
  alert_email_addresses = ["alerts@example.com"]
}

run "defaults_keep_the_current_runtime" {
  command = plan

  assert {
    condition = (
      length(local.bot_parameter_arns) == 0 &&
      length(data.aws_iam_policy_document.ecs_task_execution_secrets.statement) == 2 &&
      length(local.bot_secret_arns) == 9 &&
      length(output.secrets) == 7 &&
      length(local.bot_secret_names) == 7 &&
      alltrue([for ref in jsondecode(aws_ecs_task_definition.bot.container_definitions)[0].secrets : ref.valueFrom == local.bot_secret_arns[ref.name]])
    )
    error_message = "An unconfigured release must keep Secrets Manager and the original task contract."
  }
}

run "grant_use_and_rollback_are_per_reader" {
  command = plan
  variables {
    bot_parameter_store = { OPENAI_API_KEY = "use", TYPESAFE_API_KEY = "grant" }
  }

  assert {
    condition = (
      local.bot_secret_references.OPENAI_API_KEY == "arn:aws:ssm:us-east-1:123456789012:parameter/fixture/test/OPENAI_API_KEY" &&
      local.bot_secret_references.TYPESAFE_API_KEY == aws_secretsmanager_secret.bot["TYPESAFE_API_KEY"].arn &&
      length(local.bot_secret_arns) == 9 &&
      length(data.aws_iam_policy_document.ecs_task_execution_secrets.statement) == 4
    )
    error_message = "Grant and use must retain the original source, with only the use phase changing the task."
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.ecs_task_execution_secrets.statement :
      s.resources if s.actions == toset(["ssm:GetParameters"])
    ]) == toset(values(local.bot_parameter_arns))
    error_message = "An execution role may only retrieve the selected parameters."
  }

  assert {
    condition = (
      toset(flatten([
        for s in data.aws_iam_policy_document.ecs_task_execution_secrets.statement :
        [for c in s.condition : c.values if c.variable == "kms:EncryptionContext:PARAMETER_ARN"]
      ])) == toset(values(local.bot_parameter_arns)) &&
      toset(flatten([
        for s in data.aws_iam_policy_document.ecs_task_execution_secrets.statement :
        [for c in s.condition : c.values if c.variable == "kms:ViaService"]
      ])) == toset(["secretsmanager.us-east-1.amazonaws.com", "logs.us-east-1.amazonaws.com", "ssm.us-east-1.amazonaws.com"])
    )
    error_message = "Scope CMK decryption to the selected parameters while retaining Secrets Manager and log access."
  }
}

run "retired_sources_stay_absent" {
  command = plan
  variables {
    bot_parameter_store      = { DISCORD_TOKEN = "retired", LANGFUSE_SECRET_KEY = "use" }
    langfuse_tracing_enabled = true
  }

  assert {
    condition = (
      !contains(keys(aws_secretsmanager_secret.bot), "DISCORD_TOKEN") &&
      !contains(keys(output.secrets), "DISCORD_TOKEN") &&
      length(local.bot_secret_names) == 9 &&
      alltrue([for ref in jsondecode(aws_ecs_task_definition.bot.container_definitions)[0].secrets :
        ref.valueFrom == lookup(local.bot_parameter_arns, ref.name, lookup(local.bot_secret_arns, ref.name, null))
      ])
    )
    error_message = "Retirement must not recreate the original, change unrelated keys or lose optional tracing."
  }
}

run "reject_non_static_key" {
  command = plan
  variables {
    bot_parameter_store = { DATABASE_URL = "use" }
  }
  expect_failures = [data.aws_iam_policy_document.ecs_task_execution_secrets]
}

run "reject_wildcard_path" {
  command = plan
  variables {
    bot_parameter_store = { "OPENAI*" = "grant" }
  }
  expect_failures = [data.aws_iam_policy_document.ecs_task_execution_secrets]
}

run "reject_invalid_phase" {
  command = plan
  variables {
    bot_parameter_store = { DISCORD_TOKEN = "unknown" }
  }
  expect_failures = [var.bot_parameter_store]
}

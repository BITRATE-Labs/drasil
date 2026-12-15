variable "bot_parameter_store" {
  type        = map(string)
  nullable    = false
  default     = {}
  description = "Per static bot key: grant reads both stores, use injects the parameter, retired stops managing the former secret."

  validation {
    condition     = alltrue([for phase in values(var.bot_parameter_store) : try(contains(["grant", "use", "retired"], phase), false)])
    error_message = "Each phase must be grant, use or retired."
  }
}

locals {
  static_bot_keys = [
    "DISCORD_TOKEN",
    "OPENAI_API_KEY",
    "TYPESAFE_API_KEY",
    "LANGFUSE_PUBLIC_KEY",
    "LANGFUSE_SECRET_KEY",
    "OBSERVABILITY_HASH_KEY",
    "POSTHOG_PROJECT_API_KEY",
  ]

  # Preserve the existing task's order and optional tracing pair.
  bot_secret_names = concat([
    "DISCORD_TOKEN", "OPENAI_API_KEY", "TYPESAFE_API_KEY", "DATABASE_URL",
    "OBSERVABILITY_HASH_KEY", "DRASIL_CAPTCHA_IMAGE_ANSWER_SECRET", "POSTHOG_PROJECT_API_KEY"
  ], var.langfuse_tracing_enabled ? ["LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"] : [])

  bot_secret_arns = merge(
    { for name, secret in aws_secretsmanager_secret.bot : name => secret.arn },
    {
      DATABASE_URL                       = aws_secretsmanager_secret.database_url.arn
      DRASIL_CAPTCHA_IMAGE_ANSWER_SECRET = aws_secretsmanager_secret.captcha_image_answer.arn
    }
  )

  # ECS reads these at task startup. Never bring parameter values into Terraform state.
  bot_parameter_arns = {
    for name, phase in var.bot_parameter_store :
    name => "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/${local.secrets_prefix}/${name}"
    if contains(local.static_bot_keys, name)
  }

  bot_secret_references = merge(local.bot_secret_arns, {
    for name, arn in local.bot_parameter_arns : name => arn if var.bot_parameter_store[name] != "grant"
  })
}

resource "aws_secretsmanager_secret" "bot" {
  #checkov:skip=CKV2_AWS_57:Only static keys are eligible. Automatic rotation requires a separate rotation Lambda and runbook.
  for_each = toset([for name in local.static_bot_keys : name if lookup(var.bot_parameter_store, name, "") != "retired"])

  name                    = "${local.secrets_prefix}/${each.key}"
  recovery_window_in_days = 7
  kms_key_id              = aws_kms_key.prod.arn

  lifecycle {
    # Retirement requires separate, explicit state detachment after the rollback window.
    prevent_destroy = true
  }
}

moved {
  from = aws_secretsmanager_secret.discord_token
  to   = aws_secretsmanager_secret.bot["DISCORD_TOKEN"]
}

moved {
  from = aws_secretsmanager_secret.openai_api_key
  to   = aws_secretsmanager_secret.bot["OPENAI_API_KEY"]
}

moved {
  from = aws_secretsmanager_secret.typesafe_api_key
  to   = aws_secretsmanager_secret.bot["TYPESAFE_API_KEY"]
}

moved {
  from = aws_secretsmanager_secret.langfuse_public_key
  to   = aws_secretsmanager_secret.bot["LANGFUSE_PUBLIC_KEY"]
}

moved {
  from = aws_secretsmanager_secret.langfuse_secret_key
  to   = aws_secretsmanager_secret.bot["LANGFUSE_SECRET_KEY"]
}

moved {
  from = aws_secretsmanager_secret.observability_hash_key
  to   = aws_secretsmanager_secret.bot["OBSERVABILITY_HASH_KEY"]
}

moved {
  from = aws_secretsmanager_secret.posthog_project_api_key
  to   = aws_secretsmanager_secret.bot["POSTHOG_PROJECT_API_KEY"]
}

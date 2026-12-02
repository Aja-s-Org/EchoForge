aws_region        = "us-west-2"
app_name          = "echoforge"
environment       = "production"
state_bucket_name = "echoforge-aws-tfstate-bf08ed2d"

# The budget alert address is required at apply time. Pass it without committing
# it, for example: TF_VAR_budget_alert_email=you@example.com terraform apply
# Or put budget_alert_email in a gitignored secrets.auto.tfvars.

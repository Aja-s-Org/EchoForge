aws_region        = "us-west-2"
app_name          = "echoforge"
environment       = "production"
state_bucket_name = "echoforge-aws-tfstate-bf08ed2d"

# Replace this before the first apply: AWS emails the address to confirm the
# budget alerts. The budget covers the whole account, not just this stack.
budget_alert_email = "replace-me@example.com"

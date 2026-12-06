aws_region        = "us-west-2"
app_name          = "echoforge"
environment       = "production"
state_bucket_name = "echoforge-aws-tfstate-bf08ed2d"

# The web app is served by CloudFront, which sits in front of the API Function
# URL (#79). The visitor address is the second entry from the right of
# X-Forwarded-For; Turnstile is still the defence against a made-up value.
api_trust_proxy_hops = 2

# The budget alert address is required at apply time. Pass it without committing
# it, for example: TF_VAR_budget_alert_email=you@example.com terraform apply
# Or put budget_alert_email in a gitignored secrets.auto.tfvars.

# GPU clones (#73). The scale-up timeout comes from the cold-start benchmark in
# docs/performance (the slowest cold start took 332 s from submit to claim), with
# room for a slow instance launch. The other GPU settings use the measured
# defaults in variables.tf.
voice_gpu_enabled                 = true
voice_gpu_scaleup_timeout_seconds = 600

# Fargate CPU clones on Graviton, to benchmark against x86 (#112).
voice_cpu_architecture = "ARM64"

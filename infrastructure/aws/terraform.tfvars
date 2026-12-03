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

# GPU clones (#73), switched on to benchmark them on AWS. Every clone goes to
# the GPU (threshold 1 s) on at most one g4dn.xlarge, so cold and warm runs
# are clear and spend stays capped. The scale-up timeout is the maximum while
# the cold start is measured. Replace these with measured values afterwards.
voice_gpu_enabled                 = true
voice_gpu_threshold_seconds       = 1
voice_gpu_scaleup_timeout_seconds = 1800
voice_gpu_instance_types          = ["g4dn.xlarge"]
voice_gpu_max_instances           = 1

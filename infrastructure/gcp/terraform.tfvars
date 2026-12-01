gcp_project_id               = "echoforge-494507"
gcp_region                   = "us-central1"
app_name                     = "echoforge"
cloudbuild_github_connection = "github"

# Web sessions during the alpha: no bot check yet, so the limits are tighter
# than the defaults. voice_job_max_concurrent still caps total spend.
web_session_require_turnstile           = false
web_session_max_active_jobs             = 1
web_session_max_creates_per_ip_per_hour = 5

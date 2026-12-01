gcp_project_id               = "echoforge-494507"
gcp_region                   = "us-central1"
app_name                     = "echoforge"
cloudbuild_github_connection = "github"

# Web sessions during the alpha: no bot check yet, so the limits are tighter
# than the defaults. voice_job_max_concurrent still caps total spend.
web_session_require_turnstile           = false
web_session_max_active_jobs             = 1
web_session_max_creates_per_ip_per_hour = 5

# Web app on Firebase Hosting (#59). Its /api rewrite puts one more proxy in
# front of the API, and the browser uploads samples straight to the bucket
# from these origins.
api_trust_proxy_hops = 2
cors_origins = [
  "http://localhost:4200",
  "https://echoforge-494507.web.app",
  "https://echoforge-494507.firebaseapp.com",
]

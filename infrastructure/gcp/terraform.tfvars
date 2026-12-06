gcp_project_id = "echoforge-494507"
gcp_region     = "us-central1"
app_name       = "echoforge"

# Web sessions require Turnstile (#62), with the default limits. Until a version
# of the <app>-turnstile-secret-key secret is added and turnstile_enabled = true
# is set here, POST /api/web/session returns 503 instead of skipping the check.

# Web app on Firebase Hosting (#59). Its /api rewrite puts one more proxy in
# front of the API, and the browser uploads samples straight to the bucket
# from these origins.
api_trust_proxy_hops = 2
cors_origins = [
  "http://localhost:4200",
  "https://echoforge-494507.web.app",
  "https://echoforge-494507.firebaseapp.com",
]

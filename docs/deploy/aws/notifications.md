# AWS clone-finished emails

When a signed-in user's clone is estimated to take over 5 minutes (about 423 Latin characters at the default time model), the API emails them at most once when it completes or fails, with a link to the clone in their history ([API › Clone-finished emails](/api/accounts#clone-finished-emails), #120). The emails go out through Amazon SES. `infrastructure/aws/notify.tf` holds the SES and IAM parts; they are off until you set a sender.

## Cost

SES costs about $0.10 per 1,000 emails, with no monthly fee. Each email also costs one Lambda invocation from the jobs table stream and one Cognito `AdminGetUser` call, both negligible. There are no new always-on services.

## Turning it on

1. **Pick a sender address** you can receive mail at, such as `no-reply@example.com` or your own address. Set it as the `NOTIFY_SENDER_EMAIL` repository secret (or a repository variable of the same name). The deploy workflow passes it to Terraform as `notify_sender_email`, masked in the logs, and passes an empty value when neither is set, which turns the emails off. Locally, set `notify_sender_email` in a gitignored `secrets.auto.tfvars` or as `TF_VAR_notify_sender_email`.
2. **Deploy.** Terraform creates the SES email identity (`aws_sesv2_email_identity.notify`), lets the API Lambda send as it, and sets the API's `VOICE_NOTIFY_*` variables.
3. **Verify the sender.** SES emails a verification link to the sender address right after the apply. Click it. Until you do, SES refuses every send; the API logs the refusal and moves on. Check the status with:

   ```bash
   aws sesv2 get-email-identity --region us-west-2 \
     --email-identity no-reply@example.com \
     --query VerificationStatus
   ```

   If the link expired (after 24 hours), send a new one from the SES console (**Identities** › the address › **Send verification email**) or re-create the identity.

4. **Request SES production access.** A new account starts in the SES sandbox, where SES only delivers to verified addresses and at most 200 emails a day. In the SES console open **Account dashboard** › **Request production access**, choose **Transactional**, give the site's URL and describe the emails: one email per long clone, sent only to the signed-in user who started it, who can turn them off in Settings. AWS usually answers within a day. Until then, users' emails are not delivered, and SES may also refuse them for the API role's narrow permission; the API logs those failures and does not retry them.

That is everything; there is no switch in the app. To turn the emails off again, remove the secret (or set it empty) and deploy: the identity and the permission are deleted, and the API stops sending.

## The link

The email links to `<site>/#/history/<jobId>`. The Lambda can't read the CloudFront domain from Terraform (the distribution depends on the API Function URL, so that would be a cycle), so the site URL comes from, in order:

1. the `notify_site_url` variable (the deploy workflow sets it from the `NOTIFY_SITE_URL` repository variable, when there is one);
2. `https://<web_custom_domain>`, when you use a custom domain;
3. in the deploy workflow, the `web_url` output of the stack already deployed.

On the very first deploy of a new stack none of these exists yet, so the emails stay off until the next deploy. Locally, set `notify_site_url` yourself.

## What it changes in AWS

- **Cognito:** a second custom attribute, `custom:notify_long` (a mutable string, `on` or `off`), added like `custom:theme` with an in-place `AddCustomAttributes`. The plan shows `aws_cognito_user_pool.accounts` as **update in-place**. The app client gets read and write access to it, also in place; its ID and secret stay the same. If a plan ever says `must be replaced`, stop: a new pool deletes every account. The deploy workflow's "refuse destroys" step stops such a plan anyway.
- **The jobs table stream mapping** (`aws_lambda_event_source_mapping.job_failures`, #132) gets a second filter: besides moves into `failed`, it passes moves into `completed` on a job with an `ownerSub`. Filter changes are in place; the resource keeps its name, because a renamed mapping would be replaced and could miss records. Anonymous completions and progress writes still never invoke the Lambda.
- **SES**, only when `notify_sender_email` is set: one email identity and an inline policy `ses-send-clone-emails` on the API role allowing `ses:SendEmail` on that identity's ARN and nothing else.
- **No new DynamoDB index or table.** The claim that stops a second email is a `notifiedAt` attribute on the job item, set with a conditional `UpdateItem` the API role can already make. The API role also already has `cognito-idp:AdminGetUser` on the pool, for the admin tools.
- **Variables:** `notify_sender_email` (sensitive, default empty), `notify_site_url` (default empty) and `notify_min_seconds` (default `300`). The API reads them as `VOICE_NOTIFY_FROM`, `VOICE_NOTIFY_SITE_URL` and `VOICE_NOTIFY_MIN_SECONDS`, with `VOICE_NOTIFY_MAILER` set to `ses` or `off` ([configuration](/api/configuration#clone-finished-emails)).
- The deploy role's PowerUserAccess already covers SES, so `ci.tf` does not change.

## At most one email

Each clone gets at most one email. Before sending, the API writes a `notifiedAt` claim on the job with a conditional update, so a retried or replayed stream record finds the claim and sends nothing. What happens when a step fails:

- **SES throttling or a 5xx answer:** SES clearly did not take the message. The API removes the claim and asks the stream to retry, which sends it then. If removing the claim fails too, a retry would only find the claim and send nothing, so the API does not ask for one: that email is not sent, and the log says `The email claim of job <id> is stuck`, with the error name only.
- **A timeout or a dropped connection:** SES may already have accepted the message before the answer was lost. The claim stays and nothing retries. This is deliberate: a missed email is better than a duplicate. The log says `may or may not have worked`.
- **A permanent refusal** (an unverified sender or recipient, a rejected message): the claim stays and nothing retries, as it would fail the same way again.
- **Cognito or the claim write fails:** throttling, a 5xx or a network error is retried; a permanent error (`AccessDenied`, `ResourceNotFound`, a bad parameter) is logged, by error name only, and not retried.

An email problem never holds up failure cleanup: every record in a stream batch is handled, failed jobs' tasks are stopped and their slots freed whatever the email does, and only the earliest record that needs another try is retried. Users whose email address Cognito does not mark verified (`email_verified` is not `true`) get no email.

## Cognito's own emails

Sign-up codes and password resets still use Cognito's built-in sender, which allows about 50 emails a day. Pointing Cognito at this SES identity would lift that limit, but it is not an in-place change that is safe to make in the same release: Cognito checks the identity is verified when the pool is updated, so the apply would fail until the sender is verified, and it needs a service-linked role the deploy role may not create today. It is left as a follow-up (#147).

## Checking a deploy

1. Sign in, open **Settings** and check **Email me when long clones finish** is ticked.
2. Start a clone whose estimate is over 5 minutes (a long text). When it finishes, an email arrives with a link that opens the clone, highlighted, in **History**. Log out and open the link again: you are asked to log in and land back on the clone.
3. Untick the setting and start another long clone: no email.
4. A short clone, an anonymous clone and an admin's clone send nothing.
5. The API log (`/aws/lambda/<app_name>-api`) shows `Emailed the owner of completed job <id>`, never the address.

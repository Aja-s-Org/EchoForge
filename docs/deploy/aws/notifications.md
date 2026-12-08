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
- **Variables:** `notify_sender_email` (sensitive, default empty), `notify_site_url` (default empty) and `notify_min_seconds` (default `300`). The API reads them as `VOICE_NOTIFY_FROM`, `VOICE_NOTIFY_SITE_URL` and `VOICE_NOTIFY_MIN_SECONDS`, with `VOICE_NOTIFY_MAILER` set to `ses` or `off` ([configuration](/api/configuration#clone-finished-emails)). `cognito_ses_email` (default `false`) only changes the user pool ([below](#cognito-s-own-emails)).
- The deploy role's PowerUserAccess already covers SES. `ci.tf` changes only for [Cognito's own emails](#cognito-s-own-emails), which add one service-linked role name.

## At most one email

Each clone gets at most one email. Before sending, the API writes a `notifiedAt` claim on the job with a conditional update, so a retried or replayed stream record finds the claim and sends nothing. What happens when a step fails:

- **SES throttling or a 5xx answer:** SES clearly did not take the message. The API removes the claim and asks the stream to retry, which sends it then. If removing the claim fails too, a retry would only find the claim and send nothing, so the API does not ask for one: that email is not sent, and the log says `The email claim of job <id> is stuck`, with the error name only.
- **A timeout or a dropped connection:** SES may already have accepted the message before the answer was lost. The claim stays and nothing retries. This is deliberate: a missed email is better than a duplicate. The log says `may or may not have worked`.
- **A permanent refusal** (an unverified sender or recipient, a rejected message): the claim stays and nothing retries, as it would fail the same way again.
- **Cognito or the claim write fails:** throttling, a 5xx or a network error is retried; a permanent error (`AccessDenied`, `ResourceNotFound`, a bad parameter) is logged, by error name only, and not retried.

An email problem never holds up failure cleanup: every record in a stream batch is handled, failed jobs' tasks are stopped and their slots freed whatever the email does, and only the earliest record that needs another try is retried. Users whose email address Cognito does not mark verified (`email_verified` is not `true`) get no email.

## Cognito's own emails

By default, sign-up codes and password resets use Cognito's built-in sender (`COGNITO_DEFAULT`), which allows about 50 emails a day for the whole AWS account; past that, new users get no code until the next day. The `cognito_ses_email` variable (#147, default `false`) sends them through this SES identity instead, which removes that cap. They then cost the same as other SES email, about $0.10 per 1,000.

### Before you turn it on

Both of these must already be true, or the switch fails:

1. **The sender is verified** (step 3 of [Turning it on](#turning-it-on)). Cognito checks the identity while it updates the pool, so with an unverified sender the whole apply fails.
2. **The account has SES production access** (step 4). In the sandbox SES delivers only to verified addresses, so codes to every other new user bounce and nobody can sign up. Check it with:

   ```bash
   aws sesv2 get-account --region us-west-2 --query ProductionAccessEnabled
   ```

   It must print `true`.

### Switching Cognito to SES

1. Set the `COGNITO_SES_EMAIL` repository variable to `true` (**Settings** › **Secrets and variables** › **Actions** › **Variables**). The deploy workflow passes it to Terraform as `cognito_ses_email`, and passes `false` when it is unset or anything else. Locally, set `cognito_ses_email = true` in a gitignored `secrets.auto.tfvars` or `TF_VAR_cognito_ses_email=true`.
2. Deploy (push a release tag). The plan shows `aws_cognito_user_pool.accounts` as **update in-place**, with `email_configuration` changing to `DEVELOPER`, the identity's ARN as `source_arn` and `EchoForge <sender>` as `from_email_address`. If it ever says `must be replaced`, stop.
3. Sign up with a new address, or use **Forgot password**. The code now comes from the sender address.

`cognito_ses_email` needs `notify_sender_email`: the plan fails validation if the sender is empty. Turning off the clone-finished emails therefore means turning this off first, or in the same deploy.

### Rolling back

Delete the `COGNITO_SES_EMAIL` variable (or set it to `false`) and deploy. The pool goes back to `COGNITO_DEFAULT` in place, with the 50-a-day limit; accounts, passwords and pending codes are untouched. If SES suspends sending or the sender loses verification, Cognito's emails stop too, so roll back the same way.

### What it changes in AWS

- **Cognito:** only the pool's `email_configuration`, through `UpdateUserPool`. In the AWS provider none of its arguments forces a new pool (only `alias_attributes`, `username_attributes` and `username_configuration` do), so both directions are in place. With the variable off the block is exactly what it was before #147, so a deploy shows no change to the pool.
- **A service-linked role:** on the first update to `DEVELOPER`, Cognito creates `AWSServiceRoleForAmazonCognitoIdpEmailService`, which can only send email through SES. The deploy role may create it: `ci.tf` allows `iam:CreateServiceLinkedRole` for `email.cognito-idp.amazonaws.com` next to the ECS and autoscaling services. PowerUserAccess already covers the Cognito and SES calls, and no role is passed, so nothing else is added. Cognito keeps the role after a rollback; it is free, and IAM lets you delete it only once no pool uses SES.
- **No SES identity policy.** Cognito sends through that service-linked role in the same account and Region, so the identity needs no sending-authorization policy. Cognito's docs describe one only for its default sender with a custom From address, or for an identity in another Region.

## Checking a deploy

1. Sign in, open **Settings** and check **Email me when long clones finish** is ticked.
2. Start a clone whose estimate is over 5 minutes (a long text). When it finishes, an email arrives with a link that opens the clone, highlighted, in **History**. Log out and open the link again: you are asked to log in and land back on the clone.
3. Untick the setting and start another long clone: no email.
4. A short clone, an anonymous clone and an admin's clone send nothing.
5. The API log (`/aws/lambda/<app_name>-api`) shows `Emailed the owner of completed job <id>`, never the address.

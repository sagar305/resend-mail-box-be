# AWS SES setup

The backend sends with Amazon SES and receives through an SES receipt rule that
drops each message into S3. This guide gets you every environment variable the
backend needs.

| Variable | What it is | Where you get it |
| --- | --- | --- |
| `AWS_REGION` | Region your SES domain is verified in | Step 1 |
| `AWS_ACCESS_KEY_ID` | Access key of a limited IAM user | Step 5 |
| `AWS_SECRET_ACCESS_KEY` | Its secret, shown once | Step 5 |
| `MAIL_BUCKET` | S3 bucket for received mail, bodies and attachments | Step 3 |
| `MAILBOX_ADDRESS` | The address you send from, on the verified domain | Step 2 |
| `INBOUND_PREFIX` | Optional, default `inbound/`. Must match the receipt rule | Step 4 |
| `SES_CONFIGURATION_SET` | Optional, for bounce and complaint events | Step 7 |
| `DAILY_SEND_QUOTA`, `SENDS_PER_SECOND` | Your SES limits | Step 6 |

Everything else (`MAILBOX_USER`, `MONGO_URI`, `SESSION_SECRET`, …) is unchanged.
`RESEND_API_KEY` is no longer used. Delete it.

## 1. Pick a region

Use **one** region for everything: the SES identity, the receipt rule and the
bucket. SES only receives mail in some regions. Check the *Email Receiving
endpoints* table at
<https://docs.aws.amazon.com/general/latest/gr/ses.html> before you choose.
`us-east-1` supports both sending and receiving.

→ `AWS_REGION=us-east-1` (or the region you chose)

## 2. Verify your domain

SES console → **Identities** → **Create identity** → **Domain**.

1. Enter your domain, e.g. `yourdomain.com`.
2. Tick **Use a custom MAIL FROM domain** and enter `mail.yourdomain.com`.
   This keeps SPF aligned with your domain, which matters for the inbox.
3. Keep **Easy DKIM** (RSA 2048) on.
4. Add the records SES shows at your DNS provider:
   - 3 DKIM `CNAME` records
   - MAIL FROM: an `MX` record (`10 feedback-smtp.<region>.amazonses.com`) and
     a `TXT` record (`v=spf1 include:amazonses.com ~all`) on `mail.yourdomain.com`
5. If you don't have one yet, add DMARC: `TXT` on `_dmarc.yourdomain.com` →
   `v=DMARC1; p=none; rua=mailto:you@yourdomain.com`

Wait until the identity shows **Verified**.

→ `MAILBOX_ADDRESS=Your Name <you@yourdomain.com>`

**Switching from Resend:** remove Resend's DKIM and SPF records only after the
SES identity is verified and a test mail has gone through.

## 3. Create the bucket

S3 console → **Create bucket**, in the same region. Keep **Block all public
access** on. Downloads use short-lived signed links.

Then go to **Permissions** → **Bucket policy** and let SES write to it.
Replace `BUCKET`, `ACCOUNT_ID` and `REGION`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowSESPuts",
      "Effect": "Allow",
      "Principal": { "Service": "ses.amazonaws.com" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::BUCKET/inbound/*",
      "Condition": {
        "StringEquals": { "AWS:SourceAccount": "ACCOUNT_ID" },
        "ArnLike": { "AWS:SourceArn": "arn:aws:ses:REGION:ACCOUNT_ID:receipt-rule-set/*" }
      }
    }
  ]
}
```

→ `MAIL_BUCKET=your-bucket-name`

## 4. Receive mail

1. SES console → **Email receiving** → **Create rule set**, then **Set as
   active**. Only one rule set can be active.
2. **Create rule**:
   - Recipient condition: `yourdomain.com` (or a subdomain such as `inbox.yourdomain.com`)
   - Action: **Deliver to S3 bucket** → your bucket, object key prefix `inbound/`
   - Leave spam and virus scanning on
3. DNS: add an `MX` record on the receiving domain →
   `10 inbound-smtp.<region>.amazonaws.com`

**Important:** if Google Workspace or another provider already receives mail
for `yourdomain.com`, don't change that domain's MX. Receive on a subdomain
(e.g. `inbox.yourdomain.com`) instead.

The backend picks new mail out of `inbound/` every minute and whenever the
inbox is opened. It then moves the raw file to `processed/`.

## 5. Create the IAM user and access key

IAM console → **Users** → **Create user** (e.g. `mailbox-app`), no console
access. Attach this inline policy, replacing `BUCKET`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["ses:SendEmail", "ses:SendRawEmail"],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::BUCKET/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::BUCKET"
    }
  ]
}
```

Open the user → **Security credentials** → **Create access key** → *Application
running outside AWS*. Copy both values now, because the secret is shown only
once.

→ `AWS_ACCESS_KEY_ID=AKIA…`
→ `AWS_SECRET_ACCESS_KEY=…`

## 6. Leave the sandbox

New SES accounts start in the **sandbox**:

- You can only send to verified addresses.
- The limit is 200 mails a day at 1 per second.

SES console → **Account dashboard** → **Request production access**. Describe
the use (a single-user mailbox), and explain that bounces and complaints are
handled.

Once approved, the dashboard shows your real limits. Set them:

→ `DAILY_SEND_QUOTA=` your *Daily sending quota*
→ `SENDS_PER_SECOND=` your *Maximum send rate*

Until then, the defaults (200 and 1) match the sandbox.

## 7. Optional: bounce and complaint events

SES pauses accounts whose bounce rate goes over ~5% or whose complaint rate
goes over ~0.1%. To watch these rates:

1. Create a configuration set (SES → **Configuration sets**).
2. Add an event destination (SNS or CloudWatch) for Bounce and Complaint.
3. Set `SES_CONFIGURATION_SET=<name>`.

Turn on the account-level suppression list for bounces and complaints
(SES → **Suppression list**).

## 8. Deploy

Set the variables above on Railway or Vercel and redeploy.

- **Railway / any long-running server:** a timer runs every minute. It sends
  scheduled mail when its time comes and pulls in new mail.
- **Vercel:** the every-minute cron (`/api/cron/resume-bulk`) does the same job,
  which needs the Pro plan. On Hobby (daily cron only), new mail still arrives
  when you open the inbox, but scheduled mail only goes out at the daily run or
  while the app is open.

Mail sent and received through Resend stays in Resend and is not imported.

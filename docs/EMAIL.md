# Email

The app emails applicants when a school admin approves or rejects their application, and when the applicant accepts an offer. The message is built in [`backend/statusEmail.js`](../backend/statusEmail.js) and sent by [`backend/email.js`](../backend/email.js), through one of two services:

| Service | Needs | Free limit | Code |
|---|---|---|---|
| **Gmail** (in use) | A Gmail account | About 500 emails a day | [`backend/gmailSender.js`](../backend/gmailSender.js) |
| **Resend** | A domain you own, verified with Resend | 100 a day, 3,000 a month | inside `email.js` |

If both are set up, Gmail is used.

**Why not Gmail's normal SMTP server (`nodemailer`)?** Render's free plan blocks the SMTP ports (25, 465 and 587). Both services above are called over ordinary HTTPS, which isn't blocked.

## Settings (Render → Environment)

| Variable | Value |
|---|---|
| `GMAIL_CLIENT_ID` | From Google Cloud (part 1 below) |
| `GMAIL_CLIENT_SECRET` | From Google Cloud. **Secret.** |
| `GMAIL_REFRESH_TOKEN` | From `npm run gmail-authorize` (part 2). **Secret.** It can only send email, not read the mailbox. |
| `GMAIL_SENDER` | The Gmail address emails come from, e.g. `yourschool@gmail.com` |
| `EMAIL_FROM_NAME` | Optional. The name applicants see. Defaults to `School Applications`. |
| `FRONTEND_URL` | Optional. Where links in emails point. Defaults to `https://school-application.vercel.app`. |

If email isn't fully set up, the server still starts. It logs `⚠️ Email is off: …` and sends nothing.

**Don't put these in your local `backend/.env`.** The local database holds old copies of real applications, so a local server that can send email could email real applicants while you test.

## One-time setup: Gmail (about 15 minutes)

### Part 1: Google Cloud

Sign in at **https://console.cloud.google.com** with the Gmail account the emails should come **from**.

1. **Create a project.** Click the project picker at the top, then **New project**. Name it `School Platform Email` and click **Create**. Make sure it's the selected project afterwards.
2. **Turn on the Gmail API.** Type `Gmail API` in the top search bar, open it, and click **Enable**.
3. **Set up the sign-in screen.** In the menu (☰), go to **APIs & Services → OAuth consent screen**; this opens *Google Auth Platform*. Click **Get started** and fill in:
   - App name `School Platform`, user support email = your Gmail, then **Next**
   - Audience: **External**, then **Next**
   - Contact email = your Gmail, then **Next**
   - Tick the agreement, then **Create**
4. **Publish it.** Open **Audience** and click **Publish app**, then **Confirm**. The status becomes *In production*.
   - Why: while it says *Testing*, Google cancels the app's access after 7 days and emails stop.
   - Publishing doesn't make anything public. It only means Google won't expire the access.
5. **Create the client.** Open **Clients**, click **Create client**, choose application type **Desktop app**, name it `School Platform`, and click **Create**.
   - The **Client ID** and **Client secret** appear. Google may only show the secret this once, so keep the window open (or click **Download JSON**) until part 2 is done.

### Part 2: Authorize (on your PC)

```powershell
cd backend
npm run gmail-authorize
```

1. Paste the **Client ID**, then the **Client secret**. The secret stays hidden as you type.
2. Your browser opens Google. Choose the same Gmail account.
3. You'll see *"Google hasn't verified this app."* That's normal for your own app: click **Advanced**, then **Go to School Platform (unsafe)**.
4. Leave **"Send email on your behalf"** ticked and click **Continue**. The tab says *Done*.
5. The terminal says **✅ Gmail is connected**, and a test email arrives in that Gmail inbox.
6. The four settings are now on your clipboard. Nothing secret is printed on screen.

### Part 3: Render

Open your backend service, go to **Environment**, click **Add from .env**, press **Ctrl+V**, add them, then choose **Save and deploy**.

If your Render page has no *Add from .env* button: paste into Notepad, copy each value into Render one by one, then close Notepad **without saving**.

**Then clean up the old Gmail password.** If `GMAIL_USER` or `GMAIL_PASS` exist in Render or in `backend/.env`, delete them; nothing uses them. `GMAIL_PASS` is a Google *app password*, which can read your whole mailbox, so also revoke it at https://myaccount.google.com/apppasswords.

## Check it works

**System Admin → Monitoring → External services → Email setup** should say *"Email is on: sending through Gmail as yourschool@gmail.com."* Type your own address and click **Send test email**. The panel shows "Sent" or the reason it failed. This checks production without creating a fake application. Each system admin can send 10 test emails an hour, because test emails share the daily limit with real ones.

## When it stops working

Google cancels the app's access if you **change that Google account's password**, **remove the app** at https://myaccount.google.com/permissions, the project goes **back to Testing**, or it **isn't used for 6 months**.

To fix it: run `npm run gmail-authorize` again, then replace `GMAIL_REFRESH_TOKEN` in Render and choose **Save and deploy**. The client ID and secret stay the same.

## When an email fails

The status change is always saved. The school admin sees a yellow message such as *"Application approved, but the applicant wasn't emailed: (reason). Please let them know another way."*

| Reason shown | What to do |
|---|---|
| email isn't set up on the server yet | Add the four `GMAIL_*` settings in Render (part 3). |
| the app's Gmail access has expired or was removed | See *When it stops working*. |
| Gmail rejected the app's sign-in details | `GMAIL_CLIENT_ID` or `GMAIL_CLIENT_SECRET` is wrong. Copy them again from Google Cloud → Clients. |
| the Gmail API isn't enabled | Part 1, step 2. |
| Gmail's daily sending limit was reached | About 500 a day. It resets after 24 hours. |
| the recipient's email address looks invalid | The applicant typed a bad address. Contact them another way. |
| the sender address (GMAIL_SENDER) isn't valid | Set it to just the address, e.g. `yourschool@gmail.com`. |

The full error is in Render → Logs (search for `[email]`). Monitoring also counts sent and failed emails (`emails_sent_total` in Grafana).

## If you get a domain later: Resend

Emails from your own domain (`noreply@yourschool.co.za`) look more official.

1. In Resend, go to **Domains → Add Domain** and enter a subdomain such as `mail.yourschool.co.za`.
2. Add the DNS records Resend shows at the company your domain's nameservers point to.
3. Click **Verify** and wait for **Verified**.
4. In Render, set `RESEND_API_KEY` and `RESEND_FROM_EMAIL` (e.g. `School Applications <noreply@mail.yourschool.co.za>`), and **delete the four `GMAIL_*` settings**, because Gmail is used whenever it's set up.

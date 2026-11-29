# Setting up Gmail drafts and Save to Drive

This is a one-time setup on your computer. It lets Nightshift put a draft into your Gmail drafts, or save it as a Google Doc in your Drive, when you press a button on a draft page. It takes about 15 minutes and costs nothing.

You make your own small "app" in Google Cloud. Nightshift then signs in to Google as that app, with your permission. Nobody else is involved, and no one else's app sees your mail or files.

## What Nightshift can and cannot do with this access

It can:

- Put a draft into your Gmail Drafts folder when you press **Put in Gmail drafts**. The email holds only the draft itself, with its title as the subject.
- Make one folder in your Drive called **Nightshift drafts**, and save a draft there as a Google Doc when you press **Save to Drive**.
- Read your Google account's email address, to show you which account is connected.

It cannot, and does not:

- Send any email. Google's Gmail permission ("compose") would allow sending, but Nightshift has no way to send: there is no send code anywhere in it. A draft waits in Gmail until you open it and press Send yourself.
- Read your inbox or your other mail.
- See or change any Drive file it did not make itself. The Drive permission ("drive.file") only covers files Nightshift created.
- Act on its own. Only your own button press reaches Google. No agent can reach Google, and agents are never given any Google access.
- Send applicant pages anywhere. Applicant pages and the High Signal sample never go to Google.

The sign-in is kept on your computer only, encrypted, inside Nightshift's own database. It is never shown in the browser, the logs or the Activity list.

## Before you start

- A Google account (a personal Gmail account works).
- Nightshift installed and working.
- Open Nightshift at **http://127.0.0.1:4747** (not "localhost"). Google sends you back to that exact address after you sign in, and your Nightshift sign-in belongs to it.

## Steps

1. **Open Google Cloud.** Go to https://console.cloud.google.com and sign in with your Google account. If it asks you to agree to the terms of service, agree. You do not need to add a payment method.

2. **Make a project.** At the top of the page, click the project picker, then **New project**. Name it `Nightshift`, then click **Create**. When it is ready, make sure `Nightshift` is the project shown at the top.

3. **Turn on the Gmail API.** In the search bar at the top, type `Gmail API`, open it, and click **Enable**.

4. **Turn on the Google Drive API.** Search for `Google Drive API`, open it, and click **Enable**.

5. **Set up the sign-in screen (the OAuth consent screen).** In the menu, go to **APIs & Services**, then **OAuth consent screen**. (Google may call this section **Google Auth Platform**, with pages named Branding, Audience, Data Access and Clients.) Click **Get started** if you see it, then fill in:
   - App name: `Nightshift`
   - User support email: your own email
   - Audience: **External**
   - Contact information: your own email
   - Agree to the policy, then click **Create**.

6. **Add yourself as a test user.** Open **Audience** (or the "Test users" part of the consent screen). Under **Test users**, click **Add users**, type your own Gmail address, and save. Leave the publishing status as **Testing** for now (see "Testing or In production" below).

7. **Add the permissions (scopes).** Open **Data Access** (or "Scopes"), click **Add or remove scopes**, and tick or paste these four, then save:
   - `openid`
   - `email` (it may show as `.../auth/userinfo.email`)
   - `https://www.googleapis.com/auth/gmail.compose`
   - `https://www.googleapis.com/auth/drive.file`

   Google may mark the Gmail one as "restricted". That is expected; for your own use as a test user it works without any review.

8. **Make the client.** Open **Clients** (or **Credentials**, then **Create credentials**, then **OAuth client ID**). Choose:
   - Application type: **Web application**
   - Name: `Nightshift on this computer`
   - Under **Authorized redirect URIs**, click **Add URI** and paste exactly:

     `http://127.0.0.1:4747/api/connections/google/callback`

     If you changed Nightshift's port (`PORT` in `.env`), use that number instead of 4747.
   - Click **Create**.

9. **Copy the client ID and secret.** Google shows a **Client ID** and a **Client secret**. Copy both now: Google may not show the secret again (you can always make a new one). Treat the secret like a password. Never share it or put it anywhere but `.env`.

10. **Put them in `.env`.** Open the `.env` file in the Nightshift folder with a text editor and add two lines at the end:

    ```
    GOOGLE_CLIENT_ID=paste-the-client-id-here
    GOOGLE_CLIENT_SECRET=paste-the-client-secret-here
    ```

    Save the file. `.env` is never committed or shared.

11. **Restart Nightshift.** Stop it with Ctrl+C, then run `npm start` again. To check, run `npm run doctor`: the Google line should say both are set. It never prints the values.

12. **Connect.** In Nightshift, Gmail and Drive appears once you have copied or saved three drafts (Chief offers it, at most one offer a day), or straight away if you ask Chief, for example "Can you put this in my Gmail?". Press **Connect Google**. Google asks you to pick your account. Because the app is yours and not reviewed by Google, it shows a screen saying Google has not verified this app: as a test user you can click **Continue**. Leave both boxes (Gmail and Drive) ticked and click **Continue**. You land back in Nightshift, and the line under the company name shows `Google: your@gmail.com`.

Each company in Nightshift has its own connection, so you can connect the same Google account, or a different one, to each company. Repeat step 12 in each company where you want it. The High Signal sample never connects.

## Testing or In production

While the app's publishing status is **Testing**, Google ends the sign-in after about 7 days. Nightshift then shows **Reconnect Google** (in the line under the company name and on draft pages). Press it, sign in again, and you are back. Nothing is lost: the Drive folder stays the same.

If the weekly reconnect bothers you, you can set the publishing status to **In production** (on the Audience page, **Publish app**). For an app only you use, Google does not require a review to do that, but because the Gmail permission is a restricted one, Google keeps showing the "not verified" warning at each sign-in, and you click through it once each time (on some screens it is under **Advanced**). Unverified apps are also limited to a small number of users, which does not matter for one person. In production, the sign-in does not end after 7 days. Google changes these rules from time to time, so check Google's current help pages on "unverified apps" and "OAuth app publishing status" before you choose. Either way works with Nightshift.

## Cost

Free. The Gmail API and the Google Drive API cost nothing for this kind of use, and the project needs no payment method.

## Disconnecting

In Nightshift: the profile picture menu (top right), **Manage companies**, the current company's row, **Disconnect**, then confirm. Nightshift forgets the sign-in and asks Google to cancel it. Drafts and docs already in Gmail or Drive stay there.

You can also remove the access from Google's side at any time: https://myaccount.google.com/permissions, find Nightshift, and remove it. Nightshift then shows Reconnect Google the next time you press a Google button.

To turn the whole thing off on this computer, delete the two `GOOGLE_` lines from `.env` and restart. Nothing Google shows in Nightshift after that.

## If something goes wrong

- **"redirect_uri_mismatch" at Google.** The address in step 8 must match exactly, including `http`, `127.0.0.1`, the port, and the path. Fix it in Google Cloud and wait a minute.
- **You land on Nightshift's sign-in page after connecting.** You opened Nightshift at `localhost` instead of `127.0.0.1`. Sign in, then use http://127.0.0.1:4747 from now on and connect again.
- **"Google did not give access to both Gmail drafts and Drive".** You unticked a box on Google's screen. Connect again and leave both ticked.
- **"Google refused ... check that the Gmail API and the Google Drive API are on".** Do steps 3 and 4 again in the same project.
- **"access_denied" or "the app is blocked".** Make sure your own address is a test user (step 6).

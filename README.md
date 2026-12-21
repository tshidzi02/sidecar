# Sidecar: AI interview practice coach

```
public/index.html        the app (single page)
functions/index.js       API proxy on Cloud Functions; holds your keys, checks the access code
local/proxy_server.py    the same proxy for running on your own computer
```

**How it keeps your API key safe:** the browser never sees your key. On the live site, `/api/...` goes to a Cloud Function that reads the key from Google Secret Manager.

The function also protects your bill:
- **Simulation mode** works for anyone, with no code.
- **Live AI answers** need the access code.
- **Limits:** at most 15 answers per person every 10 minutes, at most 2 servers running at once, and a fixed model and answer length.

## Put it live (VS Code terminal)

```powershell
.\scripts\setup-firebase.ps1
```

The script asks a few questions, then does the rest:
1. **Project:** use your **TexNest project**. It's already on the Blaze plan, which Cloud Functions need. Sidecar gets its own address (`https://sidecar-mutshidzi.web.app`) and its own functions group called `sidecar`, so TexNest isn't touched.
2. **Keys:** saves your Anthropic key (and an OpenAI key if you have one) as secrets. If `local\.env` exists, it reads the keys from there.
3. **Access code:** makes one up for you, saves it, and prints it with a share link.
4. **Deploy:** puts the site and the function live.

After that, use `.\update.ps1` (or just `update`) to redeploy.

To change the access code, run the setup again, or use:
`firebase functions:secrets:set SIDECAR_ACCESS_CODE` then `.\update.ps1`

## Run it on your computer

```powershell
.\dev.ps1
```

The first time, it creates `local\.env`. Paste your key into it and run `.\dev.ps1` again. It starts the local proxy and opens the page. No access code is needed locally.

## Updating from a zip

Put the new `sidecar*.zip` in Downloads, then double-click `Update_Sidecar.bat` (or run `.\update-sidecar.ps1`). The updater:
- backs up any replaced files
- keeps your `.firebaserc`, your `.env` files and your site name
- installs function packages only if they changed

## Cost note

Each live answer is one Claude call (about 1–2k tokens). Set a monthly budget alert in the Google Cloud console under Billing → Budgets & alerts so a shared code can never surprise you.

"""
Sidecar — local API proxy
==========================
The Anthropic (and OpenAI) APIs block direct browser requests (CORS).
This proxy sits in between:

    browser  →  this proxy (holds your key)  →  Anthropic API

SETUP — two steps:

  1. Create a file called  .env  in the same folder as this script:

        ANTHROPIC_API_KEY=sk-ant-your-key-here

     (no quotes, no spaces around =). Add .env to .gitignore so it's
     never committed.

  2. Install deps and run:

        pip install flask requests flask-cors python-dotenv
        python proxy_server.py

The proxy prints a status line on startup so you can confirm the key loaded.
"""

import os
import sys
import requests
from flask import Flask, request, jsonify
from flask_cors import CORS

# python-dotenv loads .env from the current directory into os.environ.
# If the package isn't installed we fall back to env vars silently.
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

app = Flask(__name__)
CORS(app)

ANTHROPIC_URL = "https://api.anthropic.com/v1/messages"
ANTHROPIC_MODEL = os.environ.get("SIDECAR_ANTHROPIC_MODEL", "claude-sonnet-4-6")
OPENAI_MODEL = os.environ.get("SIDECAR_OPENAI_MODEL", "gpt-4o-mini")


def build_body(provider, data):
    """The page sends { system, message }. The model and limits are chosen here,
    the same way the live Cloud Function does it."""
    data = data or {}
    if "message" not in data:  # old-style full request body
        return data
    system, message = data.get("system", ""), data.get("message", "")
    if provider == "anthropic":
        return {"model": ANTHROPIC_MODEL, "max_tokens": 1024, "system": system,
                "messages": [{"role": "user", "content": message}]}
    return {"model": OPENAI_MODEL, "max_tokens": 1024,
            "messages": [{"role": "system", "content": system},
                         {"role": "user", "content": message}]}
OPENAI_URL    = "https://api.openai.com/v1/chat/completions"


# ── health / debug ────────────────────────────────────────────────────────────
@app.route("/health")
def health():
    """Quick check: visit http://localhost:8787/health in the browser."""
    ant = bool(os.environ.get("ANTHROPIC_API_KEY"))
    oai = bool(os.environ.get("OPENAI_API_KEY"))
    return jsonify({
        "status": "ok",
        "ANTHROPIC_API_KEY": "set ✓" if ant else "MISSING ✗",
        "OPENAI_API_KEY":    "set ✓" if oai else "not set",
    })


# ── Anthropic ─────────────────────────────────────────────────────────────────
@app.route("/api/anthropic", methods=["POST"])
def anthropic():
    key = os.environ.get("ANTHROPIC_API_KEY")
    if not key:
        print("[proxy] ERROR: ANTHROPIC_API_KEY is not set. "
              "Add it to a .env file next to proxy_server.py", file=sys.stderr)
        return jsonify({"error": "ANTHROPIC_API_KEY not set — see proxy terminal"}), 500

    try:
        resp = requests.post(
            ANTHROPIC_URL,
            headers={
                "content-type": "application/json",
                "x-api-key": key,
                "anthropic-version": "2023-06-01",
            },
            json=build_body("anthropic", request.get_json()),
            timeout=60,
        )
        print(f"[proxy] Anthropic → {resp.status_code}")
        return (resp.text, resp.status_code, {"Content-Type": "application/json"})
    except Exception as e:
        print(f"[proxy] Exception calling Anthropic: {e}", file=sys.stderr)
        return jsonify({"error": str(e)}), 502


# ── OpenAI ────────────────────────────────────────────────────────────────────
@app.route("/api/openai", methods=["POST"])
def openai_route():
    key = os.environ.get("OPENAI_API_KEY")
    if not key:
        return jsonify({"error": "OPENAI_API_KEY not set — see proxy terminal"}), 500

    try:
        resp = requests.post(
            OPENAI_URL,
            headers={
                "content-type": "application/json",
                "authorization": f"Bearer {key}",
            },
            json=build_body("openai", request.get_json()),
            timeout=60,
        )
        print(f"[proxy] OpenAI → {resp.status_code}")
        return (resp.text, resp.status_code, {"Content-Type": "application/json"})
    except Exception as e:
        print(f"[proxy] Exception calling OpenAI: {e}", file=sys.stderr)
        return jsonify({"error": str(e)}), 502


# ── startup ───────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    ant_key = os.environ.get("ANTHROPIC_API_KEY")
    if ant_key:
        print("[proxy] ANTHROPIC_API_KEY loaded ✓")
    else:
        print("[proxy] ⚠  ANTHROPIC_API_KEY not found. "
              "Create a .env file with: ANTHROPIC_API_KEY=sk-ant-...")

    print("[proxy] Starting on http://127.0.0.1:8787")
    print("[proxy] Health check: http://localhost:8787/health")
    app.run(host="127.0.0.1", port=8787, debug=False)
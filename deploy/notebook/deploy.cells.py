# The source of deploy/Deploy_AI_Capacity_Planner.ipynb, in the "percent" format that scripts/build-deploy-notebook.mjs reads.
# Edit this file, then run: node scripts/build-deploy-notebook.mjs   (the notebook is generated: do not edit it by hand)
#   "# %% [markdown]"            a text cell; every line of it is a comment
#   "# %%"                       a code cell
#   '# %% tags=["parameters"]'   the code cell whose values Fabric lets a pipeline, a schedule or a job override
# A convention that test/deploy-notebook.test.js relies on: a code cell either only defines things (imports, constants, functions) or only does things.
# The tests import the cells that define; "Run all" runs the cells that do.

# %% [markdown]
# # Deploy the AI Capacity Planner from a Fabric notebook
#
# This notebook deploys the **AI Capacity Planner** from inside Fabric: a Fabric app built with the Rayfin CLI, and the Microsoft Foundry agent (the Advisor) that helps a
# capacity administrator forecast the extra capacity that AI-generated DAX needs. It is the notebook form of the two commands in the repository's README. It runs the
# repository's own scripts and does not re-implement them:
#
# - step 1, `scripts/provision.mjs`: the Azure resource group with the Microsoft Foundry account, project and model deployment, the Azure AI User role of the person who
#   deploys, and the Foundry Skills and the advisor agent;
# - step 2, `scripts/deploy-rayfin.mjs`: the Fabric workspace and app (`rayfin up`), the connector to FUAM, and the secrets that tell the app's functions where the advisor is.
#
# Every step can be run again, so run the notebook again to update. The full guide is `docs/deploy-from-notebook.md` in the repository.
#
# **Status.** This notebook (version 1.0.0) was run in a Fabric workspace on 8 December 2026, in one tenant, after its first runs of 23 November 2026, and its Python and the scripts it starts are tested without a cloud: see "What was tested" in
# the guide for what ran and what was not tried. Start with `mode = "check"`, which creates nothing.
#
# **Deploy in 5 steps**
#
# 1. **Check what you need** (the list is below, and in the README). This notebook uses the Python runtime (not Spark) and needs no lakehouse.
# 2. **Get the project.** You are given the release zip (`ai-capacity-planner-v1.0.0.zip`): open **Resources** in this notebook (the left pane), choose **Built-in** and upload the zip there,
#    without unzipping it. (A copy of the repository that is public needs nothing: the notebook downloads it at `ref`.)
# 3. **Set the parameters** in the next cell: `subscription_id`, `fuam_workspace` (the name of the workspace that holds FUAM: the deployment does not look for it by itself), the models the app may read
#    (`allowed_model_ids`, the ids of the semantic models, or `allow_all_models = True`: see "Which models the app may read" below) and, for a private
#    repository, `source_zip = "builtin/<the name of the zip>"`. Leave `mode = "check"` the first time: it also tells where your account can read FUAM's core model.
# 4. **Select Run all.** The notebook installs the tools it needs in this session and asks you to sign in: it prints a code and an address; open the
#    address in a browser, enter the code and sign in. Read the result of the check. When it is clean, set `mode = "deploy"` and select **Run all** again.
#    Plan for 15 to 25 minutes in all (an estimate, not yet measured for this project); keep this tab open while it runs.
# 5. **Open the app** at the address that the last cell prints. Each person who uses it needs read access to FUAM's core semantic model (Read and Build, the permissions the Rayfin connector's queries need; the last cell says how).
#
# **The modes**
#
# | `mode` | What it does | Creates something |
# |---|---|---|
# | `check` | The prerequisite checks of both steps (FUAM included, which says where your account can read FUAM's core model when `fuam_workspace` is blank; and a look-up of every id of `allowed_model_ids`) and a preview of the Azure part (`--what-if`). It needs `allowed_model_ids` or `allow_all_models = True`. | no |
# | `deploy` | The checks, then step 1, then step 2. It refuses to start while `fuam_workspace` is blank, unless `skip_fuam = True`, and while neither `allowed_model_ids` nor `allow_all_models = True` is set. | yes |
# | `update-agents` | Only the Foundry Skills and agent (`scripts/deploy-agents.mjs`). It needs the state of a deployment made in this session. | yes |
# | `selftest` | Installs the tools, downloads the project and tests that everything starts, without a sign-in. It shows a report: the run ends normally when everything passes, and with an error (so a job fails) when something does not. | no |
#
# **What you need**
#
# - A Fabric capacity to run this notebook, and outbound internet access from it to GitHub, nodejs.org, PyPI and Microsoft services (the guide lists the addresses).
# - **FUAM** (Fabric Unified Admin Monitoring) deployed in the tenant: the planner reads the capacity's load from its core semantic model, `FUAM_Core_SM`. Name the workspace that holds it in
#   `fuam_workspace` (and the model in `fuam_model` when it is not called `FUAM_Core_SM`); to deploy without FUAM, set `skip_fuam = True`.
# - For the account that signs in: Owner of the Azure subscription (or Contributor with User Access Administrator), and an active Fabric capacity on which it can create a
#   workspace and a Rayfin app, with the Viewer role on FUAM's workspace and Build on its core model. Enough model quota in the region.
# - For the optional connection to the Capacity Events accelerator (`capacity_events_uri`): administrator of its KQL database, and permission to create a Microsoft Entra
#   app registration.
#
# **Which models the app may read**
#
# The app's functions run as the person who deploys, so without a limit every person who can open the app could run model inspection, value look-ups and test queries on every semantic model that you can read.
# A deployment therefore always says which models the app may read, and `mode = "check"` and `mode = "deploy"` stop, before anything is done, until it does:
#
# - `allowed_model_ids`: the ids of the semantic models, separated by commas (recommended). Open a model in Fabric: its id is the GUID after `/semanticmodels/` (or `/datasets/`) in the address; the GUID after
#   `/groups/` is its workspace. The check looks up every id (the model's name, its workspace, the name and state of its capacity) and refuses one that your account cannot read.
# - `allow_all_models = True` instead: the app may read every semantic model that you can read. Use it only when every person who can open the app may see all of them.
#
# **Which model the Advisor runs on**
#
# `model` is `gpt-6.1-terra` (the default) or `gpt-6.1-sol`: the evals of this repository passed on both. Any other model is refused: to run one, deploy it in your own Foundry
# project, publish the agent there and set `foundry_endpoint`. `model_version` stays blank unless you want another version of that model. The guide says when each model retires and what to do then.
#
# **Security**
#
# - The notebook never prints a token or a secret. The deployment state, which holds the client secret of the optional Capacity Events reader, stays in the
#   temporary folder of this session and is never printed.
# - The Azure CLI sign-in is kept in that folder too. Both disappear when the session ends.
# - A private repository needs either its zip (upload it to the Resources of this notebook and set `source_zip`: nothing else to create) or a GitHub token.
#   A token goes in an Azure Key Vault secret whose address you give in `github_token_secret`; it is read with `notebookutils` and sent to GitHub only.
#
# **Signing in without a device code (the notebook path was not tested; a terminal deployment as a service principal was)**
#
# Put the client id and the client secret of a service principal in two Azure Key Vault secrets, give their addresses in `sp_client_id_secret` and
# `sp_client_secret_secret`, and set `tenant_id`. The notebook then runs `az login --service-principal` and asks nobody. The service principal needs the
# same Azure rights as a person, and your Fabric tenant has to let service principals use the Fabric APIs. The app is owned by the identity that deploys it, so it
# would be owned by the service principal. The session has to be able to reach the vault: a vault whose public network access is disabled cannot be read from a notebook.

# %% tags=["parameters"]
# Edit these values, then select Run all. Only mode, subscription_id, fuam_workspace, allowed_model_ids (or allow_all_models) and, for a private repository, source_zip need your attention at first.

# ---- What to do ---------------------------------------------------------------------------------------------------------------------------
mode = "check"                  # "check" (reads only), "deploy", "update-agents" or "selftest"
subscription_id = ""            # the Azure subscription that will hold the Foundry resources (needed by check and deploy)

# ---- Where the project comes from ---------------------------------------------------------------------------------------------------------
source_zip = ""                 # blank: download the project from GitHub (public). Private: the zip (Code, Download ZIP) uploaded to the Resources of this notebook, e.g. "builtin/fabric-ai-capacity-planner-rayfin-foundry-main.zip"
repo = "aantonellims/fabric-ai-capacity-planner-rayfin-foundry"   # the GitHub download: owner/name
DEFAULT_REF = "v1.0.0"         # the one place that says which version of the project the notebook downloads when ref is left as it is: the tag of this release (the files of the release are the zip that source_zip points at)
ref = DEFAULT_REF               # the GitHub download: a branch, a tag or a commit of the repository
github_token_secret = ""        # a private repository without a zip: the Azure Key Vault secret URL of a GitHub token that can read it

# ---- What is deployed, and where ----------------------------------------------------------------------------------------------------------
environment = "cuplanner"       # 3 to 20 lowercase letters or digits; every name the deployment creates starts from it
location = "swedencentral"      # Azure region of the Foundry resources
model = "gpt-6.1-terra"         # the model of the Foundry deployment: "gpt-6.1-terra" or "gpt-6.1-sol" (both validated); the guide says when each retires. Blank: gpt-6.1-terra
model_version = ""              # blank: the version this project deploys for that model; set it only to deploy another version of it
model_capacity = ""             # blank: 600 thousand tokens per minute for the model deployment, or what is free when that is less (200 at least); a number sets it exactly
fabric_capacity_name = ""       # blank: the only active Fabric capacity you can use (with several, the run stops and lists them)
workspace_name = ""             # blank: the workspace "AI Capacity Planner" (created when it does not exist, used as it is when it does); name another one for a second environment

# ---- What the planner reads ---------------------------------------------------------------------------------------------------------------
fuam_workspace = ""             # needed to deploy, unless skip_fuam: the name (or id) of the workspace that holds FUAM's core semantic model. Left blank, mode "check" says where your account can read it
fuam_model = "FUAM_Core_SM"     # the name (or id) of FUAM's core semantic model in that workspace; blank means FUAM_Core_SM
skip_fuam = False               # True deploys without the FUAM connector, instead of fuam_workspace (the app then reads the Capacity Metrics model, if you connect it, or takes numbers by hand)
capacity_metrics_workspace_id = ""   # optional, and not supported by Microsoft: the workspace of the Fabric Capacity Metrics model, to let the planner read it
capacity_metrics_model_id = ""  # the id of the Capacity Metrics semantic model (with capacity_metrics_workspace_id)
capacity_events_uri = ""        # optional: the query address of the "Capacity Utilization" KQL database of the Capacity Events accelerator (lets the planner read the cost of its test queries)
capacity_events_database = ""   # blank: "Capacity Utilization"
allowed_model_ids = ""          # needed to check or deploy, unless allow_all_models: comma-separated semantic model ids, the only models the app may read (the id is the GUID after /semanticmodels/ in the model's address)
allow_all_models = False        # True instead of allowed_model_ids: the app may read EVERY model that you can read. Every user of the app can then run inspection, value look-ups and test queries on all of them, as you

# ---- Using a Foundry project you already have ---------------------------------------------------------------------------------------------
foundry_endpoint = ""           # with mode "deploy" only the Fabric app is deployed, against this project (https://<account>.services.ai.azure.com/api/projects/<project>) whose agent you deployed yourself

# ---- Signing in ---------------------------------------------------------------------------------------------------------------------------
tenant_id = ""                  # blank: the tenant of the account that signs in
sp_client_id_secret = ""        # advanced: Key Vault secret URL holding a service principal's client id, to sign in without a device code
sp_client_secret_secret = ""    # advanced: Key Vault secret URL holding that service principal's client secret

# %%
# Helpers 1 of 3: settings, messages, and running commands with live output. This cell only defines things.
import hashlib
import json
import os
import platform
import queue
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlparse

WORK = Path(tempfile.gettempdir()) / "cuplanner-deploy"   # everything this notebook keeps; it lasts as long as this session
TOOLS = WORK / "tools"
REPO_DIR = WORK / "repo"
MODES = ("check", "deploy", "update-agents", "selftest")
NODE_FLOORS = {20: (20, 19, 0), 22: (22, 12, 0), 24: (24, 0, 0)}   # the Node.js the project supports: the oldest of each line (Vite 8, which builds the app, needs 20.19 and 22.12); the same as scripts/preflight.mjs
NODE_INSTALL_MAJOR = 24         # the line that is downloaded when none of them is installed
MIN_AZ = (2, 50, 0)
MIN_AZD = (1, 37, 0)
# The tools this notebook installs when the session has none that is recent enough (MIN_AZ, MIN_AZD): the versions the deployment was validated with, in one place. The Azure CLI is installed
# from PyPI at that version. azd is downloaded from the archive of that release, and checked against its SHA-256: the GitHub release of azd lists the same digest for each archive.
AZ_PIN = "2.94.1"
AZD_PIN = "1.40.1"
AZD_SHA256 = {"x64": "ad3efa62f949487b86cfb06dee54c7514438565e0575ebb65b67616bb27613ff", "arm64": "5e1813cb8b7a36311c531b2f81f8b077b10f46534e98340b78005993c759b4eb"}
GUID = re.compile(r"^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")
STARTED = time.time()
RESULTS = []                    # what each step found; the self-test report is made from it
TIMINGS = {}                    # the seconds each step took


def say(text=""):
    print(text, flush=True)


def heading(title):
    say(f"\n==> {title}")


def banner(lines):
    width = max(len(line) for line in lines)
    say("\n" + "#" * (width + 4))
    for line in lines:
        say(f"# {line.ljust(width)} #")
    say("#" * (width + 4) + "\n")


def hide_secrets(text):
    """No tool may put a token in the notebook's output, so the shape of a token is hidden in every line that is shown."""
    text = re.sub(r"\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?", "[token hidden]", text)
    return re.sub(r"\bBearer\s+[\w.~+/=-]{16,}", "Bearer [token hidden]", text, flags=re.IGNORECASE)


@contextmanager
def timed(step):
    started = time.time()
    try:
        yield
    finally:
        TIMINGS[step] = round(time.time() - started, 1)


def record(step, ok, detail):
    RESULTS.append({"step": step, "ok": ok, "detail": detail, "seconds": TIMINGS.get(step)})
    seconds = f" ({TIMINGS[step]} s)" if step in TIMINGS else ""
    say(f"[{'ok' if ok else 'FAILED'}] {step}: {detail}{seconds}")


def attempt(p, step, work, *args):
    """Runs work(*args) as a named step and records its short result. In the self-test a failure is recorded and the run goes on, so that the report
    shows every problem at once. In every other mode a failure stops the notebook."""
    try:
        with timed(step):
            detail = work(*args)
    except Exception as error:
        if p["mode"] != "selftest":
            raise
        record(step, False, f"{error.__class__.__name__}: {str(error)[:400]}")
        return False
    record(step, True, detail)
    return True


class StepFailed(RuntimeError):
    """A command stopped with an error. The message ends with the last lines of its own output."""


def pump(stream, lines):
    """Reads a command's output on a thread, so that the notebook can keep showing signs of life. None marks the end of the output."""
    for line in stream:
        lines.put(line)
    lines.put(None)


def run(command, label, cwd=None, quiet=False, check=True, timeout=None, on_line=None, show=True):
    """Runs a command and shows its output line by line as it arrives. Returns an object with code, lines (the last 200) and stopped.
    quiet: show only a sign of life every 30 seconds, for long installs.  on_line: called with each line; when it returns True the command is stopped.
    check: raise StepFailed unless the command ends with exit code 0.  timeout: seconds after which the command is stopped.
    show=False keeps the command line out of the output (it holds a secret)."""
    if show:
        say("$ " + shlex.join(command))
    executable = shutil.which(command[0])
    if executable is None:
        raise StepFailed(f"{label}: {command[0]} was not found on the PATH.")
    process = subprocess.Popen([executable, *command[1:]], cwd=cwd, env=dict(os.environ, PYTHONUNBUFFERED="1"), stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace", bufsize=1)
    lines = queue.Queue()
    threading.Thread(target=pump, args=(process.stdout, lines), daemon=True).start()
    tail = []
    started = last_sign = time.time()
    gone_since = None
    stopped = timed_out = False
    try:
        while True:
            try:
                line = lines.get(timeout=1)
            except queue.Empty:
                now = time.time()
                if process.poll() is not None:
                    gone_since = gone_since or now
                    if now - gone_since >= 3:
                        break       # the command has ended, but a process that it started still holds its output open
                if timeout and now - started > timeout and not timed_out:
                    timed_out = True
                    process.kill()
                elif quiet and now - last_sign >= 30:
                    say(f"  ... {label} is still running ({int(now - started)} s)")
                    last_sign = now
                continue
            gone_since = None
            if line is None:
                break
            line = hide_secrets(line.rstrip("\r\n"))
            tail = (tail + [line])[-200:]
            if not quiet:
                say(line)
            if on_line and not stopped and on_line(line):
                stopped = True
                process.terminate()
    except BaseException:
        process.kill()
        raise
    code = process.wait()
    if check and not stopped and (code != 0 or timed_out):
        reason = f"did not finish within {timeout} seconds" if timed_out else f"stopped with exit code {code}"
        raise StepFailed(f"{label} {reason}. The end of its output:\n" + "\n".join(tail[-15:]))
    return SimpleNamespace(code=code, lines=tail, stopped=stopped)


def add_to_path(folder):
    folder = str(folder)
    if folder not in os.environ["PATH"].split(os.pathsep):
        os.environ["PATH"] = folder + os.pathsep + os.environ["PATH"]


def probe(name, args, timeout=120):
    """The output of a quick command, or "" when the tool is missing or fails. It is how the notebook finds out what is already installed."""
    executable = shutil.which(name)
    if executable is None:
        return ""
    try:
        done = subprocess.run([executable, *args], capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL,
                              env=dict(os.environ, PYTHONUNBUFFERED="1"))
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return done.stdout if done.returncode == 0 else ""


def parse_version(text):
    match = re.search(r"(\d+)\.(\d+)\.(\d+)", text or "")
    return tuple(int(part) for part in match.groups()) if match else None


def at_least(version, minimum):
    return version is not None and version >= minimum


# %%
# Helpers 2 of 3: the tools the project's scripts need (Node.js, the Azure CLI, azd). They are installed without administrator rights, in TOOLS. This cell only defines things.
class DownloadRefused(RuntimeError):
    def __init__(self, url, status):
        parsed = urlparse(url)
        super().__init__(f"{parsed.netloc} answered HTTP {status} for {parsed.path}")
        self.status = status


def platform_tags():
    """The names that nodejs.org and the azd releases use for this machine: ("linux", "x64" or "arm64")."""
    system = platform.system().lower()
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine().lower())
    if system != "linux" or arch is None:
        raise RuntimeError(f"This notebook installs tools only on Linux (x86-64 or arm64), the system of Fabric notebooks; this is {platform.system()} "
                           f"{platform.machine()}. Install Node.js 20.19+, 22.12+ or 24, the Azure CLI 2.50+ and azd 1.37+ yourself.")
    return system, arch


def get_text(url):
    import requests    # part of the Fabric runtime
    try:
        response = requests.get(url, timeout=(15, 60))
    except requests.RequestException as error:
        raise RuntimeError(f"Could not reach {urlparse(url).netloc} ({error.__class__.__name__}). Check that this workspace can open outbound "
                           "connections to it (docs/deploy-from-notebook.md, Troubleshooting).") from None
    if response.status_code != 200:
        raise DownloadRefused(url, response.status_code)
    return response.text


def download(url, destination, headers=None, sha256=None):
    """Downloads a file to disk in pieces and returns its size in bytes. The query part of the address (it can hold a token) is never shown."""
    import requests    # part of the Fabric runtime
    parsed = urlparse(url)
    say(f"  downloading from {parsed.netloc}{parsed.path}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    size = 0
    try:
        with requests.get(url, headers=headers, stream=True, timeout=(15, 120)) as response:
            if response.status_code != 200:
                raise DownloadRefused(url, response.status_code)
            with open(destination, "wb") as file:
                for piece in response.iter_content(1 << 20):
                    file.write(piece)
                    digest.update(piece)
                    size += len(piece)
    except requests.RequestException as error:
        raise RuntimeError(f"Could not reach {parsed.netloc} ({error.__class__.__name__}). Check that this workspace can open outbound "
                           "connections to it (docs/deploy-from-notebook.md, Troubleshooting).") from None
    if sha256 and digest.hexdigest() != sha256:
        destination.unlink()
        raise RuntimeError(f"{destination.name} does not match its published checksum, so it was removed. Run again.")
    return size


def unpack_tar(archive, destination):
    with tarfile.open(archive) as bundle:
        try:
            bundle.extractall(destination, filter="data")
        except TypeError:       # a Python without extraction filters
            bundle.extractall(destination)


def supported_node(text):
    """Whether this is a Node.js of a line the project supports and at least the oldest of that line (an older 20.x or 22.x passes the Rayfin CLI's own check and then fails in the build)."""
    version = parse_version(text)
    floor = NODE_FLOORS.get(version[0]) if version else None
    return floor is not None and version >= floor


def pick_node_archive(shasums, arch):
    """From the SHASUMS256.txt of nodejs.org: the file name and the checksum of the Linux archive of this architecture."""
    match = re.search(rf"^([0-9a-f]{{64}})\s+(node-v\d+\.\d+\.\d+-linux-{arch}\.tar\.gz)\s*$", shasums, re.MULTILINE)
    if match is None:
        raise RuntimeError(f"nodejs.org lists no Linux {arch} archive for Node.js {NODE_INSTALL_MAJOR}.")
    return match.group(2), match.group(1)


def install_node():
    """Downloads the latest Node.js of NODE_INSTALL_MAJOR (the portable archive, checked against nodejs.org's checksum) and returns its bin folder."""
    _, arch = platform_tags()
    base = f"https://nodejs.org/dist/latest-v{NODE_INSTALL_MAJOR}.x"
    name, checksum = pick_node_archive(get_text(f"{base}/SHASUMS256.txt"), arch)
    folder = TOOLS / name[: -len(".tar.gz")]
    if not (folder / "bin" / "node").exists():
        archive = TOOLS / name
        download(f"{base}/{name}", archive, sha256=checksum)
        unpack_tar(archive, TOOLS)
        archive.unlink()
    return folder / "bin"


def ensure_node():
    """Uses a Node.js of a supported line when there is one, else the one of an earlier run, else downloads one. Returns a short text for the report."""
    source = "found on the PATH"
    if not supported_node(probe("node", ["--version"])):
        cached = sorted(TOOLS.glob(f"node-v{NODE_INSTALL_MAJOR}.*/bin/node"))
        if cached:
            add_to_path(cached[-1].parent)
            source = "kept from an earlier run"
        else:
            add_to_path(install_node())
            source = "downloaded"
    version = probe("node", ["--version"]).strip()
    if not supported_node(version):
        raise RuntimeError(f"Node.js {version or 'is not working'}; the project needs Node.js 20.19 or newer 20.x, 22.12 or newer 22.x, or 24.")
    return f"Node.js {version} ({source})"


def az_version():
    match = re.search(r'"azure-cli":\s*"(\d+\.\d+\.\d+)"', probe("az", ["version", "--output", "json"]))
    return parse_version(match.group(1)) if match else None


def install_azure_cli():
    """Installs the Azure CLI (AZ_PIN) with pip into an environment of its own (so that it cannot disturb the packages of this notebook) and links it as TOOLS/bin/az."""
    venv = TOOLS / "azure-cli-venv"
    run([sys.executable, "-m", "venv", str(venv)], "create a Python environment for the Azure CLI", quiet=True)
    run([str(venv / "bin" / "python"), "-m", "pip", "install", "--disable-pip-version-check", "--progress-bar", "off", f"azure-cli=={AZ_PIN}"],
        f"pip install azure-cli=={AZ_PIN} (a few minutes)", quiet=True)
    (TOOLS / "bin").mkdir(parents=True, exist_ok=True)
    link = TOOLS / "bin" / "az"
    if link.is_symlink() or link.exists():
        link.unlink()
    link.symlink_to(venv / "bin" / "az")


def ensure_azure_cli():
    source = "found on the PATH"
    if not at_least(az_version(), MIN_AZ):
        if (TOOLS / "bin" / "az").exists():
            source = "kept from an earlier run"
        else:
            install_azure_cli()
            source = "installed with pip"
        add_to_path(TOOLS / "bin")
    version = az_version()
    if not at_least(version, MIN_AZ):
        raise RuntimeError(f"The Azure CLI is {'.'.join(map(str, version)) if version else 'not working'}; 2.50 or newer is needed. "
                           f"Remove {WORK} (or restart the session) and run again.")
    return f"Azure CLI {'.'.join(map(str, version))} ({source})"


def azd_archive(arch):
    """The address and the SHA-256 of the azd archive of AZD_PIN for this architecture ("x64" or "arm64"): the archive of that release, not "stable", which moves."""
    name = f"azd-linux-{'amd64' if arch == 'x64' else 'arm64'}"
    return name, f"https://azuresdkartifacts.z5.web.core.windows.net/azd/standalone/release/{AZD_PIN}/{name}.tar.gz", AZD_SHA256[arch]


def install_azd(folder):
    """Downloads azd at AZD_PIN (the archive of that release that https://aka.ms/install-azd.sh --version also installs, checked against its SHA-256, into a folder of this session) as folder/azd."""
    _, arch = platform_tags()
    name, url, checksum = azd_archive(arch)
    archive = TOOLS / f"{name}.tar.gz"
    download(url, archive, sha256=checksum)
    folder.mkdir(parents=True, exist_ok=True)
    unpack_tar(archive, folder)
    archive.unlink()
    binary = next(folder.glob("azd-linux-*"))
    binary.replace(folder / "azd")
    (folder / "azd").chmod(0o755)


def ensure_azd():
    source = "found on the PATH"
    if not at_least(parse_version(probe("azd", ["version"])), MIN_AZD):
        folder = TOOLS / "azd"
        if (folder / "azd").exists():
            source = "kept from an earlier run"
        else:
            install_azd(folder)
            source = "downloaded"
        add_to_path(folder)
    version = parse_version(probe("azd", ["version"]))
    if not at_least(version, MIN_AZD):
        raise RuntimeError(f"azd is {'.'.join(map(str, version)) if version else 'not working'}; 1.37 or newer is needed.")
    return f"azd {'.'.join(map(str, version))} ({source})"


# %%
# Helpers 3 of 3: the parameters, the project, the sign-in, the scripts and the report. This cell only defines things.
REACHABILITY = [
    ("GitHub API", "https://api.github.com/"),
    ("GitHub downloads", "https://codeload.github.com/"),
    ("Node.js downloads", "https://nodejs.org/dist/"),
    ("PyPI", "https://pypi.org/simple/pip/"),
    ("PyPI files", "https://files.pythonhosted.org/"),
    ("azd downloads", "https://azuresdkartifacts.z5.web.core.windows.net/"),
    ("npm packages of the app", "https://registry.npmjs.org/"),
    ("Microsoft sign-in", "https://login.microsoftonline.com/"),
    ("Azure Resource Manager", "https://management.azure.com/"),
    ("Microsoft Graph", "https://graph.microsoft.com/"),
    ("Fabric API", "https://api.fabric.microsoft.com/"),
    ("Power BI API (FUAM's data)", "https://api.powerbi.com/"),
    ("Microsoft Foundry", "https://ai.azure.com/"),
]
PARAMETER_NAMES = ("mode", "environment", "repo", "ref", "github_token_secret", "subscription_id", "tenant_id", "location", "model", "model_version", "model_capacity",
                   "fabric_capacity_name", "workspace_name", "fuam_workspace", "fuam_model", "capacity_metrics_workspace_id", "capacity_metrics_model_id",
                   "capacity_events_uri", "capacity_events_database", "allowed_model_ids", "allow_all_models", "foundry_endpoint", "source_zip",
                   "sp_client_id_secret", "sp_client_secret_secret")
# The options of the project's scripts that a parameter sets: (parameter, option, the scripts that take it). An empty parameter leaves the option out.
VALUE_OPTIONS = [
    ("subscription_id", "--subscription", ("preflight", "provision", "deploy-rayfin")),
    ("environment", "--environment", ("preflight", "provision", "deploy-rayfin", "deploy-agents")),
    ("location", "--location", ("preflight", "provision")),
    ("model", "--model", ("preflight", "provision")),
    ("model_version", "--model-version", ("preflight", "provision")),
    ("model_capacity", "--model-capacity", ("preflight", "provision")),
    ("fabric_capacity_name", "--capacity-name", ("preflight", "deploy-rayfin")),
    ("workspace_name", "--workspace-name", ("deploy-rayfin",)),
    ("fuam_workspace", "--fuam-workspace", ("preflight", "deploy-rayfin")),
    ("fuam_model", "--fuam-model", ("preflight", "deploy-rayfin")),
    ("capacity_metrics_workspace_id", "--capacity-metrics-workspace-id", ("deploy-rayfin",)),
    ("capacity_metrics_model_id", "--capacity-metrics-model-id", ("deploy-rayfin",)),
    ("capacity_events_uri", "--capacity-events-uri", ("preflight", "deploy-rayfin")),
    ("capacity_events_database", "--capacity-events-database", ("deploy-rayfin",)),
    ("allowed_model_ids", "--allowed-models", ("preflight", "deploy-rayfin")),
    ("foundry_endpoint", "--foundry-endpoint", ("deploy-rayfin",)),
]
# The switches of the project's scripts that a True parameter turns on: (parameter, option, the scripts that take it).
FLAG_OPTIONS = [
    ("skip_fuam", "--skip-fuam", ("preflight", "deploy-rayfin")),
    ("allow_all_models", "--allow-all-models", ("preflight", "deploy-rayfin")),
]
MAX_ALLOWED_MODELS = 100        # the most ids the scripts accept (scripts/lib/allowlist.mjs)
MODEL_NAMES = ("gpt-6.1-terra", "gpt-6.1-sol")   # the models the scripts deploy (scripts/lib/model.mjs); the first is the default
ALLOW_LIST_NOT_GIVEN = ("the app has to be told which semantic models it may read: set allowed_model_ids to the ids of the models, separated by commas, or set allow_all_models = True. "
                        "A model's id is the GUID after /semanticmodels/ (or /datasets/) in the address that the Fabric portal shows when you open the model; the GUID after /groups/ is its workspace. "
                        "allow_all_models = True lets every user of the app run model inspection, value look-ups and test queries on every semantic model that you, the person who deploys, can read: "
                        "the app's functions run as you")


def parse_secret_url(url):
    """https://<vault>.vault.azure.net/secrets/<name>[/<version>] gives ("https://<vault>.vault.azure.net/", "<name>")."""
    parsed = urlparse(url)
    parts = [part for part in parsed.path.split("/") if part]
    if parsed.scheme != "https" or not parsed.netloc or len(parts) < 2 or parts[0] != "secrets":
        raise ValueError(f"{url!r} is not an Azure Key Vault secret URL such as https://<vault>.vault.azure.net/secrets/<name>")
    return f"https://{parsed.netloc}/", parts[1]


def notebook_utils():
    """notebookutils exists only inside Fabric. It is looked up here so that the same code also runs on a laptop; None when it is not there."""
    try:
        import notebookutils
        return notebookutils
    except ImportError:
        return globals().get("notebookutils")


def read_secret(url):
    """The value of an Azure Key Vault secret. It is returned to the caller and never printed."""
    vault, name = parse_secret_url(url)
    utils = notebook_utils()
    if utils is None:
        raise RuntimeError("Key Vault secrets can be read only inside a Fabric notebook (notebookutils is not available here).")
    return utils.credentials.getSecret(vault, name)


def local_zip(path_text):
    """The zip file that `path_text` names in this session, or None. A path is taken as it is (for example /lakehouse/default/Files/x.zip); a relative path such
    as builtin/x.zip, which is how a file uploaded to the Resources of the notebook is named, is also looked for in the Resources folder of the notebook."""
    path = Path(path_text).expanduser()
    if path.is_file():
        return path
    resources = getattr(notebook_utils(), "nbResPath", None)
    if resources and not path.anchor:
        inside = Path(resources) / path
        if inside.is_file():
            return inside
    return None


def read_parameters(values):
    """Takes the variables of the parameters cell (a dict such as globals()), checks them and returns them as one clean dict. A wrong value stops the
    notebook before anything is done."""
    p = {name: str(values.get(name, "") if values.get(name) is not None else "").strip() for name in PARAMETER_NAMES}
    for name in ("skip_fuam", "allow_all_models"):
        p[name] = str(values.get(name, False)).strip().lower() in ("true", "1", "yes")
    problems = []
    if p["mode"] not in MODES:
        problems.append(f'mode must be one of {", ".join(MODES)} (it is "{p["mode"]}")')
    if not re.fullmatch(r"[a-z0-9]{3,20}", p["environment"]):
        problems.append("environment must be 3 to 20 lowercase letters or digits")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", p["repo"]):
        problems.append("repo must look like owner/name")
    if not re.fullmatch(r"[A-Za-z0-9_./-]+", p["ref"]):
        problems.append("ref must be a branch, a tag or a commit")
    if p["subscription_id"] and not GUID.match(p["subscription_id"]):
        problems.append("subscription_id must be the GUID of the subscription")
    if p["mode"] == "deploy" and not p["subscription_id"]:
        problems.append("mode deploy needs subscription_id")
    if p["tenant_id"] and not re.fullmatch(r"[A-Za-z0-9.-]+", p["tenant_id"]):
        problems.append("tenant_id must be a tenant GUID or a domain name")
    if not re.fullmatch(r"[a-z0-9]+", p["location"]):
        problems.append("location must be an Azure region name such as swedencentral")
    if p["model_capacity"] and not re.fullmatch(r"[1-9][0-9]*", p["model_capacity"]):
        problems.append("model_capacity must be blank or a whole number greater than 0")
    if p["model"] and p["model"] not in MODEL_NAMES and not p["foundry_endpoint"]:
        problems.append(f'model must be one of {", ".join(MODEL_NAMES)} (it is "{p["model"]}"): the project deploys these models only. To run another one, deploy it in your own '
                        "Foundry project, publish the agent there and set foundry_endpoint")
    if p["model_version"] and not re.fullmatch(r"[A-Za-z0-9._-]{1,32}", p["model_version"]):
        problems.append("model_version must be blank or a model version such as 2026-10-26 (letters, digits, '.', '_' and '-')")
    for name in ("capacity_metrics_workspace_id", "capacity_metrics_model_id"):
        if p[name] and not GUID.match(p[name]):
            problems.append(f"{name} must be a GUID")
    for name in ("fuam_workspace", "fuam_model"):
        if len(p[name]) > 256 or not p[name].isprintable():
            problems.append(f"{name} must be a name of at most 256 characters, or an id")
    if p["skip_fuam"] and p["fuam_workspace"]:
        problems.append("skip_fuam cannot be combined with fuam_workspace: use one of them")
    if p["mode"] == "deploy" and not p["skip_fuam"] and not p["fuam_workspace"]:
        problems.append("mode deploy needs fuam_workspace, the name (or id) of the workspace that holds FUAM's core semantic model: the deployment does not look for FUAM by itself. "
                        'Run mode = "check" to see where your account can read it, or set skip_fuam = True to deploy without FUAM')
    if bool(p["capacity_metrics_workspace_id"]) != bool(p["capacity_metrics_model_id"]):
        problems.append("capacity_metrics_workspace_id and capacity_metrics_model_id go together")
    if p["capacity_events_uri"] and not re.fullmatch(r"https://[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*\.kusto\.fabric\.microsoft\.com/?", p["capacity_events_uri"], re.IGNORECASE):
        problems.append("capacity_events_uri must be the query address of a Fabric KQL database, such as https://<name>.<zone>.kusto.fabric.microsoft.com")
    if p["capacity_events_database"] and not p["capacity_events_uri"]:
        problems.append("capacity_events_database needs capacity_events_uri")
    allowed = [item.strip() for item in p["allowed_model_ids"].split(",")] if p["allowed_model_ids"] else []
    if allowed and not all(GUID.match(item) for item in allowed):
        problems.append("allowed_model_ids must be semantic model ids (GUIDs) separated by commas")
    elif len({item.lower() for item in allowed}) > MAX_ALLOWED_MODELS:
        problems.append(f"allowed_model_ids lists {len({item.lower() for item in allowed})} models: at most {MAX_ALLOWED_MODELS} are accepted. Give fewer, or set allow_all_models = True")
    if p["allowed_model_ids"] and p["allow_all_models"]:
        problems.append("use allowed_model_ids or allow_all_models, not both: the first limits the app to the models you list, the second lifts every limit")
    elif p["mode"] in ("check", "deploy") and not p["allowed_model_ids"] and not p["allow_all_models"]:
        problems.append(ALLOW_LIST_NOT_GIVEN)
    if p["foundry_endpoint"] and not re.fullmatch(r"https://[a-z0-9][a-z0-9-]*\.services\.ai\.azure\.com/api/projects/[A-Za-z0-9][A-Za-z0-9_-]*/?", p["foundry_endpoint"], re.IGNORECASE):
        problems.append("foundry_endpoint must be the address of a Foundry project, https://<account>.services.ai.azure.com/api/projects/<project>")
    if len(p["workspace_name"]) > 256 or not p["workspace_name"].isprintable():
        problems.append("workspace_name must be a workspace name of at most 256 characters")
    if p["source_zip"] and not (p["source_zip"].lower().startswith("https://") or local_zip(p["source_zip"])):
        problems.append("source_zip is not a zip that this session can see: upload the zip to the Resources of this notebook (the left pane, Built-in, Upload) and give its path "
                        "as builtin/<name>.zip; a zip in the default lakehouse of this notebook is /lakehouse/default/Files/<name>.zip; or give an https address")
    for name in ("github_token_secret", "sp_client_id_secret", "sp_client_secret_secret"):
        if p[name]:
            try:
                parse_secret_url(p[name])
            except ValueError as error:
                problems.append(f"{name}: {error}")
    if bool(p["sp_client_id_secret"]) != bool(p["sp_client_secret_secret"]):
        problems.append("sp_client_id_secret and sp_client_secret_secret go together")
    if p["sp_client_id_secret"] and not p["tenant_id"]:
        problems.append("signing in with a service principal needs tenant_id")
    if problems:
        raise ValueError("Fix the parameters cell:\n- " + "\n- ".join(problems))
    if p["skip_fuam"] or not p["fuam_workspace"]:
        p["fuam_model"] = ""    # a model is named only inside the workspace that holds it: the scripts refuse a model on its own
    return p


def show_parameters(p):
    """Shows the parameters. A Key Vault address is shown as the name of its secret and a download address without its query part (it can hold a token):
    the notebook never has to print a value that is a secret."""
    for name in PARAMETER_NAMES:
        value = p[name]
        if name.endswith("_secret") and value:
            value = f"the Key Vault secret {parse_secret_url(value)[1]}"
        elif name == "source_zip" and value.lower().startswith("https://"):
            parsed = urlparse(value)
            value = f"https://{parsed.netloc}{parsed.path} (the rest of the address is not shown)"
        say(f"  {name:<26} {value if value != '' else '(blank)'}")


def prepare_session():
    """Creates the folders of this session and keeps the Azure CLI's sign-in in them (unless AZURE_CONFIG_DIR is already set)."""
    TOOLS.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("AZURE_CONFIG_DIR", str(WORK / "azure-config"))
    os.environ["AZURE_CORE_LOGIN_EXPERIENCE_V2"] = "off"    # no interactive subscription picker: nobody is at a terminal


def filesystem_of(folder):
    """The type of the file system that holds a folder ("tmpfs" lives in memory; "noexec" means programs cannot run from it), from /proc/mounts."""
    mounts = Path("/proc/mounts")
    if not mounts.exists():
        return ""
    best = ("", "", "")
    for line in mounts.read_text().splitlines():
        fields = line.split()
        if len(fields) >= 4 and str(folder).startswith(fields[1]) and len(fields[1]) >= len(best[0]):
            best = (fields[1], fields[2], fields[3])
    return best[1] + (" noexec" if "noexec" in best[2].split(",") else "")


def runtime_facts():
    """One line about the machine this session runs on."""
    cpus = f"{os.cpu_count()} vCPU visible"
    quota = Path("/sys/fs/cgroup/cpu.max")
    if quota.exists():
        fields = quota.read_text().split()
        if len(fields) == 2 and fields[0] != "max":
            cpus = f"{int(fields[0]) / int(fields[1]):g} vCPU by quota ({os.cpu_count()} visible)"
    parts = [f"Python {platform.python_version()}", f"{platform.system()} {platform.machine()}", cpus]
    meminfo = Path("/proc/meminfo")
    if meminfo.exists():
        match = re.search(r"MemTotal:\s+(\d+) kB", meminfo.read_text())
        if match:
            parts.append(f"{int(match.group(1)) / 1048576:.1f} GB RAM")
    temp = tempfile.gettempdir()
    parts.append(f"{shutil.disk_usage(temp).free / 1e9:.0f} GB free in {temp} ({filesystem_of(temp) or 'file system unknown'})")
    return ", ".join(parts)


def check_outbound():
    """Asks each address the notebook needs for any answer. A blocked address is named here, so that a locked-down workspace is recognised at once."""
    import requests    # part of the Fabric runtime
    blocked = []
    for name, url in REACHABILITY:
        try:
            requests.head(url, timeout=8, allow_redirects=False)
            status = "reachable"
        except requests.RequestException as error:
            status = f"NOT reachable ({error.__class__.__name__})"
            blocked.append(name)
        say(f"  {name:<26} {url:<52} {status}")
    if blocked:
        return f"{len(REACHABILITY) - len(blocked)} of {len(REACHABILITY)} addresses reachable; blocked: {', '.join(blocked)}"
    return f"all {len(REACHABILITY)} addresses reachable"


def folder_stats(folder):
    """(number of files, bytes) of a folder, leaving node_modules out."""
    count = size = 0
    for current, directories, files in os.walk(folder):
        directories[:] = [name for name in directories if name != "node_modules"]
        for name in files:
            count += 1
            size += os.lstat(os.path.join(current, name)).st_size
    return count, size


def github_refusal(status, p):
    where = f"{p['repo']} at {p['ref']}"
    if status == 404:
        return (f"GitHub does not have {where}, or the repository is private and the token is missing or cannot read it. Check repo and ref. For a "
                "private repository, either upload its zip to the Resources of this notebook (Code, Download ZIP on GitHub) and set source_zip to builtin/<name>.zip, "
                "or set github_token_secret.")
    if status == 401:
        return "GitHub refused the token of github_token_secret: it is wrong, expired or revoked."
    if status in (403, 429):
        return ("GitHub refused the download. The usual reason is the limit on anonymous downloads from this network; set github_token_secret, "
                "which raises the limit, or upload the zip of the project to the Resources of this notebook and set source_zip to builtin/<name>.zip.")
    return f"GitHub answered HTTP {status} for {where}."


def fetch_repo_zip(p, archive):
    """Puts a zip of the repository at `archive` and says where it came from. The GitHub token, when there is one, goes to api.github.com only."""
    source = p["source_zip"]
    if source and not source.lower().startswith("https://"):
        found = local_zip(source)
        if found is None:
            raise FileNotFoundError(f"source_zip {source!r} is not a file of this session: upload the zip to the Resources of this notebook and give builtin/<name>.zip.")
        shutil.copyfile(found, archive)
        return f"the zip {found.name} of this session"
    if source:
        url, headers, origin = source, {}, f"{urlparse(source).netloc}"
    else:
        url = f"https://api.github.com/repos/{p['repo']}/zipball/{p['ref']}"
        headers = {"Accept": "application/vnd.github+json"}
        if p["github_token_secret"]:
            headers["Authorization"] = "Bearer " + read_secret(p["github_token_secret"])
        origin = f"GitHub {p['repo']}@{p['ref']}" + (" with a token" if p["github_token_secret"] else " without a token")
    try:
        download(url, archive, headers=headers)
    except DownloadRefused as refused:
        raise RuntimeError(github_refusal(refused.status, p) if not source else str(refused)) from None
    return origin


def replace_folder(source, target):
    """Puts the folder source where target is, removing what is there. On Windows an antivirus scan or the search indexer can hold a folder that was just written, and
    the removal or the rename is then refused for a moment, so it is tried again a few times. Fabric notebooks run on Linux, where the first try works."""
    for attempt in range(8):
        shutil.rmtree(target, ignore_errors=True)
        try:
            source.replace(target)
            return
        except OSError:
            if attempt == 7:
                raise
            time.sleep(0.5 * (attempt + 1))


def unpack_repo(archive):
    """Unpacks the zip into REPO_DIR and returns (version, reused). The zip of a GitHub archive holds one folder named owner-repo-<commit>, which is the version. The zip
    that "Download ZIP" makes names its folder after the branch, so its own content (a hash of the file) stands for the version. When REPO_DIR already holds that version
    nothing is replaced, so the deployment state and the installed dependencies stay. A new version replaces the folder and keeps the deployment state."""
    staging = WORK / "repo-new"
    shutil.rmtree(staging, ignore_errors=True)
    with zipfile.ZipFile(archive) as bundle:
        bundle.extractall(staging)
    entries = list(staging.iterdir())
    top = entries[0] if len(entries) == 1 and entries[0].is_dir() else staging
    match = re.search(r"-([0-9a-f]{7,40})$", top.name)
    commit = match.group(1) if match else "zip-" + hashlib.sha256(Path(archive).read_bytes()).hexdigest()[:10]
    marker = REPO_DIR / ".cup-commit"
    if marker.is_file() and marker.read_text().strip() == commit:
        shutil.rmtree(staging, ignore_errors=True)
        return commit, True
    state = REPO_DIR / "infra" / ".deployment"
    if state.is_dir():
        shutil.copytree(state, top / "infra" / ".deployment", dirs_exist_ok=True)
    replace_folder(top, REPO_DIR)
    shutil.rmtree(staging, ignore_errors=True)
    marker.write_text(commit + "\n")
    return commit, False


def download_repo(p):
    """Downloads and unpacks the project. Returns a short text for the report."""
    WORK.mkdir(parents=True, exist_ok=True)
    archive = WORK / "repo.zip"
    origin = fetch_repo_zip(p, archive)
    zip_size = archive.stat().st_size
    commit, reused = unpack_repo(archive)
    archive.unlink()
    if not (REPO_DIR / "scripts" / "deploy.mjs").is_file():
        raise RuntimeError("This zip does not look like the project: scripts/deploy.mjs is not in it.")
    files, size = folder_stats(REPO_DIR)
    kept = "; the folder of this version was kept as it was" if reused else ""
    what = "version" if commit.startswith("zip-") else "commit"
    return f"{origin}, {what} {commit}, zip {zip_size / 1e6:.1f} MB, {files} files, {size / 1e6:.1f} MB unpacked{kept}"


def account_json():
    """The account the Azure CLI is signed in with, or None."""
    text = probe("az", ["account", "show", "--output", "json"])
    return json.loads(text) if text.strip() else None


def signed_in_for(p):
    """True when the Azure CLI already holds a working sign-in for the tenant asked for (a rerun in the same session needs no new code)."""
    account = account_json()
    if account is None:
        return False
    wanted = p["tenant_id"].lower()
    if wanted and wanted not in (account.get("tenantId", "").lower(), account.get("tenantDefaultDomain", "").lower()):
        return False
    return bool(probe("az", ["account", "get-access-token", "--query", "expiresOn", "--output", "tsv"]).strip())


def show_device_code(line):
    """Makes the code impossible to miss. Returns False: it never stops the sign-in."""
    match = re.search(r"open the page (https?://\S+) and enter the code (\S+)", line)
    if match:
        banner(["SIGN IN NOW", f"1. Open {match.group(1)} in a browser.", f"2. Enter the code {match.group(2)}.",
                "3. Sign in with the account that has the rights listed at the top of this notebook.",
                "This cell waits for you; the code is valid for about 15 minutes."])
    return False


def sign_in_service_principal(p):
    """Signs in with a service principal whose client id and secret are Key Vault secrets. The command line is not shown: it holds the secret."""
    client_id = read_secret(p["sp_client_id_secret"])
    client_secret = read_secret(p["sp_client_secret_secret"])
    say("Signing in with the service principal of the two Key Vault secrets.")
    run(["az", "login", "--service-principal", "--username", client_id, "--password", client_secret, "--tenant", p["tenant_id"], "--output", "none"],
        "az login (service principal)", show=False)


def expired_code_message(text):
    """What to tell a person whose device code ran out before the sign-in was finished, or None for any other failure. When nobody finishes it, the Azure CLI
    ends its wait with Microsoft Entra's last answer, AADSTS70016 ("Authorization is pending"), which does not say that the code has expired."""
    if re.search(r"AADSTS70016|AADSTS70019|code (has )?expired", text, re.IGNORECASE):
        return ("The device code was not used to finish the sign-in within 15 minutes, so it has expired. Run this cell again to get a new code, open the address, "
                "enter the code at once and complete every prompt that follows, such as a multi-factor, passkey or Windows Hello prompt on the computer where you opened the page.")
    return None


def sign_in(p):
    """Signs in to Azure and selects the subscription. azd needs nothing more: the project's scripts configure azd (in its own profile) to use this account."""
    if p["sp_client_id_secret"]:
        sign_in_service_principal(p)
    elif signed_in_for(p):
        say("The Azure CLI of this session is already signed in; that sign-in is used. (az logout, in a cell, signs it out.)")
    else:
        command = ["az", "login", "--use-device-code", "--output", "none"]
        if p["tenant_id"]:
            command += ["--tenant", p["tenant_id"]]
        try:
            run(command, "az login", on_line=show_device_code, timeout=20 * 60)
        except StepFailed as error:
            advice = expired_code_message(str(error))
            if advice is None:
                raise
            raise StepFailed(advice) from None
    if p["subscription_id"]:
        run(["az", "account", "set", "--subscription", p["subscription_id"]], "az account set")
    account = account_json()
    if account is None:
        raise RuntimeError("The sign-in did not leave an account in the Azure CLI.")
    return f"signed in as {account['user']['name']}, subscription {account['name']} ({account['id']}), tenant {account['tenantId']}"


def probe_device_code():
    """Starts a device-code sign-in only to see that Microsoft Entra issues a code, then stops it. Nobody has to answer. Used by the self-test."""
    seen = []

    def watch(line):
        if "enter the code" in line:
            seen.append(line)
            return True
        return False

    result = run(["az", "login", "--use-device-code", "--output", "none"], "az login (probe)", quiet=True, check=False, timeout=60, on_line=watch)
    if not seen:
        raise RuntimeError("no device code was issued: " + " | ".join(result.lines[-3:]))
    return "Microsoft Entra issued a device code; the probe stopped the sign-in"


def script_command(script, p, extra=()):
    """The command line of one of the project's scripts for these parameters, such as node scripts/provision.mjs --subscription ..."""
    command = ["node", f"scripts/{script}.mjs"]
    for parameter, option, scripts in VALUE_OPTIONS:
        if script in scripts and p.get(parameter) not in ("", None):
            command += [option, str(p[parameter])]
    for parameter, option, scripts in FLAG_OPTIONS:
        if script in scripts and p.get(parameter):
            command.append(option)
    return command + list(extra)


def run_script(script, p, label, extra=(), check=True):
    """Runs one of the project's scripts in the project folder. When it fails, the notebook stops with the end of the script's own output."""
    return run(script_command(script, p, extra), label, cwd=REPO_DIR, check=check)


def check_scripts_load():
    """Starts each script the notebook uses with --help, which prints its usage and stops: they all load on this Node.js, and no sign-in is involved."""
    names = ("preflight", "provision", "deploy-rayfin", "deploy-agents", "deploy", "smoke", "teardown")
    for name in names:
        run(["node", f"scripts/{name}.mjs", "--help"], f"node scripts/{name}.mjs --help", cwd=REPO_DIR, quiet=True)
    return f"node scripts/<name>.mjs --help ended with exit code 0 for all of {', '.join(names)}"


def external_project(p):
    """True when the Foundry project and its agent are yours (foundry_endpoint): only the Fabric app is deployed then, and the checks of the Azure part are left out."""
    return bool(p["foundry_endpoint"])


def preflight_extra(p):
    return ["--skip-azure", "--skip-agents"] if external_project(p) else []


def do_check(p):
    """Mode check: reads only. Returns the list of what found problems."""
    heading("Check: the prerequisites of both steps (reads only)")
    problems = []
    if run_script("preflight", p, "preflight", extra=preflight_extra(p), check=False).code != 0:
        problems.append("the prerequisite checks")
    if external_project(p):
        say("\nfoundry_endpoint is set, so there is no Azure part to preview: only the Fabric app is deployed.")
    elif p["subscription_id"]:
        heading("Check: a preview of the Azure part (what-if: nothing is created)")
        if run_script("provision", p, "azure what-if", extra=["--what-if"], check=False).code != 0:
            problems.append("the preview of the Azure part")
    else:
        say("\nsubscription_id is blank, so the preview of the Azure part (what-if) was skipped.")
    return problems


def do_deploy(p):
    """Mode deploy: the checks of both steps, then step 1, then step 2. With foundry_endpoint only step 2 runs. Returns the output lines of step 2."""
    heading("Deploy: the prerequisite checks of both steps, before anything is created")
    run_script("preflight", p, "preflight", extra=preflight_extra(p))
    if external_project(p):
        say("\nfoundry_endpoint is set: step 1 (Azure and the agent) is left out, the Fabric app is deployed against that project.")
    else:
        heading("Deploy, step 1 of 2: Azure and Microsoft Foundry, the Skills and the advisor agent (an estimate: 8 to 15 minutes)")
        run_script("provision", p, "step 1 (scripts/provision.mjs)")
    heading("Deploy, step 2 of 2: the Fabric app, created and deployed with the Rayfin CLI (an estimate: 6 to 10 minutes)")
    return run_script("deploy-rayfin", p, "step 2 (scripts/deploy-rayfin.mjs)").lines


def state_file(environment):
    return REPO_DIR / "infra" / ".deployment" / environment / "state.json"


def do_update_agents(p):
    """Mode update-agents: only the Foundry Skills and agents. The script reads what step 1 recorded, which only exists in the session that ran it."""
    if not state_file(p["environment"]).is_file():
        raise RuntimeError(f'update-agents needs the state that step 1 recorded for "{p["environment"]}", and this session has none: a new session starts '
                           'empty. Use mode = "deploy" instead; it is safe to run again and brings the agents, the Skills and the app up to date.')
    run_script("deploy-agents", p, "agents (scripts/deploy-agents.mjs)")


def describe_allowed_models(record):
    """The recorded choice of the models the app may read, in words (the text of the check and of the summary), or None."""
    record = record or {}
    if record.get("mode") == "all":
        return "every semantic model you can read (allow_all_models)"
    ids = record.get("ids")
    if record.get("mode") == "list" and isinstance(ids, list) and ids:
        return f"{len(ids)} semantic model{'' if len(ids) == 1 else 's'}"
    return None


def state_facts(environment):
    """The facts of a deployment that are safe to show. The state file also holds the client secret of the Capacity Events reader (when there is one), so it is read
    for these fields only and never printed as a whole."""
    file = state_file(environment)
    if not file.is_file():
        return {}
    state = json.loads(file.read_text(encoding="utf-8"))
    rayfin, azure, fuam, events = state.get("rayfin", {}), state.get("azure", {}), state.get("fuam") or {}, state.get("capacityEvents") or {}
    return {"state_file": str(file), "app": rayfin.get("portalUrl"), "hosting_url": rayfin.get("hostingUrl"), "workspace_id": rayfin.get("workspaceId"),
            "resource_group": azure.get("resourceGroupName"), "foundry_endpoint": rayfin.get("foundryEndpoint") or azure.get("projectEndpoint"),
            "fuam": f"{fuam.get('modelName')} in \"{fuam.get('workspaceName')}\"" if fuam.get("modelName") else None,
            "allowed_models": describe_allowed_models(state.get("allowedModels")),
            "capacity_events": events.get("database"), "capacity_events_expires": events.get("secretExpires")}


def teardown_command(environment):
    """The command that removes a deployment. It is shown as text; this notebook never runs it."""
    return f"node scripts/teardown.mjs --environment {environment} --yes"


def remove_deployment(environment, delete_workspace=False):
    """Removes what the deployment of this environment created, with the teardown script, in the session that made it. It is for you to call in a new cell: the notebook never calls it.
    It prints what the script prints and returns nothing, so that the cell shows no value (a cell that ends with the result of run() shows its namespace)."""
    command = ["node", "scripts/teardown.mjs", "--environment", environment, "--yes"] + (["--delete-workspace"] if delete_workspace else [])
    run(command, "teardown", cwd=REPO_DIR)


BUILD_INFO_COMMIT = re.compile(r"""\bcommit\s*:\s*(['"`])([^'"`\r\n]*)\1""")
# A capacity that is paused makes the app unreachable, and the portal then says nothing about it (QA D-012). The same sentence as scripts/deploy.mjs (a test keeps them equal).
PAUSED_CAPACITY = ('If the link opens a "Getting started" page with no Live URL (the Open button is greyed), the Fabric capacity is paused: resume it in the Azure portal, '
                   "then reload the page after one to two minutes (the app was back 40 seconds and 1.8 minutes after the capacity showed Active, in two tests).")


def read_build_info(folder):
    """The version of the project (its root package.json) and the commit that packages/shared/src/build-info.ts holds: `git archive` writes the commit into it, so the zip that
    GitHub makes carries it, while a placeholder that is still there means nobody knows. The same reading as scripts/lib/build-info.mjs, without git (this folder is not a clone)."""
    try:
        version = str(json.loads((folder / "package.json").read_text(encoding="utf-8")).get("version") or "").strip()
    except (OSError, ValueError, AttributeError):
        version = ""
    commit = ""
    try:
        found = BUILD_INFO_COMMIT.search((folder / "packages" / "shared" / "src" / "build-info.ts").read_text(encoding="utf-8"))
        value = found.group(2).strip().lower() if found else ""
        commit = value if re.fullmatch(r"[0-9a-f]{7,40}", value) else ""
    except OSError:
        pass
    return {"version": version, "commit": commit}


def build_info_line(info):
    """`AI Capacity Planner v1.0.0 (abc1234)`, the line that the scripts print first, and the one the summary opens with."""
    if not info["version"]:
        return "AI Capacity Planner (its version could not be read)"
    return f"AI Capacity Planner v{info['version']}" + (f" ({info['commit']})" if info["commit"] else "")


def summary_lines(p, facts, deploy_output, build=None):
    """The closing text for the mode that ran. It builds the lines; the cell prints them. `build` is the line of build_info_line, which opens it."""
    environment = p["environment"]
    opening = [build, ""] if build else []
    if p["mode"] == "check":
        return opening + ["The check found no problem and nothing was created.", 'To deploy, set mode = "deploy" in the parameters cell and select Run all again.']
    if p["mode"] == "update-agents":
        return opening + [f"The Foundry Skills and agent of the environment {environment} are up to date.", 'To update the app as well, run again with mode = "deploy".']
    lines = opening + [f"The environment {environment} is deployed (or brought up to date)."]
    if facts.get("app"):
        lines.append(f"  App address:          {facts['app']}")
    if facts.get("workspace_id"):
        lines.append(f"  Fabric workspace:     {facts['workspace_id']}")
    if facts.get("resource_group"):
        lines.append(f"  Azure resource group: {facts['resource_group']}")
    if facts.get("foundry_endpoint"):
        lines.append(f"  Foundry project:      {facts['foundry_endpoint']}")
    lines.append(f"  FUAM:                 {facts['fuam']}" if facts.get("fuam") else "  FUAM:                 not connected (skip_fuam)")
    if facts.get("allowed_models"):
        lines.append(f"  Models the app may read: {facts['allowed_models']}")
    if facts.get("capacity_events"):
        lines.append(f"  Capacity Events:      {facts['capacity_events']} (its reader's secret expires on {facts.get('capacity_events_expires')}; run again before then)")
    lines += [""]
    if facts.get("fuam"):
        lines.append("Each person who uses the app needs read access to FUAM's core semantic model (Read and Build, the permissions the Rayfin connector's queries need, and a valid data-source credential) and to the models they plan for.")
    else:
        lines.append("Each person who uses the app needs read access to the models they plan for. Without FUAM the app takes the capacity's load typed by hand in step 2 (or read from the Capacity Metrics app, when you connected it).")
    lines.append("The first message to the Advisor can take up to a minute: the agent loads its Skills.")
    lines.append(PAUSED_CAPACITY)
    closing = [index for index, line in enumerate(deploy_output) if line.startswith("Done.")]
    if closing:
        lines += ["", "What the deployment script reported at its end:"] + deploy_output[closing[-1]:]
    lines += [
        "",
        "Where the state of the deployment is kept:",
        f"  {facts.get('state_file', state_file(environment))}",
        "  It may hold the client secret of the Capacity Events reader, is not printed anywhere, and lives only in this session: it is gone when the session ends.",
        "",
        "To update: run this notebook again with mode = \"deploy\" and the same parameters (in this session, mode = \"update-agents\" updates only the agent).",
        "To remove everything this deployment created (not run by this notebook), in this same session run this in a new cell:",
        "  remove_deployment(\"" + environment + "\")",
        f"which runs the command {teardown_command(environment)} in the project folder. Add delete_workspace=True to delete the workspace it created too.",
    ]
    return lines


def selftest_report(p):
    """The compact diagnostics report of the self-test."""
    failed = [result for result in RESULTS if not result["ok"]]
    lines = [f"SELFTEST {'PASSED' if not failed else 'FOUND ' + str(len(failed)) + ' PROBLEM(S)'} after {int(time.time() - STARTED)} s",
             "runtime: " + runtime_facts(),
             "notebookutils: " + ("present" if notebook_utils() is not None else "absent")]
    for result in RESULTS:
        seconds = f" [{result['seconds']} s]" if result["seconds"] is not None else ""
        lines.append(f"{'ok' if result['ok'] else 'FAILED'} {result['step']}: {result['detail']}{seconds}")
    return "\n".join(lines)


def run_is_for_pipeline(utils):
    """Whether a pipeline started this run, which can read the exit value of a notebook. False when that cannot be told."""
    try:
        return bool(utils.runtime.context.get("isForPipeline"))
    except Exception:
        return False


def finish_selftest(p):
    """Ends the self-test with its report, shown in the output. The way it ends is the verdict for a job: a self-test that found a problem raises an error with the report as its
    message, so the job fails. One that passed ends the cell normally, so that "Run all" shows no failed cell; only a pipeline is given the report as the exit value of the
    notebook (notebookutils.notebook.exit), because that call stops the run with an exception, which the interactive view shows as a failed cell (QA D-020: "1 cell run failed")."""
    report = selftest_report(p)
    say("\n" + report)
    if any(not result["ok"] for result in RESULTS):
        raise RuntimeError(report)
    utils = notebook_utils()
    if utils is not None and run_is_for_pipeline(utils):
        utils.notebook.exit(report)


# %% [markdown]
# ## 1. The parameters and this session
#
# Checks the parameters (a wrong value stops the notebook here, before anything is done), prepares the folders of this session and looks at what the
# session can reach.

# %%
p = read_parameters(globals())
heading("Parameters")
show_parameters(p)
prepare_session()
heading("This session")
say(runtime_facts())
say(f"Folder of this notebook's work: {WORK}")
attempt(p, "outbound", check_outbound)

# %% [markdown]
# ## 2. The project
#
# Takes the project from the zip in `source_zip` (a zip uploaded to the Resources of this notebook, such as `builtin/<name>.zip`, or a file of a lakehouse), or, when
# that is blank, downloads the repository at `ref` as a zip from GitHub (the way FUAM's deployment notebook does), and unpacks it. Running this again in the same
# session keeps the folder when the version is the same, with its deployment state and installed dependencies. The app's own dependencies are installed by the
# project's scripts (`npm ci --ignore-scripts` at the root of the project: the install scripts of the packages are not run), so the notebook does not do it.

# %%
attempt(p, "repository", download_repo, p)

# %% [markdown]
# ## 3. The tools
#
# The project's scripts need Node.js 20.19+, 22.12+ or 24, the Azure CLI 2.50 or newer and azd 1.37 or newer. A tool that is already installed and recent enough
# is used as it is. Otherwise it is installed in a folder of this session, without administrator rights: Node.js from the portable archive of nodejs.org
# (its checksum is checked), the Azure CLI 2.94.1 with pip into its own environment, and azd 1.40.1 from the archive of that release (its SHA-256 is checked). Those two
# versions are the ones the deployment was validated with (AZ_PIN and AZD_PIN, in the helpers above). A rerun in the same session reuses them.

# %%
attempt(p, "node", ensure_node)
attempt(p, "azure-cli", ensure_azure_cli)
attempt(p, "azd", ensure_azd)

# %% [markdown]
# ## Self-test (`mode = "selftest"`)
#
# Without a sign-in: starts every script of the project with `--help`, starts a device-code sign-in only to see that a code is issued, and then shows the
# report: the runtime, the versions and the seconds each step took. The way the run ends is the verdict: a self-test that found a problem ends with an
# error whose message is the report, so a job that runs this notebook fails; one that passed ends normally (a pipeline is given the report as the exit
# value of the notebook). In every other mode this cell does nothing.

# %%
if p["mode"] == "selftest":
    attempt(p, "scripts", check_scripts_load)
    attempt(p, "device-code", probe_device_code)
    finish_selftest(p)
else:
    say("Not the self-test: nothing to do here.")

# %% [markdown]
# ## 4. Sign in
#
# Prints a code and an address: open the address, enter the code, sign in with the account that has the rights listed at the top. Nothing is done with
# your account except what the next cell does with the project's scripts. azd needs no sign-in of its own: the scripts configure it to use this Azure
# CLI account, in a profile inside the project folder, so your other azd settings are not touched. A tenant that blocks the device-code flow can use the
# service principal sign-in described at the top.

# %%
if p["mode"] == "selftest":
    say("The self-test does not sign in.")
else:
    attempt(p, "sign-in", sign_in, p)

# %% [markdown]
# ## 5. Run the mode
#
# `check` reads only. `deploy` runs the checks, then step 1 (Azure, Foundry and the agent), then step 2 (the Fabric app), and shows their output as it arrives; it stops at
# the first step that fails, with that script's own message, and running it again continues where it stopped.

# %%
deploy_output = []
if p["mode"] == "check":
    problems = do_check(p)
    if problems:
        raise StepFailed("The check found problems in: " + ", ".join(problems) + ". The lines above say what to fix; then run again.")
elif p["mode"] == "deploy":
    deploy_output = do_deploy(p)
elif p["mode"] == "update-agents":
    do_update_agents(p)

# %% [markdown]
# ## 6. Summary

# %%
if p["mode"] == "selftest":
    say("The self-test is over (its report is above): nothing was deployed.")
else:
    heading("Summary")
    for line in summary_lines(p, state_facts(p["environment"]) if p["mode"] == "deploy" else {}, deploy_output, build=build_info_line(read_build_info(REPO_DIR))):
        say(line)

#!/usr/bin/env bash
# ============================================================================
# GOD-X Universal Installer Bootstrap (Linux & macOS)
# Supports: Ubuntu, Debian, Fedora, RHEL/Rocky/Alma, Arch, Alpine, macOS
#           (Apple Silicon arm64 & Intel x86_64), and authorized Linux VPS.
#
# Safety guarantees:
# - Never silently installs, upgrades, or downgrades host Node.js or Python.
# - Never extracts or executes unverified downloads (requires SHA-256 manifest
#   or explicit SHA-256 digest before extraction).
# - Never invents fake release URLs, release tags, checksums, or signing keys.
# - Defaults to local-only binding (127.0.0.1:3000) and chmod 600 on .env.
# - Never performs privileged systemd operations without explicit user consent.
# - Preserves bun.lock and never modifies ARTEX.
# ============================================================================

set -euo pipefail

MODE="laptop"
INSTALL_DIR=""
SOURCE_DIR=""
ARCHIVE_PATH=""
ARCHIVE_URL=""
MANIFEST_PATH=""
MANIFEST_URL=""
EXPECTED_SHA256=""
INSTALL_SERVICE="false"
APPROVE_PRIVILEGED="false"
SKIP_DEPS="false"
NO_START="false"
NO_BROWSER="false"

TMP_DIR=""

cleanup() {
  if [[ -n "${TMP_DIR}" && -d "${TMP_DIR}" ]]; then
    rm -rf "${TMP_DIR}"
  fi
}
trap cleanup EXIT INT TERM

print_usage() {
  cat <<'EOF'

GOD-X Universal Installer (Linux & macOS)
=========================================

Usage:
  ./install.sh [options]

Options:
  --mode <laptop|server|development>  Install profile (default: laptop)
  --install-dir <path>                Target directory (default: current repo or $HOME/god-x)
  --source-dir <path>                 Existing local GOD-X source directory
  --archive <path>                    Local .tar.gz release archive
  --archive-url <url>                 HTTPS URL to a published .tar.gz archive (requires manifest or --sha256)
  --manifest <path>                   Local SHA-256 manifest (JSON or SHA256SUMS)
  --manifest-url <url>                HTTPS URL to a SHA-256 manifest (JSON or SHA256SUMS)
  --sha256 <hex>                      Expected 64-character SHA-256 hex digest for the archive
  --install-service                   Prepare service unit / systemd configuration (requires explicit consent)
  --approve-privileged                Explicitly approve privileged service registration
  --skip-deps                         Skip dependency installation step
  --no-start                          Install and verify build without starting the server
  --no-browser                        Start server without opening a browser
  -h, --help                          Show this help text

Supported Runtime Requirements:
  OS:      Linux (Ubuntu, Debian, Fedora, RHEL, Arch, Alpine) or macOS (Intel / Apple Silicon)
  Arch:    x86_64 (amd64) or arm64 (aarch64)
  Node.js: >= 22.13.0 and < 25.0.0 (Node.js 22 LTS or 24 LTS)
  Python:  Optional (3.10 - 3.13 for Sentinel Agent)

EOF
}

log_step() {
  printf '\033[1;36m[GOD-X]\033[0m %s\n' "$1"
}

log_ok() {
  printf '  \033[1;32m[OK]\033[0m   %s\n' "$1"
}

log_warn() {
  printf '  \033[1;33m[WARN]\033[0m %s\n' "$1"
}

fail_safely() {
  local summary="$1"
  local cause="$2"
  local recovery="$3"
  printf '\n\033[1;31mGOD-X installation stopped safely.\033[0m\n' >&2
  printf '  \033[1;31mWhat failed:\033[0m    %s\n' "${summary}" >&2
  printf '  \033[1;33mProbable cause:\033[0m %s\n' "${cause}" >&2
  printf '  \033[1;36mSafe recovery:\033[0m  %s\n\n' "${recovery}" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="${2:-}"
      shift 2
      ;;
    --source-dir)
      SOURCE_DIR="${2:-}"
      shift 2
      ;;
    --archive)
      ARCHIVE_PATH="${2:-}"
      shift 2
      ;;
    --archive-url)
      ARCHIVE_URL="${2:-}"
      shift 2
      ;;
    --manifest)
      MANIFEST_PATH="${2:-}"
      shift 2
      ;;
    --manifest-url)
      MANIFEST_URL="${2:-}"
      shift 2
      ;;
    --sha256)
      EXPECTED_SHA256="${2:-}"
      shift 2
      ;;
    --install-service)
      INSTALL_SERVICE="true"
      shift
      ;;
    --approve-privileged)
      APPROVE_PRIVILEGED="true"
      shift
      ;;
    --skip-deps)
      SKIP_DEPS="true"
      shift
      ;;
    --no-start)
      NO_START="true"
      shift
      ;;
    --no-browser)
      NO_BROWSER="true"
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      fail_safely "Unknown option: $1" "Unsupported command-line flag." "Run ./install.sh --help to view supported flags."
      ;;
  esac
done

case "${MODE}" in
  laptop|server|development) ;;
  *)
    fail_safely "Invalid install mode: ${MODE}" "Allowed modes are laptop, server, or development." "Re-run with --mode laptop, --mode server, or --mode development."
    ;;
esac

is_godx_repo() {
  local dir="$1"
  [[ -n "${dir}" && -d "${dir}" && -f "${dir}/package.json" && -f "${dir}/bin/godx.mjs" ]]
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print tolower($1)}'
  else
    fail_safely "No SHA-256 utility found." "Neither sha256sum nor shasum is installed on this host." "Install coreutils (sha256sum) or Perl shasum and re-run ./install.sh."
  fi
}

download_https() {
  local url="$1"
  local dest="$2"
  if [[ "${url}" != https://* ]]; then
    fail_safely "Insecure download URL rejected: ${url}" "Remote archives and manifests must use HTTPS." "Provide an https:// URL or a verified local file path."
  fi
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https' --tlsv1.2 -o "${dest}" "${url}"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --https-only -O "${dest}" "${url}"
  else
    fail_safely "No HTTPS download client found." "Neither curl nor wget is installed on this host." "Install curl or wget, or pass a verified local --archive and --manifest."
  fi
}

extract_expected_sha256() {
  local manifest_file="$1"
  local archive_name="$2"

  # Support JSON manifests using Node.js (already validated before extraction)
  if head -c 1 "${manifest_file}" | grep -q '{'; then
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const raw = fs.readFileSync(process.argv[1], "utf8");
      const target = process.argv[2];
      const data = JSON.parse(raw);
      if (data.archive && typeof data.archive.sha256 === "string") {
        console.log(data.archive.sha256.trim().toLowerCase());
        process.exit(0);
      }
      if (typeof data.sha256 === "string") {
        console.log(data.sha256.trim().toLowerCase());
        process.exit(0);
      }
      if (Array.isArray(data.files)) {
        const hit = data.files.find((f) => f && (f.path === target || path.basename(String(f.path || "")) === target));
        if (hit && typeof hit.sha256 === "string") {
          console.log(hit.sha256.trim().toLowerCase());
          process.exit(0);
        }
      }
      process.exit(1);
    ' "${manifest_file}" "${archive_name}" 2>/dev/null || true
    return
  fi

  # Support standard SHA256SUMS format: "<64-hex>  <filename>"
  awk -v target="${archive_name}" '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      hash = tolower($1)
      file = $2
      sub(/^\*/, "", file)
      n = split(file, parts, "/")
      base = parts[n]
      if (length(hash) == 64 && hash ~ /^[a-f0-9]+$/ && (file == target || base == target)) {
        print hash
        exit 0
      }
    }
  ' "${manifest_file}"
}

printf '\n'
printf '\033[1;36m  GOD-X Universal Installer Bootstrap (Linux / macOS) — Mode: %s\033[0m\n' "${MODE}"
printf '\033[0;36m  ================================================================\033[0m\n\n'

# 1. Detect Operating System, Distribution & CPU Architecture
log_step "Checking operating system and CPU architecture..."
OS_KERNEL="$(uname -s)"
OS_LABEL=""
case "${OS_KERNEL}" in
  Linux)
    if [[ -r /etc/os-release ]]; then
      # shellcheck disable=SC1091
      source /etc/os-release
      OS_LABEL="Linux (${PRETTY_NAME:-${ID:-unknown}})"
    else
      OS_LABEL="Linux"
    fi
    ;;
  Darwin)
    MAC_VER="$(sw_vers -productVersion 2>/dev/null || echo 'unknown')"
    OS_LABEL="macOS ${MAC_VER}"
    ;;
  *)
    fail_safely "Unsupported operating system: ${OS_KERNEL}" "GOD-X supports Linux, macOS, and Windows 10/11 (via install.ps1)." "Run GOD-X on a supported 64-bit Linux, macOS, or Windows host."
    ;;
esac

RAW_ARCH="$(uname -m)"
ARCH_LABEL=""
case "${RAW_ARCH}" in
  x86_64|amd64)
    ARCH_LABEL="x64"
    ;;
  arm64|aarch64)
    ARCH_LABEL="arm64"
    ;;
  *)
    fail_safely "Unsupported CPU architecture: ${RAW_ARCH}" "GOD-X supports 64-bit x86_64 (x64) and arm64 (aarch64)." "Run GOD-X on a supported 64-bit host."
    ;;
esac
log_ok "${OS_LABEL} — ${ARCH_LABEL}"

# 2. Check Node.js, Package Manager & Optional Python (never auto-modify host runtimes)
log_step "Checking Node.js, package manager, and optional Python..."
if ! command -v node >/dev/null 2>&1; then
  fail_safely "Node.js was not found on PATH." \
    "GOD-X requires Node.js >= 22.13.0 and < 25.0.0 (22 LTS or 24 LTS). This installer never silently installs or replaces host runtimes." \
    "Install Node.js 22 LTS from https://nodejs.org/ (or via nvm / Homebrew / NodeSource), open a new shell, and re-run ./install.sh."
fi

NODE_VER_RAW="$(node --version 2>/dev/null | tr -d '[:space:]')"
NODE_CLEAN="${NODE_VER_RAW#v}"
NODE_MAJOR="${NODE_CLEAN%%.*}"
NODE_REST="${NODE_CLEAN#*.}"
NODE_MINOR="${NODE_REST%%.*}"

if ! [[ "${NODE_MAJOR}" =~ ^[0-9]+$ && "${NODE_MINOR}" =~ ^[0-9]+$ ]]; then
  fail_safely "Unable to parse Node.js version: ${NODE_VER_RAW}" \
    "Unexpected output from node --version." \
    "Ensure Node.js 22.13+ LTS is properly installed on PATH."
fi

if (( NODE_MAJOR < 22 )) || (( NODE_MAJOR == 22 && NODE_MINOR < 13 )); then
  fail_safely "Unsupported Node.js version: ${NODE_VER_RAW}" \
    "GOD-X dependencies require Node.js >= 22.13.0 and < 25.0.0. Existing host runtimes are never overwritten automatically." \
    "Install Node.js 22 LTS (recommended: 22.14+ LTS) via nvm or https://nodejs.org/, then re-run ./install.sh."
fi

if (( NODE_MAJOR >= 25 )) || [[ "${NODE_VER_RAW}" == *-* ]]; then
  log_warn "Detected Node.js ${NODE_VER_RAW} (outside tested LTS range >=22.13.0 <25.0.0). Proceeding with caution."
else
  log_ok "Node.js ${NODE_VER_RAW} (supported LTS range >=22.13.0 <25.0.0)"
fi

if ! command -v npm >/dev/null 2>&1; then
  fail_safely "npm CLI was not found on PATH." \
    "npm is required to install project dependencies." \
    "Reinstall Node.js 22 LTS (which bundles npm) and re-run ./install.sh."
fi
NPM_VER="$(npm --version 2>/dev/null | tr -d '[:space:]')"
log_ok "npm ${NPM_VER}"

if command -v python3 >/dev/null 2>&1; then
  PY_VER="$(python3 --version 2>&1 | tr -d '\r')"
  log_ok "Optional Python detected: ${PY_VER} (Sentinel Agent tested with Python 3.10 - 3.13)"
else
  log_warn "Optional python3 not detected (not required for core GOD-X dashboard/server)."
fi

# 3. Ask Explicitly Before Any Privileged System Service Action
if [[ "${INSTALL_SERVICE}" == "true" && "${APPROVE_PRIVILEGED}" != "true" ]]; then
  if [[ -t 0 ]]; then
    printf '\n'
    log_warn "You requested --install-service (systemd/launchd service setup)."
    printf '  Approve generating/registering a background service unit? [y/N]: '
    read -r CONSENT
    case "${CONSENT}" in
      y|Y|yes|YES)
        APPROVE_PRIVILEGED="true"
        ;;
      *)
        fail_safely "Privileged service setup declined by user." \
          "GOD-X will not perform privileged service operations without explicit consent." \
          "Re-run without --install-service for a standard user-space installation."
        ;;
    esac
  else
    fail_safely "Privileged service setup requires explicit approval." \
      "--install-service was passed in non-interactive mode without --approve-privileged." \
      "Re-run with --install-service --approve-privileged, or omit --install-service."
  fi
fi

# 4. Resolve Verified Local Source or Verified SHA-256 Archive
log_step "Locating verified GOD-X source..."
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR=""

if [[ -z "${ARCHIVE_PATH}" && -z "${ARCHIVE_URL}" ]]; then
  if [[ -n "${SOURCE_DIR}" ]] && is_godx_repo "${SOURCE_DIR}"; then
    TARGET_DIR="$(cd "${SOURCE_DIR}" && pwd)"
  elif is_godx_repo "${SCRIPT_DIR}"; then
    TARGET_DIR="${SCRIPT_DIR}"
  elif is_godx_repo "$(pwd)"; then
    TARGET_DIR="$(pwd)"
  elif [[ -n "${INSTALL_DIR}" ]] && is_godx_repo "${INSTALL_DIR}"; then
    TARGET_DIR="$(cd "${INSTALL_DIR}" && pwd)"
  else
    fail_safely "No verified local GOD-X repository or verified release archive was provided." \
      "This installer never downloads unverified code or invents unverified release URLs/checksums." \
      "Clone the repository (git clone https://github.com/DIVYANSH327/God-ai-.git && cd God-ai- && ./install.sh) OR pass --archive <file> --manifest <SHA256SUMS|manifest.json>."
  fi
  log_ok "Using verified local GOD-X directory: ${TARGET_DIR}"
else
  if [[ -z "${INSTALL_DIR}" ]]; then
    INSTALL_DIR="${HOME}/god-x"
  fi
  if [[ -z "${MANIFEST_PATH}" && -z "${MANIFEST_URL}" && -z "${EXPECTED_SHA256}" ]]; then
    fail_safely "Archive integrity verification input is missing." \
      "Installing from an archive requires --manifest, --manifest-url, or --sha256 so SHA-256 can be verified before extraction." \
      "Provide the published SHA-256 manifest via --manifest or --manifest-url (or --sha256 <64-hex>) and re-run."
  fi

  TMP_DIR="$(mktemp -d)"
  chmod 700 "${TMP_DIR}"

  RESOLVED_ARCHIVE=""
  if [[ -n "${ARCHIVE_URL}" ]]; then
    ARCHIVE_NAME="$(basename "${ARCHIVE_URL%%\?*}")"
    [[ -n "${ARCHIVE_NAME}" ]] || ARCHIVE_NAME="godx-release.tar.gz"
    RESOLVED_ARCHIVE="${TMP_DIR}/${ARCHIVE_NAME}"
    log_step "Downloading archive over HTTPS to isolated temporary directory..."
    download_https "${ARCHIVE_URL}" "${RESOLVED_ARCHIVE}"
  else
    if [[ ! -f "${ARCHIVE_PATH}" ]]; then
      fail_safely "Archive file not found: ${ARCHIVE_PATH}" \
        "The specified --archive path does not exist." \
        "Check the file path and re-run ./install.sh."
    fi
    RESOLVED_ARCHIVE="${ARCHIVE_PATH}"
    ARCHIVE_NAME="$(basename "${ARCHIVE_PATH}")"
  fi

  EXPECTED_DIGEST=""
  if [[ -n "${EXPECTED_SHA256}" ]]; then
    EXPECTED_DIGEST="$(printf '%s' "${EXPECTED_SHA256}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  else
    RESOLVED_MANIFEST=""
    if [[ -n "${MANIFEST_URL}" ]]; then
      RESOLVED_MANIFEST="${TMP_DIR}/manifest.sha256"
      log_step "Downloading SHA-256 manifest over HTTPS..."
      download_https "${MANIFEST_URL}" "${RESOLVED_MANIFEST}"
    else
      if [[ ! -f "${MANIFEST_PATH}" ]]; then
        fail_safely "Manifest file not found: ${MANIFEST_PATH}" \
          "The specified --manifest path does not exist." \
          "Provide a valid SHA-256 manifest file and re-run."
      fi
      RESOLVED_MANIFEST="${MANIFEST_PATH}"
    fi
    EXPECTED_DIGEST="$(extract_expected_sha256 "${RESOLVED_MANIFEST}" "${ARCHIVE_NAME}")"
  fi

  if [[ -z "${EXPECTED_DIGEST}" || ! "${EXPECTED_DIGEST}" =~ ^[a-f0-9]{64}$ ]]; then
    fail_safely "Could not resolve a valid 64-character SHA-256 digest for ${ARCHIVE_NAME}." \
      "The checksum manifest did not contain a matching entry." \
      "Verify that the manifest matches the archive filename and re-run."
  fi

  log_step "Verifying archive SHA-256 integrity before extraction..."
  ACTUAL_DIGEST="$(compute_sha256 "${RESOLVED_ARCHIVE}")"
  if [[ "${ACTUAL_DIGEST}" != "${EXPECTED_DIGEST}" ]]; then
    fail_safely "SHA-256 integrity check FAILED for ${ARCHIVE_NAME}." \
      "Expected ${EXPECTED_DIGEST} but computed ${ACTUAL_DIGEST}. Extraction aborted." \
      "Re-download the archive and manifest from the official source and verify the checksum."
  fi
  log_ok "SHA-256 verified: ${ACTUAL_DIGEST}"

  EXTRACT_DIR="${TMP_DIR}/extract"
  mkdir -p "${EXTRACT_DIR}"
  tar -xzf "${RESOLVED_ARCHIVE}" -C "${EXTRACT_DIR}"

  EXTRACTED_ROOT="${EXTRACT_DIR}"
  if ! is_godx_repo "${EXTRACTED_ROOT}"; then
    FIRST_SUBDIR="$(find "${EXTRACT_DIR}" -mindepth 1 -maxdepth 1 -type d | head -n 1 || true)"
    if [[ -n "${FIRST_SUBDIR}" ]] && is_godx_repo "${FIRST_SUBDIR}"; then
      EXTRACTED_ROOT="${FIRST_SUBDIR}"
    fi
  fi

  if ! is_godx_repo "${EXTRACTED_ROOT}"; then
    fail_safely "Extracted archive does not contain a valid GOD-X workspace." \
      "Missing package.json or bin/godx.mjs in extracted archive." \
      "Ensure you are using an official GOD-X release archive."
  fi

  mkdir -p "${INSTALL_DIR}"
  HAD_ENV="false"
  if [[ -f "${INSTALL_DIR}/.env" ]]; then
    HAD_ENV="true"
    cp -p "${INSTALL_DIR}/.env" "${TMP_DIR}/preserved.env"
  fi

  cp -R "${EXTRACTED_ROOT}/." "${INSTALL_DIR}/"

  if [[ "${HAD_ENV}" == "true" ]]; then
    cp -p "${TMP_DIR}/preserved.env" "${INSTALL_DIR}/.env"
    chmod 600 "${INSTALL_DIR}/.env"
    log_ok "Preserved existing .env configuration in ${INSTALL_DIR}"
  fi

  TARGET_DIR="$(cd "${INSTALL_DIR}" && pwd)"
  log_ok "Installed verified source into: ${TARGET_DIR}"
fi

# 5. Delegate 8-Step Initialization, Dependency Installation (preserving bun.lock),
#    Secure .env Permissions, Build, and Health Verification to GOD-X CLI
log_step "Launching GOD-X 8-step Universal Installer..."
CLI_ARGS=("${TARGET_DIR}/bin/godx.mjs" "install" "--mode" "${MODE}")
[[ "${SKIP_DEPS}" == "true" ]] && CLI_ARGS+=("--skip-deps")
[[ "${NO_START}" == "true" ]] && CLI_ARGS+=("--no-start")
[[ "${NO_BROWSER}" == "true" ]] && CLI_ARGS+=("--no-browser")
[[ "${INSTALL_SERVICE}" == "true" ]] && CLI_ARGS+=("--install-service")
[[ "${APPROVE_PRIVILEGED}" == "true" ]] && CLI_ARGS+=("--approve-privileged")

set +e
(
  cd "${TARGET_DIR}"
  node "${CLI_ARGS[@]}"
)
CLI_EXIT=$?
set -e

if [[ -f "${TARGET_DIR}/.env" ]]; then
  chmod 600 "${TARGET_DIR}/.env" || true
fi

if [[ "${CLI_EXIT}" -ne 0 ]]; then
  fail_safely "GOD-X CLI installer exited with code ${CLI_EXIT}." \
    "One of the installation or health checks failed (see details above)." \
    "Run 'node bin/godx.mjs doctor' inside ${TARGET_DIR} to diagnose and retry."
fi

printf '\n'
log_ok "GOD-X POSIX bootstrap completed cleanly."
printf '  Daily commands inside %s:\n' "${TARGET_DIR}"
printf '    godx doctor             # Verify system and health\n'
printf '    godx start              # Start GOD-X (http://127.0.0.1:3000)\n'
printf '    godx start --foreground # Run with live terminal logs\n'
printf '    godx status             # Check server status\n'
printf '    godx stop               # Stop server cleanly\n'
printf '    godx logs               # Inspect runtime logs\n\n'
exit 0

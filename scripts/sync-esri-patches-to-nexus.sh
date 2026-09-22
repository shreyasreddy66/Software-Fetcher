#!/usr/bin/env bash

# AI GENERATED CONTENT NOTICE
#   Generated using GitHub Copilot (ChatGPT 5.5) on 24 June 2026.
#
#   Human Review: Brian Demers, 29 June 2026.

set -euo pipefail

scriptName="$( basename -- "$0" )"

patchFeedUrl="https://content.esri.com/patch_notification/patches.json"
patchFeedFile=""
configFile=""
targetProducts=""
targetVersions=""
targetPlatform="Linux"
nexusHost=""
nexusRepository=""
nexusBasePath="software/esri"
nexusAuthToken=""
nexusAuthUsername=""
nexusAuthPassword=""
caCertificatesFile="/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem"
workDir=""
curlTransferRetryCount=3
curlTransferRetryDelaySeconds=10
dryRunOnly=false
listCandidatesOnly=false
includeExisting=false
curlInsecure=false
silentMode=false
criticalOnly=false
verboseMode=false

# Defaults and CLI values share the same variables. These booleans remember
# which values came from CLI flags; for example, --feed-url should override a
# config-file patchFeedUrl and print a warning.
productsProvided=false
versionsProvided=false
platformProvided=false
feedUrlProvided=false
nexusHostProvided=false
nexusBasePathProvided=false
nexusRepositoryProvided=false
fieldSeparator=$'\x1f'

declare -a nexusCurlAuthArgs=()
declare -a missingPatchRows=()
declare -a selectedPatchRows=()
declare -A seenNexusPaths=()

usage() {
    /bin/cat >&2 << EOF

    Identifies relevant Esri ArcGIS patch files from Esri's public patch feed
    and uploads missing files to Nexus.

    Patches are stored in Nexus at:

      <nexusRepository>/$nexusBasePath/<version>/patches/<filename>

    Usage:
      $scriptName --products <products> --versions <versions> --nexus-repository <name> [--platform <platform>]
        [--dry-run] [--feed-file path] [--feed-url url]

      $scriptName --products <products> --versions <versions> --list-candidates
        [--platform <platform>] [--feed-file path] [--feed-url url]

      $scriptName --config-file <path> [--dry-run] [--feed-file path] [--feed-url url]

    Options:
      --ca-certificates path
        Use the specified CA certificates PEM bundle for curl TLS validation.
        Default: $caCertificatesFile

      --config-file path
        Read project products, versions, platform, feed URL, Nexus host,
        repository, base path, and authentication from JSON instead of passing
        command-line options or relying on project-specific environment names:

            {
                "products": ["ArcGIS Server", "Portal for ArcGIS"],
                "versions": ["11.5"],
                "platform": "Linux",
                "patchFeedUrl": "https://content.esri.com/patch_notification/patches.json",
                "nexusHost": {"type": "env", "name": "ESRI_PATCH_NEXUS_HOST"},
                "nexusRepository": "raw-artifacts",
                "nexusBasePath": "software/esri",
                "nexusAuth": {
                    "username": {"type": "env", "name": "ESRI_PATCH_NEXUS_USER"},
                    "password": {"type": "env", "name": "ESRI_PATCH_NEXUS_PASS"}
                }
            }

        String config values may be provided as literal strings or as value
        providers: {"type": "env", "name": "ENV_VAR_NAME"}. Nexus auth may
        provide either nexusAuth.token or both nexusAuth.username and
        nexusAuth.password.

        If the same value is provided in JSON and on the command line, the
        command-line value is used and a warning is printed.

      --critical-only
        Only include patches whose Critical attribute has a true-like value.

      --dry-run
        Check Nexus and print files that would be uploaded, but do not download
        or upload patch files.

      --feed-file path
        Read Esri patch metadata from a local patches.json file instead of
        downloading it from Esri.

      --feed-url url
        Download patch metadata from the specified URL.
        Default: $patchFeedUrl

      -h|--help
        Prints this message and exits.

      --include-existing
        Print matching files already present in Nexus. By default they are only
        counted in the summary.

      -k|--insecure
        Pass --insecure to curl, mirroring curl's -k behavior. By default,
        curl validates HTTPS certificates.

      --list-candidates
        Print matching Esri patch files without checking Nexus or uploading.
        This is intended for feed/filter validation.

      --nexus-base-path path
        Nexus path below the repository where Esri software is stored.
        Default: $nexusBasePath

      --nexus-host host
        Nexus host name or full base URL. This is required for Nexus checks and
        uploads unless --config-file provides nexusHost.

      --nexus-repository name
        Nexus raw repository name. This is required unless --config-file provides
        nexusRepository or --list-candidates is used.

      --silent
        Do not prompt for patch selection. Process every matching patch that is
        missing from Nexus.

      --platform platform
        Limit patch files to Linux, Windows, MacOS, or All.
        Default: $targetPlatform

      --products products
        Comma-separated Esri product names to include. For example:
        "ArcGIS Server,Portal for ArcGIS,ArcGIS Data Store".
        This is required unless --config-file is used.

      --versions versions
        Comma-separated ArcGIS versions to include. For example: "11.3,11.5".
        This is required unless --config-file is used.

      -v|--verbose
        Print detailed missing patch metadata before processing uploads.

    Nexus connection and authentication:
      nexusHost must be provided by --nexus-host or in the config file when Nexus access is needed.

      nexusAuth.token may provide a Base64-encoded "username:password" value.
        - or -
      nexusAuth.username and nexusAuth.password may provide a username/password
      pair.

      Nexus authentication must be provided in the config file when Nexus access
      is needed.

    Examples:
      $scriptName --versions 11.5 --products "ArcGIS Server,Portal for ArcGIS" --nexus-host nexus.example.internal --nexus-repository raw-artifacts --dry-run

      $scriptName --config-file ./project-esri-patches.json --dry-run

      $scriptName --versions 11.5 --products "ArcGIS Server" --platform Linux --nexus-host nexus.example.internal --nexus-repository raw-artifacts

      $scriptName --feed-file ./patches.json --versions 11.5 --products "ArcGIS Server" --list-candidates

EOF
}

fail() {
    echo "ERROR: $*" >&2
    exit 1
}

warn() {
    echo "WARNING: $*" >&2
}

require_command() {
    local commandName="$1"

    if ! command -v "$commandName" >/dev/null 2>&1; then
        fail "Required command is not available: $commandName"
    fi
}

normalize_csv() {
    local csvValue="$1"

    # The command-line filters are comma-separated for human convenience, but
    # jq does exact list matching later. Normalize spaces around commas once so
    # "ArcGIS Server, Portal for ArcGIS" and "ArcGIS Server,Portal for ArcGIS"
    # behave the same way.
    echo "$csvValue" | /bin/sed -E 's/[[:space:]]*,[[:space:]]*/,/g; s/^[[:space:]]+//; s/[[:space:]]+$//'
}

read_config_csv_field() {
    local fieldName="$1"
    local configPath="$2"
    local fieldType

    fieldType="$( /bin/jq -r --arg fieldName "$fieldName" '(.[$fieldName] // null) | type' "$configPath" )"

    # products/versions accept either JSON arrays or comma-separated strings.
    # If the field is a string or env provider, resolve it first and let the
    # later filter logic split it on commas.
    if [ "$fieldType" = "string" ] || [ "$fieldType" = "object" ] || [ "$fieldType" = "null" ]; then
        read_config_string_field "$fieldName" "$configPath"
        return
    fi

    /bin/jq -r \
        --arg fieldName "$fieldName" \
        '
        .[$fieldName] as $fieldValue |
        if ($fieldValue | type) == "array" then
            $fieldValue | map(tostring) | join(",")
        elif ($fieldValue | type) == "string" then
            $fieldValue
        elif $fieldValue == null then
            ""
        else
            error($fieldName + " must be a string or array")
        end
        ' \
        "$configPath"
}

read_config_string_field() {
    local fieldPath="$1"
    local configPath="$2"
    local providerRow
    local providerType
    local providerValue

    # Return the actual string for a scalar config field. For fieldPath
    # "nexusAuth.username", these two config shapes both return a username:
    #   {"nexusAuth": {"username": "my-user"}}
    #   {"nexusAuth": {"username": {"type": "env", "name": "NEXUS_USER"}}}
    providerRow="$( /bin/jq -r \
        --arg fieldPath "$fieldPath" \
        '
        ($fieldPath | split(".")) as $path |
        getpath($path) as $fieldValue |
        if ($fieldValue | type) == "string" then
            ["string", $fieldValue] | @tsv
        elif $fieldValue == null then
            ["missing", ""] | @tsv
        elif ($fieldValue | type) == "object" then
            if ($fieldValue.type // "") == "env" then
                if (($fieldValue.name // "") | type) == "string" and (($fieldValue.name // "") | length) > 0 then
                    ["env", $fieldValue.name] | @tsv
                else
                    error($fieldPath + " value provider must define a non-empty string name")
                end
            else
                error($fieldPath + " value provider type is unsupported: " + (($fieldValue.type // "") | tostring))
            end
        else
            error($fieldPath + " must be a string or value provider object")
        end
        ' \
        "$configPath" )"

    IFS=$'\t' read -r providerType providerValue <<< "$providerRow"

    case "$providerType" in
        string)
            echo "$providerValue"
            ;;
        missing)
            echo ""
            ;;
        env)
            # Env providers are just variable names from JSON. Validate the name
            # and read that variable's value; do not run or expand JSON text.
            if [[ ! "$providerValue" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
                fail "Config field $fieldPath references invalid environment variable name: $providerValue"
            fi

            if [ -z "${!providerValue:-}" ]; then
                fail "Config field $fieldPath references environment variable $providerValue, but it is not set."
            fi

            echo "${!providerValue}"
            ;;
        *)
            fail "Internal error reading config field $fieldPath."
            ;;
    esac
}

apply_config_csv_value() {
    local fieldName="$1"
    local optionName="$2"
    local configValue="$3"
    local cliProvided="$4"
    local cliValue="$5"

    configValue="$( normalize_csv "$configValue" )"

    # Example: --products on the CLI wins over config products. Warn only when
    # both sources provided a non-empty value.
    if [ -n "$configValue" ] && [ "$cliProvided" = "true" ]; then
        warn "Config file defines $fieldName; command-line $optionName value overrides it."
        echo "$cliValue"
    elif [ "$cliProvided" = "true" ]; then
        echo "$cliValue"
    else
        echo "$configValue"
    fi
}

apply_config_string_value() {
    local fieldName="$1"
    local optionName="$2"
    local configValue="$3"
    local cliProvided="$4"
    local cliValue="$5"
    local defaultValue="$6"

    # Example: config nexusHost fills the variable unless --nexus-host was also
    # passed. If neither source exists, keep the caller's default value.
    if [ -n "$configValue" ] && [ "$cliProvided" = "true" ]; then
        warn "Config file defines $fieldName; command-line $optionName value overrides it."
        echo "$cliValue"
    elif [ -n "$configValue" ]; then
        echo "$configValue"
    elif [ "$cliProvided" = "true" ]; then
        echo "$cliValue"
    else
        echo "$defaultValue"
    fi
}

load_config_file() {
    local configProducts
    local configVersions
    local configPlatform
    local configPatchFeedUrl
    local configNexusHost=""
    local configNexusRepository=""
    local configNexusBasePath=""

    [ -f "$configFile" ] || fail "Config file does not exist: $configFile"

    /bin/jq empty "$configFile" >/dev/null

    configProducts="$( read_config_csv_field products "$configFile" )"
    configVersions="$( read_config_csv_field versions "$configFile" )"
    configPlatform="$( read_config_string_field platform "$configFile" )"
    configPatchFeedUrl="$( read_config_string_field patchFeedUrl "$configFile" )"

    if [ "$listCandidatesOnly" = "false" ]; then
        configNexusHost="$( read_config_string_field nexusHost "$configFile" )"
        configNexusRepository="$( read_config_string_field nexusRepository "$configFile" )"
        configNexusBasePath="$( read_config_string_field nexusBasePath "$configFile" )"
    fi

    # Merge config values into the variables populated by CLI parsing. This is
    # where --config-file plus --feed-url becomes: read config, warn for the
    # duplicated feed URL, then keep the CLI feed URL.
    targetProducts="$( apply_config_csv_value products --products "$configProducts" "$productsProvided" "$targetProducts" )"
    targetVersions="$( apply_config_csv_value versions --versions "$configVersions" "$versionsProvided" "$targetVersions" )"
    targetPlatform="$( apply_config_string_value platform --platform "$configPlatform" "$platformProvided" "$targetPlatform" "" )"
    patchFeedUrl="$( apply_config_string_value patchFeedUrl --feed-url "$configPatchFeedUrl" "$feedUrlProvided" "$patchFeedUrl" "$patchFeedUrl" )"

    if [ "$listCandidatesOnly" = "false" ]; then
        nexusHost="$( apply_config_string_value nexusHost --nexus-host "$configNexusHost" "$nexusHostProvided" "$nexusHost" "$nexusHost" )"
        nexusRepository="$( apply_config_string_value nexusRepository --nexus-repository "$configNexusRepository" "$nexusRepositoryProvided" "$nexusRepository" "$nexusRepository" )"
        nexusBasePath="$( apply_config_string_value nexusBasePath --nexus-base-path "$configNexusBasePath" "$nexusBasePathProvided" "$nexusBasePath" "$nexusBasePath" )"
    fi

    # Do not read nexusAuth here. --list-candidates exits after feed filtering,
    # so it should work even when Nexus credential environment variables are not
    # present in the shell.

    [ -n "$targetProducts" ] || fail "Config file must provide at least one product."
    [ -n "$targetVersions" ] || fail "Config file must provide at least one version."
    [ -n "$targetPlatform" ] || fail "Config file must provide platform."
}

normalize_nexus_base_uri() {
    local resolvedNexusHost="$nexusHost"

    # This runs only after the --list-candidates exit point. From here on the
    # script checks or uploads Nexus files, so a missing host is an error.
    if [ -z "$resolvedNexusHost" ]; then
        fail "--nexus-host is required unless --config-file provides nexusHost or --list-candidates is used."
    fi

    resolvedNexusHost="${resolvedNexusHost%/}"
    if [[ "$resolvedNexusHost" =~ ^https?:// ]]; then
        echo "$resolvedNexusHost"
    else
        echo "https://$resolvedNexusHost"
    fi
}

build_nexus_curl_auth_args() {
    # In the config file, nexusAuth must choose one of these shapes:
    #   {"nexusAuth": {"token": "base64-user-pass"}}
    #   {"nexusAuth": {"username": "my-user", "password": "my-password"}}
    # Each auth value may also be an env provider; do not combine token and
    # username/password in the same config.
    if [ -n "$configFile" ]; then
        nexusAuthToken="$( read_config_string_field nexusAuth.token "$configFile" )"
        nexusAuthUsername="$( read_config_string_field nexusAuth.username "$configFile" )"
        nexusAuthPassword="$( read_config_string_field nexusAuth.password "$configFile" )"
    fi

    if [ -n "$nexusAuthToken" ] && { [ -n "$nexusAuthUsername" ] || [ -n "$nexusAuthPassword" ]; }; then
        fail "Config file cannot provide both nexusAuth.token and nexusAuth.username/password."
    fi

    if [ -n "$nexusAuthUsername" ] || [ -n "$nexusAuthPassword" ]; then
        [ -n "$nexusAuthUsername" ] && [ -n "$nexusAuthPassword" ] || fail "Config file must provide both nexusAuth.username and nexusAuth.password unless nexusAuth.token is provided."
        nexusCurlAuthArgs=(--user "${nexusAuthUsername}:${nexusAuthPassword}")
    elif [ -n "$nexusAuthToken" ]; then
        nexusCurlAuthArgs=(--header "Authorization: Basic ${nexusAuthToken}")
    else
        fail "Nexus authentication must be provided by config nexusAuth.token or config nexusAuth.username/password unless --list-candidates is used."
    fi
}

build_curl_common_args() {
    local commonArgs=(--silent --show-error --location --connect-timeout 10 --max-time 120)

    commonArgs+=(--cacert "$caCertificatesFile")

    # Keep certificate validation enabled by default. Operators can opt into
    # curl's -k/--insecure behavior for internal hosts with untrusted TLS.
    if [ "$curlInsecure" = "true" ]; then
        commonArgs+=(--insecure)
    fi

    printf '%s\0' "${commonArgs[@]}"
}

normalize_patch_url() {
    local patchUrl="$1"

    case "$patchUrl" in
        http://*|https://*)
            echo "$patchUrl"
            ;;
        //*)
            echo "https:$patchUrl"
            ;;
        *)
            echo "$patchUrl"
            ;;
    esac
}

patch_file_matches_platform() {
    local filename="$1"
    local platform="$2"
    local lowerFilename="${filename,,}"
    local lowerPlatform="${platform,,}"

    # The Esri Platform field is often broad, such as "Linux,Windows", while
    # PatchFiles contains both installers. Use the filename extension to keep
    # only the artifact that can run on the selected platform.
    case "$lowerPlatform" in
        all)
            return 0
            ;;
        linux)
            [[ "$lowerFilename" =~ \.(tar|tar\.gz|tgz)$ ]] && return 0
            return 1
            ;;
        windows)
            [[ "$lowerFilename" =~ \.(msp|msi|exe)$ ]] && return 0
            return 1
            ;;
        macos)
            [[ "$lowerFilename" =~ \.(dmg|pkg)$ ]] && return 0
            return 1
            ;;
        *)
            fail "Unsupported platform: $platform"
            ;;
    esac
}

patch_file_matches_version() {
    local filename="$1"
    local version="$2"
    local compactVersion="${version//./}"
    local underscoreVersion="${version//./_}"
    local lowerFilename="${filename,,}"
    local lowerVersion="${version,,}"
    local lowerUnderscoreVersion="${underscoreVersion,,}"

    # Some Esri patch records list PatchFiles for several ArcGIS versions under
    # each version bucket. The product.version filter gets us near the right
    # record, and this filename check prevents uploading 11.3 files under 11.5.
    if [[ "$lowerFilename" == *"$lowerVersion"* ]]; then
        return 0
    fi

    if [[ "$lowerFilename" == *"$lowerUnderscoreVersion"* ]]; then
        return 0
    fi

    if [[ "$lowerFilename" =~ arcgis[-_a-z]*-?${compactVersion}([^0-9]|$) ]]; then
        return 0
    fi

    if [[ "$lowerFilename" =~ server${compactVersion} || "$lowerFilename" =~ ${compactVersion}patch ]]; then
        return 0
    fi

    return 1
}

download_patch_feed() {
    local feedPath="$1"
    shift
    local commonCurlArgs=("$@")

    # A local feed keeps tests and one-off reviews repeatable; normal runs use
    # the live Esri feed because it is the source that changes over time.
    if [ -n "$patchFeedFile" ]; then
        [ -f "$patchFeedFile" ] || fail "Patch feed file does not exist: $patchFeedFile"
        /bin/cp "$patchFeedFile" "$feedPath"
    else
        /bin/curl \
            "${commonCurlArgs[@]}" \
            --fail \
            --output "$feedPath" \
            "$patchFeedUrl"
    fi

    /bin/jq empty "$feedPath" >/dev/null
}

print_matching_candidates() {
    local feedPath="$1"

    # First pass: use jq for structured JSON filtering and checksum extraction.
    # This emits rows separated with an ASCII unit separator so empty Esri
    # fields do not shift columns when Bash reads them back.
    /bin/jq -r \
        --arg versionsCsv "$targetVersions" \
        --arg productsCsv "$targetProducts" \
        --arg selectedPlatform "$targetPlatform" \
        --arg criticalOnly "$criticalOnly" \
        --arg fieldSeparator "$fieldSeparator" \
        '
        def trim: gsub("^[[:space:]]+|[[:space:]]+$"; "");
        def csv($value): $value | split(",") | map(trim) | map(select(length > 0));
        def is_true_like($value):
            ($value // "" | tostring | ascii_downcase) as $normalizedValue |
            ["true", "yes", "y", "1", "critical", "security"] | index($normalizedValue);
        def platform_matches($patchPlatform; $targetPlatform):
            ($targetPlatform | ascii_downcase) == "all" or
            ($patchPlatform | ascii_downcase) == "all" or
            ($patchPlatform | ascii_downcase | contains($targetPlatform | ascii_downcase));
        def products_match($patchProducts; $targets):
            ($targets | length) == 0 or
            any($targets[]; . as $target | ($patchProducts | ascii_downcase | contains($target | ascii_downcase)));
        def checksum($filename; $checksums):
            first((($checksums // [])[] | select(startswith($filename + ":")) | split(":")[1]) // empty) // "";

        (csv($versionsCsv)) as $versions |
        (csv($productsCsv)) as $products |
        .Product[]? as $product |
        select($versions | index($product.version)) |
        ($product.patches // [])[] |
        select(($criticalOnly != "true") or is_true_like(.Critical)) |
        select(platform_matches((.Platform // ""); $selectedPlatform)) |
        select(products_match((.Products // ""); $products)) |
        (.PatchFiles // [])[] as $patchUrl |
        ($patchUrl | split("/")[-1] | split("?")[0]) as $filename |
        select($filename | test("\\.(msp|msi|exe|tar|tar\\.gz|tgz|zip|dmg|pkg)$"; "i")) |
        [
            $product.version,
            (.Name // ""),
            (.Products // ""),
            (.Platform // ""),
            (.QFE_ID // ""),
            (.ReleaseDate // ""),
            (.Critical // ""),
            $patchUrl,
            $filename,
            checksum($filename; .SHA256sums),
            checksum($filename; .MD5sums)
        ] | join($fieldSeparator)
        ' \
        "$feedPath" |
        while IFS="$fieldSeparator" read -r productVersion patchName patchProducts patchPlatform qfeId releaseDate critical patchUrl filename sha256Checksum md5Checksum; do
            if ! patch_file_matches_platform "$filename" "$targetPlatform"; then
                continue
            fi

            if ! patch_file_matches_version "$filename" "$productVersion"; then
                continue
            fi

            normalizedPatchUrl="$( normalize_patch_url "$patchUrl" )"
            nexusPath="${nexusBasePath%/}/${productVersion}/patches/${filename}"

            # The same file can appear in more than one matching patch record.
            # De-duplicate by the final Nexus path so a run never uploads or
            # reports the same artifact twice.
            if [ -n "${seenNexusPaths[$nexusPath]:-}" ]; then
                continue
            fi
            seenNexusPaths[$nexusPath]=true

            /bin/printf '%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s\n' \
                "$productVersion" \
                "$fieldSeparator" \
                "$patchName" \
                "$fieldSeparator" \
                "$patchProducts" \
                "$fieldSeparator" \
                "$patchPlatform" \
                "$fieldSeparator" \
                "$qfeId" \
                "$fieldSeparator" \
                "$releaseDate" \
                "$fieldSeparator" \
                "$critical" \
                "$fieldSeparator" \
                "$normalizedPatchUrl" \
                "$fieldSeparator" \
                "$filename" \
                "$fieldSeparator" \
                "$sha256Checksum" \
                "$fieldSeparator" \
                "$md5Checksum"
        done
}

nexus_file_exists() {
    local nexusUrl="$1"
    shift
    local commonCurlArgs=("$@")
    local httpStatus

    # Raw Nexus repositories expose files directly at their repository URL, so
    # a HEAD request is the cheapest way to decide whether an upload is needed.
    httpStatus="$( \
        /bin/curl \
            "${commonCurlArgs[@]}" \
            "${nexusCurlAuthArgs[@]}" \
            --head \
            --output /dev/null \
            --write-out '%{http_code}' \
            "$nexusUrl" \
            || true
    )"

    case "$httpStatus" in
        200|204)
            return 0
            ;;
        404)
            return 1
            ;;
        401|403)
            fail "Nexus authentication or authorization failed for $nexusUrl (HTTP $httpStatus)."
            ;;
        000)
            fail "Nexus did not return an HTTP response for $nexusUrl."
            ;;
        *)
            fail "Unexpected Nexus response for $nexusUrl: HTTP $httpStatus"
            ;;
    esac
}

verify_checksum() {
    local filePath="$1"
    local filename="$2"
    local sha256Checksum="$3"
    local md5Checksum="$4"
    local actualChecksum
    local expectedChecksum

    # Prefer SHA256 when Esri publishes it; older patch entries may only provide
    # MD5, and some legacy entries provide no checksum at all.
    if [ -n "$sha256Checksum" ]; then
        expectedChecksum="${sha256Checksum,,}"
        actualChecksum="$( /bin/sha256sum "$filePath" | /bin/awk '{print tolower($1)}' )"
        [ "$actualChecksum" = "$expectedChecksum" ] || fail "SHA256 mismatch for $filename"
        echo "Verified SHA256 for $filename"
    elif [ -n "$md5Checksum" ]; then
        expectedChecksum="${md5Checksum,,}"
        actualChecksum="$( /bin/md5sum "$filePath" | /bin/awk '{print tolower($1)}' )"
        [ "$actualChecksum" = "$expectedChecksum" ] || fail "MD5 mismatch for $filename"
        echo "Verified MD5 for $filename"
    else
        echo "No checksum published for $filename; continuing without checksum validation."
    fi
}

curl_supports_retry_all_errors() {
    local curlHelp

    curlHelp="$( /bin/curl --help all 2>/dev/null || true )"
    [[ "$curlHelp" == *"--retry-all-errors"* ]]
}

upload_patch_file() {
    local patchUrl="$1"
    local filename="$2"
    local nexusUrl="$3"
    local sha256Checksum="$4"
    local md5Checksum="$5"
    shift 5
    local commonCurlArgs=("$@")
    local transferCurlArgs=()
    local curlArg
    local skipNextCurlArg=false
    local downloadPath="$workDir/$filename"

    for curlArg in "${commonCurlArgs[@]}"; do
        if [ "$skipNextCurlArg" = "true" ]; then
            skipNextCurlArg=false
            continue
        fi

        if [ "$curlArg" = "--max-time" ]; then
            skipNextCurlArg=true
            continue
        fi

        if [ "$curlArg" != "--silent" ]; then
            transferCurlArgs+=("$curlArg")
        fi
    done
    transferCurlArgs+=(--progress-bar)
    transferCurlArgs+=(--retry "$curlTransferRetryCount" --retry-delay "$curlTransferRetryDelaySeconds" --retry-connrefused)
    if curl_supports_retry_all_errors; then
        transferCurlArgs+=(--retry-all-errors)
    fi

    # Download first, validate locally, then upload the exact file to the raw
    # repository path. Nexus creates the path as part of the raw upload.
    echo "Downloading $filename"
    /bin/curl \
        "${transferCurlArgs[@]}" \
        --fail \
        --output "$downloadPath" \
        "$patchUrl"

    verify_checksum "$downloadPath" "$filename" "$sha256Checksum" "$md5Checksum"

    echo "Uploading $filename to $nexusUrl"
    /bin/curl \
        "${transferCurlArgs[@]}" \
        "${nexusCurlAuthArgs[@]}" \
        --fail \
        --upload-file "$downloadPath" \
        "$nexusUrl" \
        >/dev/null
}

print_patch_menu_item() {
    local menuNumber="$1"
    local patchRow="$2"
    local productVersion patchName patchProducts patchPlatform qfeId releaseDate critical patchUrl filename sha256Checksum md5Checksum

    IFS="$fieldSeparator" read -r productVersion patchName patchProducts patchPlatform qfeId releaseDate critical patchUrl filename sha256Checksum md5Checksum <<< "$patchRow"

    /bin/printf '%d)%s%s%s%s%s%s%s%s%s%s\n' \
        "$menuNumber" \
        "$fieldSeparator" \
        "$productVersion" \
        "$fieldSeparator" \
        "$patchName" \
        "$fieldSeparator" \
        "$filename" \
        "$fieldSeparator" \
        "$releaseDate" \
        "$fieldSeparator" \
        "$critical"
}

sort_missing_patch_rows_for_listing() {
    if [ "${#missingPatchRows[@]}" -eq 0 ]; then
        return
    fi

    mapfile -t missingPatchRows < <(
        /bin/printf '%s\n' "${missingPatchRows[@]}" |
            /bin/awk -v FS="$fieldSeparator" -v OFS="$fieldSeparator" '
                function release_date_sort_key(releaseDate, parts) {
                    if (split(releaseDate, parts, "/") == 3) {
                        return sprintf("%04d%02d%02d", parts[3], parts[1], parts[2])
                    }

                    return "99999999" releaseDate
                }

                {
                    print $3, release_date_sort_key($6), NR, $0
                }
            ' |
            /bin/sort -t "$fieldSeparator" -k1,1f -k2,2 -k3,3n |
            /bin/awk -v FS="$fieldSeparator" -v OFS="$fieldSeparator" '
                {
                    patchRow = $4
                    for (fieldIndex = 5; fieldIndex <= NF; fieldIndex++) {
                        patchRow = patchRow OFS $fieldIndex
                    }

                    print patchRow
                }
            '
    )
}

select_missing_patches() {
    local selection
    local selectionLower
    local token
    local startNumber
    local endNumber
    local patchNumber
    local patchIndex
    local currentPatchProducts
    local previousPatchProducts=""
    local groupStarted=false
    local missingPatchCount="${#missingPatchRows[@]}"
    local formattedMenuRows=()

    selectedPatchRows=()

    if [ "$missingPatchCount" -eq 0 ]; then
        return
    fi

    sort_missing_patch_rows_for_listing

    mapfile -t formattedMenuRows < <(
        for patchIndex in "${!missingPatchRows[@]}"; do
            print_patch_menu_item "$(( patchIndex + 1 ))" "${missingPatchRows[$patchIndex]}"
        done | /bin/column --table --separator "$fieldSeparator" --output-separator '  '
    )

    echo ""
    echo "Missing patches available for upload:"
    for patchIndex in "${!missingPatchRows[@]}"; do
        IFS="$fieldSeparator" read -r _ _ currentPatchProducts _ <<< "${missingPatchRows[$patchIndex]}"
        if [ "$groupStarted" = "false" ]; then
            previousPatchProducts="$currentPatchProducts"
            groupStarted=true
        elif [ "$currentPatchProducts" != "$previousPatchProducts" ]; then
            echo ""
            previousPatchProducts="$currentPatchProducts"
        fi

        /bin/printf '%s\n' "${formattedMenuRows[$patchIndex]}"
    done
    echo ""
    echo "Enter patch numbers separated by spaces or commas, ranges like 2-5, 'all', or 'none'."

    while true; do
        if ! read -r -p "Select patches to process: " selection; then
            fail "No patch selection was provided. Use --silent to process all missing patches without prompting."
        fi

        selection="$( echo "$selection" | /bin/sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' )"
        selectionLower="${selection,,}"

        case "$selectionLower" in
            all)
                selectedPatchRows=("${missingPatchRows[@]}")
                return
                ;;
            none|q|quit)
                echo "No patches selected."
                return
                ;;
        esac

        if [ -z "$selection" ]; then
            echo "No selection entered. Enter 'all', 'none', or one or more menu numbers."
            continue
        fi

        declare -A selectedPatchIndexes=()
        selection="${selection//,/ }"

        for token in $selection; do
            if [[ "$token" =~ ^[0-9]+$ ]]; then
                startNumber="$token"
                endNumber="$token"
            elif [[ "$token" =~ ^([0-9]+)-([0-9]+)$ ]]; then
                startNumber="${BASH_REMATCH[1]}"
                endNumber="${BASH_REMATCH[2]}"
            else
                echo "Invalid selection: $token"
                selectedPatchIndexes=()
                break
            fi

            if [ "$startNumber" -lt 1 ] || [ "$endNumber" -lt 1 ] || [ "$startNumber" -gt "$missingPatchCount" ] || [ "$endNumber" -gt "$missingPatchCount" ] || [ "$startNumber" -gt "$endNumber" ]; then
                echo "Invalid selection range: $token"
                selectedPatchIndexes=()
                break
            fi

            for (( patchNumber=startNumber; patchNumber<=endNumber; patchNumber++ )); do
                selectedPatchIndexes[$(( patchNumber - 1 ))]=true
            done
        done

        if [ "${#selectedPatchIndexes[@]}" -eq 0 ]; then
            continue
        fi

        for patchIndex in "${!missingPatchRows[@]}"; do
            if [ -n "${selectedPatchIndexes[$patchIndex]:-}" ]; then
                selectedPatchRows+=("${missingPatchRows[$patchIndex]}")
            fi
        done

        return
    done
}

process_missing_patch() {
    local patchRow="$1"
    local productVersion patchName patchProducts patchPlatform qfeId releaseDate critical patchUrl filename sha256Checksum md5Checksum
    local nexusPath
    local nexusUrl

    IFS="$fieldSeparator" read -r productVersion patchName patchProducts patchPlatform qfeId releaseDate critical patchUrl filename sha256Checksum md5Checksum <<< "$patchRow"
    nexusPath="${nexusBasePath%/}/${productVersion}/patches/${filename}"
    nexusUrl="${nexusBaseUri}/repository/${nexusRepository}/${nexusPath}"

    if [ "$verboseMode" = "true" ]; then
        echo "MISSING: $nexusPath"
        echo "  Esri URL: $patchUrl"
        echo "  Patch: $patchName"
        echo "  Products: $patchProducts"
        echo "  Release Date: $releaseDate"
        echo "  Critical: $critical"
        echo "  QFE ID: $qfeId"
    fi

    if [ "$dryRunOnly" = "true" ]; then
        echo "  DRY RUN: would upload to $nexusUrl"
    else
        upload_patch_file "$patchUrl" "$filename" "$nexusUrl" "$sha256Checksum" "$md5Checksum" "${commonCurlArgs[@]}"
        uploadedCount=$(( uploadedCount + 1 ))
    fi
}

cleanup_work_dir() {
    if [ -n "$workDir" ] && [[ "$workDir" == /var/tmp/* ]]; then
        /bin/rm -rf "$workDir"
    fi
}

# Parse CLI options first. Then load_config_file can merge in config values while
# preserving explicit CLI overrides such as --config-file cfg.json --feed-url x.
while [ $# -gt 0 ]; do
    case "$1" in
        --ca-certificates)
            caCertificatesFile="$2"
            shift
            ;;
        --config-file)
            configFile="$2"
            shift
            ;;
        --critical-only)
            criticalOnly=true
            ;;
        --dry-run)
            dryRunOnly=true
            ;;
        --feed-file)
            patchFeedFile="$2"
            shift
            ;;
        --feed-url)
            patchFeedUrl="$2"
            feedUrlProvided=true
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        --include-existing)
            includeExisting=true
            ;;
        -k|--insecure)
            curlInsecure=true
            ;;
        --list-candidates)
            listCandidatesOnly=true
            ;;
        --nexus-base-path)
            nexusBasePath="$2"
            nexusBasePathProvided=true
            shift
            ;;
        --nexus-host)
            nexusHost="$2"
            nexusHostProvided=true
            shift
            ;;
        --nexus-repository)
            nexusRepository="$2"
            nexusRepositoryProvided=true
            shift
            ;;
        --silent)
            silentMode=true
            ;;
        --platform)
            targetPlatform="$2"
            platformProvided=true
            shift
            ;;
        --products)
            targetProducts="$( normalize_csv "$2" )"
            productsProvided=true
            shift
            ;;
        --versions)
            targetVersions="$( normalize_csv "$2" )"
            versionsProvided=true
            shift
            ;;
        -v|--verbose)
            verboseMode=true
            ;;
        *)
            usage
            fail "Unknown parameter: $1"
            ;;
    esac
    shift
done

if [ -n "$configFile" ]; then
    require_command /bin/jq
    require_command /bin/sed
    load_config_file
fi

# Validate required selection and destination fields after both CLI and config
# have been merged.
[ -n "$targetProducts" ] || { usage; fail "--products is required unless --config-file is used."; }
[ -n "$targetVersions" ] || { usage; fail "--versions is required unless --config-file is used."; }
if [ "$listCandidatesOnly" = "false" ]; then
    [ -n "$nexusRepository" ] || { usage; fail "--nexus-repository is required unless --config-file provides nexusRepository or --list-candidates is used."; }
fi

case "${targetPlatform,,}" in
    linux|windows|macos|all)
        ;;
    *)
        fail "--platform must be Linux, Windows, MacOS, or All."
        ;;
esac

require_command /bin/curl
require_command /bin/jq
require_command /bin/mktemp
require_command /bin/sed
require_command /bin/awk
require_command /bin/column
require_command /bin/sort
require_command /bin/sha256sum
require_command /bin/md5sum

workDir="$( /bin/mktemp -d --tmpdir=/var/tmp )"

# Use /var/tmp because ArcGIS patch installers can be large. The directory is
# still scoped to this run and removed on exit.
trap cleanup_work_dir EXIT

commonCurlArgs=()
while IFS= read -r -d '' curlArg; do
    commonCurlArgs+=("$curlArg")
done < <( build_curl_common_args )

feedPath="$workDir/patches.json"
download_patch_feed "$feedPath" "${commonCurlArgs[@]}"

if [ "$listCandidatesOnly" = "true" ]; then
    print_matching_candidates "$feedPath" | /bin/tr "$fieldSeparator" '\t'
    exit 0
fi

# Everything beyond this point talks to Nexus, so host/auth config is resolved
# only after the list-only workflow has exited.
build_nexus_curl_auth_args
nexusBaseUri="$( normalize_nexus_base_uri )"

candidateCount=0
existingCount=0
missingCount=0
uploadedCount=0

while IFS="$fieldSeparator" read -r productVersion patchName patchProducts patchPlatform qfeId releaseDate critical patchUrl filename sha256Checksum md5Checksum; do
    candidateCount=$(( candidateCount + 1 ))
    nexusPath="${nexusBasePath%/}/${productVersion}/patches/${filename}"
    nexusUrl="${nexusBaseUri}/repository/${nexusRepository}/${nexusPath}"
    printf -v candidateRow '%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s' \
        "$productVersion" \
        "$fieldSeparator" \
        "$patchName" \
        "$fieldSeparator" \
        "$patchProducts" \
        "$fieldSeparator" \
        "$patchPlatform" \
        "$fieldSeparator" \
        "$qfeId" \
        "$fieldSeparator" \
        "$releaseDate" \
        "$fieldSeparator" \
        "$critical" \
        "$fieldSeparator" \
        "$patchUrl" \
        "$fieldSeparator" \
        "$filename" \
        "$fieldSeparator" \
        "$sha256Checksum" \
        "$fieldSeparator" \
        "$md5Checksum"

    # Skip files that are already mirrored. Missing files are collected for the
    # interactive menu unless --silent requests the original process-all flow.
    if nexus_file_exists "$nexusUrl" "${commonCurlArgs[@]}"; then
        existingCount=$(( existingCount + 1 ))
        if [ "$includeExisting" = "true" ]; then
            echo "EXISTS: $nexusPath"
        fi
        continue
    fi

    missingCount=$(( missingCount + 1 ))
    if [ "$silentMode" = "true" ]; then
        process_missing_patch "$candidateRow"
    else
        missingPatchRows+=("$candidateRow")
    fi
done < <( print_matching_candidates "$feedPath" )

if [ "$silentMode" = "false" ]; then
    select_missing_patches
    for candidateRow in "${selectedPatchRows[@]}"; do
        process_missing_patch "$candidateRow"
    done
fi

echo ""
echo "Summary:"
/bin/printf '%-12s %8s\n' "Category" "Count"
/bin/printf '%-12s %8s\n' "--------" "-----"
/bin/printf '%-12s %8d\n' "Candidates" "$candidateCount"
/bin/printf '%-12s %8d\n' "Existing" "$existingCount"
/bin/printf '%-12s %8d\n' "Missing" "$missingCount"
/bin/printf '%-12s %8d\n' "Uploaded" "$uploadedCount"
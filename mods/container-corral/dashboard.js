// The container dashboard: a floating window per container, with a live header
// (this mod, given `dashboard` in its props) over a real terminal that shows
// the chosen tab: logs, errors, shell, processes, inspect, changes or compose.
//
// Each tab runs in a terminal of its own, started without a Herdr tab and
// found again by name, so nothing about them lives in the header (Herdr
// rebuilds the header on every tab switch). Each terminal runs a wrapper that
// never ends by itself; it ends its process group once the header's heartbeat
// file goes stale, so a window closed any way leaves nothing running.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, exec, hc, notify, openOverlay, closeOverlay, theme, checking, props, run, shared, setShared } from "herdr";
import { STATE_COLOR, tint, errText, portUrl, remoteHost, filesHere, composeBuilds, rebuildTab, rebuildTip } from "./common.js";

export const TABS = ["logs", "errors", "shell", "top", "inspect", "changes", "compose"];
export const HEADER_PX = 172;
export const TAB_LABEL = {
  logs: "Logs", errors: "Errors", shell: "Shell", top: "Processes",
  inspect: "Inspect", changes: "Changes", compose: "Compose",
};

// FNV-1a, 32-bit, over UTF-16 code units: 8 hex chars.
export function hashName(name) {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// hc names are 1-32 chars of a-z 0-9 - _; container names can be longer.
// The last part fingerprints the tab's script, so after a mod update a tab
// gets a terminal running the new script instead of reusing the old one.
export function termName(name, tab) {
  return `corral-${hashName(name)}-${tab}-${hashName(wrapperScript(tab)).slice(0, 4)}`;
}

export function heartbeatPath(name) {
  return `${appHome()}/cache/container-corral/${hashName(name)}.alive`;
}

// awk (run with LC_ALL=C, so it works in bytes): wraps each line at the
// terminal's width itself, continuation lines indented behind a dim ↳, so a
// long entry reads as one block instead of its tail looking like a new line.
// The width is read from file wf for every line (a poller keeps it current,
// so a resized window wraps right) or fixed by cols; unknown, lines pass as
// they are. Colour codes don't count toward the width and are never split,
// nor are UTF-8 characters (their continuation bytes don't count either).
const WRAP_AWK = String.raw`
  BEGIN { w = cols + 0; ind = "\033[2m\342\206\263\033[22m " }
  {
    if (!(cols + 0) && wf != "") { if ((getline l < wf) > 0 && l + 0 >= 20) w = l + 0; close(wf) }
    if (w < 20) { print; fflush(); next }
    s = $0; n = length(s); out = ""; col = 0; i = 1
    while (i <= n) {
      c = substr(s, i, 1)
      if (c == "\033" && match(substr(s, i), /^\033\[[0-9;?]*[ -\/]*[@-~]/)) { out = out substr(s, i, RLENGTH); i += RLENGTH; continue }
      if (c >= "\200" && c < "\300") { out = out c; i++; continue }
      cw = (c == "\t") ? 8 - col % 8 : 1
      if (col + cw > w - 1) { out = out "\n" ind; col = 2 }
      out = out c; col += cw; i++
    }
    print out; fflush()
  }`;

// Run as `sh -c <script> sh <heartbeat file> <container name>`.
// CORRAL_STALE and CORRAL_TICK exist for the tests.
const PRELUDE = `hb=$1; name=$2
stale=\${CORRAL_STALE:-20}; tick=\${CORRAL_TICK:-3}
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }
alive() { m=$(mtime "$hb") && [ $(( $(date +%s) - m )) -lt "$stale" ]; }
# Stale twice in a row, not once: after a laptop sleep the file is old until
# the header's next beat, which comes within a tick.
# It catches TERM (a tab switch in the view terminal sends it to the group)
# and ends everything with TERM, then KILL for what catches TERM.
( trap : TERM
  while :; do
    sleep "$tick" || :
    alive || { sleep "$tick"; alive; } || { kill -TERM 0; sleep 1; kill -KILL 0; }
  done ) &
# Ctrl-C stops what the tab runs (it gets the default), not the tab itself.
trap : INT
running() { [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" = true ]; }
dim() { printf '\\033[2m%s\\033[0m\\n' "$1"; }
# Wraps its input at the terminal's width (WRAP_AWK). The width goes to a file
# beside the heartbeat, now and then every second while it runs; CORRAL_COLS
# (for the tests) fixes it instead. Not COLUMNS: bash sets that itself, to a
# width that may be stale. When the width changes (Herdr sizes a new terminal
# to its window a moment after it starts; ⤢), it ends the docker logs whose
# pid is in $pf and leaves $rf, so follow prints the tail again at the new
# width: what was already printed can't be wrapped again.
wf="\${hb%.alive}.cols"; pf="\${hb%.alive}.pid"; rf="\${hb%.alive}.resized"
cols_now() { s=$({ stty size </dev/tty; } 2>/dev/null) && printf '%s\\n' "\${s#* }" > "$wf"; }
wrap() {
  cols_now
  ( last=$(cat "$wf" 2>/dev/null)
    while sleep 1; do
      cols_now
      cur=$(cat "$wf" 2>/dev/null)
      if [ -n "$cur" ] && [ "$cur" != "$last" ]; then
        last=$cur; : > "$rf"; kill "$(cat "$pf" 2>/dev/null)" 2>/dev/null
      fi
    done ) &
  wp=$!
  LC_ALL=C awk -v cols="\${CORRAL_COLS:-0}" -v wf="$wf" '${WRAP_AWK}'
  kill "$wp" 2>/dev/null
}
# Follows the logs (last $1 lines, through awk program $2 when given, then
# wrap) by container name: when it stops, is removed or recreated, waits for
# one with this name to run, then follows from then on. After a width change
# it clears the screen and starts over, $3 (a dim heading) first.
follow() {
  since=
  [ -n "$3" ] && dim "$3"
  while :; do
    if docker inspect "$name" >/dev/null 2>&1; then
      rm -f "$rf"
      sh -c 'echo $$ > "$0"; exec "$@"' "$pf" docker logs -f --tail "$1" \${since:+--since "$since"} "$name" 2>&1 |
        if [ -n "$2" ]; then awk "$2"; else cat; fi | wrap
      if [ -f "$rf" ]; then
        rm -f "$rf"; since=
        printf '\\033[0m\\033[H\\033[2J\\033[3J'
        [ -n "$3" ] && dim "$3"
        continue
      fi
      # --since is read by the daemon's clock, which on a remote context may
      # not be this machine's: ask the daemon what time it is.
      since=$(docker info --format '{{.SystemTime}}' 2>/dev/null)
      [ -n "$since" ] || since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    fi
    # Following ended: stopped, gone, ctrl-c, or docker couldn't read the logs.
    running || dim "— container stopped, waiting for it to start —"
    sleep "$tick"
    until running; do sleep "$tick"; done
  done
}
`;

// awk: mask(s) hides secret-looking values on a line, as maskSecrets does:
// key=value pairs whose key names a password, secret, token or key
// (connection strings), the argument after a flag named so (--requirepass x),
// and passwords in URLs. Shared by Inspect and Compose.
const MASK_AWK = `  BEGIN {
    q = sprintf("%c", 39)
    kv = "(password|passwd|pwd|secret|token|api_?key|access_?key)[^=;&,\\" \\t" q "]*=[^;&,\\" \\t" q "]*"
    url = "://[^:/@ \\t]+:[^@/ \\t]+@"
    flag = "(^|[ \\t\\"" q "])--?[a-z0-9_.-]*(password|passwd|pass|pwd|secret|token|api_?key|access_?key)[ \\t]+(" q "[^" q "]*" q "|\\"[^\\"]*\\"|[^- \\t\\"" q "][^ \\t]*)"
  }
  function mask(s,   out, m, e, at, len) {
    out = ""
    while (match(tolower(s), kv)) {
      m = substr(s, RSTART, RLENGTH); e = index(m, "=")
      out = out substr(s, 1, RSTART + e - 1) "••••"; s = substr(s, RSTART + RLENGTH)
    }
    s = out s; out = ""
    while (match(tolower(s), flag)) {
      at = RSTART; len = RLENGTH; m = substr(s, at, len)
      match(m, /[^ \\t][ \\t]+/); e = RSTART + RLENGTH - 1
      out = out substr(s, 1, at + e - 1) "••••"; s = substr(s, at + len)
    }
    s = out s; out = ""
    while (match(s, url)) {
      m = substr(s, RSTART, RLENGTH); e = index(substr(m, 4), ":")
      out = out substr(s, 1, RSTART + 2 + e) "••••@"; s = substr(s, RSTART + RLENGTH)
    }
    return out s
  }
`;

const BODY = {
  // Follows the logs; when the container stops (or is removed, or is being
  // recreated) waits for one with this name to run, then follows from then on.
  logs: `follow 300
`,
  errors: `# The logs, only lines that look like trouble: errors in red, warnings in
# yellow. Follows like the Logs tab, through stops and recreates.
pick='
  { l = tolower($0) }
  l ~ /error|fail|fatal|panic|exception|traceback|critical/ { printf "\\033[31m%s\\033[0m\\n", $0; fflush(); next }
  l ~ /warn/ { printf "\\033[33m%s\\033[0m\\n", $0; fflush() }
'
follow 2000 "$pick" "— lines with error, fail, fatal, panic, exception, traceback, critical or warn: from the last 2000 lines, then live —"
`,
  changes: `# What the container changed since it started from its image (docker diff):
# counts, then the list (the first 200 here, all of them in the pager).
while :; do
  printf '\\033[H\\033[2J'
  if out=$(docker diff "$name" 2>&1); then
    printf '%s\\n' "$out" | awk '
      NF == 0 { next }
      { n++; kind[n] = $1; path[n] = substr($0, 3) }
      $1 == "A" { a++ } $1 == "C" { c++ } $1 == "D" { d++ }
      END {
        printf "%d added, %d changed, %d deleted since it started from its image\\n\\n", a, c, d
        for (i = 1; i <= n && i <= 200; i++) {
          if (kind[i] == "A") printf "\\033[32m+ %s\\033[0m\\n", path[i]
          else if (kind[i] == "D") printf "\\033[31m- %s\\033[0m\\n", path[i]
          else printf "\\033[2m~ %s\\033[0m\\n", path[i]
        }
        if (n > 200) printf "\\033[2m… and %d more\\033[0m\\n", n - 200
      }'
  else
    printf '%s\\n' "$out"
  fi
  echo
  dim "— Enter: refresh. l then Enter: the whole list in the pager —"
  read ans
  case "$ans" in l*|L*) docker diff "$name" 2>&1 | \${PAGER:-less} ;; esac
done
`,
  compose: `# This service's part of the compose files, as compose reads them: every
# profile, variables filled in (so secret-looking values are masked).
tidy='${MASK_AWK}
  BEGIN { skip = -1 }
  {
    # A masked value may go on over deeper-indented lines (a block scalar,
    # say a private key): those are hidden with it.
    match($0, /^ */); ind = RLENGTH
    if (skip >= 0) { if ($0 ~ /^ *$/ || ind > skip) next; skip = -1 }
    u = toupper($0)
    if (u ~ /^ *[A-Z0-9_.-]*(PASS|SECRET|TOKEN|KEY|CREDENTIAL|PRIVATE)[A-Z0-9_.-]*: ./) { i = index($0, ": "); print substr($0, 1, i + 1) "••••"; skip = ind; next }
    print mask($0)
  }'
while :; do
  printf '\\033[H\\033[2J'
  info=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}|{{index .Config.Labels "com.docker.compose.project.config_files"}}|{{index .Config.Labels "com.docker.compose.project.environment_file"}}|{{index .Config.Labels "com.docker.compose.service"}}' "$name" 2>/dev/null)
  IFS='|' read -r project dir files envs service <<END
$info
END
  if [ -z "$project" ]; then
    echo "Not a compose container (or it's gone): no compose project label."
  else
    set -- -p "$project" --project-directory "$dir"
    missing=
    old=$IFS; IFS=,
    for f in $files; do [ -f "$f" ] || missing=$f; set -- "$@" -f "$f"; done
    for e in $envs; do [ -f "$e" ] && set -- "$@" --env-file "$e"; done
    IFS=$old
    if [ -n "$missing" ]; then
      echo "$missing isn't on this machine, so compose can't read this project here."
    else
      docker compose "$@" --profile '*' config "$service" 2>&1 | awk "$tidy" | \${PAGER:-less}
    fi
  fi
  echo
  dim "— Enter: show it again —"
  read _
done
`,
  shell: `while :; do
  if running; then
    docker exec -it "$name" sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'
    dim "— shell ended. Press Enter for a new one —"
  else
    dim "— container isn't running. Press Enter to try again —"
  fi
  read _
done
`,
  // docker top runs ps on the host for the container's processes: ask ps for
  // the useful columns, sorted by CPU, and print them compactly, each line cut
  // to the terminal's width. Redraws in place (home, clear each line's end,
  // then below) so nothing flickers. Plain docker top where ps can't do that;
  // a note instead of docker's error while the container is stopped.
  top: `printf '\\033[?25l'
while :; do
  cols=\${CORRAL_COLS:-$({ stty size </dev/tty; } 2>/dev/null | cut -d' ' -f2)}
  cols=\${cols:-$(tput cols 2>/dev/null || echo 100)}
  if out=$(docker top "$name" -eo pid,user,%cpu,rss,etime,args --sort=-%cpu 2>/dev/null); then
    printf '\\033[H'
    printf '%s\\n' "$out" | awk -v w="$cols" -v now="$(date +%T)" '
      function line(s) { printf "%s\\033[K\\n", substr(s, 1, w) }
      NR == 1 { next }
      {
        pid = $1; user = $2; cpu = $3; rss = $4; t = $5
        cmd = $0; for (i = 1; i <= 5; i++) sub(/^[ \\t]*[^ \\t]+/, "", cmd); sub(/^[ \\t]+/, "", cmd)
        m = rss / 1024; mem = (m >= 10 ? sprintf("%dM", m + 0.5) : sprintf("%.1fM", m))
        rows[++n] = sprintf("%7s %-8s %5s %6s %11s %s", pid, substr(user, 1, 8), cpu, mem, t, cmd)
      }
      END {
        line(n " processes, busiest first. Updated " now)
        line("")
        line(sprintf("%7s %-8s %5s %6s %11s %s", "PID", "USER", "CPU%", "MEM", "TIME", "COMMAND"))
        for (i = 1; i <= n; i++) line(rows[i])
      }'
  elif ! running; then
    printf '\\033[H\\033[2m%s\\033[0m\\033[K\\n' "— container isn't running; its processes show when it starts —"
  else
    printf '\\033[H'
    docker top "$name" 2>&1 | cut -c1-"$cols" | while IFS= read -r l; do printf '%s\\033[K\\n' "$l"; done
  fi
  printf '\\033[J'
  sleep "\${CORRAL_TOP_S:-2}"
done
`,
  inspect: `# A readable summary (the Go template below), tidied by awk: bold headings,
# "(none)" for empty sections, a port's IPv6 twin dropped, values of
# secret-looking variables masked, and on every line secret-looking key=value
# pairs (connection strings) and passwords in URLs; compose's own labels
# folded into a count.
tpl='{{.Name}}  {{printf "%.12s" .Id}}
  image      {{.Config.Image}}
  state      {{.State.Status}}{{with index .State "Health"}} ({{.Status}}){{end}}, started {{.State.StartedAt}}
  created    {{.Created}}
  restarts   {{.RestartCount}} (policy: {{.HostConfig.RestartPolicy.Name}})
  command    {{join .Config.Entrypoint " "}} {{join .Config.Cmd " "}}
  workdir    {{or .Config.WorkingDir "/"}}, user {{or .Config.User "root (default)"}}

PORTS
{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}  {{.HostIp}}:{{.HostPort}} → {{$p}}
{{end}}{{end}}
MOUNTS
{{range .Mounts}}  {{.Type}}  {{.Source}} → {{.Destination}}{{if not .RW}} (read-only){{end}}
{{end}}
NETWORKS
{{range $n, $c := .NetworkSettings.Networks}}  {{$n}}  {{$c.IPAddress}}{{if $c.Aliases}}  aliases {{join $c.Aliases ", "}}{{end}}
{{end}}
ENVIRONMENT
{{range .Config.Env}}  {{json .}}
{{end}}
LABELS
{{range $k, $v := .Config.Labels}}  {{$k}}={{$v}}
{{end}}
HEALTH
{{with index .State "Health"}}  {{.Status}}, failing streak {{.FailingStreak}}
{{range .Log}}  @check {{.ExitCode}} {{json .Output}}
{{end}}{{else}}  no healthcheck
{{end}}
'
tidy='
${MASK_AWK}  # A check'"'"'s output (a JSON string): its last non-blank line.
  function lastline(j,   parts, k, x) {
    sub(/^"/, "", j); sub(/"$/, "", j)
    gsub(/\\\\[rn]/, "\\n", j)
    k = split(j, parts, "\\n")
    for (; k > 0; k--) { x = parts[k]; if (x ~ /[^ \\t]/) break }
    gsub(/\\\\"/, "\\"", x); gsub(/\\\\u0026/, "\\\\&", x); gsub(/\\\\u003c/, "<", x); gsub(/\\\\u003e/, ">", x); gsub(/\\\\t/, " ", x); gsub(/\\\\\\\\/, "\\\\", x)
    sub(/^[ \\t]+/, "", x)
    return x
  }
  # A JSON string as text. A variable comes as one (so a value with line
  # breaks, say a private key, stays on one line and is masked whole).
  function unjson(j,   out, i, c, d) {
    sub(/^"/, "", j); sub(/"$/, "", j); out = ""
    while ((i = index(j, "\\\\")) > 0) {
      out = out substr(j, 1, i - 1); c = substr(j, i + 1, 1); j = substr(j, i + 2)
      if (c == "n" || c == "r") out = out "\\n"
      else if (c == "t") out = out " "
      else if (c == "u") { d = substr(j, 1, 4); j = substr(j, 5); out = out (d == "0026" ? "&" : d == "003c" ? "<" : d == "003e" ? ">" : "?") }
      else out = out c
    }
    return out j
  }
  function head(s) {
    if (sec == "HEALTH" && codes != "") { print "  last checks:" codes; n++; if (fail != "") print "  last failure: " mask(lastline(fail)); codes = ""; fail = "" }
    if (sec != "" && !n) print "  (none)"; if (sec == "LABELS" && hidden) printf "  \\033[2m+ %d com.docker.compose.* labels\\033[0m\\n", hidden; print ""; printf "\\033[1m%s\\033[0m\\n", s; sec = s; n = 0; hidden = 0 }
  NR == 1 { sub(/^\\//, ""); printf "\\033[1m%s\\033[0m\\n", $0; next }
  /^[A-Z]+$/ { head($0); next }
  /^ *$/ { next }
  sec == "PORTS" { k = $0; sub(/^ *[^ ]*:/, "", k); if (seen[k]++) next }
  sec == "ENVIRONMENT" {
    v = $0; sub(/^  /, "", v); v = unjson(v)
    i = index(v, "="); name = substr(v, 1, i - 1); n++
    if (toupper(name) ~ /PASS|SECRET|TOKEN|KEY|CREDENTIAL|PRIVATE/) { print "  " name "=••••"; next }
    k = split(v, parts, "\\n")
    for (j = 1; j <= k; j++) if (j == 1 || parts[j] ~ /[^ \\t]/) print (j == 1 ? "  " : "      ") mask(parts[j])
    next
  }
  sec == "HEALTH" && /^  @check / { codes = codes " " $2; if ($2 != 0) { fail = $0; sub(/^  @check -?[0-9]+ /, "", fail) }; next }
  sec == "LABELS" && /^  com\\.docker\\.compose\\./ { hidden++; next }
  { print mask($0); if (sec != "") n++ }
  END { head("") }
'
while :; do
  printf '\\033[H\\033[2J'
  docker inspect --format "$tpl" "$name" 2>&1 | awk "$tidy" | sed '$d'
  echo
  dim "— Enter: refresh. j then Enter: the full JSON in the pager —"
  read ans
  case "$ans" in j*|J*) docker inspect "$name" 2>&1 | \${PAGER:-less} ;; esac
done
`,
};

// Every tab but Shell runs in one "view" terminal per window, which runs the
// tab its tab file names and switches when the file changes: Herdr can only
// swap a window's terminal by rebuilding the window, which flashes. Shell
// keeps a terminal of its own, so a session survives a look at other tabs.
export const VIEW_TABS = TABS.filter((t) => t !== "shell");
export const termKind = (tab) => (tab === "shell" ? "shell" : "view");

// Run as `sh -c <script> sh <heartbeat file> <container name> <tab file>`.
// A switch sends TERM to the whole group: the tab's subshell and what it runs
// end (default action); this shell and both watchers catch it.
const VIEW = `tf=$3
trap : TERM
( trap : TERM
  last=$(cat "$tf" 2>/dev/null)
  while :; do
    sleep "\${CORRAL_SWITCH:-0.2}" || :
    cur=$(cat "$tf" 2>/dev/null)
    if [ "$cur" != "$last" ]; then last=$cur; kill -TERM 0; fi
  done ) &
while :; do
  t=$(cat "$tf" 2>/dev/null)
  case "$t" in ${VIEW_TABS.join("|")}) ;; *) t=logs ;; esac
  stty sane 2>/dev/null
  printf '\\033[0m\\033[?25h\\033[H\\033[2J\\033[3J'
  ( trap : INT; trap - TERM; tab_$t )
done
`;

export function wrapperScript(tab) {
  if (tab === "view") return PRELUDE + VIEW_TABS.map((t) => `tab_${t}() {\n${BODY[t]}}\n`).join("") + VIEW;
  return PRELUDE + BODY[tab];
}

export function tabFile(name) {
  return `${appHome()}/cache/container-corral/${hashName(name)}.tab`;
}

// Points the view terminal at a tab.
async function setTab(name, tab) {
  try {
    await exec("sh", ["-c", 'printf %s "$1" > "$2"', "sh", tab, tabFile(name)]);
  } catch {
    // the view stays on its tab
  }
}

// Terminals Herdr still runs, or [] when hc can't say.
async function liveTerminals() {
  try {
    const r = await hc(["ls", "--json"]);
    if (r.code !== 0) return [];
    return (JSON.parse(r.stdout).terminals ?? []).filter((t) => t.state === "live");
  } catch {
    return [];
  }
}

// The address of the terminal showing this container's tab, started if it
// isn't running yet; null (after telling the user) when it can't start.
// Opens already under way are shared (a double-click, a tab clicked twice):
// hc refuses a second terminal with the same name.
const starting = new Map();
// kind: "view" or "shell"; label names the tab in an error.
export function ensureTerminal(name, kind, label = TAB_LABEL[kind] ?? kind) {
  const want = termName(name, kind);
  if (!starting.has(want)) {
    starting.set(want, startTerminal(name, kind, want, label).finally(() => starting.delete(want)));
  }
  return starting.get(want);
}

async function startTerminal(name, kind, want, label) {
  const live = await liveTerminals();
  // This kind's terminals from an older version of the mod, and for the view
  // the per-tab terminals the view replaced (also the unversioned names the
  // first release used).
  const base = `corral-${hashName(name)}-`;
  const kinds = kind === "view" ? ["view", ...VIEW_TABS] : [kind];
  const older = (n) => kinds.some((k) => n.startsWith(`${base}${k}-`) || n === `${base}${k}`);
  for (const t of live) {
    if (t.name && older(t.name) && t.name !== want) {
      try { await hc(["kill", t.address]); } catch { /* ends with its heartbeat */ }
    }
  }
  const found = live.find((t) => t.name === want);
  if (found) return found.address;
  let r = null;
  let err = null;
  try {
    r = await hc(["run", "--bg", "--json", "--no-parent", "--rm", "--name", want, "--",
      "sh", "-c", wrapperScript(kind), "sh", heartbeatPath(name), name, ...(kind === "view" ? [tabFile(name)] : [])]);
    if (r.code === 0) return JSON.parse(r.stdout).address;
    // Another copy of the mod may have started it meanwhile.
    const raced = (await liveTerminals()).find((t) => t.name === want);
    if (raced) return raced.address;
  } catch (e) {
    err = e;
  }
  notify({ title: `Couldn't open ${label}`, body: errText(r, err), level: "error" });
  return null;
}

// Marks this container's dashboard as open: its wrappers end once this file
// is older than 20 s. Only opening creates it; the header's timed beats only
// refresh it, so a beat racing a close can't bring it back.
const madeDirs = new Set();
export async function beat(name, { create = true } = {}) {
  const file = heartbeatPath(name);
  const dir = file.slice(0, file.lastIndexOf("/"));
  try {
    if (!madeDirs.has(dir)) {
      await exec("mkdir", ["-p", dir]);
      madeDirs.add(dir);
    }
    await exec("touch", create ? [file] : ["-c", file]);
  } catch {
    // The wrappers end without a heartbeat; nothing better to do here.
  }
}

// Window sizes ⤢ steps through: px, or a share of Herdr's window. Herdr
// windows can't be dragged bigger, so this is the way. Shared by every
// dashboard until Herdr restarts (module code is shared between copies).
export const SIZES = [
  { label: "usual size", width: 760, height: 520 },
  { label: "large", width: 0.7, height: 0.75 },
  { label: "almost full", width: 0.95, height: 0.9 },
];
let size = 0;

// A size in px: a share is of Herdr's window (the viewport).
const px = (v, whole) => (v <= 1 ? v * whole : v);

// Where a window resized from `frame` (the header's bounds, in Herdr's window)
// goes so its top-right corner stays put, and with it ⤢, which sits a fixed
// distance from that corner: you can press it again without finding it.
// Kept on screen; null when the frame or viewport isn't known.
export function anchoredAt(frame, viewport, sizeIndex) {
  if (!frame || !viewport) return null;
  const w = px(SIZES[sizeIndex].width, viewport.width);
  const h = px(SIZES[sizeIndex].height, viewport.height);
  const x = Math.min(frame.x + frame.width - w, viewport.width - w);
  const y = Math.min(frame.y, viewport.height - h);
  return { x: Math.round(Math.max(0, x)), y: Math.round(Math.max(0, y)) };
}

// Herdr puts a keyed window back where that key last was dropped, over `at`,
// and each container has its own key: left alone, every dashboard opens
// somewhere else. So a window opens under a key that names its spot
// (`corral:<name>@x,y`: Herdr has nothing remembered for it, or that very
// spot), and the spot is where the last dashboard was seen: a shared value,
// so it outlives a restart. No spot yet: the plain key, Herdr's choice.
export const PLACE_KEY = "container-corral.dashboardAt";
const STEP = 28; // aside from a dashboard that's open on the spot
// The open windows, name → { key, at, seen }. Module-level (shared by the
// copies), so tab switches find the window. A header says it's still there
// on every heartbeat: a window can close without closeDashboard (its
// terminal ends, the layout switches).
const OPEN = new Map();
const OPEN_MS = 7000;
const isOpen = (name) => Date.now() - (OPEN.get(name)?.seen ?? 0) < OPEN_MS;
export const windowKey = (name) => OPEN.get(name)?.key ?? `corral:${name}`;
const spotOf = (p) => (Number.isFinite(p?.x) && Number.isFinite(p?.y) ? { x: Math.max(0, Math.round(p.x)), y: Math.max(0, Math.round(p.y)) } : null);

// A header's heartbeat: the window is open, and (when known) where.
export function seen(name, frame) {
  const at = spotOf(frame);
  const was = OPEN.get(name);
  OPEN.set(name, { key: was?.key ?? `corral:${name}`, at: at ?? was?.at ?? null, seen: Date.now() });
}

// Where a newly opened dashboard goes: the last spot, stepped aside while
// another open dashboard sits exactly there. Null when no spot is known.
function spotFor(name) {
  let spot = spotOf(shared(PLACE_KEY));
  if (!spot) return null;
  const taken = (s) => [...OPEN.keys()].some((n) => n !== name && isOpen(n) && OPEN.get(n).at?.x === s.x && OPEN.get(n).at?.y === s.y);
  for (let i = 0; i < 8 && taken(spot); i++) spot = { x: spot.x + STEP, y: spot.y + STEP };
  return spot;
}

export function dashboardSpec(name, tab, address, at) {
  return {
    kind: "window",
    key: windowKey(name),
    width: SIZES[size].width,
    height: SIZES[size].height,
    ...(at ? { at } : {}),
    layout: {
      type: "column",
      children: [
        { type: "block", size: { px: HEADER_PX }, content: { mod: "container-corral", props: { dashboard: name, tab } } },
        { type: "block", content: { terminal: address } },
      ],
    },
  };
}

// Opens (or switches) this container's window to a tab; its overlay id, or null.
// Open already: the same key, so Herdr swaps it in place. Not open: at the
// last dashboard's spot. With `at` and `replace` (the open window's id), the
// window moves there: the old one closes, at the last moment, since the
// header that asked is in it.
export async function openDashboard(name, tab = "logs", at = null, replace = null) {
  await beat(name); // before the wrapper's first check
  const kind = termKind(tab);
  if (kind === "view") await setTab(name, tab);
  const address = await ensureTerminal(name, kind, TAB_LABEL[tab]);
  if (!address) return null;
  const moved = Boolean(at && replace);
  const open = isOpen(name);
  const spot = moved ? spotOf(at) : open ? null : spotFor(name);
  if (spot) OPEN.set(name, { key: `corral:${name}@${spot.x},${spot.y}`, at: spot, seen: Date.now() });
  else OPEN.set(name, { key: open ? windowKey(name) : `corral:${name}`, at: open ? OPEN.get(name).at : null, seen: Date.now() });
  if (moved) {
    setShared(PLACE_KEY, spot);
    closeOverlay(replace);
  }
  return openOverlay(dashboardSpec(name, tab, address, spot));
}

export async function closeDashboard(name, overlayId) {
  OPEN.delete(name);
  try {
    await exec("rm", ["-f", heartbeatPath(name)]);
  } catch {
    // The wrappers still end once the file is stale.
  }
  const prefix = `corral-${hashName(name)}-`;
  for (const t of await liveTerminals()) {
    if (t.name?.startsWith(prefix)) {
      try { await hc(["kill", t.address]); } catch { /* ends with its heartbeat */ }
    }
  }
  if (overlayId) closeOverlay(overlayId);
}

// ---- The header ----

const STATS_MS = 2000;
const BEAT_MS = 3000;
const INSPECT_EVERY = 3; // polls between inspects: state changes show within 6 s
const SAMPLES = 60;
// Each container's samples, kept in module scope: Herdr shares a module between
// copies of the mod, and rebuilds the header (new props, so a localStorage of
// its own) on every tab switch. Gone when Herdr restarts, which is fine.
const HISTORY = new Map();
// What each container's header last showed, so a header rebuilt by a tab
// switch draws the same thing in its first frame instead of filling in.
const LAST = new Map();
// Charts scale to their own peak so changes show; CPU never below this, so a
// near-idle container doesn't look busy. Memory's limit is in the text.
export const CPU_FLOOR = 5;
const CONFIRM_MS = 3000;
const NET_FLOOR = 1000; // bytes/s: a quiet container's chart stays low

const UNITS = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 2 ** 10, mib: 2 ** 20, gib: 2 ** 30, tib: 2 ** 40 };

// "210.5MiB" → bytes; 0 when it can't tell.
export function parseSize(text) {
  const m = /^\s*([\d.]+)\s*([a-z]*)\s*$/i.exec(text ?? "");
  if (!m) return 0;
  return Math.round(parseFloat(m[1]) * (UNITS[m[2].toLowerCase() || "b"] ?? 1));
}

// One `docker stats --format '{{json .}}'` line.
export function parseStats(line) {
  const j = JSON.parse(line);
  const [mem, limit] = (j.MemUsage ?? "").split("/").map(parseSize);
  const [rx, tx] = (j.NetIO ?? "").split("/").map(parseSize);
  const [rd, wr] = (j.BlockIO ?? "").split("/").map(parseSize);
  return {
    cpu: parseFloat(j.CPUPerc) || 0, mem: mem ?? 0, limit: limit ?? 0,
    net: j.NetIO ?? "", block: j.BlockIO ?? "", pids: j.PIDs ?? "",
    rx: rx ?? 0, tx: tx ?? 0, rd: rd ?? 0, wr: wr ?? 0,
  };
}

// docker rounds I/O totals to about 3 figures ("10.7MB"), so a rate between
// two polls 2 s apart is mostly 0 with spikes: rates span this window.
const RATE_MS = 20000;
const IO_KEYS = ["rx", "tx", "rd", "wr"];

// Bytes per second over the last RATE_MS of samples: { rx, tx, rd, wr }, each
// null when its counter went down (the container restarted); null with fewer
// than two samples.
export function ioRates(samples) {
  const io = samples.filter((x) => x.rx !== undefined);
  const last = io.at(-1);
  const first = io.find((x) => x !== last && x.t >= last.t - RATE_MS);
  if (!last || !first) return null;
  const dt = (last.t - first.t) / 1000;
  return Object.fromEntries(IO_KEYS.map((k) => {
    const d = last[k] - first[k];
    return [k, d < 0 || !(dt > 0) ? null : d / dt];
  }));
}

// The network chart's samples: { net } bytes/s in plus out, windowed as above.
export function netSeries(samples) {
  return samples.map((_x, i) => {
    const r = ioRates(samples.slice(0, i + 1));
    return { net: r ? (r.rx ?? 0) + (r.tx ?? 0) : 0 };
  });
}

// One element of `docker inspect` output.
export function parseInspect(j) {
  const labels = j.Config?.Labels ?? {};
  const ports = [];
  const seen = new Set();
  for (const [spec, binds] of Object.entries(j.NetworkSettings?.Ports ?? {})) {
    const [cport, proto] = spec.split("/");
    for (const b of binds ?? []) {
      const tcp = proto === "tcp";
      const label = tcp ? `${b.HostPort}→${cport}` : `${b.HostPort}→${cport}/${proto}`;
      if (seen.has(label)) continue; // the IPv4 and IPv6 bindings of one port
      seen.add(label);
      ports.push({ ip: b.HostIp ?? "", host: b.HostPort, label, tcp, tls: cport === "443" || cport === "8443" });
    }
  }
  return {
    state: j.State?.Status ?? "unknown",
    health: j.State?.Health?.Status ?? null,
    startedAt: j.State?.StartedAt ?? null,
    exitCode: j.State?.ExitCode ?? null,
    oomKilled: Boolean(j.State?.OOMKilled),
    error: j.State?.Error ?? "",
    finishedAt: j.State?.FinishedAt ?? null,
    failingStreak: j.State?.Health?.FailingStreak ?? 0,
    lastFailure: [...(j.State?.Health?.Log ?? [])].reverse().find((l) => l.ExitCode !== 0)?.Output ?? null,
    restarts: j.RestartCount ?? 0,
    // 0: no memory limit, and docker stats then gives the host's memory as one.
    memLimit: j.HostConfig?.Memory ?? 0,
    image: j.Config?.Image ?? "",
    project: labels["com.docker.compose.project"] ?? null,
    service: labels["com.docker.compose.service"] ?? null,
    compose: labels["com.docker.compose.project.working_dir"] ? {
      dir: labels["com.docker.compose.project.working_dir"],
      files: splitList(labels["com.docker.compose.project.config_files"]),
      envFiles: splitList(labels["com.docker.compose.project.environment_file"]),
    } : null,
    ports,
  };
}

// Hides secret-looking values: key=value pairs whose key names a password,
// secret, token or key (connection strings), the argument after a flag named
// so, and passwords in URLs. The Inspect tab's awk does the same.
export function maskSecrets(text) {
  return String(text ?? "")
    .replace(/((?:password|passwd|pwd|secret|token|api_?key|access_?key)[^=;&,"\s']*=)[^;&,"\s']*/gi, "$1••••")
    .replace(/((?:^|[\s'"])--?[\w.-]*(?:password|passwd|pass|pwd|secret|token|api_?key|access_?key)\s+)(?:'[^']*'|"[^"]*"|[^-\s'"]\S*)/gi, "$1••••")
    .replace(/:\/\/([^:/@\s]+):[^@/\s]+@/g, "://$1:••••@");
}

// The last non-blank line of a command's output (curl's progress meter ends
// lines with \r).
function lastLine(text) {
  return String(text ?? "").split(/[\r\n]/).map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
}

// What an exit code usually means.
function exitMeaning(code, oom) {
  if (code === 137) return oom ? "out of memory (OOM killed)" : "killed (SIGKILL, or a stop that timed out)";
  const known = {
    0: "finished normally", 125: "docker couldn't run it", 126: "command can't be run",
    127: "command not found", 130: "interrupted (Ctrl-C)", 134: "aborted (SIGABRT)",
    139: "crashed (segfault)", 143: "stopped (SIGTERM)",
  };
  if (code in known) return known[code];
  return code > 128 && code < 160 ? `ended by signal ${code - 128}` : "error";
}

// The header's problem line, or null: why a container isn't running, or what
// its failing health check says. { text, tip, level (a theme status key) }.
export function problemLine(info, now = Date.now()) {
  if (!info) return null;
  const when = Date.parse(info.finishedAt ?? "");
  const ago = when > 0 ? `${age(now - when)} ago` : null;
  const why = `${info.exitCode}: ${exitMeaning(info.exitCode, info.oomKilled)}`;
  const err = info.error ? maskSecrets(info.error) : null;
  if (info.state === "exited" || info.state === "dead") {
    const text = [`Exited ${why}`, err, ago].filter(Boolean).join(" · ");
    const fine = (info.exitCode === 0 || info.exitCode === 143) && !info.oomKilled;
    return { text, tip: text, level: fine ? "dim" : "blocked" };
  }
  if (info.state === "restarting") {
    const text = [`Restarting, ${info.restarts} restarts so far; last exit ${why}`, err].filter(Boolean).join(" · ");
    return { text, tip: text, level: "blocked" };
  }
  if (info.state === "created") return { text: "Created, never started", tip: "Created, never started", level: "dim" };
  if (info.state === "running" && info.health === "unhealthy") {
    const out = info.lastFailure ?? "";
    const text = `Health check failing (${info.failingStreak} in a row)${out ? `: ${maskSecrets(lastLine(out))}` : ""}`;
    const tip = out ? `Last failing check:\n${maskSecrets(out.replace(/\r/g, "\n").trim()).slice(0, 1200)}` : text;
    return { text, tip, level: "blocked" };
  }
  return null;
}

function splitList(text) {
  return (text ?? "").split(",").filter(Boolean);
}

// A chart's top: a quarter above its highest sample, so a steady value
// doesn't fill the chart, and never below `floor`.
export function chartTop(samples, key, floor) {
  return Math.max(floor, 1.25 * Math.max(0, ...samples.map((s) => s[key] ?? 0)));
}

// Bar heights, 0..1, against chartTop.
// The highest of the samples charted: what a chart's caption says.
export function peak(samples, key) {
  return Math.max(0, ...samples.map((s) => s[key] ?? 0));
}
export function sparkBars(samples, key, floor) {
  const top = chartTop(samples, key, floor);
  return samples.map((s) => (top > 0 ? (s[key] ?? 0) / top : 0));
}

// 220200960 → "220 MB"
function bytes(n) {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

// ms → "45 s", "5 min", "3 h", "2 days"
function age(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  const d = Math.round(s / 86400);
  return d === 1 ? "1 day" : `${d} days`;
}

function statusText(info) {
  if (info.state === "running") {
    const up = info.startedAt ? `Up ${age(Date.now() - Date.parse(info.startedAt))}` : "Up";
    return info.health ? `${up} (${info.health})` : up;
  }
  if (info.state === "exited") return `Exited (${info.exitCode})`;
  return info.state[0].toUpperCase() + info.state.slice(1);
}

function infoColor(info) {
  if (info.state === "running" && info.health === "unhealthy") return "blocked";
  if (info.state === "running" && info.health === "starting") return "working";
  return STATE_COLOR[info.state] ?? "unknown";
}

export class Dashboard extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.name = p.dashboard;
    this.tab = p.tab ?? "logs";
    this.overlay = p.overlay ?? null;
    this.samples = HISTORY.get(this.name) ?? [];
    this.latest = null;
    this.info = null;
    this.missing = false;
    this.busy = null;
    this.confirm = null; // the control waiting for its second click
    this.host = null;
    this.polls = 0;
    this.build = null; // true: rebuild; false: pull & recreate; null: neither
    this.buildChecked = null; // the compose files it was worked out for
    Object.assign(this, LAST.get(this.name));
    if (checking()) return;
    cx.timer.every(STATS_MS, (cx) => this.poll(cx));
    cx.timer.every(BEAT_MS, () => this.beat());
    this.beat();
    this.refreshInspect(cx);
    this.poll(cx);
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { timeout: 5000 });
        this.host = r.code === 0 ? remoteHost(r.stdout.trim()) : null;
      } catch {
        this.host = null;
      }
      this.remember();
      cx.notify();
    });
  }

  remember() {
    const { info, latest, missing, host, build, buildChecked } = this;
    LAST.set(this.name, { info, latest, missing, host, build, buildChecked });
  }

  poll(cx) {
    const again = ++this.polls % INSPECT_EVERY === 0;
    // Stopped: docker stats would answer zeros, which would flatten the charts.
    // Keep the history as it was and watch for a start instead.
    if (this.info && this.info.state !== "running") {
      if (this.latest) { this.latest = null; this.remember(); cx.notify(); }
      this.refreshInspect(cx);
      return;
    }
    cx.spawn(async (cx) => {
      let ok = false;
      try {
        const r = await exec("docker", ["stats", "--no-stream", "--format", "{{json .}}", this.name], { timeout: 10000 });
        const line = r.code === 0 ? r.stdout.trim().split("\n")[0] : "";
        if (line) {
          const s = parseStats(line);
          this.latest = s;
          this.samples = [...this.samples, { t: Date.now(), cpu: s.cpu, mem: s.mem, limit: s.limit, rx: s.rx, tx: s.tx, rd: s.rd, wr: s.wr }].slice(-SAMPLES);
          HISTORY.set(this.name, this.samples);
          this.remember();
          ok = true;
        }
      } catch {
        // shown through inspect below
      }
      if (!ok || again || this.missing) this.refreshInspect(cx);
      cx.notify();
    });
  }

  refreshInspect(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["inspect", this.name], { timeout: 10000 });
        const j = r.code === 0 ? JSON.parse(r.stdout)[0] : null;
        this.info = j ? parseInspect(j) : null;
      } catch {
        this.info = null;
      }
      this.missing = !this.info;
      this.remember();
      cx.notify();
      this.checkRebuild(cx);
    });
  }

  // Works out (once per set of compose files) whether rebuild applies here.
  checkRebuild(cx) {
    const info = this.info;
    const c = info?.compose;
    const key = c && info.service ? `${info.project}\n${c.files.join(",")}` : null;
    // buildChecked is set (and remembered) only with the answer, so a header
    // rebuilt by a tab switch meanwhile asks again rather than never.
    if (key === this.buildChecked || key === this.buildPending) return;
    if (!key) { this.build = null; this.buildChecked = null; this.remember(); return; }
    this.buildPending = key;
    cx.spawn(async (cx) => {
      const builds = (await filesHere(c.files)) ? await composeBuilds(info.project, c) : null;
      this.build = builds?.get(info.service) ?? null;
      this.buildChecked = key;
      this.buildPending = null;
      this.remember();
      cx.notify();
    });
  }

  // A control that replaces or removes the container asks once: the first
  // click arms it, a second within CONFIRM_MS runs it.
  confirmed(key, cx) {
    if (this.confirm === key) {
      this.confirm = null;
      return true;
    }
    this.confirm = key;
    cx.timer.after(CONFIRM_MS, (cx) => {
      if (this.confirm === key) {
        this.confirm = null;
        cx.notify();
      }
    });
    cx.notify();
    return false;
  }

  rebuild() {
    const info = this.info;
    if (this.build === null || !info?.compose) return;
    run("tab.new", rebuildTab(info.project, info.compose, info.service, this.build));
  }

  // `done()` runs after a success.
  act(verb, cx, done = null) {
    this.busy = verb;
    cx.notify();
    cx.spawn(async (cx) => {
      let r = null;
      let err = null;
      try {
        r = await exec("docker", [verb, this.name], { timeout: 60000 });
      } catch (e) {
        err = e;
      }
      if (err || r.code !== 0) {
        notify({ title: `Couldn't ${verb} ${this.name}`, body: errText(r, err), level: "error" });
      } else {
        await done?.();
      }
      this.busy = null;
      this.refreshInspect(cx);
      cx.notify();
    });
  }

  // The heartbeat: the wrappers' file, that this window is open, and, when
  // the window has moved since last told, where the next dashboard opens.
  // Not on every pointer move: setShared re-renders every mod.
  beat() {
    beat(this.name, { create: false });
    seen(this.name, this.frame);
    const at = this.frame ? { x: Math.max(0, Math.round(this.frame.x)), y: Math.max(0, Math.round(this.frame.y)) } : null;
    if (!at || (this.told && this.told.x === at.x && this.told.y === at.y)) return;
    this.told = at;
    const last = shared(PLACE_KEY);
    if (last?.x !== at.x || last?.y !== at.y) setShared(PLACE_KEY, at);
  }

  // Reopens this window (same tab) at the next size, its top-right
  // corner (and ⤢) where it was.
  nextSize(cx) {
    size = (size + 1) % SIZES.length;
    const at = anchoredAt(this.frame, this.viewport, size);
    const overlay = this.overlay;
    cx.spawn(async () => { await openDashboard(this.name, this.tab, at, overlay); });
  }

  // Between view tabs only the tab file changes (no window rebuild, no flash);
  // to or from Shell the window's terminal is swapped.
  switchTab(tab, cx) {
    if (tab === this.tab) return;
    if (termKind(tab) === "view" && termKind(this.tab) === "view") {
      this.tab = tab;
      cx.notify();
      cx.spawn(async () => { await setTab(this.name, tab); });
      return;
    }
    cx.spawn(async () => { await openDashboard(this.name, tab); });
  }

  // Herdr calls this on every tab switch too (the header is rebuilt), so it
  // must not stop anything: closing is the ✕ button's job, or the heartbeat's.
  async close(_cx) {}

  // A control: its press doesn't drag the window. With a color, it's tinted
  // in that color (stronger on hover); without, a quiet muted one.
  control(t, id, label, tip, onClick, color) {
    return div().id(id).flex_none().px(10).py(2).rounded(5).text_size(11.5)
      .text_color(color ?? t.muted)
      .when(Boolean(color), (el) => el.bg(tint(color, 0.12)).border_1().border_color(tint(color, 0.3)))
      .cursor_pointer().hover((s) => (color ? s.bg(tint(color, 0.24)) : s.bg(t.hover).text_color(t.foreground)))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  // A chart card: its title and value in the chart's color over bars that
  // sit on a faint track of the same color.
  chart(t, title, bars, value, color, scale) {
    const c = t[color];
    return v_flex().flex_1().min_w(0).gap(4).px(8).py(6).rounded(6)
      .bg(tint(c, 0.06)).border_1().border_color(tint(c, 0.16))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_none().text_size(10).font_semibold().text_color(c).child(title))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(value))
        .when(Boolean(scale), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(scale))))
      .child(h_flex().h(28).gap(1).items_end().overflow_hidden().rounded(2).bg(tint(c, 0.07))
        .children(bars.map((b) => div().flex_none().w(3).h(Math.max(1, Math.round(b * 28))).rounded(1).bg(c))));
  }

  render(_cx) {
    const t = theme();
    // Herdr's window size, for ⤢: shares of it become px. Measurements are
    // legal from render.
    try { this.viewport = globalThis.window?.viewport_size?.() ?? this.viewport; } catch { /* keep the last */ }
    const info = this.info;
    const s = this.latest;
    const running = info?.state === "running";
    const paused = info?.state === "paused";
    // docker start refuses a paused container, and one that's restarting
    // starts by itself (it can be stopped).
    const startable = Boolean(info) && !running && !paused && info.state !== "restarting";
    const busy = this.busy;
    const label = info?.service ?? this.name;
    const sub = [info?.project, info?.image].filter(Boolean).join(" · ");

    const what = this.build ? "⚒ rebuild" : "⤓ pull & recreate";
    const armedBuild = this.confirm === "rebuild";
    const armedRm = this.confirm === "rm";
    const actions = h_flex().flex_none().gap(6).items_center()
      .when(Boolean(busy), (el) => el.child(div().text_size(11).text_color(t.working).child(`${busy}…`)))
      .when(!busy && startable, (el) => el.child(this.control(t, "dash-start", "▶ start", "docker start", (cx) => this.act("start", cx), t.done)))
      .when(!busy && paused, (el) => el.child(this.control(t, "dash-unpause", "▶ unpause", "docker unpause", (cx) => this.act("unpause", cx), t.done)))
      .when(!busy && running, (el) => el
        .child(this.control(t, "dash-restart", "↻ restart", "docker restart", (cx) => this.act("restart", cx), t.working))
        .child(this.control(t, "dash-pause", "⏸ pause", "docker pause: freeze its processes", (cx) => this.act("pause", cx), t.working)))
      .when(!busy && this.build !== null && Boolean(info?.service), (el) => el
        .child(this.control(t, "dash-rebuild", armedBuild ? `${what}?` : what,
          armedBuild ? "Click again: its container is replaced" : rebuildTip(this.build, info.service),
          (cx) => { if (this.confirmed("rebuild", cx)) this.rebuild(); }, armedBuild ? t.blocked : t.accent)))
      .when(!busy && (running || info?.state === "restarting"), (el) => el
        .child(this.control(t, "dash-stop", "■ stop", "docker stop", (cx) => this.act("stop", cx), t.blocked)))
      .when(!busy && startable, (el) => el
        .child(this.control(t, "dash-rm", armedRm ? "rm?" : "rm", armedRm ? "Click again to remove this container (the window closes)" : "docker rm: remove this container",
          (cx) => { if (this.confirmed("rm", cx)) this.act("rm", cx, () => closeDashboard(this.name, this.overlay)); }, armedRm ? t.blocked : null)))
      .child(this.control(t, "dash-size", "⤢", `Window size: ${SIZES[(size + 1) % SIZES.length].label} next`, (cx) => this.nextSize(cx)))
      .child(this.control(t, "dash-close", "✕", "Close (ends its logs and shell)", (cx) => {
        cx.spawn(async () => { await closeDashboard(this.name, this.overlay); });
      }));

    // The status as a pill in the state's color: dot and text together.
    const stateColor = this.missing ? t.blocked : t[info ? infoColor(info) : "unknown"];
    const pill = h_flex().id("dash-status").flex_none().gap(5).items_center().px(8).py(2).rounded_full()
      .bg(tint(stateColor, 0.14)).border_1().border_color(tint(stateColor, 0.35))
      .child(div().flex_none().size(7).rounded_full().bg(stateColor))
      .child(div().text_size(11).font_semibold().text_color(stateColor)
        .child(this.missing ? "not found, waiting" : info ? statusText(info) : "…"));

    const title = h_flex().gap(8).items_center()
      .child(div().flex_none().font_bold().text_size(14).child(label))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(sub))
      .child(pill)
      .child(actions);

    const rates = ioRates(this.samples);
    const rate = (n) => (n == null ? "–" : `${bytes(n)}/s`);
    const net = netSeries(this.samples);
    const charts = h_flex().gap(16)
      .child(this.chart(t, "CPU", sparkBars(this.samples, "cpu", CPU_FLOOR), s ? `${Math.round(s.cpu)} %` : "–", "working",
        this.samples.length ? `peak ${Math.round(peak(this.samples, "cpu"))} %` : null))
      .child(this.chart(t, "MEM", sparkBars(this.samples, "mem", 0), s ? (info && !info.memLimit ? `${bytes(s.mem)} · no limit` : `${bytes(s.mem)} / ${bytes(s.limit)}`) : "–", "done",
        this.samples.length ? `peak ${bytes(peak(this.samples, "mem"))}` : null))
      .child(this.chart(t, "NET", sparkBars(net, "net", NET_FLOOR), rates ? `↓ ${rate(rates.rx)}   ↑ ${rate(rates.tx)}` : "–", "idle",
        rates ? `peak ${bytes(peak(net, "net"))}/s` : null));

    const problem = problemLine(info);
    const facts = h_flex().gap(10).text_size(11).text_color(t.muted)
      .when(Boolean(problem), (el) => el.child(div().id("dash-problem").flex_shrink(1).min_w(0).max_w(520).truncate()
        .px(6).py(1).rounded(4).border_l(2).border_color(t[problem.level]).bg(tint(t[problem.level], 0.12))
        .text_color(t[problem.level]).tooltip(problem.tip).child(problem.text)))
      .children((info?.ports ?? []).map((p) => {
        const el = div().id(`dash-port-${p.label}`).flex_none().text_color(t.accent).child(p.label);
        const url = p.tcp ? portUrl(p, this.host) : null;
        if (!url) return el;
        return el.cursor_pointer().hover((x) => x.text_color(t.foreground).underline()).tooltip(`Open ${url}`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(url); });
      }))
      .when(Boolean(info), (el) => el.child(div().flex_none().child(`restarts ${info.restarts}`)))
      .when(Boolean(s), (el) => el
        .child(div().id("dash-disk").flex_none().tooltip(`Since it started: net ${s.net}, disk ${s.block}`)
          .child(`disk r ${rate(rates?.rd)} w ${rate(rates?.wr)}`))
        .child(div().flex_none().child(`pids ${s.pids}`)));

    const tabs = h_flex().gap(2)
      .children(TABS.filter((tab) => tab !== "compose" || Boolean(info?.compose)).map((tab) => {
        const on = tab === this.tab;
        return div().id(`dash-tab-${tab}`).flex_none().px(10).pt(3).pb(4).rounded_t(4).text_size(11.5)
          .border_b(2).border_color(on ? t.accent : tint(t.accent, 0))
          .text_color(on ? t.accent : t.muted)
          .when(on, (el) => el.font_semibold().bg(tint(t.accent, 0.1)))
          .cursor_pointer().hover((x) => x.bg(on ? tint(t.accent, 0.16) : t.hover).text_color(on ? t.accent : t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.switchTab(tab, cx); })
          .child(TAB_LABEL[tab]);
      }));

    // A thin band across the top in the state's color.
    // The pointer crosses the header on its way to ⤢: its bounds say where
    // the window is, which ⤢ needs to keep its corner in place.
    return v_flex().id("dash-header").size_full().px(12).pt(10).pb(0).gap(8).bg(t.chrome).text_color(t.foreground)
      .border_t(2).border_color(stateColor)
      .on_mouse_move((e) => { if (e?.bounds) this.frame = e.bounds; })
      .child(title)
      .child(charts)
      .child(facts)
      .child(tabs.border_b(1).border_color(t.border));
  }
}

#!/usr/bin/env bash
# Record the CPU and memory of the server while scripts/loadtest.ts runs (bash and /proc only;
# docker is used when present).
#
#   bash scripts/sysmon.sh start <out-dir> [interval-s]   # in the background (pid in <out-dir>/sysmon.pid)
#   bash scripts/sysmon.sh stop  <out-dir>
#   bash scripts/sysmon.sh run   <out-dir> [interval-s]   # in the foreground (Ctrl-C to stop)
#
# Files in <out-dir> (appended to, so start/stop can be repeated):
#   system.csv  ts, load1/5/15, cpu busy % and iowait % of the whole machine, memory and swap (MB),
#               disk read/write (KB/s, from /proc/vmstat)
#   procs.csv   ts, pid, ppid, container, comm, role, cpu % (of one core, over the interval),
#               rss (MB), threads, args. Only processes whose comm matches SYSMON_COMM, or whose
#               command line matches SYSMON_ARGS (newer Node names its main thread "MainThread",
#               so monapablock is found by "cli.ts" in its command line).
#   docker.csv  ts, container, cpu %, memory (docker stats; SYSMON_DOCKER=0 to turn off)
#
# role: mb-serve / mb-serve-worker / mb-index / mb-addrindex (monapablock), counterblock,
# counterparty-server, core-v11 (in the container of SYSMON_CORE, monaparty-v11-main) or comm.
# The container is the docker container a process runs in (from its cgroup), or "-".
set -u

SYSMON_COMM="${SYSMON_COMM:-^(monacoind|python.*|counterparty.*|counterblock.*|mongod|redis-server|node|node-MainThread|MainThread|caddy|uwsgi|gunicorn)$}"
SYSMON_ARGS="${SYSMON_ARGS:-cli\.ts[[:space:]]+(serve|index|addrindex)|index\.js}"
SYSMON_DOCKER="${SYSMON_DOCKER:-1}"
SYSMON_CORE="${SYSMON_CORE:-monaparty-v11-main}"

cmd="${1:-}"
out="${2:-}"
interval="${3:-5}"
[ -n "$cmd" ] && [ -n "$out" ] || { sed -n '2,8p' "$0"; exit 2; }

case "$cmd" in
start)
  mkdir -p "$out"
  if [ -f "$out/sysmon.pid" ] && kill -0 "$(cat "$out/sysmon.pid")" 2>/dev/null; then
    echo "already running (pid $(cat "$out/sysmon.pid"))"; exit 1
  fi
  nohup bash "$0" run "$out" "$interval" >"$out/sysmon.log" 2>&1 &
  echo $! >"$out/sysmon.pid"
  echo "sysmon started (pid $!, every ${interval} s) -> $out"
  exit 0 ;;
stop)
  if [ -f "$out/sysmon.pid" ] && kill "$(cat "$out/sysmon.pid")" 2>/dev/null; then
    echo "sysmon stopped"; rm -f "$out/sysmon.pid"; exit 0
  fi
  echo "sysmon is not running"; exit 1 ;;
run) ;;
*) sed -n '2,8p' "$0"; exit 2 ;;
esac

mkdir -p "$out"
HZ=$(getconf CLK_TCK)
PAGE_KB=$(( $(getconf PAGESIZE) / 1024 ))
have_docker=0
if [ "$SYSMON_DOCKER" = 1 ] && command -v docker >/dev/null && docker ps >/dev/null 2>&1; then have_docker=1; fi

[ -s "$out/system.csv" ] || echo "ts,load1,load5,load15,cpu_busy_pct,iowait_pct,mem_total_mb,mem_avail_mb,swap_total_mb,swap_used_mb,disk_read_kbs,disk_write_kbs" >"$out/system.csv"
[ -s "$out/procs.csv" ] || echo "ts,pid,ppid,container,comm,role,cpu_pct,rss_mb,threads,args" >"$out/procs.csv"
[ "$have_docker" = 1 ] && { [ -s "$out/docker.csv" ] || echo "ts,container,cpu_pct,mem" >"$out/docker.csv"; }

declare -A prev_ticks=() containers=()
prev_cpu_total=0 prev_cpu_idle=0 prev_cpu_iowait=0 prev_pgin=0 prev_pgout=0 prev_up=0
last_map=0

refresh_containers() {
  containers=()
  [ "$have_docker" = 1 ] || return
  local id name
  while read -r id name; do containers[$id]=$name; done < <(docker ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null)
}

container_of() { # pid
  local cg id
  cg=$(cat "/proc/$1/cgroup" 2>/dev/null) || { echo "-"; return; }
  if [[ $cg =~ ([0-9a-f]{64}) ]]; then
    id=${BASH_REMATCH[1]}
    echo "${containers[$id]:-${id:0:12}}"
  else
    echo "-"
  fi
}

role_of() { # comm args container ppid
  local comm=$1 args=$2 ctr=$3 ppid=$4 pargs
  if [[ $args =~ cli\.ts[[:space:]]+(serve|index|addrindex) ]]; then
    local sub=${BASH_REMATCH[1]}
    if [ "$sub" = serve ]; then
      # a worker of node:cluster: its parent is the node process of `serve`
      pargs=$(tr '\0' ' ' <"/proc/$ppid/cmdline" 2>/dev/null)
      local pcomm
      pcomm=$(cat "/proc/$ppid/comm" 2>/dev/null)
      if [[ $pcomm =~ ^(node|node-MainThread|MainThread)$ ]] && [[ $pargs =~ cli\.ts[[:space:]]+serve ]]; then
        echo mb-serve-worker; return
      fi
    fi
    echo "mb-$sub"; return
  fi
  [ "$ctr" = "$SYSMON_CORE" ] && { echo core-v11; return; }
  [[ $args == *counterblock* ]] && { echo counterblock; return; }
  [[ $args == *counterparty-server* || $comm == counterparty* ]] && { echo counterparty-server; return; }
  [[ $args == *indexd* || $ctr == *indexd* ]] && { echo indexd; return; }
  echo "$comm"
}

sample() {
  local ts up dt line rest
  ts=$(date +%s)
  read -r up _ </proc/uptime
  up=${up/./}  # centiseconds
  dt=$(( up - prev_up ))
  [ "$dt" -le 0 ] && dt=1

  # whole machine
  local l1 l5 l15 cpu user nice sys idle iowait irq sirq steal busy total
  read -r l1 l5 l15 _ </proc/loadavg
  read -r cpu user nice sys idle iowait irq sirq steal _ </proc/stat
  total=$(( user + nice + sys + idle + iowait + irq + sirq + steal ))
  local d_total=$(( total - prev_cpu_total )) d_idle=$(( idle - prev_cpu_idle )) d_io=$(( iowait - prev_cpu_iowait ))
  [ "$d_total" -le 0 ] && d_total=1
  busy=$(( (d_total - d_idle - d_io) * 1000 / d_total ))
  local iow=$(( d_io * 1000 / d_total ))
  prev_cpu_total=$total prev_cpu_idle=$idle prev_cpu_iowait=$iowait

  local mt=0 ma=0 st=0 sf=0 k v
  while read -r k v _; do
    case $k in
      MemTotal:) mt=$v ;; MemAvailable:) ma=$v ;; SwapTotal:) st=$v ;; SwapFree:) sf=$v ;;
    esac
  done </proc/meminfo
  local pgin=0 pgout=0
  while read -r k v; do
    case $k in pgpgin) pgin=$v ;; pgpgout) pgout=$v ;; esac
  done </proc/vmstat
  local rd=$(( (pgin - prev_pgin) * 100 / dt )) wr=$(( (pgout - prev_pgout) * 100 / dt ))
  prev_pgin=$pgin prev_pgout=$pgout

  if [ "$prev_up" -gt 0 ]; then
    printf '%s,%s,%s,%s,%d.%d,%d.%d,%d,%d,%d,%d,%d,%d\n' "$ts" "$l1" "$l5" "$l15" \
      $((busy / 10)) $((busy % 10)) $((iow / 10)) $((iow % 10)) \
      $((mt / 1024)) $((ma / 1024)) $((st / 1024)) $(((st - sf) / 1024)) "$rd" "$wr" >>"$out/system.csv"
  fi

  # processes
  if [ $(( ts - last_map )) -ge 60 ]; then refresh_containers; last_map=$ts; fi
  local d pid comm stat f ticks dtk pct rss thr args ctr role
  declare -A seen=()
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    read -r comm <"$d/comm" 2>/dev/null || continue
    if ! [[ $comm =~ $SYSMON_COMM ]]; then
      # not by name: look at the command line (bash builtins only, no fork per process)
      local -a argv=()
      mapfile -d '' -t argv <"$d/cmdline" 2>/dev/null || continue
      [[ "${argv[*]}" =~ $SYSMON_ARGS ]] || continue
    fi
    stat=$(cat "$d/stat" 2>/dev/null) || continue
    rest=${stat##*) }
    read -ra f <<<"$rest"
    # f[1]=ppid f[11]=utime f[12]=stime f[17]=num_threads f[21]=rss (pages)
    ticks=$(( f[11] + f[12] ))
    seen[$pid]=1
    if [ -n "${prev_ticks[$pid]:-}" ] && [ "$prev_up" -gt 0 ]; then
      dtk=$(( ticks - prev_ticks[$pid] ))
      pct=$(( dtk * 100 * 1000 / HZ / dt ))  # tenths of a percent (dt in 1/100 s)
      rss=$(( f[21] * PAGE_KB / 1024 ))
      thr=${f[17]}
      # the role from the whole command line (a long node path pushes "serve" past the cut)
      args=$(tr '\0' ' ' <"$d/cmdline" 2>/dev/null)
      ctr=$(container_of "$pid")
      role=$(role_of "$comm" "$args" "$ctr" "${f[1]}")
      args=${args:0:160}
      args=${args//,/;}
      args=${args//\"/}
      printf '%s,%s,%s,%s,%s,%s,%d.%d,%s,%s,"%s"\n' "$ts" "$pid" "${f[1]}" "$ctr" "$comm" "$role" \
        $((pct / 10)) $((pct % 10)) "$rss" "$thr" "${args% }" >>"$out/procs.csv"
    fi
    prev_ticks[$pid]=$ticks
  done
  for pid in "${!prev_ticks[@]}"; do [ -n "${seen[$pid]:-}" ] || unset "prev_ticks[$pid]"; done
  prev_up=$up

  if [ "$have_docker" = 1 ]; then
    docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' 2>/dev/null |
      sed -e 's/%//' -e 's/ \/ .*//' -e "s/^/$ts,/" >>"$out/docker.csv"
  fi
}

trap 'exit 0' INT TERM
echo "sysmon: every ${interval} s -> $out (docker: $have_docker)"
next=$(date +%s)
sample  # baseline for the differences
while :; do
  next=$(( next + interval ))
  now=$(date +%s)
  [ "$next" -gt "$now" ] && sleep $(( next - now ))
  sample
done
